/**
 * Automatic capture + spill-aware bounded pointer replacement
 * (`tools/post-execute`, default listener; dsh-recon §3, D1–D3, D12).
 *
 * Runs after `decision = await next()`, so it sees the raw pre-spill result
 * (DSH's spill policy is composed outside the plugin and bounds after `next()`
 * returns). Eligibility:
 * - accept decision with no `content`/`value` of its own; non-error; text-only;
 *   total chars >= `captureMinChars`; not already a pointer; no DSH spill
 *   notice (which would mean a composed spill ran before us and the content is
 *   already incomplete); tool not hard-excluded (`ctx_*`, `run_code`) and not
 *   in `excludeTools`; nested PTC calls pass through unless opted in.
 * Capture: ingest the complete text through the selected Tessera, read it back
 * with `get`, and require exact block match + searchable. Replacement happens
 * only after verification and only when `replaceLargeResults` (and, for nested
 * PTC, `replacePtcNested`). Only `content` is ever replaced — `value` is never
 * read, changed or emitted. Any failure returns the original decision unchanged.
 */
import type { LedgerEntryInput } from '@agenticos/tessera-core';
import { hasSpillNotice } from './content.js';
import { errorMessage, errorFields } from './errors.js';
import type { AdapterRuntime } from './runtime.js';
import { boundInline, boundText, estimateTokensFromBytes, isRecord, safeString, totalBytes, utf8Bytes } from './text.js';
import { sessionIdOf } from './workspace.js';
import type {
  AgentLike,
  ContentBlockLike,
  PostToolDecisionLike,
  ToolExecutionLike,
  ToolExecutionResultLike,
} from './types.js';

/** Prefix of a pointer block; also used to recognize an already-replaced result. */
export const POINTER_MARKER = '[Tessera artifact]';
/** Fixed overhead allowance above the preview; the whole pointer is capped at `previewChars + this`. */
export const POINTER_OVERHEAD_MAX_CHARS = 1024;
export const POINTER_FIELD_BOUNDS = {
  tool: 80,
  callId: 160,
  artifactId: 96,
  workspaceId: 96,
} as const;

const MAX_TRACKED_CALLS = 10_000;
const VERIFY_BLOCK_CHUNK = 1_000;

/** Whether a tool is always excluded from capture/replacement regardless of config (D2). */
export function isHardExcludedTool(tool: string): boolean {
  return tool === 'run_code' || tool.startsWith('ctx_');
}

function isNestedPtc(exec: ToolExecutionLike): boolean {
  try {
    return exec.parent !== undefined;
  } catch {
    return false;
  }
}

function toolNameOf(exec: unknown): string {
  try {
    return safeString((exec as { name?: unknown } | undefined)?.name);
  } catch {
    return '';
  }
}

function callIdOf(exec: unknown): string {
  try {
    return safeString((exec as { callId?: unknown } | undefined)?.callId);
  } catch {
    return '';
  }
}

function agentOf(exec: unknown): AgentLike | undefined {
  try {
    const agent = (exec as { agent?: unknown } | undefined)?.agent;
    return agent !== null && typeof agent === 'object' ? (agent as AgentLike) : undefined;
  } catch {
    return undefined;
  }
}

function blockTypesOf(content: unknown): string[] {
  try {
    if (!Array.isArray(content)) return [];
    return content.map((block) => safeString((block as { type?: unknown } | null)?.type) || 'unknown');
  } catch {
    return [];
  }
}

/** All text blocks in order, or null when the content is empty or not text-only. */
function textOnlyBlocks(content: unknown): string[] | null {
  try {
    if (!Array.isArray(content) || content.length === 0) return null;
    const texts: string[] = [];
    for (const block of content) {
      if (typeof block !== 'object' || block === null) return null;
      const record = block as { type?: unknown; text?: unknown };
      if (record.type !== 'text' || typeof record.text !== 'string') return null;
      texts.push(record.text);
    }
    return texts;
  } catch {
    return null;
  }
}

export interface PointerMeta {
  readonly tool: string;
  readonly callId: string;
  readonly artifactId: string;
  readonly workspaceId: string;
  readonly originalChars: number;
  readonly originalBytes: number;
  readonly blockCount: number;
  /** Joined pre-spill text; sliced to the preview budget (UTF-16 code units, a hint). */
  readonly preview: string;
  /** Configured preview bound (80–4000). */
  readonly previewChars: number;
}

