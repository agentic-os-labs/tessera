import type { ContentBlock, JsonValue } from './model.js';

const textEncoder = new TextEncoder();

export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] as JsonValue)}`).join(',')}}`;
}

/**
 * Stable representation used for content hashing and cross-adapter deduplication.
 * For binary blocks only the reference metadata is hashed; Tessera Core does not own the bytes.
 */
export function canonicalContent(blocks: ContentBlock[]): string {
  const canonical: JsonValue[] = [];
  for (const block of blocks) {
    if (block.kind === 'text') {
      canonical.push({ kind: 'text', text: block.text });
    } else if (block.kind === 'data') {
      canonical.push({
        kind: 'data',
        mediaType: block.mediaType ?? 'application/json',
        value: block.value,
      });
    } else {
      canonical.push({
        kind: 'binary',
        mediaType: block.mediaType,
        byteSize: block.byteSize,
        ...(block.digest === undefined ? {} : { digest: block.digest }),
        ...(block.attachmentId === undefined ? {} : { attachmentId: block.attachmentId }),
        ...(block.name === undefined ? {} : { name: block.name }),
      });
    }
  }
  return canonicalJson(canonical);
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? textEncoder.encode(input) : input;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export interface ContentMetrics {
  byteSize: number;
  estimatedTokens: number;
}

export function measureContent(blocks: ContentBlock[]): ContentMetrics {
  let byteSize = 0;
  let textCharacters = 0;
  for (const block of blocks) {
    if (block.kind === 'text') {
      byteSize += textEncoder.encode(block.text).byteLength;
      textCharacters += Array.from(block.text).length;
    } else if (block.kind === 'data') {
      const text = canonicalJson(block.value);
      byteSize += textEncoder.encode(text).byteLength;
      textCharacters += Array.from(text).length;
    } else {
      byteSize += block.byteSize;
    }
  }
  return {
    byteSize,
    // A deterministic planning estimate, not a model tokenizer count.
    estimatedTokens: Math.ceil(textCharacters / 4) + (byteSize > textCharacters ? Math.ceil((byteSize - textCharacters) / 4) : 0),
  };
}

export interface TextChunk {
  text: string;
  /** Unicode code point offset of this chunk inside the source text. */
  start: number;
  end: number;
}

/** Structure-light chunker for the Phase 0 reference; Phase 1 owns the production chunking policy. */
export function chunkText(text: string, maxChars = 1200, overlap = 120): TextChunk[] {
  const points = Array.from(text);
  if (points.length === 0) return [];
  if (points.length <= maxChars) return [{ text, start: 0, end: points.length }];
  const safeOverlap = Math.min(Math.max(0, overlap), Math.max(0, maxChars - 1));
  const step = Math.max(1, maxChars - safeOverlap);
  const chunks: TextChunk[] = [];
  for (let start = 0; start < points.length; start += step) {
    const end = Math.min(points.length, start + maxChars);
    chunks.push({ text: points.slice(start, end).join(''), start, end });
    if (end === points.length) break;
  }
  return chunks;
}

export function approximateTokens(text: string): number {
  return Math.ceil(Array.from(text).length / 4);
}
