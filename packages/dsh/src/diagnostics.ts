/**
 * Bounded in-memory diagnostics for `ctx_doctor` and fallback evidence.
 *
 * It intentionally holds no model content, no query text and no credentials:
 * callers pass counters, tool/call ids, reasons, error codes and sizes only.
 * The ring is bounded by `diagnosticsMax` (default 200); counters are monotonic.
 */
import { boundText, isRecord, safeString } from './text.js';

export const DIAGNOSTIC_SUMMARY_MAX_CHARS = 240;
const FIELD_PREVIEW_MAX_CHARS = 160;

const SENSITIVE_KEYS = new Set([
  'token',
  'remotetoken',
  'password',
  'secret',
  'authorization',
  'query',
  'text',
  'content',
  'preview',
  'note',
  'prompt',
  'arguments',
]);

export interface DiagnosticEntry {
  readonly seq: number;
  readonly at: string;
  readonly kind: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface DiagnosticEvent {
  readonly seq: number;
  readonly at: string;
  readonly kind: string;
  readonly summary: string;
}

export interface DiagnosticsSnapshot {
  readonly counters: Array<{ readonly name: string; readonly count: number }>;
  readonly events: DiagnosticEvent[];
  readonly retained: number;
  readonly dropped: number;
}

function sanitizeValue(value: unknown): unknown {
  if (typeof value === 'string') return boundText(value, FIELD_PREVIEW_MAX_CHARS);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 16).map((item) => sanitizeValue(item));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value).slice(0, 16)) {
      if (SENSITIVE_KEYS.has(key.toLowerCase())) continue;
      out[key] = sanitizeValue(item);
    }
    return out;
  }
  return undefined;
}

function sanitizeFields(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) continue;
    const clean = sanitizeValue(value);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

/** One bounded, content-free summary line for an entry. */
export function summarizeDiagnostic(entry: DiagnosticEntry): string {
  const parts: string[] = [entry.kind];
  for (const [key, value] of Object.entries(entry.fields)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') {
      if (value.length === 0) continue;
      parts.push(`${key}=${value}`);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      parts.push(`${key}=${value}`);
    } else if (Array.isArray(value)) {
      const joined = value.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join(',');
      if (joined.length > 0) parts.push(`${key}=[${joined}]`);
    } else {
      try {
        const text = JSON.stringify(value);
        if (typeof text === 'string' && text.length > 0) parts.push(`${key}=${text}`);
      } catch {
        // Skip unprintable values; summaries are best-effort.
      }
    }
  }
  return boundText(parts.join(' '), DIAGNOSTIC_SUMMARY_MAX_CHARS);
}

export class Diagnostics {
  readonly maxEntries: number;
  private readonly entries: DiagnosticEntry[] = [];
  private readonly counterMap = new Map<string, number>();
  private sequence = 0;
  private droppedCount = 0;

  constructor(maxEntries: number) {
    this.maxEntries = Number.isFinite(maxEntries) ? Math.max(1, Math.trunc(maxEntries)) : 200;
  }

  /** Record one bounded diagnostic event; never throws. */
  record(kind: string, fields: Record<string, unknown> = {}): void {
    try {
      const entry: DiagnosticEntry = {
        seq: ++this.sequence,
        at: new Date().toISOString(),
        kind: kind.length > 0 ? kind : 'event',
        fields: sanitizeFields(fields),
      };
      this.entries.push(entry);
      if (this.entries.length > this.maxEntries) {
        this.entries.shift();
        this.droppedCount += 1;
      }
    } catch {
      // Diagnostics must never affect host behavior.
    }
  }

  /** Increment a named counter (monotonic, never trimmed with the ring). */
  inc(name: string, by = 1): void {
    try {
      if (name.length === 0 || !Number.isFinite(by)) return;
      this.counterMap.set(name, (this.counterMap.get(name) ?? 0) + by);
    } catch {
      // ignore
    }
  }

  get retained(): number {
    return this.entries.length;
  }

  get dropped(): number {
    return this.droppedCount;
  }

  /** Read the last `limit` entries in sequence order. */
  recent(limit: number): DiagnosticEntry[] {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    return this.entries.slice(-Math.trunc(limit));
  }

  /** Snapshot counters + recent event summaries (never content) for `ctx_doctor`. */
  snapshot(limit: number): DiagnosticsSnapshot {
    return {
      counters: [...this.counterMap.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((left, right) => left.name.localeCompare(right.name)),
      events: this.recent(limit).map((entry) => ({
        seq: entry.seq,
        at: entry.at,
        kind: entry.kind,
        summary: summarizeDiagnostic(entry),
      })),
      retained: this.retained,
      dropped: this.dropped,
    };
  }
}

/** Read a string field for a diagnostic without throwing. */
export function diagnosticString(value: unknown): string {
  return safeString(value);
}
