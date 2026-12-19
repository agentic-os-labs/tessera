import { afterEach, describe, expect, it } from 'vitest';
import {
  TESSERA_API_VERSION,
  TesseraError,
  approximateTokens,
  canonicalContent,
  chunkText,
  isTesseraError,
  measureContent,
  sha256Hex,
  type Artifact,
  type Checkpoint,
  type ChunkRecord,
  type Clock,
  type ContentBlock,
  type CorePorts,
  type IdGenerator,
  type Runner,
  type SearchHit,
  type StoredContent,
  type Tessera,
} from '@agenticos/tessera-core';

export interface ContractBackend {
  name: string;
  tessera: Tessera;
  ports: CorePorts;
  close(): Promise<void>;
}

export interface ContractFactoryOptions {
  runner?: Runner;
  clock?: Clock;
  ids?: IdGenerator;
}

export type ContractBackendFactory = (options?: ContractFactoryOptions) => Promise<ContractBackend>;

const WS = 'ws_contract';
const OTHER_WS = 'ws_contract_other';
const PRINCIPAL = 'user_contract';
const SESSION = 'session_contract';
const OTHER_SESSION = 'session_other';

function sequenceClock(startIso = '2026-12-18T00:00:00.000Z', stepMs = 1000): Clock {
  let tick = 0;
  const start = Date.parse(startIso);
  return { now: () => new Date(start + stepMs * tick++).toISOString() };
}

async function matchError(promise: Promise<unknown>, code: TesseraError['code']): Promise<TesseraError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TesseraError);
    expect(isTesseraError(error)).toBe(true);
    const typed = error as TesseraError;
    expect(typed.name).toBe('TesseraError');
    expect(typed.code).toBe(code);
    return typed;
  }
  throw new Error(`expected rejection with TesseraError(${code}) but the promise resolved`);
}

function sortedArtifactIds(hits: SearchHit[]): string[] {
  return hits.map((hit) => hit.artifactId).sort();
}

/**
 * The shared Tessera contract suite. It is executed unchanged against the in-memory
 * reference backend and against the SQLite/FTS5 production store. Backends receive the
 * same core package, so every expectation here is an operation-level contract, not a
 * storage implementation detail.
 */
