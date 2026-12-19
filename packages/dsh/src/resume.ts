/**
 * Resume-note injection on `agent/created` (dsh-recon §4, D8/D9).
 *
 * `agent/created` is serial and awaited before agent creation resolves, so the
 * listener must be fast and must never fail creation. It resolves the caller's
 * workspace, loads the session's own checkpoint (`{workspaceId, sessionId:
 * agent.id}`) behind a bounded timeout (default 1000 ms), builds a bounded
 * note (default 2000 chars) from checkpoint items, and calls `agent.inject` with
 * a frozen user-role notice message (`source.kind = 'tessera-dsh'`). A missing
 * checkpoint injects nothing. Dedupe is per agent id within one plugin
 * instance/process (each new process injects once for its own creation); the
 * note is never injected post-compaction (D9).
 *
 * Every failure (store degraded, timeout, load error, missing injector,
 * inject throw) is contained and recorded; the listener always resolves
 * `undefined`.
 */
import type { Checkpoint, JsonValue } from '@agenticos/tessera-core';
import { errorFields, errorMessage } from './errors.js';
import { buildResumeMessage, buildResumeNote } from './resume-note.js';
import type { AdapterRuntime } from './runtime.js';
import { estimateTokensFromBytes, safeString, utf8Bytes } from './text.js';
import type { AgentCreatedPayloadLike, AgentLike } from './types.js';
import { sessionIdOf } from './workspace.js';

const MAX_TRACKED_AGENTS = 10_000;

type LoadOutcome =
  | { readonly status: 'ok'; readonly checkpoint: Checkpoint | null }
  | { readonly status: 'timeout' }
  | { readonly status: 'error'; readonly error: unknown };

