import { TesseraError } from './errors.js';
import type { Artifact, ChunkRecord, ContentBlock } from './model.js';

/**
 * Production chunking policy shared by the core and every store (including the SQLite
 * store's search-index rebuild), so chunks, `sourcePath` and code-point offsets never drift.
 *
 * Policy: at most 1200 Unicode code points per chunk with up to 120 code points of overlap.
 * A non-final chunk prefers a natural boundary (line break, then any whitespace) scanned
 * backwards from the hard limit, but only within the last part of the chunk window so the
 * overlap and forward progress stay bounded. Text without boundaries falls back to a hard cut.
 */
export const DEFAULT_CHUNK_MAX_CHARS = 1200;
export const DEFAULT_CHUNK_OVERLAP = 120;

export interface TextChunk {
  text: string;
  /** Unicode code point offset of this chunk inside the source text. */
  start: number;
  end: number;
}

const WHITESPACE = /\s/u;

export function chunkText(
  text: string,
  maxChars: number = DEFAULT_CHUNK_MAX_CHARS,
  overlap: number = DEFAULT_CHUNK_OVERLAP,
): TextChunk[] {
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) {
    throw new TesseraError('INVALID_ARGUMENT', 'chunkText maxChars must be a positive integer');
  }
  const safeOverlap = Math.min(Math.max(0, Number.isFinite(overlap) ? Math.floor(overlap) : 0), maxChars - 1);
  const points = Array.from(text);
  const total = points.length;
  if (total === 0) return [];
  if (total <= maxChars) return [{ text, start: 0, end: total }];

  const step = maxChars - safeOverlap;
  // Only cut at a natural boundary when it leaves enough text in the chunk that overlaps and
  // forward progress stay bounded (at least one step, and at least half of maxChars).
  const minEnd = Math.max(step, Math.ceil(maxChars / 2));
  const chunks: TextChunk[] = [];
  let start = 0;
  while (start < total) {
    const hardEnd = Math.min(total, start + maxChars);
    let end = hardEnd;
    if (hardEnd < total) {
      const floor = Math.min(hardEnd - 1, start + minEnd);
      let newline = -1;
      let whitespace = -1;
      for (let index = hardEnd - 1; index >= floor; index -= 1) {
        const char = points[index]!;
        if (char === '\n' || char === '\r') {
          newline = index;
          break;
        }
        if (whitespace === -1 && WHITESPACE.test(char)) whitespace = index;
      }
      const boundary = newline !== -1 ? newline : whitespace;
      if (boundary !== -1) end = boundary + 1;
    }
    chunks.push({ text: points.slice(start, end).join(''), start, end });
    if (end === total) break;
    // Keep `safeOverlap` code points of context; never move backwards and always make progress.
    start = Math.max(start + 1, end - safeOverlap);
  }
  return chunks;
}

/**
 * Builds the deterministic searchable projection for an artifact without any database or
 * store code. Binary blocks are not indexed; text blocks use their text, data blocks use
 * pretty-printed JSON, and `start`/`end` are Unicode code point offsets into that field.
 */
export function buildContentChunks(artifact: Artifact, blocks: ContentBlock[]): ChunkRecord[] {
  const chunks: ChunkRecord[] = [];
  let ordinal = 0;
  for (const [blockIndex, block] of blocks.entries()) {
    if (block.kind === 'binary') continue;
    const text = block.kind === 'text' ? block.text : JSON.stringify(block.value, null, 2);
    for (const piece of chunkText(text)) {
      chunks.push({
        id: `${artifact.id}:${ordinal}`,
        workspaceId: artifact.workspaceId,
        artifactId: artifact.id,
        ...(artifact.origin.sessionId === undefined ? {} : { sessionId: artifact.origin.sessionId }),
        ordinal,
        text: piece.text,
        sourcePath: ['blocks', blockIndex],
        start: piece.start,
        end: piece.end,
        source: structuredClone(artifact.origin.source),
        createdAt: artifact.origin.createdAt,
      });
      ordinal += 1;
    }
  }
  return chunks;
}
