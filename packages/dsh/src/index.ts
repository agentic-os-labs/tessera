/**
 * Tessera Local — production DeepSeek Harness adapter (`@agenticos/tessera-dsh`).
 *
 * Host-only bundle entry for the DSH 0.3.0 line (verified against 0.3.0-rc.4).
 * Registers the real Tessera tools and hooks:
 *   - default tools: `ctx_search`, `ctx_get`, `ctx_resume`;
 *   - opt-in admin tools (`adminTools: true`): `ctx_stats`, `ctx_doctor`, `ctx_purge`;
 *   - `tools/post-execute` (default listener): automatic capture of large
 *     successful text results + bounded pointer replacement after verified
 *     storage; fail-open; never touches `value`;
 *   - `tools/result` (emit observer): bounded DSH spill baseline diagnostics;
 *   - `agent/created` (serial, awaited, never throws): checkpoint-derived
 *     bounded resume note through `Agent.inject`;
 *   - `session/event` (emit): provider-reported usage → ledger `usage` entries.
 *
 * The local default is the durable SQLite store under `<DSH_HOME>/data/tessera-dsh`;
 * remote mode (`remoteUrl` + `remoteToken`) uses the Tessera HTTP client with the
 * same tools and capture semantics. Config is validated raw in `apply` (no native
 * Schemastery `Config`; D7). A local store-open failure degrades the plugin
 * (tools return typed `UNAVAILABLE`, hooks no-op, `ctx_doctor` reports `ok:false`)
 * instead of failing activation; invalid config and `execToolEnabled: true`
 * fail activation clearly. No `ctx_execute` exists (P-04/D10).
 */
import {
  ConfigError,
  DEFAULT_CAPTURE_MIN_CHARS,
  DEFAULT_DATA_DIR_OWNER,
  DEFAULT_DIAGNOSTICS_MAX,
  DEFAULT_PRINCIPAL_ID,
  DEFAULT_REMOTE_TIMEOUT_MS,
  DEFAULT_REPLACE_PREVIEW_CHARS,
  DEFAULT_RESUME_NOTE_MAX_CHARS,
  DEFAULT_RESUME_NOTE_PREAMBLE,
  DEFAULT_RESUME_NOTE_TIMEOUT_MS,
  PACKAGE_NAME,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  resolveConfig,
  type ResolvedConfig,
} from './config.js';
import { hasSpillNotice, spillOmittedBytes } from './content.js';
import { POINTER_MARKER, createPostExecuteHandler } from './capture.js';
import { createCoreBridge, type CoreBridge } from './core-bridge.js';
import { Diagnostics } from './diagnostics.js';
import { errorFields, errorMessage } from './errors.js';
import { createResumeHandler } from './resume.js';
import { createRuntime } from './runtime.js';
import { measureToolSchemaCosts, SCHEMA_COST_METHOD } from './schema-cost.js';
import { boundText, safeString, totalBytes } from './text.js';
import { buildAdminTools, buildDefaultTools } from './tools.js';
import type {
  LoggerLike,
  PluginContextLike,
  SessionEventLike,
  SessionLike,
  ToolExecutionLike,
  ToolExecutionResultLike,
  WorkingDirectoryServiceLike,
} from './types.js';
import { createUsageHandler } from './usage.js';

/** Cordis plugin name / row identity (`cordis.patch.yml` row id is `tessera-dsh`). */
export const name = PLUGIN_NAME;
/** Hard dependency: the adapter cannot contribute without the tools service. */
export const inject = ['tools'];

export const EXECUTION_DECISION = 'disabled-by-default' as const;
/** Why no execution tool is registered and why the privileged opt-in is refused (P-04/D10). */
export const EXECUTION_REASON = 'no confined ctx_execute path is proven on DSH 0.3.0; no execution tool is registered and privileged execution is refused — a future ctx_execute must resolve the DSH session sandbox policy and run only through ctx.sandbox.confine (or the confined PTC runtime), without any unconfined bypass';

