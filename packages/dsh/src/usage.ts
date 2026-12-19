/**
 * Provider-reported usage → ledger `usage` entries (`session/event` emit).
 *
 * DSH's `session/event` is a post-commit, fire-and-forget feed; listeners are
 * synchronous and must never block or throw. The handler therefore only reads
 * the event, resolves the session's workspace from its directory, dedupes by
 * session+seq, and schedules one background ledger write per event.
 *
 * Sources (dsh-recon §5.2, verified against installed rc.4):
 * - `assistant/message`: `data.usage`, else the last raw `usage` stream chunk;
 * - `assistant/attempt`: the last raw `usage` stream chunk (billed failed attempts);
 * - `compaction/summary`: `data.usage` (summarization call, separate from conversation).
 *
 * Only token counts are stored (`inputTokens/outputTokens/cacheReadTokens/
 * cacheWriteTokens`, plus `reasoningTokens/totalTokens` when reported); these are
 * the fields core `stats` aggregates. Zero-token samples are not recorded.
 * `turn/end` and `compaction/end` are diagnostics counters only — no invented
 * ledger actions. This module never backfills history on resume.
 */
import type { JsonValue } from '@agenticos/tessera-core';
import type { AdapterRuntime } from './runtime.js';
import { isRecord, safeString } from './text.js';
import type { SessionEventLike, SessionLike } from './types.js';

export type UsageSourceKind = 'assistant-message' | 'assistant-attempt' | 'compaction-summary';

export const USAGE_EVENT_TYPES = new Set(['assistant/message', 'assistant/attempt', 'compaction/summary']);

export interface UsageSample {
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export interface UsageInfo {
  readonly source: UsageSourceKind;
  readonly usage: UsageSample;
  readonly turn?: number;
  readonly step?: number;
  readonly provider?: string;
  readonly model?: string;
  readonly compactionId?: string;
  readonly shadowedTokenCount?: number;
  readonly llmStreamCall?: boolean;
}

const MAX_TRACKED_EVENTS = 10_000;

function finiteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Validate one provider-reported `TokenUsage`; null when it is not a usable sample. */
export function sanitizeUsage(raw: unknown): UsageSample | null {
  if (!isRecord(raw)) return null;
  const inputTokens = raw.inputTokens;
  const outputTokens = raw.outputTokens;
  if (!finiteNonNegative(inputTokens) || !finiteNonNegative(outputTokens)) return null;
  const sample: UsageSample = { inputTokens, outputTokens };
  for (const key of ['totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
    const value = raw[key];
    if (finiteNonNegative(value)) sample[key] = value;
  }
  return sample;
}

/** The last raw `usage` stream chunk's usage, mirroring `lastAssistantStreamChunk(stream, 'usage')`. */
export function lastStreamUsage(stream: unknown): UsageSample | null {
  if (!Array.isArray(stream)) return null;
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index];
    if (!isRecord(record)) continue;
    if (record.type === 'chunk' && isRecord(record.chunk) && record.chunk.type === 'usage') {
      return sanitizeUsage(record.chunk.usage);
    }
  }
  return null;
}

/** Extract provider usage from one session event; null for events without usage. */
export function extractEventUsage(event: SessionEventLike): UsageInfo | null {
  if (!isRecord(event) || typeof event.type !== 'string') return null;
  const data = isRecord(event.data) ? event.data : {};
  if (event.type === 'assistant/message') {
    const usage = sanitizeUsage(data.usage) ?? lastStreamUsage(data.stream);
    if (usage === null) return null;
    const message = isRecord(data.message) ? data.message : {};
    const source = isRecord(message.source) ? message.source : {};
    const turn = typeof data.turn === 'number' ? data.turn : undefined;
    const step = typeof data.step === 'number' ? data.step : undefined;
    const provider = typeof source.provider === 'string' && source.provider.length > 0 ? source.provider : undefined;
    const model = typeof source.model === 'string' && source.model.length > 0 ? source.model : undefined;
    return {
      source: 'assistant-message',
      usage,
      ...(turn === undefined ? {} : { turn }),
      ...(step === undefined ? {} : { step }),
      ...(provider === undefined ? {} : { provider }),
      ...(model === undefined ? {} : { model }),
    };
  }
  if (event.type === 'assistant/attempt') {
    const usage = lastStreamUsage(data.stream);
    if (usage === null) return null;
    const turn = typeof data.turn === 'number' ? data.turn : undefined;
    const step = typeof data.step === 'number' ? data.step : undefined;
    return {
      source: 'assistant-attempt',
      usage,
      ...(turn === undefined ? {} : { turn }),
      ...(step === undefined ? {} : { step }),
    };
  }
  if (event.type === 'compaction/summary') {
    const usage = sanitizeUsage(data.usage);
    if (usage === null) return null;
    const compactionId = typeof data.compactionId === 'string' && data.compactionId.length > 0 ? data.compactionId : undefined;
    const provider = typeof data.provider === 'string' && data.provider.length > 0 ? data.provider : undefined;
    const model = typeof data.model === 'string' && data.model.length > 0 ? data.model : undefined;
    const shadowedTokenCount = finiteNonNegative(data.shadowedTokenCount) ? data.shadowedTokenCount : undefined;
    return {
      source: 'compaction-summary',
      usage,
      ...(compactionId === undefined ? {} : { compactionId }),
      ...(provider === undefined ? {} : { provider }),
      ...(model === undefined ? {} : { model }),
      ...(shadowedTokenCount === undefined ? {} : { shadowedTokenCount }),
      ...(data.llmStreamCall === true ? { llmStreamCall: true } : {}),
    };
  }
  return null;
}

