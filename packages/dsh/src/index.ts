/**
 * Tessera DSH probe plugin.
 *
 * Host-only bundle entry for DeepSeek Harness 0.3.0-rc.3. It registers two
 * native tools (tessera_probe, tessera_probe_report) and observe-only,
 * exception-safe listeners for:
 *   - tools/pre-execute      (record request + decision; always passes next() through)
 *   - tools/post-execute     (record content shape + DSH spill notice; returns next() decision unchanged)
 *   - tools/ptc-dispatch-log (record durable PTC log copy shape; returns next() content unchanged)
 *   - tools/result           (record the authoritative final result)
 *   - agent/created          (record source and ids; never throws; never injects)
 *
 * The probe never rewrites content and never injects messages. Every
 * observation write is best-effort; failure to record can never fail a tool
 * call or agent creation.
 */
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { errorText, inspectContent, previewJson, truncateText, type ContentStats } from './content.js';
import { createCoreBridge } from './core-bridge.js';
import { ProbeObserver } from './observe.js';
import { buildProbeTool, buildReportTool } from './tools.js';
import type {
  AgentCreatedPayloadLike,
  AgentLike,
  ContentBlockLike,
  PostToolDecisionLike,
  PreToolDecisionLike,
  ProbeContext,
  PtcDispatchLike,
  ToolExecutionLike,
  ToolExecutionResultLike,
} from './types.js';

/** Cordis plugin name (row id in cordis.patch.yml is tessera-dsh-probe). */
export const name = 'tessera-dsh-probe';
/** Wait for the tools service before applying. */
export const inject = ['tools'];
/** Version of this probe bundle. */
export const PROBE_VERSION = '0.0.1';

export interface ProbeConfig {
  /** Directory for the JSONL observation file. Defaults to $TESSERA_PROBE_DIR, then <tmpdir>/tessera-dsh-probe. */
  observationDir?: string | null;
  /** JSONL file name inside observationDir (plain file name only). Default observations.jsonl. */
  fileName?: string | null;
  /** Record a truncated preview of pre-execute arguments. Default true. */
  captureArguments?: boolean | null;
  /** Register prepended outer observers so spill-bounded decisions are visible. Default true. */
  observeOuter?: boolean | null;
  /** Observe the authoritative tools/result emit event. Default true. */
  observeResult?: boolean | null;
  /** Truncation length for previews (40-2000). Default 160. */
  maxPreviewChars?: number | null;
  /** In-memory ring capacity (100-100000). Default 5000. */
  maxRecords?: number | null;
  /** Optional remote Tessera service base URL; enables remote mode with remoteToken. Default $TESSERA_PROBE_URL. */
  remoteUrl?: string | null;
  /** Optional bearer token for the remote service. Default $TESSERA_PROBE_TOKEN. Never recorded. */
  remoteToken?: string | null;
}

