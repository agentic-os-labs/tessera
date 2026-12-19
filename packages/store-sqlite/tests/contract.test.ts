import { describe, expect, it } from 'vitest';
import {
  createInMemoryTessera,
  type ContentBlock,
  type SearchHit,
  type SourceRef,
} from '@agenticos/tessera-core';
import { createSqliteTessera, type SqliteTesseraHandle } from '../src/index.js';
import {
  defineContractSuite,
  type ContractBackend,
  type ContractBackendFactory,
} from './contract-suite.js';
import { makeTempDir, removeDir, sequenceClock, sequenceIds } from './helpers.js';

const memoryFactory: ContractBackendFactory = async (options = {}): Promise<ContractBackend> => {
  const handle = createInMemoryTessera(options);
  return {
    name: 'in-memory',
    tessera: handle.tessera,
    ports: handle.ports,
    close: async () => {
      await handle.close();
    },
  };
};

const sqliteFactory: ContractBackendFactory = async (options = {}): Promise<ContractBackend> => {
  const dataDir = makeTempDir('tessera-contract-');
  try {
    const handle = createSqliteTessera({ dataDir, ...options });
    return {
      name: 'sqlite',
      tessera: handle.tessera,
      ports: handle.ports,
      close: async () => {
        await handle.close();
        removeDir(dataDir);
      },
    };
  } catch (error) {
    removeDir(dataDir);
    throw error;
  }
};

defineContractSuite('Tessera contract — in-memory reference', memoryFactory);
defineContractSuite('Tessera contract — SQLite store', sqliteFactory);

const WS = 'ws_cross';
const OTHER_WS = 'ws_cross_other';
const PRINCIPAL = 'user_cross';
const SESSION = 'session_cross';
const OTHER_SESSION = 'session_other';

interface CorpusItem {
  workspaceId: string;
  sessionId?: string;
  content: ContentBlock[];
}

function corpus(): CorpusItem[] {
  const text = (value: string): ContentBlock[] => [{ kind: 'text', text: value }];
  return [
    { workspaceId: WS, sessionId: SESSION, content: text('The invoice total is 420.00 CAD for account northwind.') },
    { workspaceId: WS, sessionId: SESSION, content: text('northwind quarterly report and a second invoice line') },
    { workspaceId: WS, sessionId: OTHER_SESSION, content: text('plain invoice record without the other term') },
    {
      workspaceId: WS,
      sessionId: OTHER_SESSION,
      content: text('alpha and beta notes; path: value* (group) foo_bar café CAFÉ'),
    },
    {
      workspaceId: WS,
      sessionId: SESSION,
      content: [{ kind: 'data', value: { label: 'structured-only-token', rows: 3, nested: { ok: true } } }],
    },
    { workspaceId: WS, sessionId: OTHER_SESSION, content: text('gamma or delta with "quoted" text and NOT NEAR words') },
    { workspaceId: WS, sessionId: SESSION, content: text('prefix 😀😀 数据 marker-target 中文 suffix café') },
    {
      workspaceId: WS,
      sessionId: SESSION,
      content: text(`${'alpha beta '.repeat(300)}longmarker ${'omega delta '.repeat(100)}`),
    },
    { workspaceId: OTHER_WS, sessionId: SESSION, content: text('northwind in another workspace') },
  ];
}

const QUERIES = [
  'northwind',
  'invoice',
  'northwind invoice',
  'NORTHWIND',
  'north',
  'invoic',
  'northwind invoice',
  'structured-only-token',
  'foo_bar',
  'foo*',
  '420.00',
  'AND',
  'OR',
  'NOT NEAR',
  '"quoted"',
  'café',
  'CAFÉ',
  '数据',
  '中文',
  'alpha beta',
  'marker',
  'longmarker',
  'path: value*',
  '(group)',
  '***',
  '---',
  'nonexistentterm',
  'northwind OR',
] as const;

function normalized(hits: SearchHit[]): Array<Omit<SearchHit, 'score'>> {
  return hits
    .map(({ score: _score, ...rest }) => rest)
    .sort((left, right) => left.chunkId.localeCompare(right.chunkId));
}

/**
 * Cross-backend equivalence: the same corpus, queries, checkpoints, checkpoint conflicts,
 * purge and stats executed against the fake and the SQLite store must produce the same
 * artifacts, hits, snippets, locators, records and reports. Only ranking scores may differ.
 */