function reportedTotal(sample: UsageSample): number {
  const parts = [sample.inputTokens, sample.outputTokens, sample.cacheReadTokens ?? 0, sample.cacheWriteTokens ?? 0, sample.reasoningTokens ?? 0];
  const sum = parts.reduce((total, value) => total + value, 0);
  return Math.max(sum, sample.totalTokens ?? 0);
}

function eventKey(sessionId: string, event: SessionEventLike, info: UsageInfo): string {
  if (typeof event.seq === 'number' && Number.isFinite(event.seq)) return `${sessionId}#seq:${event.seq}`;
  const time = typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : '';
  return `${sessionId}#ev:${event.type}:${time}:${info.turn ?? ''}:${info.step ?? ''}:${info.source}`;
}

function remember(set: Set<string>, key: string): void {
  if (set.size >= MAX_TRACKED_EVENTS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

function sessionIdOfSession(session: SessionLike | undefined | null): string {
  try {
    const id = safeString(session?.id).trim();
    if (id.length > 0) return id;
  } catch {
    // fall through
  }
  try {
    return safeString(session?.header?.id).trim();
  } catch {
    return '';
  }
}

/** Create the `session/event` emit listener. Synchronous; never throws; never blocks. */
export function createUsageHandler(runtime: AdapterRuntime): (session: SessionLike, event: SessionEventLike) => undefined {
  const { config, diagnostics } = runtime;
  const seen = new Set<string>();
  return (session: SessionLike, event: SessionEventLike): undefined => {
    try {
      if (!isRecord(event) || typeof event.type !== 'string') return undefined;
      if (event.type === 'turn/end') {
        diagnostics.inc('turnEnded');
        return undefined;
      }
      if (event.type === 'compaction/end') {
        diagnostics.inc('compactionEnded');
        return undefined;
      }
      if (!USAGE_EVENT_TYPES.has(event.type)) return undefined;
      const info = extractEventUsage(event);
      if (info === null) {
        diagnostics.inc('usageMissing');
        return undefined;
      }
      if (!config.ledgerUsage) {
        diagnostics.inc('usageSkipped');
        return undefined;
      }
      const sessionId = sessionIdOfSession(session);
      if (sessionId.length === 0) {
        diagnostics.inc('usageSkipped');
        diagnostics.record('usage', { outcome: 'skipped', reason: 'no-session', source: info.source });
        return undefined;
      }
      if (runtime.bridge.degraded !== null || runtime.bridge.closing) {
        diagnostics.inc('usageSkipped');
        diagnostics.record('usage', { outcome: 'skipped', reason: 'unavailable', source: info.source, sessionId });
        return undefined;
      }
      if (reportedTotal(info.usage) === 0) {
        diagnostics.inc('usageSkipped');
        diagnostics.inc('usageZero');
        return undefined;
      }
      const workspace = runtime.resolveWorkspace(session);
      if (workspace === null) {
        diagnostics.inc('usageSkipped');
        diagnostics.record('usage', { outcome: 'skipped', reason: 'no-workspace', source: info.source, sessionId });
        return undefined;
      }
      const key = eventKey(sessionId, event, info);
      if (seen.has(key)) {
        diagnostics.inc('usageDuplicate');
        return undefined;
      }
      remember(seen, key);
      const detail: Record<string, unknown> = {
        source: info.source,
        eventType: event.type,
        mode: runtime.bridge.mode,
        inputTokens: info.usage.inputTokens,
        outputTokens: info.usage.outputTokens,
        ...(info.usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: info.usage.cacheReadTokens }),
        ...(info.usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: info.usage.cacheWriteTokens }),
        ...(info.usage.reasoningTokens === undefined ? {} : { reasoningTokens: info.usage.reasoningTokens }),
        ...(info.usage.totalTokens === undefined ? {} : { totalTokens: info.usage.totalTokens }),
        ...(info.turn === undefined ? {} : { turn: info.turn }),
        ...(info.step === undefined ? {} : { step: info.step }),
        ...(info.provider === undefined ? {} : { provider: info.provider }),
        ...(info.model === undefined ? {} : { model: info.model }),
        ...(info.compactionId === undefined ? {} : { compactionId: info.compactionId }),
        ...(info.shadowedTokenCount === undefined ? {} : { shadowedTokenCount: info.shadowedTokenCount }),
        ...(info.llmStreamCall === true ? { llmStreamCall: true } : {}),
        ...(typeof event.seq === 'number' && Number.isFinite(event.seq) ? { sessionSeq: event.seq } : {}),
      };
      diagnostics.inc('usageRecorded');
      diagnostics.inc(`usage:${info.source}`);
      diagnostics.record('usage', {
        outcome: 'recorded',
        source: info.source,
        ...(info.turn === undefined ? {} : { turn: info.turn }),
        ...(info.step === undefined ? {} : { step: info.step }),
        inputTokens: info.usage.inputTokens,
        outputTokens: info.usage.outputTokens,
      });
      // Fire-and-forget: the emit feed is not awaited and must never block a session event.
      runtime.recordLedgerBackground({
        workspaceId: workspace.workspaceId,
        sessionId,
        principalId: config.principalId,
        action: 'usage',
        outcome: 'ok',
        detail: detail as JsonValue,
      });
    } catch (error) {
      diagnostics.inc('usageErrors');
      diagnostics.record('usage', { outcome: 'error', errorName: error instanceof Error ? error.name : 'Error' });
    }
    return undefined;
  };
}