export interface ResolvedProbeConfig {
  observationDir: string;
  fileName: string;
  captureArguments: boolean;
  observeOuter: boolean;
  observeResult: boolean;
  maxPreviewChars: number;
  maxRecords: number;
  /** Remote service target when both URL and token are present; null keeps the default local core. */
  remote: { url: string; token: string } | null;
  /** Non-empty when only one half of the remote configuration was supplied and local mode was kept. */
  remoteWarning: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Resolve effective config from the row config and environment. */
export function resolveProbeConfig(
  raw: unknown,
  env: Record<string, string | undefined> = process.env,
): ResolvedProbeConfig {
  const input = isRecord(raw) ? raw : {};
  const configuredDir = typeof input.observationDir === 'string' ? input.observationDir.trim() : '';
  const envDir = typeof env.TESSERA_PROBE_DIR === 'string' ? env.TESSERA_PROBE_DIR.trim() : '';
  const observationDir = resolve(configuredDir.length > 0 ? configuredDir : envDir.length > 0 ? envDir : join(tmpdir(), 'tessera-dsh-probe'));
  const candidateName = typeof input.fileName === 'string' ? input.fileName.trim() : '';
  const fileName = /^[A-Za-z0-9._-]+$/.test(candidateName) && candidateName !== '.' && candidateName !== '..'
    ? candidateName
    : 'observations.jsonl';
  const configuredUrl = typeof input.remoteUrl === 'string' ? input.remoteUrl.trim() : '';
  const envUrl = typeof env.TESSERA_PROBE_URL === 'string' ? env.TESSERA_PROBE_URL.trim() : '';
  const remoteUrl = configuredUrl.length > 0 ? configuredUrl : envUrl;
  const configuredToken = typeof input.remoteToken === 'string' ? input.remoteToken.trim() : '';
  const envToken = typeof env.TESSERA_PROBE_TOKEN === 'string' ? env.TESSERA_PROBE_TOKEN.trim() : '';
  const remoteToken = configuredToken.length > 0 ? configuredToken : envToken;
  let remote: { url: string; token: string } | null = null;
  let remoteWarning = '';
  if (remoteUrl.length > 0 && remoteToken.length > 0) {
    remote = { url: remoteUrl, token: remoteToken };
  } else if (remoteUrl.length > 0) {
    remoteWarning = 'remote mode ignored: remote token is missing (TESSERA_PROBE_TOKEN / remoteToken); using local in-memory core';
  } else if (remoteToken.length > 0) {
    remoteWarning = 'remote mode ignored: remote URL is missing (TESSERA_PROBE_URL / remoteUrl); using local in-memory core';
  }
  return {
    observationDir,
    fileName,
    captureArguments: input.captureArguments !== false,
    observeOuter: input.observeOuter !== false,
    observeResult: input.observeResult !== false,
    maxPreviewChars: clampInt(input.maxPreviewChars, 40, 2000, 160),
    maxRecords: clampInt(input.maxRecords, 100, 100_000, 5000),
    remote,
    remoteWarning,
  };
}

function asString(value: unknown): string {
  try {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  } catch {
    // fall through
  }
  return '';
}

function agentIdOf(exec: unknown): string {
  try {
    return asString((exec as { agent?: AgentLike } | undefined)?.agent?.id);
  } catch {
    return '';
  }
}

function callIdOf(exec: unknown): string {
  try {
    return asString((exec as { callId?: unknown } | undefined)?.callId);
  } catch {
    return '';
  }
}

function toolNameOf(exec: unknown): string {
  try {
    return asString((exec as { name?: unknown } | undefined)?.name);
  } catch {
    return '';
  }
}

function flattenContent(prefix: string, stats: ContentStats): Record<string, unknown> {
  const key = (name: string): string => prefix.length === 0 ? name : `${prefix}${name.charAt(0).toUpperCase()}${name.slice(1)}`;
  return {
    [key('blockCount')]: stats.blockCount,
    [key('blockTypes')]: stats.blockTypes,
    [key('otherBlockTypes')]: stats.otherBlockTypes,
    [key('textBlockCount')]: stats.textBlockCount,
    [key('textLengths')]: stats.textLengths,
    [key('totalTextChars')]: stats.totalTextChars,
    [key('totalTextBytes')]: stats.totalTextBytes,
    [key('firstTextChars')]: stats.firstTextChars,
    [key('firstTextPreview')]: stats.firstTextPreview,
    [key('lastTextTail')]: stats.lastTextTail,
    [key('firstTextHasSpillNotice')]: stats.firstTextHasSpillNotice,
    [key('anyTextHasSpillNotice')]: stats.anyTextHasSpillNotice,
    [key('lastTextEndsWithSpillNotice')]: stats.lastTextEndsWithSpillNotice,
  };
}

function safeRead<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

function decisionKindOf(decision: unknown): string {
  try {
    const kind = (decision as { kind?: unknown } | undefined)?.kind;
    return typeof kind === 'string' ? kind : 'missing';
  } catch {
    return 'invalid';
  }
}

function decisionKeysOf(decision: unknown): string[] {
  try {
    return isRecord(decision) ? Object.keys(decision) : [];
  } catch {
    return [];
  }
}

function preDecisionFields(decision: unknown, maxPreviewChars: number): Record<string, unknown> {
  const kind = decisionKindOf(decision);
  const fields: Record<string, unknown> = {
    decisionKind: kind,
    decisionKeys: decisionKeysOf(decision),
  };
  try {
    const record = decision as { reason?: unknown; info?: { name?: unknown; code?: unknown } } | undefined;
    if (typeof record?.reason === 'string') fields.decisionReason = truncateText(record.reason, maxPreviewChars);
    if (typeof record?.info?.code === 'string') fields.decisionInfoCode = record.info.code;
    if (typeof record?.info?.name === 'string') fields.decisionInfoName = record.info.name;
  } catch {
    // Decision details are optional evidence only.
  }
  return fields;
}

function postDecisionFields(decision: unknown, result: unknown, maxPreviewChars: number): Record<string, unknown> {
  const kind = decisionKindOf(decision);
  let content: unknown;
  let contentFrom = 'result.content';
  let replacedContent = false;
  let replacesValue = false;
  try {
    const record = decision as PostToolDecisionLike | undefined;
    if (Array.isArray(record?.content)) {
      content = record.content;
      contentFrom = 'decision.content';
      replacedContent = true;
    } else if (kind === 'block' && Array.isArray(record?.feedback)) {
      content = record.feedback;
      contentFrom = 'decision.feedback';
      replacedContent = true;
    } else {
      content = (result as ToolExecutionResultLike | undefined)?.content;
    }
    replacesValue = isRecord(decision) && Object.hasOwn(decision, 'value');
  } catch {
    content = undefined;
  }
  const stats = inspectContent(content, maxPreviewChars);
  return {
    decisionKind: kind,
    decisionKeys: decisionKeysOf(decision),
    decisionReplacedContent: replacedContent,
    decisionReplacesValue: replacesValue,
    decisionContentFrom: contentFrom,
    ...flattenContent('decision', stats),
  };
}

/**
 * Cordis plugin entry.
 * @param ctx - plugin context exposing tools and event registration.
 * @param rawConfig - row config from cordis.patch.yml (optional).
 */
export function apply(ctx: ProbeContext, rawConfig?: unknown): void {
  const config = resolveProbeConfig(rawConfig);
  const observer = new ProbeObserver({
    observationDir: config.observationDir,
    fileName: config.fileName,
    maxRecords: config.maxRecords,
  });
  // A supplied remote URL+token switches tessera_probe to the HTTP service
  // through @agenticos/tessera-client; omitting both keeps the local core.
  const core = createCoreBridge(config.remote === null ? {} : { remote: config.remote });

  /** Append an observation; construction and writing failures are swallowed. */
  const record = (kind: string, build: () => Record<string, unknown>): void => {
    try {
      observer.append(kind, build());
    } catch {
      // The probe must not affect host behavior.
    }
  };

  record('plugin/apply', () => ({
    plugin: '@agenticos/tessera-dsh',
    pluginVersion: PROBE_VERSION,
    node: process.version,
    observationDir: config.observationDir,
    observationFile: observer.observationFile,
    captureArguments: config.captureArguments,
    observeOuter: config.observeOuter,
    observeResult: config.observeResult,
    maxPreviewChars: config.maxPreviewChars,
    maxRecords: config.maxRecords,
    injectOnCreate: false,
    coreMode: core.mode,
    remoteUrl: core.remoteUrl,
    remoteWarning: config.remoteWarning,
    coreApiVersion: core.apiVersion,
    coreModelVersion: core.modelVersion,
  }));

  // Tool registration is a real contribution: let a duplicate-name or schema
  // failure fail plugin activation visibly instead of hiding a broken probe.
  ctx.tools.register(buildProbeTool({ observer, core, maxPreviewChars: config.maxPreviewChars }));
  ctx.tools.register(buildReportTool({ observer, core, maxPreviewChars: config.maxPreviewChars }));

  // ---- tools/pre-execute: observe, never change the decision ----------------
  ctx.on('tools/pre-execute', async (exec: ToolExecutionLike, next: () => Promise<PreToolDecisionLike>) => {
    const tool = toolNameOf(exec);
    const callId = callIdOf(exec);
    record('tools/pre-execute', () => ({
      phase: 'enter',
      stage: 'default',
      tool,
      callId,
      agentId: agentIdOf(exec),
      ...(config.captureArguments
        ? {
          argumentsPreview: previewJson((exec as { arguments?: unknown } | undefined)?.arguments, config.maxPreviewChars),
          argumentKeys: (() => {
            try {
              const args = (exec as { arguments?: unknown } | undefined)?.arguments;
              return isRecord(args) ? Object.keys(args) : [];
            } catch {
              return [];
            }
          })(),
        }
        : {}),
    }));
    let decision: PreToolDecisionLike;
    try {
      decision = await next();
    } catch (error) {
      record('tools/pre-execute', () => ({
        phase: 'error',
        stage: 'default',
        tool,
        callId,
        error: errorText(error),
      }));
      throw error;
    }
    record('tools/pre-execute', () => ({
      phase: 'decision',
      stage: 'default',
      tool,
      callId,
      ...preDecisionFields(decision, config.maxPreviewChars),
    }));
    return decision;
  });

  // ---- tools/post-execute: observe content shape and spill, never change it -
  const makePostListener = (stage: 'default' | 'prepended') => async (
    exec: ToolExecutionLike,
    result: ToolExecutionResultLike,
    next: () => Promise<PostToolDecisionLike>,
  ): Promise<PostToolDecisionLike> => {
    const tool = toolNameOf(exec);
    const callId = callIdOf(exec);
    record('tools/post-execute', () => ({
      phase: 'enter',
      stage,
      tool,
      callId,
      agentId: agentIdOf(exec),
      isError: result?.isError === true,
      ...flattenContent('', inspectContent(result?.content, config.maxPreviewChars)),
    }));
    let decision: PostToolDecisionLike;
    try {
      decision = await next();
    } catch (error) {
      record('tools/post-execute', () => ({
        phase: 'error',
        stage,
        tool,
        callId,
        error: errorText(error),
      }));
      throw error;
    }
    record('tools/post-execute', () => ({
      phase: 'decision',
      stage,
      tool,
      callId,
      agentId: agentIdOf(exec),
      isError: result?.isError === true,
      ...postDecisionFields(decision, result, config.maxPreviewChars),
    }));
    return decision;
  };
  ctx.on('tools/post-execute', makePostListener('default'));
  if (config.observeOuter) {
    // spill-policy registers with { prepend: true } and calls next() before
    // bounding, so an outer observer can see the bounded decision it returns.
    ctx.on('tools/post-execute', makePostListener('prepended'), { prepend: true });
  }

  // ---- tools/ptc-dispatch-log: observe the durable log copy, return next() ---
  const makePtcListener = (stage: 'default' | 'prepended') => async (
    dispatch: PtcDispatchLike,
    next: () => Promise<ContentBlockLike[]>,
  ): Promise<ContentBlockLike[]> => {
    const tool = asString(dispatch?.name);
    const subCallId = asString(dispatch?.subCallId);
    const parentTool = toolNameOf(dispatch?.exec);
    const parentCallId = callIdOf(dispatch?.exec);
    const agentId = agentIdOf(dispatch?.agent) || agentIdOf(dispatch?.exec);
    record('tools/ptc-dispatch-log', () => ({
      phase: 'enter',
      stage,
      tool,
      subCallId,
      parentTool,
      parentCallId,
      agentId,
      isError: dispatch?.isError === true,
      ...flattenContent('', inspectContent(dispatch?.content, config.maxPreviewChars)),
    }));
    let returned: ContentBlockLike[];
    try {
      returned = await next();
    } catch (error) {
      record('tools/ptc-dispatch-log', () => ({
        phase: 'error',
        stage,
        tool,
        subCallId,
        error: errorText(error),
      }));
      throw error;
    }
    record('tools/ptc-dispatch-log', () => ({
      phase: 'decision',
      stage,
      tool,
      subCallId,
      parentTool,
      parentCallId,
      agentId,
      isError: dispatch?.isError === true,
      decisionChanged: !sameContentSafe(dispatch?.content, returned),
      ...flattenContent('decision', inspectContent(returned, config.maxPreviewChars)),
    }));
    return returned;
  };
  ctx.on('tools/ptc-dispatch-log', makePtcListener('default'));
  if (config.observeOuter) {
    ctx.on('tools/ptc-dispatch-log', makePtcListener('prepended'), { prepend: true });
  }

  // ---- tools/result: observe the authoritative final outcome ---------------
  if (config.observeResult) {
    ctx.on('tools/result', (exec: ToolExecutionLike, result: ToolExecutionResultLike) => {
      record('tools/result', () => ({
        phase: 'final',
        tool: toolNameOf(exec),
        callId: callIdOf(exec),
        agentId: agentIdOf(exec),
        isError: result?.isError === true,
        ...(result?.isError === true ? { error: truncateText(asString(result?.error?.message), config.maxPreviewChars) } : {}),
        ...flattenContent('', inspectContent(result?.content, config.maxPreviewChars)),
      }));
      return undefined;
    });
  }

  // ---- agent/created: record only; never throw, never inject ---------------
  ctx.on('agent/created', (payload: AgentCreatedPayloadLike) => {
    record('agent/created', () => ({
      agentId: safeRead(() => asString(payload?.agent?.id), ''),
      source: safeRead(() => asString(payload?.source), ''),
      sessionId: safeRead(() => asString(payload?.agent?.session?.header?.id), ''),
      injectOnCreate: false,
    }));
    return undefined;
  });
}

function sameContentSafe(left: unknown, right: unknown): boolean {
  try {
    return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
  } catch {
    return false;
  }
}

export { buildProbeTool, buildReportTool } from './tools.js';