export interface PointerResult {
  readonly content: ContentBlockLike[];
  readonly text: string;
  readonly chars: number;
  readonly bytes: number;
  /** Number of preview code units actually included. */
  readonly previewChars: number;
  readonly previewTruncated: boolean;
}

/**
 * Build the strictly bounded model-facing pointer. Every interpolated field is
 * bounded and the whole block is capped at `previewChars + POINTER_OVERHEAD_MAX_CHARS`;
 * the recovery instruction is always kept by shrinking the preview to the space
 * left over rather than truncating the tail of the pointer.
 */
export function buildPointer(meta: PointerMeta): PointerResult {
  const previewBudget = Math.max(0, Math.trunc(meta.previewChars));
  const tool = boundInline(meta.tool || 'tool', POINTER_FIELD_BOUNDS.tool);
  const callId = boundInline(meta.callId, POINTER_FIELD_BOUNDS.callId);
  const artifactId = boundInline(meta.artifactId, POINTER_FIELD_BOUNDS.artifactId);
  const workspaceId = boundInline(meta.workspaceId, POINTER_FIELD_BOUNDS.workspaceId);
  const maxChars = previewBudget + POINTER_OVERHEAD_MAX_CHARS;
  const head = [
    `${POINTER_MARKER} The complete result of tool "${tool}"${callId.length > 0 ? ` (call ${callId})` : ''} was stored by Tessera.`,
    `artifact: ${artifactId}`,
    `workspace: ${workspaceId}`,
    `size: ${meta.originalChars} chars, ${meta.originalBytes} UTF-8 bytes, ${meta.blockCount} text block(s); searchable=true; read-back verified=true`,
    `preview (up to ${previewBudget} chars):`,
  ].join('\n');
  const tail = `\nRecover the full result with ctx_get({ artifactId: "${artifactId}" }) or find related captures with ctx_search({ query: "..." }).`;
  const available = maxChars - head.length - tail.length - 1;
  let preview: string;
  let text: string;
  if (available > 0) {
    preview = boundText(meta.preview, Math.min(previewBudget, available));
    text = `${head}\n${preview}${tail}`;
  } else {
    preview = '';
    text = `${head}${tail}`;
  }
  // Hard invariant: the model-facing pointer never exceeds previewChars + 1024.
  text = boundText(text, maxChars);
  return {
    content: [{ type: 'text', text }],
    text,
    chars: text.length,
    bytes: utf8Bytes(text),
    previewChars: preview.length,
    previewTruncated: preview.length < meta.preview.length,
  };
}

interface CaptureScope {
  readonly workspaceId: string;
  readonly workspaceSource: string;
  readonly sessionId: string;
  readonly principalId: string;
}

interface VerificationOutcome {
  readonly ok: boolean;
  readonly reason?: string;
}

/**
 * Read the stored artifact back and require an exact block-for-block match
 * with the ingested text blocks. Reads in ranges of 1000 blocks so the core's
 * per-get range limit can never turn a valid large multi-block capture into a
 * false verification failure.
 */
async function verifyReadBack(
  runtime: AdapterRuntime,
  workspaceId: string,
  artifactId: string,
  texts: readonly string[],
): Promise<VerificationOutcome> {
  const stored: string[] = [];
  let totalBlocks = -1;
  for (let from = 0; from < texts.length; from += VERIFY_BLOCK_CHUNK) {
    const to = Math.min(texts.length, from + VERIFY_BLOCK_CHUNK);
    const fetched = await runtime.tessera.get({ workspaceId, artifactId }, { fromBlock: from, toBlockExclusive: to });
    if (totalBlocks === -1) totalBlocks = fetched.totalBlocks;
    for (const block of fetched.blocks) {
      if (block.kind !== 'text' || typeof block.text !== 'string') {
        return { ok: false, reason: 'stored block is not a text block' };
      }
      stored.push(block.text);
    }
  }
  if (totalBlocks !== texts.length) {
    return { ok: false, reason: `stored artifact has ${totalBlocks} block(s); expected ${texts.length}` };
  }
  if (stored.length !== texts.length) {
    return { ok: false, reason: `read-back returned ${stored.length} block(s); expected ${texts.length}` };
  }
  for (let index = 0; index < texts.length; index += 1) {
    if (stored[index] !== texts[index]) return { ok: false, reason: `read-back block ${index} does not match the ingested text` };
  }
  return { ok: true };
}

