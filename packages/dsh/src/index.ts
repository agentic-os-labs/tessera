/**
 * Tessera DSH probe plugin.
 *
 * Host-only bundle entry for the DeepSeek Harness 0.3.0 line (verified against
 * 0.3.0-rc.4). It registers two native tools (tessera_probe,
 * tessera_probe_report) and exception-safe listeners for:
 *   - tools/pre-execute      (record request + decision; always passes next() through)
 *   - tools/post-execute     (record content shape + DSH spill notice; when
 *                             replaceLargeResults is on, ingest the complete
 *                             successful text result and return a bounded
 *                             pointer/preview after ingest succeeds; fail open)
 *   - tools/ptc-dispatch-log (record durable PTC log copy shape; returns next() content unchanged)
 *   - tools/result           (record the authoritative final result)
 *   - agent/created          (record source and ids; optionally inject a bounded
 *                             resume note through Agent.inject; never throws)
 *
 * Defaults are observe-only: replacement and resume-note injection are
 * config-gated and default off. Every observation write is best-effort; failure
 * to record can never fail a tool call or agent creation. No execution tool is
 * registered (disabled-by-default decision; see EXECUTION_REASON).
 */
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { errorText, inspectContent, previewJson, truncateText, type ContentStats } from './content.js';
import { coreErrorFields, createCoreBridge } from './core-bridge.js';
import { ProbeObserver } from './observe.js';
import { createResultReplacer } from './replace.js';
import { boundResumeNoteText, buildResumeUserMessage, RESUME_NOTE_SOURCE_KIND } from './resume-note.js';
import { measureToolSchemaCosts, SCHEMA_COST_METHOD } from './schema-cost.js';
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

/**
 * P-04 decision: no execution tool is registered by this probe.
 * DSH's `ctx.sandbox.confine` wraps exact argv under a per-call policy resolved
 * through `ctx.sandboxPolicy`, and `ctx.sandbox` fails closed; wiring that path
 * for a probe-owned `ctx_execute` (and proving it under the Windows ACL runner)
 * is not achievable without a live run, and running commands unconfined would
 * bypass the session sandbox. The probe therefore stays disabled by default and
 * refuses an explicit privileged opt-in until a confined runner path is proven.
 */
export const EXECUTION_DECISION = 'disabled-by-default' as const;
export const EXECUTION_REASON = 'no confined execution path is proven for a probe tool; no execution tool is registered and privileged execution is refused — a future ctx_execute must resolve the DSH session sandbox policy and run through ctx.sandbox.confine (or the confined PTC runtime) without any unconfined bypass';

/** Owner name used under the DSH home state category (`state/tessera-dsh-probe`). */
export const STATE_OWNER = 'tessera-dsh-probe';
/** Mirror of DSH's `dshPath({ category: 'state' }, '<owner>')` default root logic. */
export type ObservationDirSource = 'config' | 'env' | 'dsh-state';

const MAX_TRACKED_AGENTS = 10_000;

export interface ProbeConfig {
  /** Directory for the JSONL observation file. Defaults to $TESSERA_PROBE_DIR, then <DSH_HOME>/state/tessera-dsh-probe, then ~/.dsh/state/tessera-dsh-probe. */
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
  /**
   * Per-request timeout for remote calls in milliseconds (250-60000). Default
   * 5000 so a hanging service cannot hold the host tool result for 30-60 s.
   * Worst-case stall is two requests (tool: ingest + search; replacement:
   * ingest + read-back get), i.e. about 2x this value.
   */
  remoteTimeoutMs?: number | null;
  /**
   * Inject a bounded resume note through Agent.inject on agent/created. Default
   * false. Deduplication is per agent id **within one plugin instance/process**:
   * a resume in a new process injects once for its own agent creation;
   * cross-process duplicates are not prevented.
   */
  injectResumeNote?: boolean | null;
  /** Resume note text; bounded to 4000 chars. Defaults to a built-in note when blank. */
  resumeNoteText?: string | null;
  /** Replace oversized successful text results with a bounded pointer after ingesting them. Default false. */
  replaceLargeResults?: boolean | null;
  /** Minimum total text characters for replacement. Default 4000 (500-1000000). */
  replaceMinChars?: number | null;
  /** Preview length in the returned pointer. Default 480 (80-4000). The whole pointer is capped at previewChars + 1024. */
  replacePreviewChars?: number | null;
  /**
   * Tool names eligible for replacement. Omitted/null means every tool; an
   * explicit list restricts replacement to those names, and an explicit empty
   * list (or a list of only blank names) means none.
   */
  replaceToolNames?: string[] | null;
  /** P-04: request a privileged execution tool. Default false; true is refused (no unconfined execution). */
  execToolEnabled?: boolean | null;
}