export function defineContractSuite(title: string, factory: ContractBackendFactory): void {
  describe(title, () => {
    const opened: ContractBackend[] = [];

    async function open(options: ContractFactoryOptions = {}): Promise<ContractBackend> {
      const backend = await factory(options);
      opened.push(backend);
      return backend;
    }

    afterEach(async () => {
      for (const backend of opened.splice(0).reverse()) {
        await backend.close();
      }
    });

    async function capture(
      backend: ContractBackend,
      text: string,
      overrides: { workspaceId?: string; sessionId?: string; principalId?: string; sourceName?: string } = {},
    ) {
      return backend.tessera.ingest({
        workspaceId: overrides.workspaceId ?? WS,
        sessionId: overrides.sessionId ?? SESSION,
        principalId: overrides.principalId ?? PRINCIPAL,
        source: { kind: 'tool', name: overrides.sourceName ?? 'read', callId: 'call_contract' },
        content: [{ kind: 'text', text }],
      });
    }

    async function hitIds(
      backend: ContractBackend,
      query: string,
      requested: { workspaceId?: string; sessionId?: string; artifactIds?: string[]; limit?: number; maxSnippetChars?: number } = {},
    ): Promise<string[]> {
      const result = await backend.tessera.search({
        workspaceId: requested.workspaceId ?? WS,
        query,
        ...(requested.sessionId === undefined ? {} : { sessionId: requested.sessionId }),
        ...(requested.artifactIds === undefined ? {} : { artifactIds: requested.artifactIds }),
        ...(requested.limit === undefined ? {} : { limit: requested.limit }),
        ...(requested.maxSnippetChars === undefined ? {} : { maxSnippetChars: requested.maxSnippetChars }),
      });
      return sortedArtifactIds(result.hits);
    }

    it('ingests, searches and retrieves content with provenance and evidence locators', async () => {
      const backend = await open();
      const text = 'The invoice total is 420.00 CAD for account northwind.';
      const result = await backend.tessera.ingest({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        source: { kind: 'tool', name: 'read', callId: 'call_1', uri: 'tessera://call/1' },
        content: [{ kind: 'text', text }],
      });

      expect(result.created).toBe(true);
      expect(result.deduplicated).toBe(false);
      expect(result.searchable).toBe(true);
      const artifact = result.artifact;
      expect(artifact.id).toMatch(/^art_[0-9a-f]{32}$/);
      expect(artifact.workspaceId).toBe(WS);
      const contentHash = await sha256Hex(canonicalContent([{ kind: 'text', text }]));
      expect(artifact.contentHash).toBe(contentHash);
      expect(artifact.id).toBe(`art_${(await sha256Hex(`${WS}\u0000${contentHash}`)).slice(0, 32)}`);
      expect(artifact.byteSize).toBe(new TextEncoder().encode(text).byteLength);
      expect(artifact.estimatedTokens).toBe(Math.ceil(Array.from(text).length / 4));
      expect(artifact.blockKinds).toEqual(['text']);
      expect(artifact.hasStructuredData).toBe(false);
      expect(artifact.hasBinary).toBe(false);
      expect(artifact.searchable).toBe(true);
      expect(artifact.createdAt).toBeTypeOf('string');
      expect(artifact.origin).toEqual({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        source: { kind: 'tool', name: 'read', callId: 'call_1', uri: 'tessera://call/1' },
        createdAt: artifact.createdAt,
      });

      const found = await backend.tessera.search({ workspaceId: WS, query: 'northwind invoice' });
      expect(found.truncated).toBe(false);
      expect(found.hits).toHaveLength(1);
      const hit = found.hits[0]!;
      expect(hit).toEqual({
        chunkId: `${artifact.id}:0`,
        artifactId: artifact.id,
        sessionId: SESSION,
        ordinal: 0,
        score: hit.score,
        snippet: text,
        sourcePath: ['blocks', 0],
        start: 0,
        end: Array.from(text).length,
        source: { kind: 'tool', name: 'read', callId: 'call_1', uri: 'tessera://call/1' },
        createdAt: artifact.createdAt,
      });
      expect(Number.isFinite(hit.score)).toBe(true);
      expect(hit.score).toBeGreaterThan(0);
      expect(found.estimatedTokens).toBe(approximateTokens(hit.snippet));

      const content = await backend.tessera.get({ workspaceId: WS, artifactId: artifact.id });
      expect(content.artifact).toEqual(artifact);
      expect(content.blocks).toEqual([{ kind: 'text', text }]);
      expect(content.totalBlocks).toBe(1);
      expect(content.truncated).toBe(false);
    });

    it('searches case-insensitively with token-prefix matching and never throws on punctuation', async () => {
      const backend = await open();
      const { artifact } = await capture(backend, 'Northwind Invoice Total');

      for (const query of ['northwind', 'NORTHWIND', 'Northwind', 'north', 'invoic', 'INVOICE total', 'Northwind!', '"invoice"']) {
        const found = await backend.tessera.search({ workspaceId: WS, query });
        expect(found.hits.map((hit) => hit.artifactId), `query ${JSON.stringify(query)}`).toEqual([artifact.id]);
        expect(found.truncated).toBe(false);
      }
      for (const query of ['missingterm', '***', '---', '...', '!!!', '()', '""', '"unclosed']) {
        const found = await backend.tessera.search({ workspaceId: WS, query });
        expect(found.hits, `query ${JSON.stringify(query)}`).toEqual([]);
        expect(found.truncated).toBe(false);
        expect(found.estimatedTokens).toBe(0);
      }
    });

    it('matches multiple terms with deterministic ranking and tie-breaks', async () => {
      const backend = await open();
      const a = await capture(backend, 'alpha only');
      const b = await capture(backend, 'beta only');
      const c = await capture(backend, 'alpha beta');
      await capture(backend, 'unrelated gamma');

      const found = await backend.tessera.search({ workspaceId: WS, query: 'alpha beta', limit: 10 });
      expect(sortedArtifactIds(found.hits)).toEqual([a.artifact.id, b.artifact.id, c.artifact.id].sort());
      expect(found.truncated).toBe(false);
      for (const [index, hit] of found.hits.entries()) {
        expect(Number.isFinite(hit.score)).toBe(true);
        expect(hit.score).toBeGreaterThan(0);
        const next = found.hits[index + 1];
        if (next !== undefined) {
          expect(hit.score).toBeGreaterThanOrEqual(next.score);
          if (hit.score === next.score) {
            expect(hit.chunkId.localeCompare(next.chunkId)).toBeLessThanOrEqual(0);
          }
        }
      }
      const again = await backend.tessera.search({ workspaceId: WS, query: 'alpha beta', limit: 10 });
      expect(again.hits).toEqual(found.hits);
      expect(again.estimatedTokens).toBe(found.estimatedTokens);

      const limited = await backend.tessera.search({ workspaceId: WS, query: 'alpha beta', limit: 2 });
      expect(limited.hits).toHaveLength(2);
      expect(limited.truncated).toBe(true);
    });

    it('isolates workspaces and applies session and artifact filters', async () => {
      const backend = await open();
      const one = await capture(backend, 'invoice one northwind', { sessionId: SESSION });
      const two = await capture(backend, 'invoice two northwind', { sessionId: OTHER_SESSION });
      const three = await capture(backend, 'invoice three northwind', { sessionId: SESSION });
      const other = await capture(backend, 'invoice four northwind', { workspaceId: OTHER_WS, sessionId: SESSION });

      expect(await hitIds(backend, 'invoice')).toEqual([one.artifact.id, two.artifact.id, three.artifact.id].sort());
      expect(await hitIds(backend, 'invoice', { workspaceId: OTHER_WS })).toEqual([other.artifact.id]);
      expect(await hitIds(backend, 'invoice', { sessionId: SESSION })).toEqual([one.artifact.id, three.artifact.id].sort());
      expect(await hitIds(backend, 'invoice', { sessionId: OTHER_SESSION })).toEqual([two.artifact.id]);
      expect(await hitIds(backend, 'invoice', { sessionId: 'session_unknown' })).toEqual([]);
      expect(await hitIds(backend, 'invoice', { artifactIds: [one.artifact.id, two.artifact.id] })).toEqual(
        [one.artifact.id, two.artifact.id].sort(),
      );
      expect(await hitIds(backend, 'invoice', { artifactIds: [one.artifact.id] })).toEqual([one.artifact.id]);
      expect(await hitIds(backend, 'invoice', { artifactIds: [] })).toEqual([]);
      expect(await hitIds(backend, 'invoice', { artifactIds: ['art_unknown'] })).toEqual([]);
      expect(await hitIds(backend, 'invoice', { artifactIds: [other.artifact.id] })).toEqual([]);
      expect(await hitIds(backend, 'invoice', { sessionId: SESSION, artifactIds: [one.artifact.id, two.artifact.id] })).toEqual([
        one.artifact.id,
      ]);
    });

    it('honours limit, truncation, the snippet cap and the token estimate', async () => {
      const backend = await open();
      for (let index = 0; index < 10; index += 1) {
        await capture(backend, `commonmarker ${index} pads ${'x '.repeat(10)}`);
      }
      const defaulted = await backend.tessera.search({ workspaceId: WS, query: 'commonmarker' });
      expect(defaulted.hits).toHaveLength(8);
      expect(defaulted.truncated).toBe(true);
      expect(defaulted.estimatedTokens).toBe(defaulted.hits.reduce((sum, hit) => sum + approximateTokens(hit.snippet), 0));

      expect((await backend.tessera.search({ workspaceId: WS, query: 'commonmarker', limit: 3 })).hits).toHaveLength(3);
      const all = await backend.tessera.search({ workspaceId: WS, query: 'commonmarker', limit: 10 });
      expect(all.hits).toHaveLength(10);
      expect(all.truncated).toBe(false);
      expect((await backend.tessera.search({ workspaceId: WS, query: 'commonmarker', limit: 50 })).truncated).toBe(false);
      // The core clamps out-of-range limits: 0 -> 1, 999 -> 50 (only 10 artifacts exist).
      const zero = await backend.tessera.search({ workspaceId: WS, query: 'commonmarker', limit: 0 });
      expect(zero.hits).toHaveLength(1);
      expect(zero.truncated).toBe(true);
      const huge = await backend.tessera.search({ workspaceId: WS, query: 'commonmarker', limit: 999 });
      expect(huge.hits).toHaveLength(10);
      expect(huge.truncated).toBe(false);

      const longText = `${'filler '.repeat(200)}needle-marker ${'filler '.repeat(200)}`;
      const longArtifact = await capture(backend, longText);
      const capped = await backend.tessera.search({ workspaceId: WS, query: 'needle-marker', maxSnippetChars: 120 });
      expect(capped.hits).toHaveLength(1);
      const hit = capped.hits[0]!;
      expect(hit.artifactId).toBe(longArtifact.artifact.id);
      expect(hit.sourcePath).toEqual(['blocks', 0]);
      expect(hit.start).toBeTypeOf('number');
      expect(hit.end).toBeTypeOf('number');
      expect(Array.from(hit.snippet).length).toBeLessThanOrEqual(122);
      expect(hit.snippet).toContain('needle');
      expect(capped.estimatedTokens).toBe(approximateTokens(hit.snippet));

      // The core clamps the snippet cap to at least 80 characters.
      const tiny = await backend.tessera.search({ workspaceId: WS, query: 'needle-marker', maxSnippetChars: 10 });
      expect(tiny.hits).toHaveLength(1);
      expect(Array.from(tiny.hits[0]!.snippet).length).toBeLessThanOrEqual(82);
      expect(tiny.hits[0]!.snippet).toContain('needle');

      const wide = await backend.tessera.search({ workspaceId: WS, query: 'needle-marker', maxSnippetChars: 4000 });
      expect(wide.hits).toHaveLength(1);
      expect(wide.hits[0]!.snippet).not.toContain('…');
    });

    it('returns Unicode-safe snippets and exact code-point offsets', async () => {
      const backend = await open();
      const text = 'prefix 😀😀 数据 café marker-target 中文 suffix';
      const { artifact } = await capture(backend, text);

      const marker = await backend.tessera.search({ workspaceId: WS, query: 'marker' });
      expect(marker.hits).toHaveLength(1);
      const hit = marker.hits[0]!;
      expect(hit.artifactId).toBe(artifact.id);
      expect(hit.start).toBe(0);
      expect(hit.end).toBe(Array.from(text).length);
      const markerPoint = Array.from(text.slice(0, text.indexOf('marker'))).length;
      expect(hit.start).toBeLessThanOrEqual(markerPoint);
      expect(hit.end).toBeGreaterThan(markerPoint);
      expect(Array.from(text).slice(hit.start, hit.end).join('')).toContain('marker-target');
      expect(hit.snippet).toBe(text);
      expect(() => encodeURIComponent(hit.snippet)).not.toThrow();

      for (const query of ['数据', '中文', 'café', 'CAFÉ']) {
        const found = await backend.tessera.search({ workspaceId: WS, query });
        expect(found.hits.map((item) => item.artifactId), `query ${query}`).toEqual([artifact.id]);
      }
    });

    it('treats FTS operators and punctuation as literal terms and survives injection-style queries', async () => {
      const backend = await open();
      const one = await capture(backend, 'alpha and beta');
      const two = await capture(backend, 'gamma or delta');
      const three = await capture(backend, 'not near something');
      const four = await capture(backend, 'path: value* (group) -minus +plus ^caret "quote"');
      const five = await capture(backend, 'foo_bar baz');

      const cases: Array<[string, string[]]> = [
        ['AND', [one.artifact.id]],
        ['or', [two.artifact.id]],
        ['NOT NEAR', [three.artifact.id]],
        ['path: value*', [four.artifact.id]],
        ['(group)', [four.artifact.id]],
        ['-minus +plus ^caret', [four.artifact.id]],
        ['"quote"', [four.artifact.id]],
        ['value*', [four.artifact.id]],
        ['foo*', [five.artifact.id]],
        ['foo_bar', [five.artifact.id]],
        ['alpha or beta', [one.artifact.id, two.artifact.id]],
        ['northwind OR', [two.artifact.id]],
        ['NEAR', [three.artifact.id]],
      ];
      for (const [query, expected] of cases) {
        expect(await hitIds(backend, query, { limit: 50 }), `query ${JSON.stringify(query)}`).toEqual([...expected].sort());
      }

      // Queries that only contain syntax or injection-shaped characters are safe and match nothing here.
      for (const query of ['*', '()', '":', '%_', '; DROP TABLE chunks; --', '\\', "'", 'x" OR "y', 'NOT', 'a:b:c']) {
        const found = await backend.tessera.search({ workspaceId: WS, query, limit: 50 });
        expect(Array.isArray(found.hits), `query ${JSON.stringify(query)}`).toBe(true);
        expect(found.truncated).toBe(false);
        expect(found.estimatedTokens).toBe(found.hits.reduce((sum, hit) => sum + approximateTokens(hit.snippet), 0));
      }
      for (const query of ['*', '()', '":', '%_', '; DROP TABLE chunks; --', '\\', "'"]) {
        expect(await hitIds(backend, query, { limit: 50 }), `query ${JSON.stringify(query)}`).toEqual([]);
      }
      // Injection-shaped text must not have dropped or altered any table: the store still works.
      expect(await hitIds(backend, 'alpha', { limit: 50 })).toEqual([one.artifact.id]);
      const late = await capture(backend, 'post injection artifact');
      expect(late.created).toBe(true);
      expect(await hitIds(backend, 'injection', { limit: 50 })).toEqual([late.artifact.id]);
    });

    it('deduplicates identical content in one workspace, never across workspaces, and derives stable IDs', async () => {
      const backend = await open();
      const first = await capture(backend, 'same content');
      const second = await capture(backend, 'same content');
      expect(first.created).toBe(true);
      expect(first.deduplicated).toBe(false);
      expect(second.created).toBe(false);
      expect(second.deduplicated).toBe(true);
      expect(second.artifact).toEqual(first.artifact);
      expect(second.searchable).toBe(true);

      const otherWorkspace = await capture(backend, 'same content', { workspaceId: OTHER_WS });
      expect(otherWorkspace.created).toBe(true);
      expect(otherWorkspace.artifact.id).not.toBe(first.artifact.id);
      expect(otherWorkspace.artifact.contentHash).toBe(first.artifact.contentHash);
      expect(await hitIds(backend, 'same', { limit: 50 })).toEqual([first.artifact.id]);
      expect(await hitIds(backend, 'same', { workspaceId: OTHER_WS })).toEqual([otherWorkspace.artifact.id]);

      const report = await backend.tessera.stats({ workspaceId: WS });
      expect(report.counts.artifacts).toBe(1);
      expect(report.counts.captures).toBe(1);
      expect(report.counts.deduplicated).toBe(1);
      expect(report.bytes.stored).toBe(first.artifact.byteSize);

      // A second, independent store derives the same artifact identity for the same workspace + content.
      const otherStore = await open();
      const elsewhere = await capture(otherStore, 'same content');
      expect(elsewhere.artifact.id).toBe(first.artifact.id);
      expect(elsewhere.artifact.contentHash).toBe(first.artifact.contentHash);
    });

    it('preserves structured, binary and provenance fields without lossy casts', async () => {
      const backend = await open();
      const source = { kind: 'tool' as const, name: 'run_code', callId: 'call_9', uri: 'tessera://source/9' };
      const dataValue = {
        rows: 3,
        label: 'structured-only-token',
        nested: { list: [1, true, null, 'x', 0, false, ''], ratio: 1.5, flag: false, empty: null },
      };
      const content: ContentBlock[] = [
        { kind: 'text', text: 'Text block with newline\nand unicode 😀 café.' },
        { kind: 'data', value: dataValue, mediaType: 'application/vnd.custom+json' },
        { kind: 'binary', mediaType: 'image/png', byteSize: 2048, digest: 'sha256:abc', attachmentId: 'att_1', name: 'plot.png' },
      ];
      const metrics = measureContent(content);
      const result = await backend.tessera.ingest({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        source,
        content,
      });
      expect(result.artifact.blockKinds).toEqual(['text', 'data', 'binary']);
      expect(result.artifact.hasStructuredData).toBe(true);
      expect(result.artifact.hasBinary).toBe(true);
      expect(result.artifact.byteSize).toBe(metrics.byteSize);
      expect(result.artifact.estimatedTokens).toBe(metrics.estimatedTokens);
      expect(result.artifact.origin.source).toEqual(source);

      const retrieved = await backend.tessera.get({ workspaceId: WS, artifactId: result.artifact.id });
      expect(retrieved.blocks).toEqual(content);
      expect(retrieved.totalBlocks).toBe(3);

      const found = await backend.tessera.search({ workspaceId: WS, query: 'structured-only-token' });
      expect(found.hits).toHaveLength(1);
      const hit = found.hits[0]!;
      expect(hit.artifactId).toBe(result.artifact.id);
      expect(hit.sourcePath).toEqual(['blocks', 1]);
      expect(hit.source).toEqual(source);
      expect(hit.sessionId).toBe(SESSION);
      const dataText = JSON.stringify(dataValue, null, 2);
      expect(hit.start).toBe(0);
      expect(hit.end).toBe(Array.from(dataText).length);
      expect(Array.from(dataText).slice(hit.start, hit.end).join('')).toContain('structured-only-token');
      expect(hit.snippet).toContain('structured-only-token');

      // Binary metadata is preserved but never indexed.
      for (const query of ['plot', 'image', 'png', 'attachment', '2048']) {
        expect(await hitIds(backend, query, { limit: 50 }), `query ${query}`).toEqual([]);
      }
      expect(await hitIds(backend, 'unicode', { limit: 50 })).toEqual([result.artifact.id]);

      // A binary-only artifact is stored losslessly; it contributes no searchable chunks.
      const binaryOnly = await backend.tessera.ingest({
        workspaceId: WS,
        principalId: PRINCIPAL,
        source: { kind: 'file', name: 'report.pdf' },
        content: [{ kind: 'binary', mediaType: 'application/pdf', byteSize: 5 }],
      });
      expect(binaryOnly.artifact.blockKinds).toEqual(['binary']);
      expect(binaryOnly.artifact.hasBinary).toBe(true);
      expect((await backend.tessera.get({ workspaceId: WS, artifactId: binaryOnly.artifact.id })).blocks).toEqual([
        { kind: 'binary', mediaType: 'application/pdf', byteSize: 5 },
      ]);
      expect(await hitIds(backend, 'pdf', { limit: 50 })).toEqual([]);
      // Optional provenance is omitted, not encoded as null/undefined, when the caller did not supply it.
      expect('sessionId' in binaryOnly.artifact.origin).toBe(false);
      expect(binaryOnly.artifact.origin.source).toEqual({ kind: 'file', name: 'report.pdf' });

      // Data blocks without mediaType are preserved exactly as supplied.
      const bareData = await backend.tessera.ingest({
        workspaceId: WS,
        principalId: PRINCIPAL,
        source: { kind: 'tool', name: 'run_code' },
        content: [{ kind: 'data', value: { only: 'bare-data-token' } }],
      });
      const bareContent = await backend.tessera.get({ workspaceId: WS, artifactId: bareData.artifact.id });
      expect(bareContent.blocks).toEqual([{ kind: 'data', value: { only: 'bare-data-token' } }]);
    });

    it('chunks long content and round-trips chunk/evidence locators', async () => {
      const backend = await open();
      const marker = 'needle-unique-marker';
      const longText = `${'alpha beta '.repeat(200)}${marker} ${'omega delta '.repeat(120)}`;
      const twoBlocks = await backend.tessera.ingest({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        source: { kind: 'tool', name: 'read' },
        content: [{ kind: 'text', text: longText }, { kind: 'text', text: 'second block' }],
      });
      expect(chunkText(longText).length).toBeGreaterThan(1);

      const markerPoint = Array.from(longText.slice(0, longText.indexOf(marker))).length;
      const found = await backend.tessera.search({ workspaceId: WS, query: marker });
      // Overlap can place a marker in two adjacent chunks of the same artifact; all hits must be exact.
      expect(found.hits.length).toBeGreaterThanOrEqual(1);
      expect(found.hits.length).toBeLessThanOrEqual(2);
      for (const candidate of found.hits) {
        expect(candidate.artifactId).toBe(twoBlocks.artifact.id);
        expect(candidate.sourcePath).toEqual(['blocks', 0]);
        expect(candidate.ordinal).toBeGreaterThan(0);
        const candidateStart = candidate.start!;
        const candidateEnd = candidate.end!;
        expect(candidateStart).toBeLessThanOrEqual(markerPoint);
        expect(candidateEnd).toBeGreaterThan(markerPoint);
        expect(Array.from(longText).slice(candidateStart, candidateEnd).join('')).toContain(marker);
      }
      const hit = found.hits[0]!;
      expect(hit.artifactId).toBe(twoBlocks.artifact.id);
      expect(hit.sourcePath).toEqual(['blocks', 0]);
      expect(hit.ordinal).toBeGreaterThan(0);
      expect(hit.start).toBeTypeOf('number');
      expect(hit.end).toBeTypeOf('number');
      expect(hit.start!).toBeLessThanOrEqual(markerPoint);
      expect(hit.end!).toBeGreaterThan(markerPoint);
      const points = Array.from(longText);
      expect(points.slice(hit.start!, hit.end!).join('')).toContain(marker);
      expect(Array.from(hit.snippet).length).toBeLessThanOrEqual(402);
      expect(hit.snippet).toContain(marker);
      expect(hit.chunkId).toBe(`${twoBlocks.artifact.id}:${hit.ordinal}`);

      const all = await backend.tessera.get({ workspaceId: WS, artifactId: twoBlocks.artifact.id });
      expect(all.blocks).toHaveLength(2);
      expect(all.totalBlocks).toBe(2);
      expect(all.truncated).toBe(false);
      const sliced = await backend.tessera.get(
        { workspaceId: WS, artifactId: twoBlocks.artifact.id },
        { fromBlock: 1, toBlockExclusive: 2 },
      );
      expect(sliced.blocks).toEqual([{ kind: 'text', text: 'second block' }]);
      expect(sliced.totalBlocks).toBe(2);
      expect(sliced.truncated).toBe(true);
      await matchError(backend.tessera.get({ workspaceId: WS, artifactId: twoBlocks.artifact.id }, { fromBlock: 0, toBlockExclusive: 3 }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.get({ workspaceId: WS, artifactId: twoBlocks.artifact.id }, { fromBlock: 2, toBlockExclusive: 1 }), 'INVALID_ARGUMENT');

      // A checkpoint evidence reference round-trips the exact artifact, chunk, path and code-point span.
      const evidence = {
        artifactId: twoBlocks.artifact.id,
        chunkId: hit.chunkId,
        blockIndex: 0,
        path: ['blocks', 0],
        start: hit.start!,
        end: hit.end!,
        note: 'marker span',
      };
      const saved = await backend.tessera.saveCheckpoint({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        title: 'Locator round trip',
        items: [{ id: 'ev1', kind: 'fact', text: 'marker lives here', evidence: [evidence] }],
      });
      expect(saved.items[0]!.evidence).toEqual([evidence]);
      const loaded = await backend.tessera.loadCheckpoint({ workspaceId: WS, sessionId: SESSION });
      expect(loaded?.items[0]!.evidence).toEqual([evidence]);
      // The long artifact is independently retrievable and searchable after the checkpoint write.
      expect((await backend.tessera.get({ workspaceId: WS, artifactId: twoBlocks.artifact.id })).blocks[0]).toEqual({
        kind: 'text',
        text: longText,
      });
    });

    it('keeps checkpoints versioned, session-private and conflict-safe', async () => {
      const backend = await open();
      const evidence = { artifactId: 'art_example', blockIndex: 0, start: 0, end: 5, note: 'quoted' };
      const first = await backend.tessera.saveCheckpoint({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        title: 'Goal',
        items: [{ id: 'i1', kind: 'goal', text: 'Ship Phase 1', evidence: [evidence] }],
      });
      expect(first).toMatchObject({
        workspaceId: WS,
        sessionId: SESSION,
        revision: 1,
        title: 'Goal',
        createdBy: PRINCIPAL,
        items: [{ id: 'i1', kind: 'goal', text: 'Ship Phase 1', evidence: [evidence] }],
      });
      expect(first.id).toMatch(/^ckpt_/);
      expect('previousCheckpointId' in first).toBe(false);
      expect(first.createdAt).toBe(first.updatedAt);

      const second = await backend.tessera.saveCheckpoint({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        expectedRevision: 1,
        title: 'Second',
        items: [
          { id: 'goal', kind: 'goal', text: 'Keep going' },
          { id: 'decision', kind: 'decision', text: 'Use SQLite' },
          { id: 'fact', kind: 'fact', text: 'FTS5 works' },
          { id: 'next', kind: 'next-step', text: 'Write tests' },
          { id: 'question', kind: 'open-question', text: 'Which cloud?' },
        ],
      });
      expect(second.revision).toBe(2);
      expect(second.previousCheckpointId).toBe(first.id);
      expect(second.createdAt).toBe(first.createdAt);
      expect(second.items.map((item) => item.kind)).toEqual(['goal', 'decision', 'fact', 'next-step', 'open-question']);

      await matchError(backend.tessera.saveCheckpoint({ workspaceId: WS, sessionId: SESSION, principalId: PRINCIPAL, expectedRevision: 0, items: [] }), 'CONFLICT');
      await matchError(backend.tessera.saveCheckpoint({ workspaceId: WS, sessionId: SESSION, principalId: PRINCIPAL, items: [] }), 'CONFLICT');
      await matchError(backend.tessera.saveCheckpoint({ workspaceId: WS, sessionId: SESSION, principalId: PRINCIPAL, expectedRevision: 5, items: [] }), 'CONFLICT');
      await matchError(backend.tessera.saveCheckpoint({ workspaceId: WS, sessionId: 'session_fresh', principalId: PRINCIPAL, expectedRevision: 1, items: [] }), 'CONFLICT');

      const fresh = await backend.tessera.saveCheckpoint({
        workspaceId: WS,
        sessionId: 'session_fresh',
        principalId: PRINCIPAL,
        expectedRevision: 0,
        items: [],
      });
      expect(fresh.revision).toBe(1);
      expect(fresh.items).toEqual([]);

      expect((await backend.tessera.loadCheckpoint({ workspaceId: WS, sessionId: SESSION }))?.revision).toBe(2);
      expect(await backend.tessera.loadCheckpoint({ workspaceId: WS, sessionId: 'session_other' })).toBeNull();
      expect(await backend.tessera.loadCheckpoint({ workspaceId: OTHER_WS, sessionId: SESSION })).toBeNull();

      const versions = await backend.ports.checkpoints.listVersions({ workspaceId: WS, sessionId: SESSION });
      expect(versions.map((checkpoint) => checkpoint.revision)).toEqual([1, 2]);
      expect(versions[0]).toEqual(first);
      expect(versions[1]).toEqual(second);
      expect(await backend.ports.checkpoints.get(WS, second.id)).toEqual(second);
      expect(await backend.ports.checkpoints.get(OTHER_WS, second.id)).toBeUndefined();
      expect(await backend.ports.checkpoints.get(WS, 'ckpt_missing')).toBeUndefined();
    });

    it('records honest ledger statistics and keeps actual usage separate from estimates', async () => {
      const backend = await open({ clock: sequenceClock('2026-12-18T00:00:00.000Z', 10_000) });
      const t0 = '2026-12-18T00:00:00.000Z';
      const t1 = '2026-12-18T00:00:01.000Z';
      const t2 = '2026-12-18T00:00:02.000Z';
      const t3 = '2026-12-18T00:00:03.000Z';
      const t4 = '2026-12-18T00:00:04.000Z';
      const t5 = '2026-12-18T00:00:05.000Z';
      const captured = await capture(backend, 'some large output '.repeat(100));
      const artifactId = captured.artifact.id;

      const replaced = await backend.tessera.record({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        action: 'replaced',
        outcome: 'ok',
        tool: 'pwsh',
        artifactId,
        originalBytes: 1000,
        displayedBytes: 120,
        avoidedTokensEstimate: 220,
        retrievalTokensEstimate: 30,
        durationMs: 12.5,
        occurredAt: t1,
        detail: { reason: 'spill', nested: { ok: true, list: [1, null, 'x'] } },
      });
      expect(replaced).toEqual({
        id: expect.stringMatching(/^ledger_/),
        outcome: 'ok',
        at: t1,
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        action: 'replaced',
        tool: 'pwsh',
        artifactId,
        originalBytes: 1000,
        displayedBytes: 120,
        avoidedTokensEstimate: 220,
        retrievalTokensEstimate: 30,
        durationMs: 12.5,
        detail: { reason: 'spill', nested: { ok: true, list: [1, null, 'x'] } },
      });

      await backend.tessera.record({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        action: 'usage',
        outcome: 'ok',
        occurredAt: t2,
        detail: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 5, cacheWriteTokens: 7, note: 'host reported' },
      });
      await backend.tessera.record({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        action: 'captured',
        outcome: 'fallback',
        tool: 'pwsh',
        occurredAt: t3,
      });
      await backend.tessera.record({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        action: 'search',
        outcome: 'error',
        tool: 'ctx_search',
        occurredAt: t4,
      });
      const checkpoint = await backend.tessera.saveCheckpoint({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        items: [{ id: 'i1', kind: 'goal', text: 'Stats' }],
      });
      const checkpointAt = checkpoint.updatedAt;
      expect(checkpointAt).toBe('2026-12-18T00:00:10.000Z');
      await backend.tessera.record({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        action: 'retrieved',
        artifactId,
        retrievalTokensEstimate: 10,
        occurredAt: t5,
      });
      await backend.tessera.record({
        workspaceId: WS,
        sessionId: OTHER_SESSION,
        principalId: PRINCIPAL,
        action: 'retrieved',
        retrievalTokensEstimate: 2,
        occurredAt: t5,
      });
      await backend.tessera.record({ workspaceId: OTHER_WS, action: 'retrieved', occurredAt: t5 });

      const report = await backend.tessera.stats({ workspaceId: WS });
      expect(report.workspaceId).toBe(WS);
      expect(report.counts).toEqual({
        artifacts: 1,
        captures: 2,
        deduplicated: 0,
        replaced: 1,
        searches: 1,
        retrievals: 2,
        checkpoints: 1,
        fallbacks: 1,
        errors: 1,
      });
      expect(report.bytes).toEqual({
        stored: captured.artifact.byteSize,
        displayed: 120,
        avoidedGross: 880,
      });
      expect(report.tokens).toEqual({
        avoidedGrossEstimate: 220,
        retrievalCostEstimate: 42,
        netAvoidedEstimate: 178,
      });
      expect(report.usage).toEqual({ inputTokens: 500, outputTokens: 100, cacheReadTokens: 5, cacheWriteTokens: 7 });

      const sessionReport = await backend.tessera.stats({ workspaceId: WS, sessionId: SESSION });
      expect(sessionReport.counts).toEqual({ ...report.counts, retrievals: 1 });
      expect(sessionReport.usage).toEqual(report.usage);
      expect(sessionReport.tokens.retrievalCostEstimate).toBe(40);
      const otherSessionReport = await backend.tessera.stats({ workspaceId: WS, sessionId: OTHER_SESSION });
      expect(otherSessionReport.counts.artifacts).toBe(0);
      expect(otherSessionReport.counts.replaced).toBe(0);
      expect(otherSessionReport.counts.retrievals).toBe(1);
      expect(otherSessionReport.tokens.retrievalCostEstimate).toBe(2);
      const otherWorkspaceReport = await backend.tessera.stats({ workspaceId: OTHER_WS });
      expect(otherWorkspaceReport.counts.artifacts).toBe(0);
      expect(otherWorkspaceReport.counts.captures).toBe(0);

      // Timestamp filters are inclusive on both ends and apply to ledger entries, not artifacts.
      const windowed = await backend.tessera.stats({ workspaceId: WS, from: t2, to: t3 });
      expect(windowed.counts).toEqual({
        artifacts: 1,
        captures: 1,
        deduplicated: 0,
        replaced: 0,
        searches: 0,
        retrievals: 0,
        checkpoints: 0,
        fallbacks: 1,
        errors: 0,
      });
      expect(windowed.bytes.displayed).toBe(0);
      expect(windowed.bytes.avoidedGross).toBe(0);
      expect(windowed.tokens).toEqual({ avoidedGrossEstimate: 0, retrievalCostEstimate: 0, netAvoidedEstimate: 0 });
      expect(windowed.usage).toEqual({ inputTokens: 500, outputTokens: 100, cacheReadTokens: 5, cacheWriteTokens: 7 });

      // LedgerRepository: deterministic insertion order and session/from/to filters.
      const all = await backend.ports.ledger.list(WS);
      expect(all.map((entry) => entry.action)).toEqual([
        'captured',
        'replaced',
        'usage',
        'captured',
        'search',
        'checkpoint-saved',
        'retrieved',
        'retrieved',
      ]);
      expect(all[0]).toMatchObject({ at: t0, sessionId: SESSION, artifactId, originalBytes: captured.artifact.byteSize, outcome: 'ok' });
      expect(all[2]!.detail).toEqual({ inputTokens: 500, outputTokens: 100, cacheReadTokens: 5, cacheWriteTokens: 7, note: 'host reported' });
      expect(all[5]).toMatchObject({
        action: 'checkpoint-saved',
        at: checkpointAt,
        sessionId: SESSION,
        detail: { checkpointId: checkpoint.id, revision: 1 },
      });
      expect('artifactId' in all[5]!).toBe(false);
      expect(all[4]).toMatchObject({ action: 'search', outcome: 'error', tool: 'ctx_search' });
      expect((await backend.ports.ledger.list(WS, { sessionId: SESSION })).map((entry) => entry.action)).toEqual([
        'captured',
        'replaced',
        'usage',
        'captured',
        'search',
        'checkpoint-saved',
        'retrieved',
      ]);
      expect((await backend.ports.ledger.list(WS, { sessionId: OTHER_SESSION })).map((entry) => entry.action)).toEqual(['retrieved']);
      expect((await backend.ports.ledger.list(WS, { from: t2, to: t3 })).map((entry) => entry.action)).toEqual(['usage', 'captured']);
      expect((await backend.ports.ledger.list(WS, { from: t4 })).map((entry) => entry.action)).toEqual([
        'search',
        'checkpoint-saved',
        'retrieved',
        'retrieved',
      ]);
      expect((await backend.ports.ledger.list(WS, { to: t1 })).map((entry) => entry.action)).toEqual(['captured', 'replaced']);
      expect(await backend.ports.ledger.list(OTHER_WS)).toHaveLength(1);
      expect(await backend.ports.ledger.list('ws_unknown')).toEqual([]);
      // Repeat reads are stable.
      expect(await backend.ports.ledger.list(WS)).toEqual(all);
    });

    it('keeps an ordered per-workspace change log with unique sequences and tombstones', async () => {
      const backend = await open();
      const first = await capture(backend, 'change log alpha');
      await capture(backend, 'change log alpha'); // dedupe: no change record
      const checkpoint = await backend.tessera.saveCheckpoint({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        items: [{ id: 'i1', kind: 'goal', text: 'Change log' }],
      });
      const second = await backend.tessera.saveCheckpoint({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        expectedRevision: 1,
        items: [{ id: 'i1', kind: 'goal', text: 'Change log v2' }],
      });
      const purged = await backend.tessera.purge({
        workspaceId: WS,
        principalId: PRINCIPAL,
        artifactIds: [first.artifact.id],
      });
      expect(purged.artifactsRemoved).toBe(1);

      const records = await backend.ports.changes.list(WS);
      expect(records.map((record) => record.kind)).toEqual([
        'artifact.ingested',
        'checkpoint.saved',
        'checkpoint.saved',
        'artifact.purged',
      ]);
      expect(records.map((record) => record.sequence)).toEqual([1, 2, 3, 4]);
      expect(new Set(records.map((record) => record.id)).size).toBe(4);
      for (const record of records) {
        expect(record.workspaceId).toBe(WS);
        expect(record.id).toMatch(/^change_/);
        expect(record.at).toBeTypeOf('string');
      }
      expect(records[0]).toMatchObject({
        kind: 'artifact.ingested',
        entityId: first.artifact.id,
        revision: 1,
        data: {
          contentHash: first.artifact.contentHash,
          byteSize: first.artifact.byteSize,
          searchable: true,
        },
      });
      expect(records[1]).toMatchObject({
        kind: 'checkpoint.saved',
        entityId: checkpoint.id,
        revision: 1,
        data: { sessionId: SESSION, previousCheckpointId: null },
      });
      expect(records[2]).toMatchObject({
        kind: 'checkpoint.saved',
        entityId: second.id,
        revision: 2,
        data: { sessionId: SESSION, previousCheckpointId: checkpoint.id },
      });
      expect(records[3]).toMatchObject({
        kind: 'artifact.purged',
        entityId: first.artifact.id,
        revision: 1,
        data: { contentHash: first.artifact.contentHash, byteSize: first.artifact.byteSize },
      });

      // Cursor reads are strictly after the supplied sequence and ordered by sequence.
      expect((await backend.ports.changes.list(WS, 0)).map((record) => record.sequence)).toEqual([1, 2, 3, 4]);
      expect((await backend.ports.changes.list(WS, 2)).map((record) => record.sequence)).toEqual([3, 4]);
      expect(await backend.ports.changes.list(WS, 4)).toEqual([]);
      expect(await backend.ports.changes.list(WS, 99)).toEqual([]);
      expect(await backend.ports.changes.list(OTHER_WS)).toEqual([]);

      // Each workspace owns an independent monotonic sequence.
      await capture(backend, 'other workspace change', { workspaceId: OTHER_WS });
      expect((await backend.ports.changes.list(OTHER_WS)).map((record) => record.sequence)).toEqual([1]);
      expect((await backend.ports.changes.list(WS)).map((record) => record.sequence)).toEqual([1, 2, 3, 4]);

      // Direct ChangeLog append assigns the next sequence, unique id and preserves JSON fields.
      const custom = await backend.ports.changes.append({
        workspaceId: WS,
        kind: 'custom.event',
        entityId: 'entity_1',
        revision: 7,
        at: '2026-12-18T01:00:00.000Z',
        data: { nested: { a: [1, true, null, 'x'] }, ratio: 1.5, zero: 0, empty: '' },
      });
      expect(custom).toEqual({
        id: expect.stringMatching(/^change_/),
        workspaceId: WS,
        kind: 'custom.event',
        entityId: 'entity_1',
        revision: 7,
        at: '2026-12-18T01:00:00.000Z',
        sequence: 5,
        data: { nested: { a: [1, true, null, 'x'] }, ratio: 1.5, zero: 0, empty: '' },
      });
      expect((await backend.ports.changes.list(WS, 4)).map((record) => record.sequence)).toEqual([5]);
      const bare = await backend.ports.changes.append({
        workspaceId: WS,
        kind: 'custom.bare',
        at: '2026-12-18T01:00:01.000Z',
      });
      expect(bare.sequence).toBe(6);
      expect('data' in bare).toBe(false);
      expect('entityId' in bare).toBe(false);
      expect('revision' in bare).toBe(false);
      expect((await backend.ports.changes.list(WS)).map((record) => record.sequence)).toEqual([1, 2, 3, 4, 5, 6]);
    });

    it('purges by id, before timestamp and everything, with dry runs, tombstones and re-ingest', async () => {
      const backend = await open({ clock: sequenceClock('2026-12-18T00:00:00.000Z', 1000) });
      const a = await capture(backend, 'keep this alpha');
      const b = await capture(backend, 'remove this beta');
      const c = await capture(backend, 'keep gamma');
      expect(a.artifact.createdAt).toBe('2026-12-18T00:00:00.000Z');
      expect(b.artifact.createdAt).toBe('2026-12-18T00:00:01.000Z');
      expect(c.artifact.createdAt).toBe('2026-12-18T00:00:02.000Z');

      const dry = await backend.tessera.purge({ workspaceId: WS, principalId: PRINCIPAL, artifactIds: [b.artifact.id], dryRun: true });
      expect(dry).toEqual({ workspaceId: WS, dryRun: true, artifactsRemoved: 1, chunksRemoved: 0, bytesReleased: b.artifact.byteSize });
      expect((await backend.tessera.get({ workspaceId: WS, artifactId: b.artifact.id })).artifact.id).toBe(b.artifact.id);
      expect(await hitIds(backend, 'beta')).toEqual([b.artifact.id]);
      expect((await backend.ports.changes.list(WS)).map((record) => record.kind)).toEqual([
        'artifact.ingested',
        'artifact.ingested',
        'artifact.ingested',
      ]);
      expect((await backend.ports.ledger.list(WS)).some((entry) => entry.action === 'purged')).toBe(false);

      const real = await backend.tessera.purge({ workspaceId: WS, principalId: PRINCIPAL, artifactIds: [b.artifact.id] });
      expect(real).toEqual({ workspaceId: WS, dryRun: false, artifactsRemoved: 1, chunksRemoved: 1, bytesReleased: b.artifact.byteSize });
      await matchError(backend.tessera.get({ workspaceId: WS, artifactId: b.artifact.id }), 'NOT_FOUND');
      expect(await hitIds(backend, 'beta')).toEqual([]);
      expect((await backend.tessera.get({ workspaceId: WS, artifactId: a.artifact.id })).artifact.id).toBe(a.artifact.id);
      expect((await backend.tessera.get({ workspaceId: WS, artifactId: c.artifact.id })).artifact.id).toBe(c.artifact.id);
      expect((await backend.tessera.search({ workspaceId: WS, query: 'keep' })).hits).toHaveLength(2);
      const afterId = await backend.ports.changes.list(WS);
      expect(afterId.map((record) => record.kind)).toEqual(['artifact.ingested', 'artifact.ingested', 'artifact.ingested', 'artifact.purged']);
      expect(afterId[3]).toMatchObject({ kind: 'artifact.purged', entityId: b.artifact.id, revision: 1 });
      const purgedLedger = (await backend.ports.ledger.list(WS)).filter((entry) => entry.action === 'purged');
      expect(purgedLedger).toHaveLength(1);
      expect(purgedLedger[0]).toMatchObject({
        action: 'purged',
        outcome: 'ok',
        principalId: PRINCIPAL,
        artifactId: b.artifact.id,
        originalBytes: b.artifact.byteSize,
      });
      expect((await backend.tessera.stats({ workspaceId: WS })).bytes.stored).toBe(a.artifact.byteSize + c.artifact.byteSize);

      // `before` is strict: only artifacts created earlier than the timestamp are removed.
      const before = await backend.tessera.purge({
        workspaceId: WS,
        principalId: PRINCIPAL,
        before: '2026-12-18T00:00:02.000Z',
      });
      expect(before).toEqual({ workspaceId: WS, dryRun: false, artifactsRemoved: 1, chunksRemoved: 1, bytesReleased: a.artifact.byteSize });
      await matchError(backend.tessera.get({ workspaceId: WS, artifactId: a.artifact.id }), 'NOT_FOUND');
      expect(await hitIds(backend, 'alpha')).toEqual([]);
      expect(await hitIds(backend, 'gamma')).toEqual([c.artifact.id]);
      expect((await backend.ports.changes.list(WS)).map((record) => record.kind)).toEqual([
        'artifact.ingested',
        'artifact.ingested',
        'artifact.ingested',
        'artifact.purged',
        'artifact.purged',
      ]);

      const everythingDry = await backend.tessera.purge({ workspaceId: WS, principalId: PRINCIPAL, everything: true, dryRun: true });
      expect(everythingDry).toEqual({ workspaceId: WS, dryRun: true, artifactsRemoved: 1, chunksRemoved: 0, bytesReleased: c.artifact.byteSize });
      expect((await backend.tessera.get({ workspaceId: WS, artifactId: c.artifact.id })).artifact.id).toBe(c.artifact.id);

      const everything = await backend.tessera.purge({ workspaceId: WS, principalId: PRINCIPAL, everything: true });
      expect(everything).toEqual({ workspaceId: WS, dryRun: false, artifactsRemoved: 1, chunksRemoved: 1, bytesReleased: c.artifact.byteSize });
      await matchError(backend.tessera.get({ workspaceId: WS, artifactId: c.artifact.id }), 'NOT_FOUND');
      expect(await hitIds(backend, 'gamma')).toEqual([]);
      expect((await backend.tessera.stats({ workspaceId: WS })).counts.artifacts).toBe(0);
      expect((await backend.tessera.stats({ workspaceId: WS })).bytes.stored).toBe(0);
      expect((await backend.ports.changes.list(WS)).map((record) => record.sequence)).toEqual([1, 2, 3, 4, 5, 6]);

      const missing = await backend.tessera.purge({ workspaceId: WS, principalId: PRINCIPAL, artifactIds: ['art_missing'] });
      expect(missing).toEqual({ workspaceId: WS, dryRun: false, artifactsRemoved: 0, chunksRemoved: 0, bytesReleased: 0 });
      expect((await backend.ports.changes.list(WS)).map((record) => record.sequence)).toEqual([1, 2, 3, 4, 5, 6]);

      // Purging is complete: the same content can be ingested again and becomes searchable.
      const again = await capture(backend, 'keep gamma');
      expect(again.created).toBe(true);
      expect(again.artifact.id).toBe(c.artifact.id);
      expect(await hitIds(backend, 'gamma')).toEqual([c.artifact.id]);
      expect((await backend.ports.changes.list(WS)).map((record) => record.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    });

    it('requires a runner for analysis, passes the runner port and ingests output', async () => {
      const noRunner = await open();
      const seed = await capture(noRunner, 'data');
      await matchError(
        noRunner.tessera.analyze({
          workspaceId: WS,
          sessionId: SESSION,
          principalId: PRINCIPAL,
          artifactRefs: [{ workspaceId: WS, artifactId: seed.artifact.id }],
          language: 'javascript',
          code: 'return 1',
        }),
        'RUNNER_UNAVAILABLE',
      );
      expect((await noRunner.ports.artifacts.listByWorkspace(WS)).length).toBe(1);
      expect((await noRunner.ports.ledger.list(WS)).some((entry) => entry.action === 'analyzed')).toBe(false);

      const requests: unknown[] = [];
      const runner: Runner = {
        async run(request) {
          requests.push(request);
          return {
            output: [
              { kind: 'text', text: 'analysis result: answer is 42' },
              { kind: 'data', value: { answer: 42, artifacts: request.artifacts.length } },
            ],
            value: { answer: 42 },
          };
        },
      };
      const backend = await open({ runner });
      const input = await capture(backend, 'data for analysis');
      const result = await backend.tessera.analyze({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        artifactRefs: [{ workspaceId: WS, artifactId: input.artifact.id }],
        language: 'javascript',
        code: 'return 42',
        timeoutMs: 500,
        input: { hint: true },
      });
      expect(requests).toEqual([
        {
          workspaceId: WS,
          sessionId: SESSION,
          principalId: PRINCIPAL,
          artifacts: [
            {
              ref: { workspaceId: WS, artifactId: input.artifact.id },
              content: await backend.tessera.get({ workspaceId: WS, artifactId: input.artifact.id }),
            },
          ],
          language: 'javascript',
          code: 'return 42',
          timeoutMs: 500,
          input: { hint: true },
        },
      ]);
      expect(result.value).toEqual({ answer: 42 });
      expect(result.output).toEqual([
        { kind: 'text', text: 'analysis result: answer is 42' },
        { kind: 'data', value: { answer: 42, artifacts: 1 } },
      ]);
      expect(result.artifactId).toBeTypeOf('string');
      const outputContent = await backend.tessera.get({ workspaceId: WS, artifactId: result.artifactId! });
      expect(outputContent.artifact.origin.source).toEqual({ kind: 'analysis', name: 'analyze' });
      expect(outputContent.artifact.origin.sessionId).toBe(SESSION);
      expect(outputContent.artifact.blockKinds).toEqual(['text', 'data']);
      expect(await hitIds(backend, 'result', { limit: 50 })).toEqual([result.artifactId!]);
      const ledger = await backend.ports.ledger.list(WS);
      expect(ledger.map((entry) => entry.action)).toEqual(['captured', 'captured', 'analyzed']);
      expect(ledger[2]).toMatchObject({
        action: 'analyzed',
        outcome: 'ok',
        sessionId: SESSION,
        principalId: PRINCIPAL,
        artifactId: result.artifactId,
        detail: { artifactCount: 1, outputBlocks: 2 },
      });

      const emptyRunner: Runner = { async run() { return { output: [] }; } };
      const empty = await open({ runner: emptyRunner });
      const emptyInput = await capture(empty, 'seed for empty analysis');
      const emptyResult = await empty.tessera.analyze({
        workspaceId: WS,
        principalId: PRINCIPAL,
        artifactRefs: [{ workspaceId: WS, artifactId: emptyInput.artifact.id }],
        language: 'typescript',
        code: 'return undefined',
      });
      expect(emptyResult).toEqual({ output: [] });
      expect('value' in emptyResult).toBe(false);
      expect('artifactId' in emptyResult).toBe(false);
      expect((await empty.ports.artifacts.listByWorkspace(WS)).length).toBe(1);
      const emptyLedger = await empty.ports.ledger.list(WS);
      expect(emptyLedger.map((entry) => entry.action)).toEqual(['captured', 'analyzed']);
      expect(emptyLedger[1]).toMatchObject({ action: 'analyzed', detail: { artifactCount: 1, outputBlocks: 0 } });
      expect('artifactId' in emptyLedger[1]!).toBe(false);
      expect((await empty.ports.changes.list(WS)).map((record) => record.kind)).toEqual(['artifact.ingested']);

      // A raw Runner exception is wrapped as a typed INTERNAL TesseraError on both backends
      // (the SQLite store's operation wrapper and, after this lane, the core itself agree).
      const failingRunner: Runner = {
        async run() {
          throw new Error('runner exploded');
        },
      };
      const failing = await open({ runner: failingRunner });
      const failingSeed = await capture(failing, 'seed for failing runner');
      const failingChanges = (await failing.ports.changes.list(WS)).length;
      const failingLedger = (await failing.ports.ledger.list(WS)).length;
      const runnerError = await matchError(
        failing.tessera.analyze({
          workspaceId: WS,
          sessionId: SESSION,
          principalId: PRINCIPAL,
          artifactRefs: [{ workspaceId: WS, artifactId: failingSeed.artifact.id }],
          language: 'javascript',
          code: 'throw new Error("runner exploded")',
        }),
        'INTERNAL',
      );
      expect(runnerError.message).toMatch(/runner exploded/i);
      expect(runnerError.message).toMatch(/runner failed/i);
      expect((await failing.ports.changes.list(WS)).length).toBe(failingChanges);
      expect((await failing.ports.ledger.list(WS)).length).toBe(failingLedger);
      expect((await failing.tessera.search({ workspaceId: WS, query: 'analysis' })).hits).toEqual([]);

      await matchError(
        empty.tessera.analyze({
          workspaceId: WS,
          principalId: PRINCIPAL,
          artifactRefs: [{ workspaceId: WS, artifactId: 'art_missing' }],
          language: 'javascript',
          code: 'return 1',
        }),
        'NOT_FOUND',
      );
      expect((await empty.ports.changes.list(WS)).length).toBe(1);
    });

    it('reports doctor health and rejects invalid input with typed errors', async () => {
      const backend = await open();
      const report = await backend.tessera.doctor();
      expect(report.ok).toBe(true);
      expect(report.service).toBe('tessera');
      expect(report.apiVersion).toBe(TESSERA_API_VERSION);
      expect(report.checks.every((check) => check.ok)).toBe(true);
      const checks = new Map(report.checks.map((check) => [check.name, check]));
      expect(checks.get('api-version')).toMatchObject({ ok: true, detail: 'api 1' });
      expect(checks.get('model-version')).toMatchObject({ ok: true, detail: 'model 1' });
      for (const name of ['content-store', 'repository', 'search-index', 'change-log']) {
        expect(checks.get(name)?.ok, name).toBe(true);
        expect(checks.get(name)?.detail).toBeTruthy();
        expect(checks.get(name)?.detail).not.toBe('unknown');
      }
      const described = await backend.ports.describe?.();
      expect(described).toBeDefined();
      for (const value of Object.values(described ?? {})) {
        expect(typeof value).toBe('string');
        expect(value.length).toBeGreaterThan(0);
        expect(value).not.toBe('unknown');
      }

      const invalidIngest: Array<Parameters<Tessera['ingest']>[0]> = [
        { workspaceId: '', principalId: PRINCIPAL, source: { kind: 'tool', name: 'read' }, content: [{ kind: 'text', text: 'x' }] },
        { workspaceId: WS, principalId: '', source: { kind: 'tool', name: 'read' }, content: [{ kind: 'text', text: 'x' }] },
        { workspaceId: WS, principalId: PRINCIPAL, source: { kind: 'tool', name: ' ' }, content: [{ kind: 'text', text: 'x' }] },
        { workspaceId: WS, principalId: PRINCIPAL, source: undefined as never, content: [{ kind: 'text', text: 'x' }] },
        { workspaceId: WS, principalId: PRINCIPAL, source: { kind: 'tool', name: 'read' }, content: [] },
        { workspaceId: WS, principalId: PRINCIPAL, source: { kind: 'tool', name: 'read' }, content: [{ kind: 'image' } as never] },
        { workspaceId: WS, principalId: PRINCIPAL, source: { kind: 'tool', name: 'read' }, content: [{ kind: 'text', text: 5 } as never] },
        { workspaceId: WS, principalId: PRINCIPAL, source: { kind: 'tool', name: 'read' }, content: [{ kind: 'data' } as never] },
        { workspaceId: WS, principalId: PRINCIPAL, source: { kind: 'tool', name: 'read' }, content: [{ kind: 'binary', mediaType: '', byteSize: 1 }] },
        { workspaceId: WS, principalId: PRINCIPAL, source: { kind: 'tool', name: 'read' }, content: [{ kind: 'binary', mediaType: 'x', byteSize: -1 }] },
        { workspaceId: WS, principalId: PRINCIPAL, source: { kind: 'tool', name: 'read' }, content: [{ kind: 'binary', mediaType: 'x', byteSize: 1.5 }] },
      ];
      for (const input of invalidIngest) {
        await matchError(backend.tessera.ingest(input), 'INVALID_ARGUMENT');
      }

      await matchError(backend.tessera.search({ workspaceId: '', query: 'x' }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.search({ workspaceId: WS, query: '   ' }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.search({ workspaceId: WS } as never), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.get({ workspaceId: WS, artifactId: 'art_missing' }), 'NOT_FOUND');
      await matchError(backend.tessera.get({ workspaceId: OTHER_WS, artifactId: 'art_missing' }), 'NOT_FOUND');
      await matchError(backend.tessera.get({ workspaceId: '', artifactId: 'art_missing' }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.get({ workspaceId: WS, artifactId: '' }), 'INVALID_ARGUMENT');

      const { artifact } = await capture(backend, 'range checks');
      await matchError(backend.tessera.get({ workspaceId: WS, artifactId: artifact.id }, { fromBlock: -1 }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.get({ workspaceId: WS, artifactId: artifact.id }, { fromBlock: 0.5 }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.get({ workspaceId: WS, artifactId: artifact.id }, { fromBlock: 0, toBlockExclusive: 2 }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.get({ workspaceId: OTHER_WS, artifactId: artifact.id }), 'NOT_FOUND');

      await matchError(backend.tessera.saveCheckpoint({ workspaceId: WS, sessionId: '', principalId: PRINCIPAL, items: [] }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.saveCheckpoint({ workspaceId: WS, sessionId: SESSION, principalId: '', items: [] }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.saveCheckpoint({ workspaceId: WS, sessionId: SESSION, principalId: PRINCIPAL, items: 'x' as never }), 'INVALID_ARGUMENT');
      await matchError(
        backend.tessera.saveCheckpoint({ workspaceId: WS, sessionId: SESSION, principalId: PRINCIPAL, title: 5 as never, items: [] }),
        'INVALID_ARGUMENT',
      );
      await matchError(
        backend.tessera.saveCheckpoint({ workspaceId: WS, sessionId: SESSION, principalId: PRINCIPAL, items: [{ id: '', kind: 'goal', text: 'x' }] }),
        'INVALID_ARGUMENT',
      );
      await matchError(
        backend.tessera.saveCheckpoint({ workspaceId: WS, sessionId: SESSION, principalId: PRINCIPAL, items: [{ id: 'i', kind: 'goal', text: ' ' }] }),
        'INVALID_ARGUMENT',
      );
      await matchError(
        backend.tessera.saveCheckpoint({
          workspaceId: WS,
          sessionId: SESSION,
          principalId: PRINCIPAL,
          items: [{ id: 'i', kind: 'bogus' as never, text: 'x' }],
        }),
        'INVALID_ARGUMENT',
      );
      await matchError(
        backend.tessera.saveCheckpoint({
          workspaceId: WS,
          sessionId: SESSION,
          principalId: PRINCIPAL,
          items: [{ id: 'i', kind: 'fact', text: 'x', evidence: [{ artifactId: '', blockIndex: 0, start: 0, end: 1 }] }],
        }),
        'INVALID_ARGUMENT',
      );
      await matchError(
        backend.tessera.saveCheckpoint({
          workspaceId: WS,
          sessionId: SESSION,
          principalId: PRINCIPAL,
          items: [{ id: 'i', kind: 'fact', text: 'x', evidence: [{ artifactId: 'art_x', start: 5, end: 2 }] }],
        }),
        'INVALID_ARGUMENT',
      );
      await matchError(
        backend.tessera.saveCheckpoint({
          workspaceId: WS,
          sessionId: SESSION,
          principalId: PRINCIPAL,
          items: [{ id: 'i', kind: 'fact', text: 'x', evidence: [{ artifactId: 'art_x', blockIndex: -1 }] }],
        }),
        'INVALID_ARGUMENT',
      );
      await matchError(
        backend.tessera.saveCheckpoint({
          workspaceId: WS,
          sessionId: SESSION,
          principalId: PRINCIPAL,
          items: Array.from({ length: 101 }, (_, index) => ({ id: `i${index}`, kind: 'goal' as const, text: 'x' })),
        }),
        'LIMIT_EXCEEDED',
      );
      await matchError(
        backend.tessera.saveCheckpoint({
          workspaceId: WS,
          sessionId: SESSION,
          principalId: PRINCIPAL,
          items: [{ id: 'i', kind: 'goal', text: 'x'.repeat(16_001) }],
        }),
        'LIMIT_EXCEEDED',
      );

      await matchError(backend.tessera.record({ workspaceId: '', action: 'retrieved' }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.record({ workspaceId: WS } as never), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.record({ workspaceId: WS, action: 'retrieved', originalBytes: -1 }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.record({ workspaceId: WS, action: 'retrieved', displayedBytes: -1 }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.record({ workspaceId: WS, action: 'retrieved', avoidedTokensEstimate: -1 }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.record({ workspaceId: WS, action: 'retrieved', retrievalTokensEstimate: -1 }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.record({ workspaceId: WS, action: 'retrieved', durationMs: -0.5 }), 'INVALID_ARGUMENT');

      await matchError(backend.tessera.purge({ workspaceId: WS, principalId: PRINCIPAL }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.purge({ workspaceId: WS, principalId: PRINCIPAL, artifactIds: [] }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.purge({ workspaceId: WS, principalId: '' }), 'INVALID_ARGUMENT');
      await matchError(backend.tessera.purge({ workspaceId: '', principalId: PRINCIPAL, everything: true }), 'INVALID_ARGUMENT');

      await matchError(
        backend.tessera.analyze({ workspaceId: WS, principalId: PRINCIPAL, artifactRefs: [], language: 'javascript', code: 'return 1' }),
        'INVALID_ARGUMENT',
      );
      await matchError(
        backend.tessera.analyze({
          workspaceId: WS,
          principalId: PRINCIPAL,
          artifactRefs: [{ workspaceId: WS, artifactId: artifact.id }],
          language: 'javascript',
          code: '',
        }),
        'INVALID_ARGUMENT',
      );
      await matchError(
        backend.tessera.analyze({
          workspaceId: WS,
          principalId: '',
          artifactRefs: [{ workspaceId: WS, artifactId: artifact.id }],
          language: 'javascript',
          code: 'return 1',
        }),
        'INVALID_ARGUMENT',
      );

      // Failed operations must not have corrupted the store.
      expect((await backend.tessera.doctor()).ok).toBe(true);
      expect((await backend.tessera.get({ workspaceId: WS, artifactId: artifact.id })).artifact.id).toBe(artifact.id);
      expect((await backend.tessera.stats({ workspaceId: WS })).counts.captures).toBe(1);
    });

    it('fulfils the ContentStore and ArtifactRepository port contracts', async () => {
      const backend = await open();
      const blocks: ContentBlock[] = [
        { kind: 'text', text: 'port content alpha' },
        { kind: 'data', value: { a: 1 } },
        { kind: 'binary', mediaType: 'application/octet-stream', byteSize: 4, name: 'b.bin' },
      ];
      const hash = await sha256Hex(canonicalContent(blocks));
      const metrics = measureContent(blocks);
      const stored: StoredContent = {
        key: `${WS}:${hash}`,
        workspaceId: WS,
        contentHash: hash,
        blocks,
        byteSize: metrics.byteSize,
      };
      const otherStored: StoredContent = {
        key: `${OTHER_WS}:${hash}`,
        workspaceId: OTHER_WS,
        contentHash: hash,
        blocks,
        byteSize: metrics.byteSize,
      };

      expect(await backend.ports.contentStore.put(stored)).toEqual({ created: true });
      expect(await backend.ports.contentStore.put(stored)).toEqual({ created: false });
      // Content is immutable for a key: replaying a different payload under the same key does not overwrite it.
      expect(
        await backend.ports.contentStore.put({ ...stored, blocks: [{ kind: 'text', text: 'changed' }], byteSize: 7 }),
      ).toEqual({ created: false });
      const loaded = await backend.ports.contentStore.get(stored.key);
      expect(loaded).toEqual(stored);
      (loaded!.blocks[0] as { text: string }).text = 'mutated by caller';
      expect(await backend.ports.contentStore.get(stored.key)).toEqual(stored);

      expect(await backend.ports.contentStore.put(otherStored)).toEqual({ created: true });
      expect(await backend.ports.contentStore.get(otherStored.key)).toEqual(otherStored);
      expect(await backend.ports.contentStore.get(`${WS}:missing`)).toBeUndefined();

      await backend.ports.contentStore.delete(stored.key);
      expect(await backend.ports.contentStore.get(stored.key)).toBeUndefined();
      await backend.ports.contentStore.delete(stored.key);
      expect(await backend.ports.contentStore.get(otherStored.key)).toEqual(otherStored);
      await backend.ports.contentStore.delete(otherStored.key);
      expect(await backend.ports.contentStore.get(otherStored.key)).toBeUndefined();

      const origin = (workspaceId: string, sessionId?: string) => ({
        workspaceId,
        ...(sessionId === undefined ? {} : { sessionId }),
        principalId: PRINCIPAL,
        source: { kind: 'tool' as const, name: 'port', callId: 'port_call' },
        createdAt: '2026-12-18T00:00:00.000Z',
      });
      const a1: Artifact = {
        id: 'art_port_a',
        workspaceId: WS,
        contentHash: 'hash_a',
        byteSize: 10,
        estimatedTokens: 3,
        blockKinds: ['text'],
        hasStructuredData: false,
        hasBinary: false,
        origin: origin(WS, SESSION),
        searchable: true,
        createdAt: '2026-12-18T00:00:01.000Z',
      };
      const a2: Artifact = {
        ...a1,
        id: 'art_port_b',
        contentHash: 'hash_b',
        origin: origin(WS),
        createdAt: '2026-12-18T00:00:02.000Z',
        searchable: false,
      };
      const other: Artifact = {
        ...a1,
        id: 'art_port_c',
        workspaceId: OTHER_WS,
        contentHash: 'hash_a',
        origin: origin(OTHER_WS),
      };

      await backend.ports.artifacts.save(a2);
      await backend.ports.artifacts.save(a1);
      await backend.ports.artifacts.save(other);
      expect(await backend.ports.artifacts.get(WS, a1.id)).toEqual(a1);
      expect(await backend.ports.artifacts.get(WS, 'art_missing')).toBeUndefined();
      expect(await backend.ports.artifacts.get(OTHER_WS, a1.id)).toBeUndefined();
      expect(await backend.ports.artifacts.findByHash(WS, 'hash_a')).toEqual(a1);
      expect(await backend.ports.artifacts.findByHash(WS, 'hash_missing')).toBeUndefined();
      expect(await backend.ports.artifacts.findByHash(OTHER_WS, 'hash_a')).toEqual(other);
      expect(await backend.ports.artifacts.listByWorkspace(WS)).toEqual([a1, a2]);
      expect(await backend.ports.artifacts.listByWorkspace(OTHER_WS)).toEqual([other]);
      expect(await backend.ports.artifacts.listByWorkspace('ws_unknown')).toEqual([]);

      // Saving an existing artifact id updates it in place (same identity, new mutable flag).
      await backend.ports.artifacts.save({ ...a2, searchable: true });
      expect(await backend.ports.artifacts.get(WS, a2.id)).toEqual({ ...a2, searchable: true });
      expect((await backend.ports.artifacts.listByWorkspace(WS)).map((artifact) => artifact.id)).toEqual([a1.id, a2.id]);

      expect(await backend.ports.artifacts.delete(WS, a1.id)).toBe(true);
      expect(await backend.ports.artifacts.get(WS, a1.id)).toBeUndefined();
      expect(await backend.ports.artifacts.findByHash(WS, 'hash_a')).toBeUndefined();
      expect(await backend.ports.artifacts.delete(WS, a1.id)).toBe(false);
      expect(await backend.ports.artifacts.listByWorkspace(WS)).toHaveLength(1);
      expect(await backend.ports.artifacts.get(OTHER_WS, other.id)).toEqual(other);
      expect(await backend.ports.artifacts.delete(OTHER_WS, other.id)).toBe(true);
    });

    it('fulfils the CheckpointRepository port contract: conflicts, versions and session deletion', async () => {
      const backend = await open();
      const make = (sessionId: string, id: string, revision: number, extra: Partial<Checkpoint> = {}): Checkpoint => ({
        id,
        workspaceId: WS,
        sessionId,
        revision,
        items: [{ id: `item_${revision}`, kind: 'decision', text: `rev ${revision}`, evidence: [{ artifactId: 'art_x', blockIndex: 0, start: 0, end: 2 }] }],
        createdBy: PRINCIPAL,
        createdAt: '2026-12-18T00:00:00.000Z',
        updatedAt: `2026-12-18T00:00:0${revision}.000Z`,
        ...extra,
      });

      expect(await backend.ports.checkpoints.latest({ workspaceId: WS, sessionId: SESSION })).toBeUndefined();
      expect(await backend.ports.checkpoints.listVersions({ workspaceId: WS, sessionId: SESSION })).toEqual([]);
      expect(await backend.ports.checkpoints.get(WS, 'ckpt_missing')).toBeUndefined();

      const cp1 = make(SESSION, 'ckpt_port_1', 1);
      const cp2 = make(SESSION, 'ckpt_port_2', 2, { previousCheckpointId: cp1.id, title: 'Second revision' });
      await backend.ports.checkpoints.save(cp1, 0);
      expect(await backend.ports.checkpoints.latest({ workspaceId: WS, sessionId: SESSION })).toEqual(cp1);
      await matchError(backend.ports.checkpoints.save(cp2, 0), 'CONFLICT');
      await matchError(backend.ports.checkpoints.save(cp2, 2), 'CONFLICT');
      await backend.ports.checkpoints.save(cp2, 1);
      expect(await backend.ports.checkpoints.latest({ workspaceId: WS, sessionId: SESSION })).toEqual(cp2);
      expect(await backend.ports.checkpoints.get(WS, cp2.id)).toEqual(cp2);
      expect(await backend.ports.checkpoints.get(OTHER_WS, cp2.id)).toBeUndefined();

      const cp3 = make(SESSION, 'ckpt_port_3', 3);
      await matchError(backend.ports.checkpoints.save(cp3, 1), 'CONFLICT');
      await matchError(backend.ports.checkpoints.save(cp3, 0), 'CONFLICT');
      expect((await backend.ports.checkpoints.listVersions({ workspaceId: WS, sessionId: SESSION })).map((item) => item.revision)).toEqual([1, 2]);
      await backend.ports.checkpoints.save(cp3, 2);
      expect((await backend.ports.checkpoints.listVersions({ workspaceId: WS, sessionId: SESSION })).map((item) => item.revision)).toEqual([1, 2, 3]);
      expect((await backend.ports.checkpoints.listVersions({ workspaceId: WS, sessionId: SESSION })).map((item) => item.id)).toEqual([
        cp1.id,
        cp2.id,
        cp3.id,
      ]);
      expect(await backend.ports.checkpoints.latest({ workspaceId: WS, sessionId: 'session_other' })).toBeUndefined();
      expect(await backend.ports.checkpoints.latest({ workspaceId: OTHER_WS, sessionId: SESSION })).toBeUndefined();

      const otherSession = make('session_other', 'ckpt_port_other', 1);
      await backend.ports.checkpoints.save(otherSession, 0);
      expect(await backend.ports.checkpoints.get(WS, otherSession.id)).toEqual(otherSession);
      expect(await backend.ports.checkpoints.latest({ workspaceId: WS, sessionId: 'session_other' })).toEqual(otherSession);

      expect(await backend.ports.checkpoints.deleteSession({ workspaceId: WS, sessionId: SESSION })).toBe(3);
      expect(await backend.ports.checkpoints.latest({ workspaceId: WS, sessionId: SESSION })).toBeUndefined();
      expect(await backend.ports.checkpoints.listVersions({ workspaceId: WS, sessionId: SESSION })).toEqual([]);
      expect(await backend.ports.checkpoints.get(WS, cp2.id)).toBeUndefined();
      expect(await backend.ports.checkpoints.deleteSession({ workspaceId: WS, sessionId: SESSION })).toBe(0);
      expect(await backend.ports.checkpoints.latest({ workspaceId: WS, sessionId: 'session_other' })).toEqual(otherSession);
    });

    it('fulfils the SearchIndex port contract: index, re-index, deleteByArtifact and deleteWorkspace', async () => {
      const backend = await open();
      const makeChunk = (id: string, artifactId: string, ordinal: number, text: string, extra: Partial<ChunkRecord> = {}): ChunkRecord => ({
        id,
        workspaceId: WS,
        artifactId,
        ordinal,
        text,
        sourcePath: ['blocks', 0],
        start: 0,
        end: Array.from(text).length,
        source: { kind: 'tool', name: 'port', callId: 'chunk_call' },
        createdAt: '2026-12-18T00:00:00.000Z',
        ...extra,
      });
      const c1 = makeChunk('art_port_1:0', 'art_port_1', 0, 'alpha beta port-chunk', { sessionId: SESSION });
      const c2 = makeChunk('art_port_1:1', 'art_port_1', 1, 'gamma delta', { sessionId: SESSION });
      const c3 = makeChunk('art_port_2:0', 'art_port_2', 0, 'alpha omega', { sessionId: OTHER_SESSION });
      const c4 = makeChunk('art_port_3:0', 'art_port_3', 0, 'alpha other workspace', { workspaceId: OTHER_WS, sessionId: SESSION });
      await backend.ports.search.indexChunks([c1, c2, c3, c4]);

      const all = await backend.ports.search.search({ workspaceId: WS, query: 'alpha', limit: 10, maxSnippetChars: 400 });
      expect(all.truncated).toBe(false);
      expect(sortedArtifactIds(all.hits)).toEqual(['art_port_1', 'art_port_2']);
      const hit = all.hits.find((item) => item.chunkId === c1.id)!;
      expect(hit).toEqual({
        chunkId: c1.id,
        artifactId: 'art_port_1',
        sessionId: SESSION,
        ordinal: 0,
        score: hit.score,
        snippet: c1.text,
        sourcePath: ['blocks', 0],
        start: 0,
        end: Array.from(c1.text).length,
        source: c1.source,
        createdAt: c1.createdAt,
      });
      expect(hit.score).toBeGreaterThan(0);

      expect(sortedArtifactIds((await backend.ports.search.search({ workspaceId: WS, query: 'alpha', limit: 10, artifactIds: ['art_port_1'] })).hits)).toEqual([
        'art_port_1',
      ]);
      expect(sortedArtifactIds((await backend.ports.search.search({ workspaceId: WS, query: 'alpha', limit: 10, sessionId: OTHER_SESSION })).hits)).toEqual([
        'art_port_2',
      ]);
      expect((await backend.ports.search.search({ workspaceId: WS, query: 'alpha', limit: 10, artifactIds: [] })).hits).toEqual([]);
      expect(sortedArtifactIds((await backend.ports.search.search({ workspaceId: WS, query: 'alpha', limit: 1 })).hits)).toHaveLength(1);
      expect((await backend.ports.search.search({ workspaceId: WS, query: 'alpha', limit: 1 })).truncated).toBe(true);
      expect(sortedArtifactIds((await backend.ports.search.search({ workspaceId: OTHER_WS, query: 'alpha', limit: 10 })).hits)).toEqual(['art_port_3']);
      for (const query of ['***', '   ', '---', '']) {
        expect(await backend.ports.search.search({ workspaceId: WS, query, limit: 10 })).toEqual({ hits: [], truncated: false });
      }

      // Re-indexing the same chunk id replaces its indexed text.
      const c1Updated = makeChunk('art_port_1:0', 'art_port_1', 0, 'alpha zeta updated', { sessionId: SESSION });
      await backend.ports.search.indexChunks([c1Updated]);
      expect(sortedArtifactIds((await backend.ports.search.search({ workspaceId: WS, query: 'zeta', limit: 10 })).hits)).toEqual(['art_port_1']);
      expect((await backend.ports.search.search({ workspaceId: WS, query: 'beta', limit: 10 })).hits).toEqual([]);
      expect(sortedArtifactIds((await backend.ports.search.search({ workspaceId: WS, query: 'alpha', limit: 10 })).hits)).toEqual([
        'art_port_1',
        'art_port_2',
      ]);
      expect((await backend.ports.search.search({ workspaceId: WS, query: 'zeta', limit: 10 })).hits[0]!.snippet).toContain('zeta');

      expect(await backend.ports.search.deleteByArtifact(WS, 'art_port_1')).toBe(2);
      expect(sortedArtifactIds((await backend.ports.search.search({ workspaceId: WS, query: 'alpha', limit: 10 })).hits)).toEqual(['art_port_2']);
      expect((await backend.ports.search.search({ workspaceId: WS, query: 'zeta', limit: 10 })).hits).toEqual([]);
      expect(await backend.ports.search.deleteByArtifact(WS, 'art_port_1')).toBe(0);
      expect(await backend.ports.search.deleteByArtifact(OTHER_WS, 'art_port_2')).toBe(0);

      expect(await backend.ports.search.deleteWorkspace(WS)).toBe(1);
      expect((await backend.ports.search.search({ workspaceId: WS, query: 'alpha', limit: 10 })).hits).toEqual([]);
      expect(sortedArtifactIds((await backend.ports.search.search({ workspaceId: OTHER_WS, query: 'alpha', limit: 10 })).hits)).toEqual(['art_port_3']);
      expect(await backend.ports.search.deleteWorkspace(WS)).toBe(0);
      expect(await backend.ports.search.deleteWorkspace(OTHER_WS)).toBe(1);
      expect((await backend.ports.search.search({ workspaceId: OTHER_WS, query: 'alpha', limit: 10 })).hits).toEqual([]);
    });
  });
}