/** Default tool names, in registration order. */
export const DEFAULT_TOOL_NAMES = ['ctx_search', 'ctx_get', 'ctx_resume'] as const;
/** Opt-in admin tool names, in registration order. */
export const ADMIN_TOOL_NAMES = ['ctx_stats', 'ctx_doctor', 'ctx_purge'] as const;

function loggerOf(ctx: PluginContextLike): LoggerLike {
  try {
    const logger = ctx.logger;
    return logger !== null && logger !== undefined && typeof logger === 'object' ? logger : {};
  } catch {
    return {};
  }
}

function safeLog(logger: LoggerLike, level: 'info' | 'warn', message: string): void {
  try {
    const fn = logger[level];
    if (typeof fn === 'function') fn.call(logger, boundText(message, 600, false));
  } catch {
    // Logging must never affect activation or host behavior.
  }
}

function readWorkingDirectory(ctx: PluginContextLike): WorkingDirectoryServiceLike | null {
  try {
    const service = ctx.get?.('workingDirectory');
    return service !== null && service !== undefined && typeof service === 'object'
      ? (service as WorkingDirectoryServiceLike)
      : null;
  } catch {
    return null;
  }
}

/**
 * `tools/result` emit observer: records a bounded DSH spill baseline for
 * non-replaced results (spill notice seen, final chars/bytes, omitted bytes) in
 * diagnostics only. It never changes content/value and never throws.
 */
function createToolResultObserver(
  diagnostics: Diagnostics,
  minChars: number,
): (exec: ToolExecutionLike, result: ToolExecutionResultLike) => undefined {
  return (exec, result) => {
    try {
      const tool = safeString((exec as { name?: unknown } | undefined)?.name);
      const callId = safeString((exec as { callId?: unknown } | undefined)?.callId);
      const content = Array.isArray(result?.content) ? result.content : [];
      const texts: string[] = [];
      for (const block of content) {
        try {
          if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
            texts.push(block.text);
          }
        } catch {
          // A hostile block getter is ignored; observation is best-effort.
        }
      }
      const finalChars = texts.reduce((sum, text) => sum + text.length, 0);
      const finalBytes = totalBytes(texts);
      const spillNoticeSeen = texts.some((text) => hasSpillNotice(text));
      const pointerSeen = texts.some((text) => text.trimStart().startsWith(POINTER_MARKER));
      const omittedBytes = texts.map((text) => spillOmittedBytes(text)).find((value) => value !== undefined);
      const isError = result?.isError === true;
      diagnostics.inc('toolResultObserved');
      if (spillNoticeSeen || (!pointerSeen && !isError && finalChars >= minChars)) {
        if (spillNoticeSeen) diagnostics.inc('spillObserved');
        diagnostics.record('tool-result', {
          tool,
          callId,
          finalChars,
          finalBytes,
          spillNoticeSeen,
          pointerSeen,
          isError,
          ...(omittedBytes === undefined ? {} : { omittedBytes }),
        });
      }
    } catch (error) {
      diagnostics.inc('toolResultObserverErrors');
      diagnostics.record('tool-result-error', { ...errorFields(error) });
    }
    return undefined;
  };
}

/**
 * Cordis plugin entry.
 * @param ctx - plugin context exposing tools, events, effects, optional services and logger.
 * @param rawConfig - flat row config from `cordis.patch.yml` (optional; validated raw).
 */