describe('fake and SQLite store are interchangeable at the core contract', () => {
  it('produces identical hits, snippets, locators, checkpoints, changes, ledger and stats', async () => {
    const dir = makeTempDir('tessera-cross-');
    const memory = createInMemoryTessera({ clock: sequenceClock(), ids: sequenceIds() });
    let sqlite: SqliteTesseraHandle | undefined;
    try {
      sqlite = createSqliteTessera({ dataDir: dir, clock: sequenceClock(), ids: sequenceIds() });

      // Ingest the same corpus into both stores and compare result objects.
      const artifacts: Array<{ workspaceId: string; artifactId: string }> = [];
      for (const [index, item] of corpus().entries()) {
        const source: SourceRef = { kind: 'tool', name: 'corpus', callId: `call_${index}` };
        const input = {
          workspaceId: item.workspaceId,
          ...(item.sessionId === undefined ? {} : { sessionId: item.sessionId }),
          principalId: PRINCIPAL,
          source,
          content: item.content,
        };
        const fromMemory = await memory.tessera.ingest(input);
        const fromSqlite = await sqlite.tessera.ingest(input);
        expect(fromSqlite).toEqual(fromMemory);
        expect(fromMemory.created).toBe(true);
        artifacts.push({ workspaceId: item.workspaceId, artifactId: fromMemory.artifact.id });
      }

      const assertSearchParity = async (
        query: string,
        extra: { workspaceId?: string; sessionId?: string; artifactIds?: string[]; maxSnippetChars?: number } = {},
      ) => {
        const request = {
          workspaceId: extra.workspaceId ?? WS,
          query,
          limit: 50,
          maxSnippetChars: extra.maxSnippetChars ?? 120,
          ...(extra.sessionId === undefined ? {} : { sessionId: extra.sessionId }),
          ...(extra.artifactIds === undefined ? {} : { artifactIds: extra.artifactIds }),
        };
        const fromMemory = await memory.tessera.search(request);
        const fromSqlite = await sqlite!.tessera.search(request);
        expect(normalized(fromSqlite.hits), `query ${JSON.stringify(query)}`).toEqual(normalized(fromMemory.hits));
        expect(fromSqlite.truncated, `truncated ${JSON.stringify(query)}`).toBe(fromMemory.truncated);
        expect(fromSqlite.estimatedTokens, `estimatedTokens ${JSON.stringify(query)}`).toBe(fromMemory.estimatedTokens);
        for (const hit of [...fromMemory.hits, ...fromSqlite.hits]) {
          expect(Number.isFinite(hit.score)).toBe(true);
          expect(hit.score).toBeGreaterThan(0);
        }
        return { fromMemory, fromSqlite };
      };

      const nonEmpty = new Set<string>();
      for (const query of QUERIES) {
        const { fromMemory } = await assertSearchParity(query);
        if (fromMemory.hits.length > 0) nonEmpty.add(query);
      }
      for (const query of ['northwind', 'invoice', 'north', 'invoic', 'structured-only-token', 'foo_bar', 'café', '数据', 'alpha beta', 'marker', 'longmarker', 'AND', 'OR', 'NOT NEAR']) {
        expect(nonEmpty.has(query), `expected query ${JSON.stringify(query)} to match`).toBe(true);
      }
      for (const query of ['***', '---', 'nonexistentterm']) {
        expect(nonEmpty.has(query), `expected query ${JSON.stringify(query)} to match nothing`).toBe(false);
      }
      await assertSearchParity('northwind', { workspaceId: OTHER_WS });
      await assertSearchParity('invoice', { sessionId: OTHER_SESSION });
      await assertSearchParity('alpha', { sessionId: SESSION });
      await assertSearchParity('invoice', { artifactIds: [artifacts[0]!.artifactId, artifacts[2]!.artifactId] });
      await assertSearchParity('longmarker', { maxSnippetChars: 80 });
      await assertSearchParity('café');
      const long = await assertSearchParity('longmarker');
      // Overlap can place the marker in two adjacent chunks; every hit must be exact and bounded.
      expect(long.fromSqlite.hits.length).toBeGreaterThanOrEqual(1);
      expect(long.fromSqlite.hits.length).toBeLessThanOrEqual(2);
      for (const hit of long.fromSqlite.hits) {
        expect(hit.snippet).toContain('longmarker');
        expect(Array.from(hit.snippet).length).toBeLessThanOrEqual(122);
      }

      // Retrieval parity for every artifact.
      for (const ref of artifacts) {
        expect(await sqlite.tessera.get(ref)).toEqual(await memory.tessera.get(ref));
      }

      // Checkpoint parity, including revision conflicts and evidence locators.
      const evidence = {
        artifactId: artifacts[7]!.artifactId,
        blockIndex: 0,
        path: ['blocks', 0],
        start: 0,
        end: 11,
        note: 'long text start',
      };
      const checkpointInput = (expectedRevision?: number, title?: string, items = [{ id: 'g1', kind: 'goal' as const, text: 'Cross backend parity', evidence: [evidence] }]) => ({
        workspaceId: WS,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
        ...(title === undefined ? {} : { title }),
        items,
      });
      const cp1Memory = await memory.tessera.saveCheckpoint(checkpointInput(undefined, 'Goal'));
      const cp1Sqlite = await sqlite.tessera.saveCheckpoint(checkpointInput(undefined, 'Goal'));
      expect(cp1Sqlite).toEqual(cp1Memory);
      const cp2Memory = await memory.tessera.saveCheckpoint(checkpointInput(1, 'Second', []));
      const cp2Sqlite = await sqlite.tessera.saveCheckpoint(checkpointInput(1, 'Second', []));
      expect(cp2Sqlite).toEqual(cp2Memory);

      for (const backend of [memory.tessera, sqlite.tessera]) {
        await expect(backend.saveCheckpoint(checkpointInput(0, 'Stale'))).rejects.toMatchObject({ code: 'CONFLICT' });
        await expect(backend.saveCheckpoint(checkpointInput(undefined, 'Missing revision'))).rejects.toMatchObject({ code: 'CONFLICT' });
      }
      expect(await sqlite.tessera.loadCheckpoint({ workspaceId: WS, sessionId: SESSION })).toEqual(
        await memory.tessera.loadCheckpoint({ workspaceId: WS, sessionId: SESSION }),
      );
      expect(await sqlite.ports.checkpoints.listVersions({ workspaceId: WS, sessionId: SESSION })).toEqual(
        await memory.ports.checkpoints.listVersions({ workspaceId: WS, sessionId: SESSION }),
      );

      // Change log, ledger and stats parity before purge.
      expect(await sqlite.ports.changes.list(WS)).toEqual(await memory.ports.changes.list(WS));
      expect(await sqlite.ports.changes.list(OTHER_WS)).toEqual(await memory.ports.changes.list(OTHER_WS));
      expect(await sqlite.ports.ledger.list(WS)).toEqual(await memory.ports.ledger.list(WS));
      expect(await sqlite.tessera.stats({ workspaceId: WS })).toEqual(await memory.tessera.stats({ workspaceId: WS }));
      expect(await sqlite.tessera.stats({ workspaceId: OTHER_WS })).toEqual(await memory.tessera.stats({ workspaceId: OTHER_WS }));

      // Purge parity (the tombstone, ledger entry and report must match) and post-purge parity.
      const purgeRequest = { workspaceId: WS, principalId: PRINCIPAL, artifactIds: [artifacts[2]!.artifactId] };
      const purgeMemory = await memory.tessera.purge(purgeRequest);
      const purgeSqlite = await sqlite.tessera.purge(purgeRequest);
      expect(purgeSqlite).toEqual(purgeMemory);
      expect(purgeSqlite.artifactsRemoved).toBe(1);
      await expect(sqlite.tessera.get({ workspaceId: WS, artifactId: artifacts[2]!.artifactId })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await assertSearchParity('invoice');
      await assertSearchParity('northwind invoice');
      await assertSearchParity('northwind', { workspaceId: OTHER_WS });
      expect(await sqlite.ports.changes.list(WS)).toEqual(await memory.ports.changes.list(WS));
      expect(await sqlite.ports.ledger.list(WS)).toEqual(await memory.ports.ledger.list(WS));
      expect(await sqlite.tessera.stats({ workspaceId: WS })).toEqual(await memory.tessera.stats({ workspaceId: WS }));
    } finally {
      await memory.close();
      if (sqlite !== undefined) await sqlite.close();
      removeDir(dir);
    }
  });

  it('orders results identically on an agreeing equal-length corpus (term frequency)', async () => {
    const dir = makeTempDir('tessera-order-');
    const memory = createInMemoryTessera({ clock: sequenceClock(), ids: sequenceIds() });
    let sqlite: SqliteTesseraHandle | undefined;
    try {
      sqlite = createSqliteTessera({ dataDir: dir, clock: sequenceClock(), ids: sequenceIds() });
      const entries: Array<{ label: string; id: string }> = [];
      const corpus: Array<[string, string]> = [
        ['tf1', 'alpha xxxx xxxx xxxx'],
        ['tf2', 'alpha alpha xxxx xxxx'],
        ['tf3', 'alpha alpha alpha xxxx'],
      ];
      for (const [label, text] of corpus) {
        const input = {
          workspaceId: WS,
          sessionId: SESSION,
          principalId: PRINCIPAL,
          source: { kind: 'tool' as const, name: label },
          content: [{ kind: 'text' as const, text }],
        };
        const fromMemory = await memory.tessera.ingest(input);
        const fromSqlite = await sqlite.tessera.ingest(input);
        expect(fromSqlite.artifact.id).toBe(fromMemory.artifact.id);
        entries.push({ label, id: fromMemory.artifact.id });
      }
      // Equal token count (4), higher term frequency wins in both occurrence-count and BM25 ranking.
      const expectedOrder = [entries[2]!.id, entries[1]!.id, entries[0]!.id];
      for (const limit of [1, 2, 3, 10]) {
        const fromMemory = await memory.tessera.search({ workspaceId: WS, query: 'alpha', limit });
        const fromSqlite = await sqlite.tessera.search({ workspaceId: WS, query: 'alpha', limit });
        expect(fromMemory.hits.map((hit) => hit.artifactId), `memory limit ${limit}`).toEqual(expectedOrder.slice(0, limit));
        expect(fromSqlite.hits.map((hit) => hit.artifactId), `sqlite limit ${limit}`).toEqual(expectedOrder.slice(0, limit));
        expect(fromSqlite.truncated).toBe(fromMemory.truncated);
      }
    } finally {
      await memory.close();
      if (sqlite !== undefined) await sqlite.close();
      removeDir(dir);
    }
  });

  it('documents backend-local ranking and top-N when match lengths differ, while the full matching set agrees', async () => {
    const dir = makeTempDir('tessera-rank-');
    const memory = createInMemoryTessera({ clock: sequenceClock(), ids: sequenceIds() });
    let sqlite: SqliteTesseraHandle | undefined;
    try {
      sqlite = createSqliteTessera({ dataDir: dir, clock: sequenceClock(), ids: sequenceIds() });
      const texts: Array<[string, string]> = [
        ['short', 'alpha beta'],
        ['long', `alpha alpha ${'filler '.repeat(150)}beta`],
      ];
      const ids = new Map<string, string>();
      for (const [label, text] of texts) {
        const input = {
          workspaceId: WS,
          sessionId: SESSION,
          principalId: PRINCIPAL,
          source: { kind: 'tool' as const, name: label },
          content: [{ kind: 'text' as const, text }],
        };
        const fromMemory = await memory.tessera.ingest(input);
        const fromSqlite = await sqlite.tessera.ingest(input);
        expect(fromSqlite.artifact.id).toBe(fromMemory.artifact.id);
        ids.set(label, fromMemory.artifact.id);
      }

      // Full matching set, snippets and fields agree (the parity test above compares them sorted by chunkId).
      const allMemory = await memory.tessera.search({ workspaceId: WS, query: 'alpha beta', limit: 10 });
      const allSqlite = await sqlite.tessera.search({ workspaceId: WS, query: 'alpha beta', limit: 10 });
      expect(allMemory.hits).toHaveLength(2);
      expect(allSqlite.hits).toHaveLength(2);
      expect(normalized(allSqlite.hits)).toEqual(normalized(allMemory.hits));
      expect(allSqlite.truncated).toBe(false);

      // Ranking is backend-local: the fake scores by raw occurrences (long: 3 > short: 2) while BM25
      // penalises the long document's length and prefers the short chunk. Both orders are deterministic.
      expect(allMemory.hits.map((hit) => hit.artifactId)).toEqual([ids.get('long')!, ids.get('short')!]);
      expect(allSqlite.hits.map((hit) => hit.artifactId)).toEqual([ids.get('short')!, ids.get('long')!]);

      // A limit smaller than the match set therefore returns different top-N on the two backends.
      const topMemory = await memory.tessera.search({ workspaceId: WS, query: 'alpha beta', limit: 1 });
      const topSqlite = await sqlite.tessera.search({ workspaceId: WS, query: 'alpha beta', limit: 1 });
      expect(topMemory.hits.map((hit) => hit.artifactId)).toEqual([ids.get('long')!]);
      expect(topSqlite.hits.map((hit) => hit.artifactId)).toEqual([ids.get('short')!]);
      expect(topMemory.truncated).toBe(true);
      expect(topSqlite.truncated).toBe(true);
    } finally {
      await memory.close();
      if (sqlite !== undefined) await sqlite.close();
      removeDir(dir);
    }
  });

  it('documents Unicode case-folding edge cases: JS lowercasing and FTS5 unicode61 differ for İ, agree on Greek/ß/café', async () => {
    const dir = makeTempDir('tessera-unicode-');
    const memory = createInMemoryTessera({ clock: sequenceClock(), ids: sequenceIds() });
    let sqlite: SqliteTesseraHandle | undefined;
    try {
      sqlite = createSqliteTessera({ dataDir: dir, clock: sequenceClock(), ids: sequenceIds() });
      const words = ['İstanbul city', 'istanbul lower', 'ΟΣ', 'ος', 'ΣΟΦΙΑ', 'σοφια', 'Straße', 'STRASSE', 'café', 'CAFÉ'];
      const ids = new Map<string, string>();
      for (const text of words) {
        const input = {
          workspaceId: WS,
          sessionId: SESSION,
          principalId: PRINCIPAL,
          source: { kind: 'tool' as const, name: 'unicode' },
          content: [{ kind: 'text' as const, text }],
        };
        const fromMemory = await memory.tessera.ingest(input);
        const fromSqlite = await sqlite.tessera.ingest(input);
        expect(fromSqlite.artifact.id).toBe(fromMemory.artifact.id);
        ids.set(text, fromMemory.artifact.id);
      }
      const labels = async (tessera: typeof memory.tessera | typeof sqlite.tessera, query: string): Promise<string[]> => {
        const found = await tessera.search({ workspaceId: WS, query, limit: 50 });
        return found.hits.map((hit) => [...ids.entries()].find(([, id]) => id === hit.artifactId)![0]).sort();
      };
      const both = async (query: string) => ({
        memory: await labels(memory.tessera, query),
        sqlite: await labels(sqlite!.tessera, query),
      });

      // Agreeing folding cases: ASCII case, Greek final sigma, ß (no ß→ss folding), café (diacritics kept).
      expect(await both('istanbul')).toEqual({ memory: ['istanbul lower'], sqlite: ['istanbul lower'] });
      expect(await both('ΟΣ')).toEqual({ memory: ['ΟΣ', 'ος'], sqlite: ['ΟΣ', 'ος'] });
      expect(await both('ΣΟΦΙΑ')).toEqual({ memory: ['ΣΟΦΙΑ', 'σοφια'], sqlite: ['ΣΟΦΙΑ', 'σοφια'] });
      expect(await both('straße')).toEqual({ memory: ['Straße'], sqlite: ['Straße'] });
      expect(await both('strasse')).toEqual({ memory: ['STRASSE'], sqlite: ['STRASSE'] });
      expect(await both('café')).toEqual({ memory: ['CAFÉ', 'café'], sqlite: ['CAFÉ', 'café'] });
      expect(await both('CAFÉ')).toEqual({ memory: ['CAFÉ', 'café'], sqlite: ['CAFÉ', 'café'] });

      // Known divergence (documented limit): the query tokenizer lowercases 'İ' into ['i', 'stanbul'] in JS,
      // so the fake matches both 'İstanbul city' and 'istanbul lower' by prefix; FTS5's unicode61 folding of
      // 'İstanbul' does not expose those token prefixes, so the SQLite store returns only 'istanbul lower'.
      // Adapters must treat matching sets for such edge-case queries as backend-local; normal ASCII/Unicode
      // text is covered by the parity test above.
      expect(await both('İstanbul')).toEqual({ memory: ['istanbul lower', 'İstanbul city'], sqlite: ['istanbul lower'] });
      expect(await both('İSTANBUL')).toEqual({ memory: ['istanbul lower', 'İstanbul city'], sqlite: ['istanbul lower'] });
    } finally {
      await memory.close();
      if (sqlite !== undefined) await sqlite.close();
      removeDir(dir);
    }
  });
});