/** Race a checkpoint load against a timer; both the load and the timer are always settled/cleared. */
async function loadCheckpointWithTimeout(
  runtime: AdapterRuntime,
  workspaceId: string,
  sessionId: string,
  timeoutMs: number,
): Promise<LoadOutcome> {
  const load = runtime.tessera.loadCheckpoint({ workspaceId, sessionId }).then(
    (checkpoint): LoadOutcome => ({ status: 'ok', checkpoint }),
    (error: unknown): LoadOutcome => ({ status: 'error', error }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<LoadOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ status: 'timeout' }), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([load, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function rememberAgent(injected: Set<string>, agentId: string): void {
  if (injected.size >= MAX_TRACKED_AGENTS) {
    const oldest = injected.values().next().value;
    if (oldest !== undefined) injected.delete(oldest);
  }
  injected.add(agentId);
}

function agentOfPayload(payload: unknown): AgentLike | undefined {
  try {
    const agent = (payload as { agent?: unknown } | undefined)?.agent;
    return agent !== null && typeof agent === 'object' ? (agent as AgentLike) : undefined;
  } catch {
    return undefined;
  }
}

function readInjector(agent: AgentLike | undefined): ((message: unknown) => unknown) | undefined {
  try {
    if (agent !== undefined && typeof agent.inject === 'function') return agent.inject.bind(agent);
  } catch {
    // An unreadable injector is treated as absent.
  }
  return undefined;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  try {
    return (typeof value === 'object' || typeof value === 'function')
      && value !== null
      && typeof (value as { then?: unknown }).then === 'function';
  } catch {
    return false;
  }
}

async function handleCreated(
  runtime: AdapterRuntime,
  injectedAgents: Set<string>,
  payload: AgentCreatedPayloadLike,
): Promise<void> {
  const { config, diagnostics } = runtime;
  const source = safeString(payload?.source) || 'unknown';
  const agent = agentOfPayload(payload);
  const agentId = sessionIdOf(agent);

  const noteEntry = (outcome: string, fields: Record<string, unknown> = {}): void => {
    diagnostics.record('resume-note', { source, outcome, ...fields });
  };

  if (!config.resumeNoteEnabled) {
    diagnostics.inc('resumeSkipped');
    noteEntry('disabled');
    return;
  }
  if (agentId.length === 0) {
    diagnostics.inc('resumeSkipped');
    noteEntry('no-session');
    return;
  }
  if (injectedAgents.has(agentId)) {
    diagnostics.inc('resumeSkipped');
    diagnostics.inc('resumeDuplicate');
    noteEntry('duplicate');
    return;
  }
  const workspace = runtime.resolveWorkspace(agent?.session);
  if (workspace === null) {
    diagnostics.inc('resumeSkipped');
    noteEntry('no-workspace');
    return;
  }
  if (runtime.bridge.degraded !== null || runtime.bridge.closing) {
    diagnostics.inc('resumeSkipped');
    diagnostics.inc('resumeUnavailable');
    noteEntry('unavailable', { errorCode: runtime.bridge.degraded?.errorCode ?? 'UNAVAILABLE' });
    return;
  }
  const injectFn = readInjector(agent);
  if (injectFn === undefined) {
    diagnostics.inc('resumeFailures');
    noteEntry('inject-unavailable');
    return;
  }

  const startedAt = Date.now();
  const baseDetail = {
    kind: 'resume-note',
    source,
    mode: runtime.bridge.mode,
    workspaceSource: workspace.source,
  };
  const recordRetrieved = (
    outcome: 'ok' | 'fallback',
    detail: Record<string, unknown>,
    noteText?: string,
  ): void => {
    if (!config.ledgerRetrieval) return;
    const bytes = noteText === undefined ? 0 : utf8Bytes(noteText);
    runtime.recordLedgerBackground({
      workspaceId: workspace.workspaceId,
      sessionId: agentId,
      principalId: config.principalId,
      action: 'retrieved',
      outcome,
      ...(noteText === undefined ? {} : { displayedBytes: bytes, retrievalTokensEstimate: estimateTokensFromBytes(bytes) }),
      durationMs: Date.now() - startedAt,
      detail: { ...baseDetail, ...detail } as JsonValue,
    });
  };

  const loaded = await loadCheckpointWithTimeout(
    runtime,
    workspace.workspaceId,
    agentId,
    config.resumeNoteTimeoutMs,
  );

  if (loaded.status === 'timeout') {
    diagnostics.inc('resumeFailures');
    diagnostics.inc('resumeTimeouts');
    noteEntry('timeout', { timeoutMs: config.resumeNoteTimeoutMs });
    recordRetrieved('fallback', { injected: false, found: false, failure: 'timeout' });
    return;
  }
  if (loaded.status === 'error') {
    const fields = errorFields(loaded.error);
    diagnostics.inc('resumeFailures');
    noteEntry('load-failed', { errorCode: fields.errorCode ?? 'INTERNAL', errorName: fields.errorName });
    recordRetrieved('fallback', {
      injected: false,
      found: false,
      failure: 'load-failed',
      errorCode: fields.errorCode ?? 'INTERNAL',
      retryable: fields.retryable === true,
    });
    return;
  }
  const checkpoint = loaded.checkpoint;
  if (checkpoint === null) {
    // No checkpoint: no note, no ledger entry (nothing was retrieved).
    diagnostics.inc('resumeSkipped');
    diagnostics.inc('resumeNoCheckpoint');
    noteEntry('no-checkpoint');
    return;
  }

  const note = buildResumeNote(checkpoint, {
    maxChars: config.resumeNoteMaxChars,
    preamble: config.resumeNotePreamble,
  });
  const message = buildResumeMessage(note.text);
  const noteMeta = {
    checkpointId: checkpoint.id,
    revision: checkpoint.revision,
    noteChars: note.chars,
    truncated: note.truncated,
    omittedItems: note.omittedItems,
    itemCount: note.totalItems,
  };

  let returned: unknown;
  try {
    returned = injectFn(message);
  } catch (error) {
    const fields = errorFields(error);
    diagnostics.inc('resumeFailures');
    noteEntry('inject-failed', { ...noteMeta, errorCode: fields.errorCode ?? 'INTERNAL' });
    recordRetrieved('fallback', {
      injected: false,
      found: true,
      revision: checkpoint.revision,
      failure: 'inject-failed',
      errorCode: fields.errorCode ?? 'INTERNAL',
      errorName: fields.errorName,
    });
    return;
  }
  // Agent.inject is synchronous in DSH 0.3.0-rc.4; contain a returned thenable's rejection too.
  if (isThenable(returned)) {
    try {
      void Promise.resolve(returned).catch(() => undefined);
    } catch {
      // Thenable isolation is best-effort only.
    }
  }
  rememberAgent(injectedAgents, agentId);
  diagnostics.inc('resumeInjected');
  noteEntry('injected', { ...noteMeta, durationMs: Date.now() - startedAt });
  recordRetrieved(
    'ok',
    { injected: true, found: true, revision: checkpoint.revision, noteChars: note.chars, truncated: note.truncated, omittedItems: note.omittedItems },
    note.text,
  );
}

/** Create the `agent/created` listener. Always resolves `undefined`; never throws. */
export function createResumeHandler(
  runtime: AdapterRuntime,
): (payload: AgentCreatedPayloadLike) => Promise<undefined> {
  const { diagnostics } = runtime;
  const injectedAgents = new Set<string>();
  return async (payload: AgentCreatedPayloadLike): Promise<undefined> => {
    try {
      await handleCreated(runtime, injectedAgents, payload);
    } catch (error) {
      diagnostics.inc('resumeFailures');
      diagnostics.record('resume-note', {
        source: safeString((payload as { source?: unknown } | undefined)?.source) || 'unknown',
        outcome: 'error',
        message: errorMessage(error).slice(0, 160),
        ...errorFields(error),
      });
    }
    return undefined;
  };
}