export function apply(ctx: PluginContextLike, rawConfig?: unknown): void {
  const logger = loggerOf(ctx);

  // 1. Validate config. Invalid explicitly-set values fail activation with a message naming the key.
  const config: ResolvedConfig = resolveConfig(rawConfig);

  // 2. P-04/D10: refuse the privileged execution opt-in before anything is opened or registered.
  if (config.execToolEnabled) {
    throw new Error(`tessera-dsh: execToolEnabled is refused — ${EXECUTION_REASON}`);
  }

  // 3. Warnings: unknown keys and half-configured remote mode never fail activation.
  if (config.unknownKeys.length > 0) {
    safeLog(logger, 'warn', `tessera-dsh: ignoring unknown config key(s): ${config.unknownKeys.join(', ')}`);
  }
  if (config.remoteWarning.length > 0) {
    safeLog(logger, 'warn', `tessera-dsh: ${config.remoteWarning}`);
  }

  // 4. Diagnostics ring + bridge. Remote construction errors fail activation; a local
  //    store-open failure degrades the plugin (bridge.degraded) instead of failing it.
  const diagnostics = new Diagnostics(config.diagnosticsMax);
  let bridge: CoreBridge;
  try {
    bridge = createCoreBridge(
      config.remote === null
        ? { local: { dataDir: config.dataDir } }
        : { remote: { url: config.remote.url, token: config.remote.token, timeoutMs: config.remoteTimeoutMs } },
    );
  } catch (error) {
    diagnostics.inc('activationFailed');
    diagnostics.record('plugin/apply-failed', { errorName: errorFields(error).errorName, message: boundText(errorMessage(error), 200) });
    throw error instanceof Error ? error : new Error(`tessera-dsh: activation failed: ${errorMessage(error)}`);
  }
  if (bridge.degraded !== null) {
    safeLog(
      logger,
      'warn',
      `tessera-dsh: local store is unavailable (${bridge.degraded.errorCode}: ${bridge.degraded.message}); tools will return UNAVAILABLE and capture/resume will no-op`,
    );
    diagnostics.inc('degradedActivations');
  }

  // 5. Close effect FIRST so on unload tools/listeners dispose before the store closes
  //    (Cordis disposers run in reverse registration order). `close()` is idempotent,
  //    bounded and never rejects; a close failure is logged and recorded.
  ctx.effect(
    () => async () => {
      const startedAt = Date.now();
      await bridge.close();
      if (bridge.closeError !== null) {
        safeLog(logger, 'warn', `tessera-dsh: close failed: ${bridge.closeError}`);
        diagnostics.record('plugin/close', { mode: bridge.mode, closeError: boundText(bridge.closeError, 200), durationMs: Date.now() - startedAt });
      } else {
        diagnostics.record('plugin/close', { mode: bridge.mode, durationMs: Date.now() - startedAt });
      }
    },
    'tessera-dsh.close',
  );

  // 6. Runtime: explicit session → cwd → workspace mapping + guarded core facade.
  const runtime = createRuntime(config, bridge, diagnostics, () => readWorkingDirectory(ctx));

  // 7. Build + register tools. No `ctx_execute`; admin tools are omitted unless opted in.
  const toolNames: string[] = [
    ...DEFAULT_TOOL_NAMES,
    ...(config.adminTools ? ADMIN_TOOL_NAMES : []),
  ];
  const tools = [
    ...buildDefaultTools({ runtime, toolNames }),
    ...(config.adminTools ? buildAdminTools({ runtime, toolNames }) : []),
  ];
  const schemaCosts = measureToolSchemaCosts(tools);

  diagnostics.record('plugin/apply', {
    plugin: PACKAGE_NAME,
    pluginVersion: PLUGIN_VERSION,
    name: PLUGIN_NAME,
    node: process.version,
    mode: bridge.mode,
    dataDir: bridge.dataDir,
    dataDirSource: config.dataDirSource,
    remoteUrl: bridge.remoteUrl,
    remoteWarning: config.remoteWarning,
    remoteTimeoutMs: config.remoteTimeoutMs,
    workspaceMapping: config.workspaceId === null ? 'cwd' : 'override',
    principalId: config.principalId,
    captureEnabled: config.captureEnabled,
    replaceLargeResults: config.replaceLargeResults,
    captureMinChars: config.captureMinChars,
    replacePreviewChars: config.replacePreviewChars,
    excludeTools: config.excludeTools,
    capturePtcNested: config.capturePtcNested,
    replacePtcNested: config.replacePtcNested,
    resumeNoteEnabled: config.resumeNoteEnabled,
    resumeNoteMaxChars: config.resumeNoteMaxChars,
    resumeNoteTimeoutMs: config.resumeNoteTimeoutMs,
    adminTools: config.adminTools,
    execToolEnabled: false,
    executionTool: 'disabled',
    executionDecision: EXECUTION_DECISION,
    ledgerUsage: config.ledgerUsage,
    ledgerRetrieval: config.ledgerRetrieval,
    diagnosticsMax: config.diagnosticsMax,
    unknownKeys: config.unknownKeys,
    toolNames,
    toolSchemaCosts: schemaCosts.tools,
    toolSchemaTotalChars: schemaCosts.totalChars,
    toolSchemaTotalBytes: schemaCosts.totalBytes,
    toolSchemaEstimatedTokens: schemaCosts.totalEstimatedTokens,
    toolSchemaEstimateMethod: SCHEMA_COST_METHOD,
    coreApiVersion: bridge.apiVersion,
    coreModelVersion: bridge.modelVersion,
    ...(bridge.backend === null ? {} : { backend: bridge.backend }),
    ...(bridge.degraded === null
      ? {}
      : {
        degraded: bridge.degraded.reason,
        degradedErrorCode: bridge.degraded.errorCode,
        degradedMessage: boundText(bridge.degraded.message, 200),
      }),
  });

  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool), `tessera-dsh.tool.${tool.name}`);
  }

  // 8. Hooks. Only the default post-execute listener is registered (pre-spill result);
  //    no prepended observers and no PTC dispatch-log listener — PTC nested results pass
  //    through untouched by default and PTC values are never modified.
  ctx.effect(() => ctx.on('tools/post-execute', createPostExecuteHandler(runtime)), 'tessera-dsh.post-execute');
  ctx.effect(
    () => ctx.on('tools/result', createToolResultObserver(diagnostics, config.captureMinChars)),
    'tessera-dsh.tools-result',
  );
  ctx.effect(() => ctx.on('agent/created', createResumeHandler(runtime)), 'tessera-dsh.agent-created');
  ctx.effect(() => ctx.on('session/event', createUsageHandler(runtime)), 'tessera-dsh.session-event');

  // 9. Apply log line (bounded, no secrets).
  safeLog(
    logger,
    'info',
    `tessera-dsh applied: mode=${bridge.mode}${bridge.mode === 'local' ? ` dataDir=${bridge.dataDir}` : ` url=${bridge.remoteUrl}`} tools=${toolNames.join(',')} capture=${config.captureEnabled} replace=${config.replaceLargeResults} resumeNote=${config.resumeNoteEnabled} adminTools=${config.adminTools} schemaBytes=${schemaCosts.totalBytes} schemaTokens~${schemaCosts.totalEstimatedTokens}${bridge.degraded === null ? '' : ' DEGRADED'}`,
  );
}

