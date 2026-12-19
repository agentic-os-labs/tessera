import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CHUNK_MAX_CHARS,
  DEFAULT_CHUNK_OVERLAP,
  TesseraError,
  buildContentChunks,
  buildSnippet,
  chunkText,
  tokenizeSearchTerms,
  tokenizeText,
  type Artifact,
  type ChunkRecord,
  type ContentBlock,
} from '../src/index.js';

function codePoints(value: string): string[] {
  return Array.from(value);
}

function assertHasNoLoneSurrogates(value: string): void {
  // encodeURIComponent throws URIError on a lone surrogate, so this is a compact well-formedness check.
  expect(() => encodeURIComponent(value)).not.toThrow();
}

describe('chunkText (production chunking policy)', () => {
  it('uses the documented defaults: 1200 code points with 120 code points of overlap', () => {
    expect(DEFAULT_CHUNK_MAX_CHARS).toBe(1200);
    expect(DEFAULT_CHUNK_OVERLAP).toBe(120);
    const source = 'word '.repeat(1000); // 5000 code points
    const chunks = chunkText(source);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(Array.from(chunk.text).length).toBeLessThanOrEqual(1200);
      expect(chunk.end - chunk.start).toBeLessThanOrEqual(1200);
    }
    for (let index = 1; index < chunks.length; index += 1) {
      const previous = chunks[index - 1]!;
      const current = chunks[index]!;
      expect(current.start).toBeGreaterThan(previous.start);
      expect(current.start).toBeLessThanOrEqual(previous.end);
      expect(previous.end - current.start).toBeLessThanOrEqual(120);
    }
  });

  it('returns no chunks for empty text and one exact chunk for short text', () => {
    expect(chunkText('')).toEqual([]);
    expect(chunkText('hello world')).toEqual([{ text: 'hello world', start: 0, end: 11 }]);
  });

  it('covers every code point with bounded overlap and exact source coordinates', () => {
    const source = `${'alpha beta gamma '.repeat(120)}needle-in-the-haystack ${'delta epsilon '.repeat(80)}`;
    const points = codePoints(source);
    const chunks = chunkText(source);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks[0]!.start).toBe(0);
    expect(chunks.at(-1)!.end).toBe(points.length);
    for (const [index, chunk] of chunks.entries()) {
      expect(chunk.start).toBeGreaterThanOrEqual(0);
      expect(chunk.end).toBeGreaterThan(chunk.start);
      expect(chunk.end).toBeLessThanOrEqual(points.length);
      expect(chunk.end - chunk.start).toBeLessThanOrEqual(1200);
      expect(chunk.text).toBe(points.slice(chunk.start, chunk.end).join(''));
      expect(chunk.text).toBe(points.slice(chunk.start, chunk.end).join(''));
      if (index > 0) {
        const previous = chunks[index - 1]!;
        expect(chunk.start).toBeGreaterThan(previous.start);
        expect(chunk.start).toBeLessThanOrEqual(previous.end);
        expect(previous.end - chunk.start).toBeLessThanOrEqual(120);
        expect(previous.end - chunk.start).toBeGreaterThan(0);
      }
      // The marker is covered by a chunk whose offsets point at it exactly.
      const markerIndex = source.indexOf('needle-in-the-haystack');
      if (markerIndex !== -1) {
        const markerPoint = codePoints(source.slice(0, markerIndex)).length;
        if (markerPoint >= chunk.start && markerPoint < chunk.end) {
          expect(points.slice(chunk.start, chunk.end).join('')).toContain('needle-in-the-haystack');
        }
      }
    }
  });

  it('prefers natural boundaries over hard cuts', () => {
    // With a space every few characters the chunker must end non-final chunks on whitespace.
    const spaced = 'word '.repeat(800);
    const chunks = chunkText(spaced, 200, 20);
    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks.slice(0, -1)) {
      expect(chunk.text.length).toBeLessThanOrEqual(200);
      expect(/\s/u.test(chunk.text.at(-1) ?? '')).toBe(true);
      expect(chunk.end - chunk.start).toBeLessThanOrEqual(200);
    }

    // A line break inside the search window wins over a later space.
    const withNewline = `${'a'.repeat(95)}\n${'b c '.repeat(80)}`;
    const lineChunks = chunkText(withNewline, 100, 10);
    expect(lineChunks[0]!.text.endsWith('\n')).toBe(true);
    expect(lineChunks[0]!.end).toBe(96);
    expect(lineChunks[0]!.text.length).toBe(96);
  });

  it('falls back to hard cuts for long unbroken runs and keeps step >= maxChars - overlap', () => {
    const source = 'x'.repeat(250);
    const chunks = chunkText(source, 100, 10);
    expect(chunks).toEqual([
      { text: 'x'.repeat(100), start: 0, end: 100 },
      { text: 'x'.repeat(100), start: 90, end: 190 },
      { text: 'x'.repeat(70), start: 180, end: 250 },
    ]);
  });

  it('clamps overlap to maxChars - 1 and still makes forward progress', () => {
    const chunks = chunkText('abcdefghijklmnopqrst', 10, 100);
    expect(chunks.length).toBeGreaterThan(1);
    for (let index = 1; index < chunks.length; index += 1) {
      expect(chunks[index]!.start).toBe(chunks[index - 1]!.start + 1);
    }
    expect(chunks.at(-1)!.end).toBe(20);
  });

  it('never splits surrogate pairs and reports code point offsets', () => {
    const source = `${'😀'.repeat(40)} needle ${'🎯'.repeat(40)}`;
    const chunks = chunkText(source, 25, 5);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      assertHasNoLoneSurrogates(chunk.text);
      expect(chunk.text).toBe(codePoints(source).slice(chunk.start, chunk.end).join(''));
      expect(chunk.end - chunk.start).toBeLessThanOrEqual(25);
    }
  });

  it('rejects an invalid maxChars instead of looping forever', () => {
    for (const maxChars of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => chunkText('abc', maxChars)).toThrowError(TesseraError);
      try {
        chunkText('abc', maxChars);
      } catch (error) {
        expect(error).toMatchObject({ code: 'INVALID_ARGUMENT' });
      }
    }
    expect(() => chunkText('abc', 10, -5)).not.toThrow();
    expect(chunkText('abcdefghij', 5, -1)).toEqual([
      { text: 'abcde', start: 0, end: 5 },
      { text: 'fghij', start: 5, end: 10 },
    ]);
  });
});

