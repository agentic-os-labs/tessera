/**
 * Bounded-text helpers shared by the pointer, resume note, tool renders and
 * ledger estimates. All functions are total and never throw on ordinary input.
 */

/** UTF-8 byte length of a string (never throws for a string input). */
export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/**
 * Conservative token estimate from a UTF-8 byte count (`ceil(bytes / 4)`),
 * matching the core's documented `bytes / 4` convention. This is an estimate,
 * never a model tokenizer count.
 */
export function estimateTokensFromBytes(bytes: number): number {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.ceil(bytes / 4);
}

/** Code-point-aware slice that never leaves a lone high surrogate at the cut. */
function safeSlice(text: string, end: number): string {
  let cut = Math.max(0, Math.min(text.length, Math.trunc(end)));
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return text.slice(0, cut);
}

/**
 * Bound text to at most `max` UTF-16 code units. When `ellipsis` is true and
 * the text is cut, the ellipsis counts inside `max`.
 */
export function boundText(text: string, max: number, ellipsis = true): string {
  if (typeof text !== 'string' || max <= 0) return '';
  if (text.length <= max) return text;
  if (!ellipsis) return safeSlice(text, max);
  if (max === 1) return '…';
  return `${safeSlice(text, max - 1)}…`;
}

/** Single-line, whitespace-collapsed bound used for identifier-like fields. */
export function boundInline(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return boundText(text, max);
}

/** Bound text to `max` code points (used where the unit is a code point). */
export function boundCodePoints(text: string, max: number): string {
  if (max <= 0) return '';
  const cps = Array.from(text);
  if (cps.length <= max) return text;
  return cps.slice(0, max).join('');
}

export interface CodePointSlice {
  /** Slice text. */
  text: string;
  /** Effective start offset (requested offset clamped into the text). */
  start: number;
  /** End offset (code points, exclusive). */
  end: number;
  /** Total code points in the source text. */
  total: number;
  /** True when content exists beyond `end`. */
  truncated: boolean;
}

/**
 * Slice `text` by Unicode code points: `offset` is the start code-point index
 * and `maxChars` is the maximum number of code points returned. Never splits a
 * surrogate pair. Offsets past the end return empty text with `end === total`.
 */
export function sliceByCodePoints(text: string, offset: number, maxChars: number): CodePointSlice {
  const cps = Array.from(text);
  const total = cps.length;
  const start = Math.min(Math.max(0, Math.trunc(offset)), total);
  const limit = Math.max(0, Math.trunc(maxChars));
  const end = Math.min(total, start + limit);
  return {
    text: cps.slice(start, end).join(''),
    start,
    end,
    total,
    truncated: end < total,
  };
}

/** A plain object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Safe string read from a possibly hostile object. */
export function safeString(value: unknown): string {
  try {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  } catch {
    // Unreadable getter: treat as absent.
  }
  return '';
}

/** Sum of UTF-8 byte sizes over a list of strings. */
export function totalBytes(texts: readonly string[]): number {
  let bytes = 0;
  for (const text of texts) bytes += utf8Bytes(text);
  return bytes;
}
