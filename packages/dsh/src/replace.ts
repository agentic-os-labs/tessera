/**
 * Real `tools/post-execute` content replacement.
 *
 * Design (see docs/probe/dsh-probe-findings.md, P-03):
 * - DSH's spill policy is composed outside this probe's listeners. It calls
 *   `next()` and then bounds `decision.content ?? result.content` after
 *   `next()` returns. The probe performs replacement in its **default**
 *   (non-prepended) `tools/post-execute` listener, which receives the raw
 *   pre-spill result, ingests the complete text through the selected core
 *   (local or remote), and returns `{ kind: 'accept', content: pointer }`.
 * - That decision is returned through the waterfall: the probe's prepended
 *   observer (when enabled) sees the replaced decision, and any enclosing
 *   spill listener receives the already-small pointer and leaves it unchanged
 *   (a pointer under budget is not re-bounded). If spill were instead between
 *   the prepended observer and the default listener, the pointer would still
 *   pass through unchanged. Either composition order cooperates.
 * - Only the `content` projection is ever replaced. `value` is never replaced:
 *   the post-execute accept contract makes `content` and `value` mutually
 *   exclusive, and replacing `value` would re-render and break canonical
 *   program values (especially for PTC nested calls, whose program receives
 *   `value` and whose durable log copy takes `content`).
 * - Any failure (non-text, error, small, tool not allowed, ingest/verify
 *   failure, duplicate call) returns the original decision object unchanged.
 */
import { coreErrorFields, type CoreBridge } from './core-bridge.js';
import { errorText } from './content.js';
import type { ContentBlockLike, PostToolDecisionLike, ToolExecutionLike, ToolExecutionResultLike } from './types.js';

/** Prefix of a pointer block; also used to recognize an already-replaced result. */
export const POINTER_MARKER = '[Tessera artifact]';
/** Fixed overhead allowance above the preview; the whole pointer is bounded by `previewChars + this`. */
export const POINTER_OVERHEAD_MAX_CHARS = 1024;
const MAX_TRACKED_CALLS = 10_000;
const MAX_TOOL_FIELD_CHARS = 80;
const MAX_CALL_ID_FIELD_CHARS = 160;
const MAX_ID_FIELD_CHARS = 96;
const MAX_URL_FIELD_CHARS = 200;
const MAX_MODE_FIELD_CHARS = 16;

export interface ResultReplacementConfig {
  readonly enabled: boolean;
  readonly minChars: number;
  readonly previewChars: number;
  /** Tool names eligible; null means every tool. */
  readonly toolNames: readonly string[] | null;
}

export interface ReplacementDeps {
  readonly core: CoreBridge;
  readonly record: (kind: string, build: () => Record<string, unknown>) => void;
}