describe('buildContentChunks (shared chunk builder for core and the store)', () => {
  const artifact: Artifact = {
    id: 'art_builder',
    workspaceId: 'ws_builder',
    contentHash: 'hash_builder',
    byteSize: 123,
    estimatedTokens: 31,
    blockKinds: ['text', 'data', 'binary'],
    hasStructuredData: true,
    hasBinary: true,
    origin: {
      workspaceId: 'ws_builder',
      sessionId: 'session_builder',
      principalId: 'user_builder',
      source: { kind: 'tool', name: 'read', callId: 'call_1' },
      createdAt: '2026-12-18T00:00:00.000Z',
    },
    searchable: false,
    createdAt: '2026-12-18T00:00:00.000Z',
  };

  it('builds deterministic chunks for text and data blocks and skips binary blocks', () => {
    const blocks: ContentBlock[] = [
      { kind: 'text', text: 'short text' },
      { kind: 'binary', mediaType: 'image/png', byteSize: 10, name: 'a.png' },
      { kind: 'data', value: { rows: 3, label: 'structured-only-token' } },
    ];
    const chunks = buildContentChunks(artifact, blocks);
    expect(chunks).toHaveLength(2);
    const [textChunk, dataChunk] = chunks as [ChunkRecord, ChunkRecord];
    expect(textChunk).toMatchObject({
      id: 'art_builder:0',
      workspaceId: 'ws_builder',
      artifactId: 'art_builder',
      sessionId: 'session_builder',
      ordinal: 0,
      text: 'short text',
      sourcePath: ['blocks', 0],
      start: 0,
      end: 10,
      source: { kind: 'tool', name: 'read', callId: 'call_1' },
      createdAt: '2026-12-18T00:00:00.000Z',
    });
    const dataText = JSON.stringify({ rows: 3, label: 'structured-only-token' }, null, 2);
    expect(dataChunk).toMatchObject({
      id: 'art_builder:1',
      ordinal: 1,
      text: dataText,
      sourcePath: ['blocks', 2],
      start: 0,
      end: Array.from(dataText).length,
    });
    // The source object is copied, not shared with the caller's artifact.
    expect(textChunk.source).not.toBe(artifact.origin.source);
    expect(textChunk.source).toEqual(artifact.origin.source);
  });

  it('keeps chunk offsets and boundaries identical to chunkText and omits sessionId when absent', () => {
    const longText = 'alpha beta '.repeat(220);
    const noSession: Artifact = {
      ...artifact,
      origin: { ...artifact.origin, source: { kind: 'file', name: 'notes.md' } },
    };
    delete (noSession.origin as { sessionId?: string }).sessionId;
    const chunks = buildContentChunks(noSession, [{ kind: 'text', text: longText }]);
    const pieces = chunkText(longText);
    expect(chunks).toHaveLength(pieces.length);
    expect(chunks.length).toBeGreaterThan(1);
    for (const [index, chunk] of chunks.entries()) {
      expect(chunk.ordinal).toBe(index);
      expect(chunk.id).toBe(`art_builder:${index}`);
      expect(chunk.text).toBe(pieces[index]!.text);
      expect(chunk.start).toBe(pieces[index]!.start);
      expect(chunk.end).toBe(pieces[index]!.end);
      expect(chunk.sourcePath).toEqual(['blocks', 0]);
      expect('sessionId' in chunk).toBe(false);
      if (index === 0) expect(chunk.start).toBe(0);
    }
    expect(buildContentChunks(artifact, [])).toEqual([]);
    expect(buildContentChunks(artifact, [{ kind: 'binary', mediaType: 'application/octet-stream', byteSize: 0 }])).toEqual([]);
  });
});