interface DedupeState {
  readonly processed: Set<string>;
  readonly inFlight: Set<string>;
}

function dedupeKey(scope: CaptureScope, callId: string, tool: string): string {
  if (callId.length === 0 || scope.sessionId.length === 0 || tool.length === 0) return '';
  return `${scope.sessionId}\u0000${callId}\u0000${tool}`;
}

function rememberBounded(set: Set<string>, key: string): void {
  if (set.size >= MAX_TRACKED_CALLS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

/** Create the `tools/post-execute` handler for this plugin instance. */
export function createPostExecuteHandler(
  runtime: AdapterRuntime,
): (exec: ToolExecutionLike, result: ToolExecutionResultLike, next: () => Promise<PostToolDecisionLike>) => Promise<PostToolDecisionLike> {
  const { config, diagnostics } = runtime;
  const dedupe: DedupeState = { processed: new Set(), inFlight: new Set() };

  return async (exec, result, next) => {
    let decision: PostToolDecisionLike;
    try {
      decision = await next();
    } catch (error) {
      // `next()` rejection is host behavior: preserve it, but keep a bounded diagnostic.
      diagnostics.inc('postExecuteErrors');
      diagnostics.record('post-execute-error', { tool: toolNameOf(exec), callId: callIdOf(exec), ...errorFields(error) });
      throw error;
    }

    const tool = toolNameOf(exec);
    const callId = callIdOf(exec);
    const agent = agentOf(exec);
    const nested = isNestedPtc(exec);
    const baseFields = { tool, callId, nested };

    const skip = (reason: string, extra: Record<string, unknown> = {}): PostToolDecisionLike => {
      diagnostics.inc('captureSkipped');
      diagnostics.inc(`captureSkipped:${reason}`);
      if (reason === 'no-session' || reason === 'no-workspace' || reason === 'spill-notice-detected' || reason === 'duplicate-call' || reason === 'unavailable') {
        diagnostics.record('capture', { ...baseFields, outcome: 'skipped', reason, ...extra });
      }
      return decision;
    };

    let scopeForFallback: CaptureScope | null = null;

    const fallback = (
      reason: string,
      extra: {
        originalBytes?: number;
        originalChars?: number;
        artifactId?: string;
        errorCode?: string;
        retryable?: boolean;
        errorName?: string;
        verificationError?: string;
        durationMs?: number;
      } = {},
    ): PostToolDecisionLike => {
      const scope = scopeForFallback;
      diagnostics.inc('captureFallbacks');
      diagnostics.record('capture', {
        ...baseFields,
        outcome: 'fallback',
        reason,
        ...(extra.errorCode === undefined ? {} : { errorCode: extra.errorCode }),
        ...(extra.originalChars === undefined ? {} : { originalChars: extra.originalChars }),
        ...(extra.artifactId === undefined ? {} : { artifactId: extra.artifactId }),
        ...(extra.durationMs === undefined ? {} : { durationMs: extra.durationMs }),
      });
      if (scope !== null && config.ledgerRetrieval) {
        const entry: LedgerEntryInput = {
          workspaceId: scope.workspaceId,
          sessionId: scope.sessionId,
          principalId: scope.principalId,
          action: 'fallback',
          outcome: 'fallback',
          tool: tool.length > 0 ? tool : 'tool',
          ...(extra.originalBytes === undefined ? {} : { originalBytes: extra.originalBytes }),
          ...(extra.durationMs === undefined ? {} : { durationMs: extra.durationMs }),
          detail: {
            reason,
            mode: runtime.bridge.mode,
            isPtc: nested,
            workspaceSource: scope.workspaceSource,
            ...(extra.errorCode === undefined ? {} : { errorCode: extra.errorCode }),
            ...(extra.retryable === undefined ? {} : { retryable: extra.retryable }),
            ...(extra.errorName === undefined ? {} : { errorName: extra.errorName }),
            ...(extra.artifactId === undefined ? {} : { artifactId: extra.artifactId }),
            ...(extra.originalChars === undefined ? {} : { originalChars: extra.originalChars }),
            ...(extra.verificationError === undefined ? {} : { verificationError: extra.verificationError }),
          },
        };
        runtime.recordLedgerBackground(entry);
      }
      return decision;
    };

    try {
      // 1. Eligibility before any capture work.
      if (!isRecord(decision) || decision.kind !== 'accept') {
        return skip('non-accept-decision', { decisionKind: safeString((decision as { kind?: unknown } | undefined)?.kind) });
      }
      if (Object.hasOwn(decision, 'content')) return skip('decision-already-replaced');
      if (Object.hasOwn(decision, 'value')) return skip('decision-replaces-value');
      if (result?.isError === true) return skip('error-result');
      if (tool.length === 0) return skip('missing-tool-name');
      if (tool === 'run_code') return skip('run-code');
      if (isHardExcludedTool(tool)) return skip('own-tool');
      if (config.excludeTools.includes(tool)) return skip('excluded-tool');
      if (nested && !config.capturePtcNested) return skip('ptc-nested');
      if (!config.captureEnabled) return skip('capture-disabled');

      const texts = textOnlyBlocks(result?.content);
      if (texts === null) {
        const blockTypes = blockTypesOf(result?.content);
        if (blockTypes.length === 0) return skip('empty-content');
        return skip('non-text-content', { blockTypes, blockCount: blockTypes.length });
      }
      const totalChars = texts.reduce((sum, text) => sum + text.length, 0);
      if (totalChars === 0) return skip('empty-content');
      if (totalChars < config.captureMinChars) {
        return skip('below-threshold', { originalChars: totalChars, minChars: config.captureMinChars });
      }
      const combined = texts.join('\n');
      if (combined.trimStart().startsWith(POINTER_MARKER)) return skip('already-pointer');
      if (texts.some((text) => hasSpillNotice(text))) return skip('spill-notice-detected');

      // 2. Explicit scope (session + workspace); unknown ids skip safely, never guess.
      const sessionId = sessionIdOf(agent);
      if (sessionId.length === 0) return skip('no-session');
      const workspace = runtime.resolveWorkspace(agent?.session);
      if (workspace === null) return skip('no-workspace');
      const scope: CaptureScope = {
        workspaceId: workspace.workspaceId,
        workspaceSource: workspace.source,
        sessionId,
        principalId: config.principalId,
      };
      scopeForFallback = scope;

      // 3. Per-call guard (only a non-empty callId can identify a call).
      const key = dedupeKey(scopeForFallback, callId, tool);
      if (key.length > 0 && (dedupe.processed.has(key) || dedupe.inFlight.has(key))) return skip('duplicate-call');
      if (key.length > 0) dedupe.inFlight.add(key);

      const startedAt = Date.now();
      const originalBytes = totalBytes(texts);
      const baseExtra = { originalBytes, originalChars: totalChars };
      try {
        // A degraded/closing bridge no-ops entirely (no ledger: nothing to write to).
        if (runtime.bridge.degraded !== null || runtime.bridge.closing) return skip('unavailable');

        let ingest;
        try {
          ingest = await runtime.tessera.ingest({
            workspaceId: scope.workspaceId,
            sessionId: scope.sessionId,
            principalId: scope.principalId,
            source: { kind: 'tool', name: tool, ...(callId.length > 0 ? { callId } : {}) },
            content: texts.map((text) => ({ kind: 'text' as const, text })),
          });
        } catch (error) {
          const fields = errorFields(error);
          const reason = fields.reason === 'timeout' ? 'timeout' : 'ingest-failed';
          return fallback(reason, {
            ...baseExtra,
            errorCode: fields.errorCode ?? 'INTERNAL',
            retryable: fields.retryable === true,
            errorName: fields.errorName,
            durationMs: Date.now() - startedAt,
          });
        }

        const artifactId = ingest.artifact.id;
        if (ingest.searchable !== true) {
          return fallback('not-searchable', { ...baseExtra, artifactId, durationMs: Date.now() - startedAt });
        }

        let verification: VerificationOutcome;
        try {
          verification = await verifyReadBack(runtime, scope.workspaceId, artifactId, texts);
        } catch (error) {
          const fields = errorFields(error);
          verification = { ok: false, reason: `${fields.errorCode ?? 'INTERNAL'}: ${errorMessage(error)}` };
        }
        if (!verification.ok) {
          diagnostics.inc('verificationFailed');
          return fallback('verification-failed', {
            ...baseExtra,
            artifactId,
            verificationError: verification.reason ?? 'read-back verification failed',
            durationMs: Date.now() - startedAt,
          });
        }

        // Verified recoverable: remember the call; capture-only modes return the original decision.
        if (key.length > 0) rememberBounded(dedupe.processed, key);
        const replaceAllowed = config.replaceLargeResults && (!nested || config.replacePtcNested);
        if (!replaceAllowed) {
          diagnostics.inc('capturesOnly');
          diagnostics.record('capture', {
            ...baseFields,
            outcome: 'captured-only',
            artifactId,
            originalChars: totalChars,
            originalBytes,
            blockCount: texts.length,
            created: ingest.created,
            deduplicated: ingest.deduplicated,
            mode: runtime.bridge.mode,
            workspaceSource: scope.workspaceSource,
            durationMs: Date.now() - startedAt,
          });
          return decision;
        }

        const pointer = buildPointer({
          tool,
          callId,
          artifactId,
          workspaceId: scope.workspaceId,
          originalChars: totalChars,
          originalBytes,
          blockCount: texts.length,
          preview: combined,
          previewChars: config.replacePreviewChars,
        });
        const durationMs = Date.now() - startedAt;
        const avoidedTokensEstimate = Math.max(0, estimateTokensFromBytes(originalBytes - pointer.bytes));
        diagnostics.inc('capturesReplaced');
        diagnostics.record('capture', {
          ...baseFields,
          outcome: 'replaced',
          artifactId,
          originalChars: totalChars,
          pointerChars: pointer.chars,
          previewChars: pointer.previewChars,
          created: ingest.created,
          deduplicated: ingest.deduplicated,
          mode: runtime.bridge.mode,
          workspaceSource: scope.workspaceSource,
          durationMs,
        });
        if (config.ledgerRetrieval) {
          runtime.recordLedgerBackground({
            workspaceId: scope.workspaceId,
            sessionId: scope.sessionId,
            principalId: scope.principalId,
            action: 'replaced',
            outcome: 'ok',
            tool,
            artifactId,
            originalBytes,
            displayedBytes: pointer.bytes,
            avoidedTokensEstimate,
            retrievalTokensEstimate: 0,
            durationMs,
            detail: {
              isPtc: nested,
              originalChars: totalChars,
              pointerChars: pointer.chars,
              blockCount: texts.length,
              previewChars: pointer.previewChars,
              mode: runtime.bridge.mode,
              recovered: true,
              readBackVerified: true,
              dshSpillBaseline: null,
              captureMode: 'replace',
              created: ingest.created,
              deduplicated: ingest.deduplicated,
              workspaceSource: scope.workspaceSource,
            },
          });
        }
        // Only the content projection changes; `value` is never included or touched.
        return { ...decision, kind: 'accept', content: pointer.content };
      } finally {
        if (key.length > 0) dedupe.inFlight.delete(key);
      }
    } catch (error) {
      // Internal unexpected failure: fail open, never throw into the host pipeline.
      diagnostics.inc('captureInternalErrors');
      diagnostics.inc('captureFallbacks');
      diagnostics.record('capture', { ...baseFields, outcome: 'fallback', reason: 'internal', ...errorFields(error) });
      if (scopeForFallback !== null && config.ledgerRetrieval) {
        runtime.recordLedgerBackground({
          workspaceId: scopeForFallback.workspaceId,
          sessionId: scopeForFallback.sessionId,
          principalId: scopeForFallback.principalId,
          action: 'fallback',
          outcome: 'fallback',
          tool: tool.length > 0 ? tool : 'tool',
          detail: {
            reason: 'internal',
            errorCode: errorFields(error).errorCode ?? 'INTERNAL',
            mode: runtime.bridge.mode,
            isPtc: nested,
            workspaceSource: scopeForFallback.workspaceSource,
          },
        });
      }
      return decision;
    }
  };
}