export interface ResolvedProbeConfig {
  observationDir: string;
  observationDirSource: ObservationDirSource;
  fileName: string;
  captureArguments: boolean;
  observeOuter: boolean;
  observeResult: boolean;
  maxPreviewChars: number;
  maxRecords: number;
  injectResumeNote: boolean;
  resumeNoteText: string;
  replaceLargeResults: boolean;
  replaceMinChars: number;
  replacePreviewChars: number;
  replaceToolNames: string[] | null;
  execToolEnabled: boolean;
  /** Per-request timeout wired into the remote client. */
  remoteTimeoutMs: number;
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

function expandHomePath(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2));
  return path;
}

/**
 * Mirror the documented `@deepseek-ai/dsh-home-paths` resolution: `$DSH_HOME`
 * (empty/whitespace treated as unset, `~` expanded), else `~/.dsh`. The bundle
 * adds no `@deepseek-ai/*` runtime dependency, so the same rule is applied here.
 */
function resolveDshHomePath(env: Record<string, string | undefined>): string {
  const raw = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  return resolve(expandHomePath(raw.length > 0 ? raw : join(homedir(), '.dsh')));
}

/** DSH state category path for plugin-owned state (`dshPath({ category: 'state' }, STATE_OWNER)`). */
function defaultObservationDir(env: Record<string, string | undefined>): string {
  return join(resolveDshHomePath(env), 'state', STATE_OWNER);
}

function parseToolNames(value: unknown): string[] | null {
  // Omitted/null means every tool. An explicit array — including an empty one
  // or one containing only blank names — is an eligibility list, so [] means none.
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) return null;
  const names = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return [...new Set(names)].slice(0, 64);
}