describe('substring-free search helpers shared by fake and SQLite', () => {
  it('tokenizes queries with Unicode letters/digits/underscore, lowercased and deduplicated', () => {
    expect(tokenizeSearchTerms('Northwind, INVOICE! foo_bar 420.00')).toEqual([
      'northwind',
      'invoice',
      'foo_bar',
      '420',
      '00',
    ]);
    expect(tokenizeSearchTerms('alpha ALPHA beta alpha')).toEqual(['alpha', 'beta']);
    expect(tokenizeSearchTerms('*** "" OR (group) path: value* -minus')).toEqual([
      'or',
      'group',
      'path',
      'value',
      'minus',
    ]);
    expect(tokenizeSearchTerms('   ')).toEqual([]);
    expect(tokenizeSearchTerms('数据 搜索 café')).toEqual(['数据', '搜索', 'café']);
    expect(tokenizeText('alpha ALPHA beta')).toEqual(['alpha', 'alpha', 'beta']);
  });

  it('builds code-point-bounded snippets anchored on the earliest query term', () => {
    expect(buildSnippet('short text', ['short'], 80)).toBe('short text');

    const source = `${'😀 '.repeat(60)}needle marker ${'データ '.repeat(40)}`;
    const snippet = buildSnippet(source, ['needle', 'marker'], 120);
    expect(snippet).toContain('needle');
    expect(snippet).toContain('marker');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(Array.from(snippet).length).toBeLessThanOrEqual(122);
    assertHasNoLoneSurrogates(snippet);
    // 122 bound holds: maxChars payload + at most two ellipsis code points.
    const payload = snippet.replace(/^…|…$/gu, '');
    expect(Array.from(payload).length).toBe(120);

    const noTerm = buildSnippet('abcdefghijklmnopqrstuvwxyz', ['missing'], 10);
    expect(Array.from(noTerm).length).toBeLessThanOrEqual(12);
    expect(noTerm.startsWith('abcdefghij')).toBe(true);
  });

  it('anchors snippets on token starts, not on a query term inside a longer token', () => {
    const source = `${'fill '.repeat(20)}start ${'pad '.repeat(20)}target ${'tail '.repeat(40)}`;
    const snippet = buildSnippet(source, ['tar'], 60);
    // 'tar' is a prefix of the token 'target' but only a substring of 'start'; the token-start rule anchors on 'target'.
    expect(snippet).toContain('target');
    expect(snippet).not.toContain('start');
    expect(Array.from(snippet).length).toBeLessThanOrEqual(62);
    expect(snippet.startsWith('…')).toBe(true);
  });

  it('maps anchors correctly in code points when lowercasing changes string length', () => {
    // 'İ'.toLowerCase() expands to two code points ('i' + combining dot), so raw lowercased string indices
    // drift from source code-point offsets. The token scan must keep the original source coordinates.
    const source = `${'İ'.repeat(20)} marker ${'x'.repeat(200)}`;
    const markerPoint = Array.from(source.slice(0, source.indexOf('marker'))).length;
    expect(markerPoint).toBe(21);
    const snippet = buildSnippet(source, ['marker'], 30);
    expect(snippet).toContain('marker');
    expect(Array.from(snippet).length).toBeLessThanOrEqual(32);
    // The 30-code-point payload must cover the marker at code point 21 (window 11..41).
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.indexOf('marker')).toBeGreaterThanOrEqual(11);
    expect(snippet.indexOf('marker')).toBeLessThan(41);
  });
});