/** Strictly bound text to at most `max` UTF-16 code units (ellipsis included). */
function boundText(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function safeString(value: unknown): string {
  try {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  } catch {
    // fall through
  }
  return '';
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

function agentIdOf(exec: unknown): string {
  try {
    return safeString((exec as { agent?: { id?: unknown } } | undefined)?.agent?.id);
  } catch {
    return '';
  }
}

function isNestedPtc(exec: unknown): boolean {
  try {
    return (exec as { parent?: unknown } | undefined)?.parent !== undefined;
  } catch {
    return false;
  }
}

function blockTypeSummary(content: unknown): string[] {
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

interface PointerMeta {
  readonly tool: string;
  readonly callId: string;
  readonly artifactId: string;
  readonly workspaceId: string;
  readonly mode: string;
  readonly remoteUrl: string;
  readonly originalChars: number;
  readonly originalBytes: number;
  readonly blockCount: number;
  readonly preview: string;
  readonly previewChars: number;
}

/** Bound one identifier-like pointer field strictly to `max` code units. */
function boundField(value: string, max: number): string {
  return boundText(value.replace(/\s+/g, ' ').trim(), max);
}

/**
 * Build the bounded model-facing pointer/preview returned after ingest succeeds.
 * Every interpolated field is bounded and the whole block is capped at
 * `previewChars + POINTER_OVERHEAD_MAX_CHARS`, so an oversized tool name,
 * call id, or remote URL can never inflate the model-facing result.
 */
export function buildPointerContent(meta: PointerMeta): ContentBlockLike[] {
  const tool = boundField(meta.tool || 'tool', MAX_TOOL_FIELD_CHARS);
  const callId = boundField(meta.callId, MAX_CALL_ID_FIELD_CHARS);
  const artifactId = boundField(meta.artifactId, MAX_ID_FIELD_CHARS);
  const workspaceId = boundField(meta.workspaceId, MAX_ID_FIELD_CHARS);
  const mode = boundField(meta.mode, MAX_MODE_FIELD_CHARS);
  const remoteUrl = boundField(meta.remoteUrl, MAX_URL_FIELD_CHARS);
  const preview = boundText(meta.preview, meta.previewChars);
  const maxChars = meta.previewChars + POINTER_OVERHEAD_MAX_CHARS;
  const lines = [
    `${POINTER_MARKER} The complete result of tool "${tool}"${callId.length > 0 ? ` (call ${callId})` : ''} was ingested into Tessera.`,
    `artifact: ${artifactId} workspace=${workspaceId} mode=${mode}${remoteUrl.length > 0 ? ` url=${remoteUrl}` : ''}`,
    `stored: ${meta.originalChars} chars across ${meta.blockCount} text block(s), ${meta.originalBytes} UTF-8 bytes; searchable=true; recovery verified=true`,
    `preview (first ${meta.previewChars} chars):`,
    preview,
    `Retrieve the complete result with Tessera (artifact ${artifactId}, workspace ${workspaceId}): search for it or call get on the artifact.`,
  ];
  return [{ type: 'text', text: boundText(lines.join('\n'), maxChars) }];
}

/**
 * Create the post-execute replacement function. The returned function takes
 * the fallback decision produced by `next()`, optionally replaces its content
 * with a bounded pointer, and always resolves; a failure never throws into the
 * host pipeline and returns the original decision object.
 */
export function createResultReplacer(
  deps: ReplacementDeps,
  config: ResultReplacementConfig,
): (exec: ToolExecutionLike, result: ToolExecutionResultLike, decision: PostToolDecisionLike) => Promise<PostToolDecisionLike> {
  const replacedCalls = new Set<string>();
  const remember = (key: string): void => {
    if (replacedCalls.size >= MAX_TRACKED_CALLS) {
      const oldest = replacedCalls.values().next().value;
      if (oldest !== undefined) replacedCalls.delete(oldest);
    }
    replacedCalls.add(key);
  };

  return async (exec, result, decision) => {
    if (!config.enabled) return decision;
    const tool = toolNameOf(exec);
    const callId = callIdOf(exec);
    const agentId = agentIdOf(exec);
    const isPtc = isNestedPtc(exec);
    const base: Record<string, unknown> = { stage: 'default', tool, callId, agentId, isPtc };
    const skip = (reason: string, extra: Record<string, unknown> = {}): PostToolDecisionLike => {
      deps.record('tools/replace', () => ({ ...base, replaced: false, reason, ...extra }));
      return decision;
    };
    const startedAt = Date.now();
    try {
      if (decision.kind !== 'accept') return skip('non-accept-decision', { decisionKind: decision.kind });
      if (Object.hasOwn(decision, 'value')) return skip('decision-replaces-value');
      if (Object.hasOwn(decision, 'content')) return skip('decision-already-replaced');
      if (result?.isError === true) return skip('error-result');
      if (config.toolNames !== null && !config.toolNames.includes(tool)) return skip('tool-not-allowed');
      const texts = textOnlyBlocks(result?.content);
      if (texts === null) {
        const blockTypes = blockTypeSummary(result?.content);
        if (blockTypes.length === 0) return skip('empty-content');
        return skip('non-text-content', { blockTypes, blockCount: blockTypes.length });
      }
      const totalChars = texts.reduce((total, text) => total + text.length, 0);
      if (totalChars === 0) return skip('empty-content');
      if (totalChars < config.minChars) return skip('below-threshold', { originalChars: totalChars, minChars: config.minChars });
      const combined = texts.join('\n');
      if (combined.startsWith(POINTER_MARKER)) return skip('already-pointer');
      // Only a non-empty callId can identify a call across invocations; an
      // empty callId must not collapse two distinct calls into one dedupe key.
      const key = callId.length > 0 ? `${agentId}\u0000${callId}\u0000${tool}` : '';
      if (key.length > 0 && replacedCalls.has(key)) return skip('duplicate-call');

      // Counts describe the stored blocks exactly: chars and UTF-8 bytes are
      // both sums over blocks (no separator bytes invented by the preview join).
      const originalBytes = texts.reduce((total, text) => total + Buffer.byteLength(text, 'utf8'), 0);
      const baseMeta = {
        tool,
        callId,
        originalChars: totalChars,
        originalBytes,
        originalBlocks: texts.length,
        isPtc,
        minChars: config.minChars,
        previewChars: config.previewChars,
      };

      let capture;
      try {
        capture = await deps.core.captureText({
          blocks: texts,
          sessionId: agentId.length > 0 ? agentId : 'session_dsh_probe',
          callId,
          toolName: tool,
        });
      } catch (error) {
        return skip('ingest-failed', {
          ...baseMeta,
          error: errorText(error),
          ...coreErrorFields(error),
          durationMs: Date.now() - startedAt,
        });
      }
      if (!capture.searchable) {
        return skip('not-searchable', {
          ...baseMeta,
          artifactId: capture.artifactId,
          mode: capture.mode,
          durationMs: Date.now() - startedAt,
        });
      }
      if (!capture.recovered) {
        return skip('verification-failed', {
          ...baseMeta,
          artifactId: capture.artifactId,
          recovered: false,
          recoveredChars: capture.recoveredChars,
          recoveredBlocks: capture.recoveredBlocks,
          recoveryError: capture.recoveryError,
          recoveryErrorName: capture.recoveryErrorName,
          recoveryErrorCode: capture.recoveryErrorCode,
          recoveryRetryable: capture.recoveryRetryable,
          mode: capture.mode,
          durationMs: Date.now() - startedAt,
        });
      }

      const preview = boundText(combined, config.previewChars);
      const content = buildPointerContent({
        tool,
        callId,
        artifactId: capture.artifactId,
        workspaceId: capture.workspaceId,
        mode: capture.mode,
        remoteUrl: capture.remoteUrl,
        originalChars: totalChars,
        originalBytes,
        blockCount: texts.length,
        preview,
        previewChars: Math.min(preview.length, config.previewChars),
      });
      if (key.length > 0) remember(key);
      deps.record('tools/replace', () => ({
        ...base,
        replaced: true,
        reason: 'ingested',
        artifactId: capture.artifactId,
        created: capture.created,
        deduplicated: capture.deduplicated,
        searchable: capture.searchable,
        recovered: capture.recovered,
        recoveredChars: capture.recoveredChars,
        recoveredBlocks: capture.recoveredBlocks,
        mode: capture.mode,
        remoteUrl: capture.remoteUrl,
        workspaceId: capture.workspaceId,
        ...baseMeta,
        pointerChars: content[0]?.text?.length ?? 0,
        durationMs: Date.now() - startedAt,
      }));
      // Only the content projection changes; `value` is never included.
      return { ...decision, kind: 'accept', content };
    } catch (error) {
      return skip('internal-error', { error: errorText(error), ...coreErrorFields(error), durationMs: Date.now() - startedAt });
    }
  };
}