export type { AdapterConfig } from './config.js';
export {
  ConfigError,
  DEFAULT_CAPTURE_MIN_CHARS,
  DEFAULT_DATA_DIR_OWNER,
  DEFAULT_DIAGNOSTICS_MAX,
  DEFAULT_PRINCIPAL_ID,
  DEFAULT_REMOTE_TIMEOUT_MS,
  DEFAULT_REPLACE_PREVIEW_CHARS,
  DEFAULT_RESUME_NOTE_MAX_CHARS,
  DEFAULT_RESUME_NOTE_PREAMBLE,
  DEFAULT_RESUME_NOTE_TIMEOUT_MS,
  PACKAGE_NAME,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  resolveConfig,
};
export type { ResolvedConfig } from './config.js';
export { createCoreBridge } from './core-bridge.js';
export type { CoreBridge } from './core-bridge.js';
export { createPostExecuteHandler, buildPointer, POINTER_MARKER, POINTER_OVERHEAD_MAX_CHARS, isHardExcludedTool } from './capture.js';
export { buildResumeNote, buildResumeMessage, RESUME_NOTE_SOURCE_KIND } from './resume-note.js';
export { createResumeHandler } from './resume.js';
export { createUsageHandler, extractEventUsage, sanitizeUsage, lastStreamUsage } from './usage.js';
export { resolveWorkspace, resolveSessionScope, workspaceIdFromKey, normalizeWorkspacePath, sessionIdOf } from './workspace.js';
export { buildDefaultTools, buildAdminTools } from './tools.js';
export type { SessionEventLike, SessionLike };