/** Resolve effective config from the row config and environment. */
export function resolveProbeConfig(
  raw: unknown,
  env: Record<string, string | undefined> = process.env,
): ResolvedProbeConfig {
  const input = isRecord(raw) ? raw : {};
  const configuredDir = typeof input.observationDir === 'string' ? input.observationDir.trim() : '';
  const envDir = typeof env.TESSERA_PROBE_DIR === 'string' ? env.TESSERA_PROBE_DIR.trim() : '';
  let observationDir: string;
  let observationDirSource: ObservationDirSource;
  if (configuredDir.length > 0) {
    observationDir = resolve(configuredDir);
    observationDirSource = 'config';
  } else if (envDir.length > 0) {
    observationDir = resolve(envDir);
    observationDirSource = 'env';
  } else {
    observationDir = defaultObservationDir(env);
    observationDirSource = 'dsh-state';
  }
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
    observationDirSource,
    fileName,
    captureArguments: input.captureArguments !== false,
    observeOuter: input.observeOuter !== false,
    observeResult: input.observeResult !== false,
    maxPreviewChars: clampInt(input.maxPreviewChars, 40, 2000, 160),
    maxRecords: clampInt(input.maxRecords, 100, 100_000, 5000),
    injectResumeNote: input.injectResumeNote === true,
    resumeNoteText: boundResumeNoteText(input.resumeNoteText),
    replaceLargeResults: input.replaceLargeResults === true,
    replaceMinChars: clampInt(input.replaceMinChars, 500, 1_000_000, 4000),
    replacePreviewChars: clampInt(input.replacePreviewChars, 80, 4000, 480),
    replaceToolNames: parseToolNames(input.replaceToolNames),
    execToolEnabled: input.execToolEnabled === true,
    remoteTimeoutMs: clampInt(input.remoteTimeoutMs, 250, 60_000, 5000),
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

type AgentInjectionOutcome = {
  injected: boolean;
  injectAttempted: boolean;
  injectFailure: string;
  injectDuplicate: boolean;
};

/**
 * Attempt a bounded resume-note injection for one created agent. Never throws:
 * every failure is reported in the returned outcome and the caller records it.
 */
function injectResumeNoteFor(
  payload: unknown,
  config: ResolvedProbeConfig,
  injectedAgents: Set<string>,
): AgentInjectionOutcome {
  if (!config.injectResumeNote) {
    return { injected: false, injectAttempted: false, injectFailure: 'disabled', injectDuplicate: false };
  }
  const agentId = safeRead(() => asString((payload as { agent?: AgentLike } | undefined)?.agent?.id), '');
  if (agentId.length === 0) {
    return { injected: false, injectAttempted: false, injectFailure: 'missing-agent-id', injectDuplicate: false };
  }
  if (injectedAgents.has(agentId)) {
    return { injected: false, injectAttempted: false, injectFailure: 'already-injected', injectDuplicate: true };
  }
  let injectFn: ((message: unknown) => unknown) | undefined;
  try {
    const agent = (payload as { agent?: AgentLike } | undefined)?.agent;
    if (agent !== null && agent !== undefined && typeof agent === 'object' && typeof agent.inject === 'function') {
      injectFn = agent.inject.bind(agent);
    }
  } catch {
    injectFn = undefined;
  }
  if (injectFn === undefined) {
    return { injected: false, injectAttempted: false, injectFailure: 'agent-inject-unavailable', injectDuplicate: false };
  }
  try {
    const message = buildResumeUserMessage(config.resumeNoteText);
    let returned: unknown;
    let attempted = false;
    try {
      attempted = true;
      returned = injectFn(message);
    } catch (error) {
      return { injected: false, injectAttempted: attempted, injectFailure: `inject-error: ${errorText(error)}`, injectDuplicate: false };
    }
    // Agent.inject is synchronous in DSH 0.3.0-rc.4; if a host wrapper returns a
    // promise, contain its rejection so agent creation is never disturbed.
    try {
      if (returned !== null && (typeof returned === 'object' || typeof returned === 'function')) {
        const then = (returned as { then?: unknown }).then;
        if (typeof then === 'function') {
          Promise.resolve(returned as PromiseLike<unknown>).catch(() => undefined);
        }
      }
    } catch {
      // Thenable inspection is best-effort isolation only.
    }
    injectedAgents.add(agentId);
    if (injectedAgents.size > MAX_TRACKED_AGENTS) {
      const oldest = injectedAgents.values().next().value;
      if (oldest !== undefined) injectedAgents.delete(oldest);
    }
    return { injected: true, injectAttempted: true, injectFailure: '', injectDuplicate: false };
  } catch (error) {
    return { injected: false, injectAttempted: false, injectFailure: `inject-error: ${errorText(error)}`, injectDuplicate: false };
  }
}

/**
 * Cordis plugin entry.
 * @param ctx - plugin context exposing tools and event registration.
 * @param rawConfig - row config from cordis.patch.yml (optional).
 */
export function apply(ctx: ProbeContext, rawConfig?: unknown): void {
  const config = resolveProbeConfig(rawConfig);
  if (config.execToolEnabled) {
    // P-04: fail closed on the privileged opt-in instead of registering an
    // execution tool that would run outside the resolved DSH sandbox.
    throw new Error(`tessera-dsh-probe: execToolEnabled is refused — ${EXECUTION_REASON}`);
  }
  const observer = new ProbeObserver({
    observationDir: config.observationDir,
    fileName: config.fileName,
    maxRecords: config.maxRecords,
  });
  // A supplied remote URL+token switches tessera_probe to the HTTP service
  // through @agenticos/tessera-client; omitting both keeps the local core.
  // The probe's short remoteTimeoutMs is wired into every remote request
  // (client RemoteCoreOptions.timeoutMs) so a hanging service cannot stall the
  // host tool result for the client's 30 s default.
  const core = createCoreBridge(
    config.remote === null ? {} : { remote: { ...config.remote, timeoutMs: config.remoteTimeoutMs } },
  );

  /** Append an observation; construction and writing failures are swallowed. */
  const record = (kind: string, build: () => Record<string, unknown>): void => {
    try {
      observer.append(kind, build());
    } catch {
      // The probe must not affect host behavior.
    }
  };

  const probeTool = buildProbeTool({ observer, core, maxPreviewChars: config.maxPreviewChars });
  // Build the report schema first, then measure both registered tools: the
  // report tool's own schema includes the added report fields.
  let schemaCosts = measureToolSchemaCosts([probeTool]);
  const reportTool = buildReportTool({
    observer,
    core,
    maxPreviewChars: config.maxPreviewChars,
    get schemaCosts() {
      return schemaCosts;
    },
    execution: { tool: 'disabled', reason: EXECUTION_REASON },
  });
  schemaCosts = measureToolSchemaCosts([probeTool, reportTool]);

  record('plugin/apply', () => ({
    plugin: '@agenticos/tessera-dsh',
    pluginVersion: PROBE_VERSION,
    node: process.version,
    observationDir: config.observationDir,
    observationDirSource: config.observationDirSource,
    observationFile: observer.observationFile,
    captureArguments: config.captureArguments,
    observeOuter: config.observeOuter,
    observeResult: config.observeResult,
    maxPreviewChars: config.maxPreviewChars,
    maxRecords: config.maxRecords,
    injectOnCreate: config.injectResumeNote,
    injectResumeNote: config.injectResumeNote,
    resumeNoteChars: config.resumeNoteText.length,
    replaceLargeResults: config.replaceLargeResults,
    replaceMinChars: config.replaceMinChars,
    replacePreviewChars: config.replacePreviewChars,
    replaceToolNames: config.replaceToolNames,
    execToolEnabled: false,
    executionTool: 'disabled',
    executionDecision: EXECUTION_DECISION,
    executionReason: EXECUTION_REASON,
    toolSchemaCosts: schemaCosts.tools,
    toolSchemaTotalChars: schemaCosts.totalChars,
    toolSchemaTotalBytes: schemaCosts.totalBytes,
    toolSchemaEstimatedTokens: schemaCosts.totalEstimatedTokens,
    toolSchemaEstimateMethod: SCHEMA_COST_METHOD,
    coreMode: core.mode,
    remoteUrl: core.remoteUrl,
    remoteWarning: config.remoteWarning,
    remoteTimeoutMs: config.remoteTimeoutMs,
    coreApiVersion: core.apiVersion,
    coreModelVersion: core.modelVersion,
  }));

  // Tool registration is a real contribution: let a duplicate-name or schema
  // failure fail plugin activation visibly instead of hiding a broken probe.
  ctx.tools.register(probeTool);
  ctx.tools.register(reportTool);

  const replaceDecision = createResultReplacer(
    { core, record },
    {
      enabled: config.replaceLargeResults,
      minChars: config.replaceMinChars,
      previewChars: config.replacePreviewChars,
      toolNames: config.replaceToolNames,
    },
  );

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

  // ---- tools/post-execute: observe content shape and spill; optionally replace
  // With replacement enabled the default (inner) listener returns the bounded
  // pointer; the prepended observer sees that decision and any enclosing spill
  // policy receives the small pointer and leaves it unchanged.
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
    let finalDecision = decision;
    if (stage === 'default') {
      try {
        finalDecision = await replaceDecision(exec, result, decision);
      } catch (error) {
        // The replacer is internally total; this guards only an unexpected
        // failure. Never hide it: record an internal-error attempt and fail open.
        let isPtc = false;
        try {
          isPtc = (exec as { parent?: unknown } | undefined)?.parent !== undefined;
        } catch {
          isPtc = false;
        }
        record('tools/replace', () => ({
          stage: 'default',
          tool,
          callId,
          agentId: agentIdOf(exec),
          isPtc,
          replaced: false,
          reason: 'internal-error',
          error: errorText(error),
          ...coreErrorFields(error),
        }));
        finalDecision = decision;
      }
    }
    record('tools/post-execute', () => ({
      phase: 'decision',
      stage,
      tool,
      callId,
      agentId: agentIdOf(exec),
      isError: result?.isError === true,
      ...postDecisionFields(finalDecision, result, config.maxPreviewChars),
    }));
    return finalDecision;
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

  // ---- agent/created: record source/ids; optionally inject; never throw -----
  const injectedAgents = new Set<string>();
  ctx.on('agent/created', (payload: AgentCreatedPayloadLike) => {
    try {
      const agentId = safeRead(() => asString(payload?.agent?.id), '');
      const source = safeRead(() => asString(payload?.source), '');
      const sessionId = safeRead(() => asString(payload?.agent?.session?.header?.id), '');
      const outcome = injectResumeNoteFor(payload, config, injectedAgents);
      record('agent/created', () => ({
        agentId,
        source,
        sessionId,
        injectOnCreate: config.injectResumeNote,
        injectAttempted: outcome.injectAttempted,
        injected: outcome.injected,
        injectFailure: outcome.injectFailure,
        injectDuplicate: outcome.injectDuplicate,
        injectNoteChars: config.resumeNoteText.length,
        injectNoteSource: RESUME_NOTE_SOURCE_KIND,
      }));
    } catch {
      // agent/created is serial and awaited: a listener failure would fail agent
      // creation. The probe never lets an observation or injection failure escape.
    }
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
