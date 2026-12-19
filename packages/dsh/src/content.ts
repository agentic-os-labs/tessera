/**
 * Pure helpers that describe tool content without importing DSH packages.
 * Spill detection mirrors the notice convention produced by
 * @deepseek-ai/dsh-spill-policy/src/notice.ts:
 *   "(Omitted N bytes. [Omitted M images.] Full formatted result stored at: <locator>. <hint>)"
 * It is a text-convention heuristic, not an authenticated origin check.
 */
import type { ContentBlockLike } from './types.js';

export interface ContentStats {
  blockCount: number;
  blockTypes: string[];
  otherBlockTypes: string[];
  textBlockCount: number;
  textLengths: number[];
  totalTextChars: number;
  totalTextBytes: number;
  firstTextChars: number;
  firstTextPreview: string;
  lastTextTail: string;
  firstTextHasSpillNotice: boolean;
  anyTextHasSpillNotice: boolean;
  lastTextEndsWithSpillNotice: boolean;
}

const SPILL_NOTICE_PATTERN = /\((?:Omitted \d+ bytes\.|More bytes were omitted\.)(?: Omitted \d+ images\.)? Full formatted result stored at: [^)\n]+\)/;

/** Whether text contains a complete DSH spill-policy notice (heuristic). */
export function hasSpillNotice(text: string): boolean {
  try {
    return SPILL_NOTICE_PATTERN.test(text);
  } catch {
    return false;
  }
}

const OMITTED_BYTES_PATTERN = /\(Omitted (\d+) bytes\./;

/**
 * Parse the omitted-byte count from a DSH spill notice, when present. The
 * notice is plain text emitted by the host spill policy; this is best-effort
 * diagnostic data only (the `tools/result` snapshot is authoritative).
 */
export function spillOmittedBytes(text: string): number | undefined {
  try {
    const match = OMITTED_BYTES_PATTERN.exec(text);
    if (match === null) return undefined;
    const value = Number.parseInt(match[1] ?? '', 10);
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Truncate a string for bounded observation storage. */
export function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

function textOf(block: ContentBlockLike): string {
  try {
    return block.type === 'text' && typeof block.text === 'string' ? block.text : '';
  } catch {
    return '';
  }
}

function typeOf(block: unknown): string {
  try {
    if (typeof block === 'object' && block !== null) {
      const type = (block as { type?: unknown }).type;
      if (typeof type === 'string') return type;
    }
  } catch {
    // fall through
  }
  return 'unknown';
}

/** Describe one normalized content block list; never throws. */
export function inspectContent(content: unknown, maxPreviewChars = 160): ContentStats {
  const blocks: unknown[] = Array.isArray(content) ? content : [];
  const blockTypes: string[] = [];
  const otherBlockTypes: string[] = [];
  const textBlocks: string[] = [];
  try {
    for (const block of blocks) {
      const type = typeOf(block);
      blockTypes.push(type);
      if (type === 'text') textBlocks.push(textOf(block as ContentBlockLike));
      else otherBlockTypes.push(type);
    }
  } catch {
    // Keep the partial description; the probe must not throw in a hook.
  }
  const textLengths = textBlocks.map((text) => text.length);
  const firstText = textBlocks[0] ?? '';
  const lastText = textBlocks.at(-1) ?? '';
  const totalTextChars = textLengths.reduce((total, length) => total + length, 0);
  let totalTextBytes = 0;
  for (const text of textBlocks) {
    try {
      totalTextBytes += Buffer.byteLength(text, 'utf8');
    } catch {
      totalTextBytes += text.length;
    }
  }
  return {
    blockCount: blocks.length,
    blockTypes,
    otherBlockTypes,
    textBlockCount: textBlocks.length,
    textLengths,
    totalTextChars,
    totalTextBytes,
    firstTextChars: firstText.length,
    firstTextPreview: truncateText(firstText, maxPreviewChars),
    lastTextTail: truncateText(lastText.slice(-Math.max(0, maxPreviewChars)), maxPreviewChars),
    firstTextHasSpillNotice: hasSpillNotice(firstText),
    anyTextHasSpillNotice: textBlocks.some((text) => hasSpillNotice(text)),
    lastTextEndsWithSpillNotice: lastText.endsWith(')') && hasSpillNotice(lastText),
  };
}

/** Bounded JSON preview of arguments or other small values; never throws. */
export function previewJson(value: unknown, maxChars: number): string {
  try {
    const text = JSON.stringify(value);
    if (typeof text !== 'string') return String(text);
    return truncateText(text, maxChars);
  } catch {
    return '[unserializable]';
  }
}

/** Stable textual fingerprint for comparing two content lists; never throws. */
export function contentFingerprint(content: unknown): string {
  try {
    return JSON.stringify(content ?? null) ?? 'null';
  } catch {
    return '[unserializable]';
  }
}

/** Message from an unknown thrown value; never throws. */
export function errorText(error: unknown): string {
  try {
    if (error instanceof Error) return error.message;
    return typeof error === 'string' ? error : String(error);
  } catch {
    return '[unprintable error]';
  }
}
