import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  TesseraError,
  chunkText,
  type Artifact,
  type ChunkRecord,
  type ContentBlock,
  type Runner,
} from '@agenticos/tessera-core';
import {
  OTHER_SESSION,
  OTHER_WORKSPACE,
  PRINCIPAL,
  SESSION,
  StoreFixture,
  WORKSPACE,
  contentDirEntries,
  dropTrigger,
  findContentFileByText,
  installAbortTrigger,
  makeStoredContent,
  queryOnDatabase,
} from './helpers.js';

const fixture = new StoreFixture();
afterEach(async () => {
  await fixture.cleanup();
});

function makeArtifact(overrides: Partial<Artifact> & Pick<Artifact, 'id' | 'contentHash'>): Artifact {
  return {
    workspaceId: WORKSPACE,
    byteSize: 10,
    estimatedTokens: 3,
    blockKinds: ['text'],
    hasStructuredData: false,
    hasBinary: false,
    origin: {
      workspaceId: WORKSPACE,
      principalId: PRINCIPAL,
      source: { kind: 'tool', name: 'port' },
      createdAt: '2026-12-18T00:00:00.000Z',
    },
    searchable: true,
    createdAt: '2026-12-18T00:00:00.000Z',
    ...overrides,
  };
}

function makeChunk(id: string, artifactId: string, text: string, extra: Partial<ChunkRecord> = {}): ChunkRecord {
  return {
    id,
    workspaceId: WORKSPACE,
    artifactId,
    ordinal: 0,
    text,
    sourcePath: ['blocks', 0],
    start: 0,
    end: Array.from(text).length,
    source: { kind: 'tool', name: 'port' },
    createdAt: '2026-12-18T00:00:00.000Z',
    ...extra,
  };
}

function capture(handle: ReturnType<StoreFixture['open']>, text: string, extra: { sessionId?: string; workspaceId?: string } = {}) {
  return handle.tessera.ingest({
    workspaceId: extra.workspaceId ?? WORKSPACE,
    sessionId: extra.sessionId ?? SESSION,
    principalId: PRINCIPAL,
    source: { kind: 'tool', name: 'read' },
    content: [{ kind: 'text', text }],
  });
}

describe('transaction seam, rollback and concurrency (SQLite store)', () => {
  it('rolls back every port write when the transaction callback throws, including a newly created content file', async () => {
    const handle = fixture.open();
    const { ports, paths } = handle;
    const blocks: ContentBlock[] = [{ kind: 'text', text: 'transaction rollback marker alpha' }];
    const stored = await makeStoredContent(WORKSPACE, blocks);
    const artifact = makeArtifact({ id: 'art_tx_rollback', contentHash: stored.contentHash, byteSize: stored.byteSize });
    const chunk = makeChunk(`${artifact.id}:0`, artifact.id, blocks[0]!.kind === 'text' ? blocks[0]!.text : '');

    await expect(
      ports.transaction(async () => {
        await ports.contentStore.put(stored);
        await ports.search.indexChunks([chunk]);
        await ports.artifacts.save(artifact);
        await ports.changes.append({ workspaceId: WORKSPACE, kind: 'artifact.ingested', at: '2026-12-18T00:00:00.000Z' });
        await ports.ledger.append({
          id: 'ledger_tx_rollback',
          workspaceId: WORKSPACE,
          action: 'captured',
          outcome: 'ok',
          at: '2026-12-18T00:00:00.000Z',
        });
        throw new Error('rollback now');
      }),
    ).rejects.toThrow('rollback now');

    expect(await ports.artifacts.get(WORKSPACE, artifact.id)).toBeUndefined();
    expect(await ports.artifacts.findByHash(WORKSPACE, stored.contentHash)).toBeUndefined();
    expect(await ports.contentStore.get(stored.key)).toBeUndefined();
    expect(await ports.search.search({ workspaceId: WORKSPACE, query: 'rollback', limit: 10 })).toEqual({ hits: [], truncated: false });
    expect(await ports.changes.list(WORKSPACE)).toEqual([]);
    expect(await ports.ledger.list(WORKSPACE)).toEqual([]);
    expect(queryOnDatabase<{ n: number }>(paths.databasePath, 'SELECT count(*) AS n FROM contents')[0]!.n).toBe(0);
    // The content file created inside the rolled-back transaction was removed; no orphan is left behind.
    expect(await ports.artifacts.listByWorkspace(WORKSPACE)).toEqual([]);
    expect((await import('node:fs')).readdirSync(paths.contentDir)).toEqual([]);

    // The store is still usable and starts the sequence cleanly at 1.
    const later = await capture(handle, 'after rollback works');
    expect(later.created).toBe(true);
    const changes = await ports.changes.list(WORKSPACE);
    expect(changes.map((record) => record.sequence)).toEqual([1]);
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'transaction' })).hits).toEqual([]);
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'after' })).hits).toHaveLength(1);
  });

  it('uses savepoints for nested transactions: inner rollback keeps outer writes, outer rollback removes all', async () => {
    const handle = fixture.open();
    const { ports, paths } = handle;
    const a1 = makeArtifact({ id: 'art_outer_1', contentHash: 'hash_o1' });
    const a2 = makeArtifact({ id: 'art_inner_2', contentHash: 'hash_i2' });
    const a3 = makeArtifact({ id: 'art_outer_3', contentHash: 'hash_o3' });
    const innerBlocks: ContentBlock[] = [{ kind: 'text', text: 'inner rolled back content' }];
    const innerStored = await makeStoredContent(WORKSPACE, innerBlocks);

    await ports.transaction(async () => {
      await ports.artifacts.save(a1);
      await expect(
        ports.transaction(async () => {
          await ports.contentStore.put(innerStored);
          await ports.artifacts.save(a2);
          throw new Error('inner failure');
        }),
      ).rejects.toThrow('inner failure');
      await ports.artifacts.save(a3);
    });
    expect((await ports.artifacts.listByWorkspace(WORKSPACE)).map((artifact) => artifact.id)).toEqual([a1.id, a3.id]);
    expect(await ports.artifacts.get(WORKSPACE, a2.id)).toBeUndefined();
    expect(await ports.contentStore.get(innerStored.key)).toBeUndefined();
    expect((await import('node:fs')).readdirSync(paths.contentDir)).toEqual([]);

    const a4 = makeArtifact({ id: 'art_outer_4', contentHash: 'hash_o4' });
    const a5 = makeArtifact({ id: 'art_outer_5', contentHash: 'hash_o5' });
    const a6 = makeArtifact({ id: 'art_outer_6', contentHash: 'hash_o6' });
    const outerBlocks: ContentBlock[] = [{ kind: 'text', text: 'outer rolled back content' }];
    const outerStored = await makeStoredContent(WORKSPACE, outerBlocks);

    await expect(
      ports.transaction(async () => {
        await ports.contentStore.put(outerStored);
        await ports.artifacts.save(a4);
        await ports.transaction(async () => {
          await ports.artifacts.save(a5);
        });
        await ports.artifacts.save(a6);
        throw new Error('outer failure');
      }),
    ).rejects.toThrow('outer failure');
    expect((await ports.artifacts.listByWorkspace(WORKSPACE)).map((artifact) => artifact.id)).toEqual([a1.id, a3.id]);
    expect(await ports.artifacts.get(WORKSPACE, a4.id)).toBeUndefined();
    expect(await ports.artifacts.get(WORKSPACE, a5.id)).toBeUndefined();
    expect(await ports.artifacts.get(WORKSPACE, a6.id)).toBeUndefined();
    expect(await ports.contentStore.get(outerStored.key)).toBeUndefined();
    expect((await import('node:fs')).readdirSync(paths.contentDir)).toEqual([]);
    // Changes and ledger writes compose the same way.
    expect(await ports.changes.list(WORKSPACE)).toEqual([]);
  });

  it('ingest is atomic: a failure after content, index, artifact and change writes rolls everything back', async () => {
    const handle = fixture.open();
    const { paths } = handle;
    const healthy = await capture(handle, 'healthy ingest baseline');
    const baselineChanges = await handle.ports.changes.list(WORKSPACE);
    const baselineLedger = await handle.ports.ledger.list(WORKSPACE);
    expect(baselineChanges).toHaveLength(1);
    expect(baselineLedger).toHaveLength(1);

    installAbortTrigger(paths.databasePath, 'fault_ingest_ledger', 'ledger_entries', "NEW.action = 'captured'", 'injected ingest fault');
    try {
      await expect(capture(handle, 'doomed artifact content')).rejects.toThrow(/injected ingest fault/);
    } finally {
      dropTrigger(paths.databasePath, 'fault_ingest_ledger');
    }

    // No artifact, chunk, change, ledger entry or content file from the failed ingest survives.
    expect((await handle.ports.artifacts.listByWorkspace(WORKSPACE)).map((artifact) => artifact.id)).toEqual([healthy.artifact.id]);
    expect(await handle.tessera.search({ workspaceId: WORKSPACE, query: 'doomed' })).toMatchObject({ hits: [], truncated: false });
    expect(await handle.ports.changes.list(WORKSPACE)).toEqual(baselineChanges);
    expect(await handle.ports.ledger.list(WORKSPACE)).toEqual(baselineLedger);
    expect((await import('node:fs')).readdirSync(paths.contentDir)).toHaveLength(1);
    expect(findContentFileByText(paths.dataDir, 'healthy ingest baseline').content.blocks).toHaveLength(1);

    // The next successful ingest reuses the rolled-back sequence number (2), not 3.
    const recovered = await capture(handle, 'recovered ingest content');
    expect(recovered.created).toBe(true);
    expect((await handle.ports.changes.list(WORKSPACE)).map((record) => record.sequence)).toEqual([1, 2]);
    expect((await handle.ports.changes.list(WORKSPACE)).at(-1)?.entityId).toBe(recovered.artifact.id);
    expect((await import('node:fs')).readdirSync(paths.contentDir)).toHaveLength(2);
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'recovered' })).hits).toHaveLength(1);
  });

  it('checkpoint save is atomic: a failure in the change log rolls back checkpoint and ledger writes', async () => {
    const handle = fixture.open();
    const { paths } = handle;
    installAbortTrigger(paths.databasePath, 'fault_checkpoint_change', 'changes', "NEW.kind = 'checkpoint.saved'", 'injected checkpoint fault');
    try {
      await expect(
        handle.tessera.saveCheckpoint({
          workspaceId: WORKSPACE,
          sessionId: SESSION,
          principalId: PRINCIPAL,
          items: [{ id: 'i1', kind: 'goal', text: 'rolled back checkpoint' }],
        }),
      ).rejects.toThrow(/injected checkpoint fault/);
    } finally {
      dropTrigger(paths.databasePath, 'fault_checkpoint_change');
    }

    expect(await handle.tessera.loadCheckpoint({ workspaceId: WORKSPACE, sessionId: SESSION })).toBeNull();
    expect(await handle.ports.checkpoints.listVersions({ workspaceId: WORKSPACE, sessionId: SESSION })).toEqual([]);
    expect(await handle.ports.changes.list(WORKSPACE)).toEqual([]);
    expect(await handle.ports.ledger.list(WORKSPACE)).toEqual([]);

    const saved = await handle.tessera.saveCheckpoint({
      workspaceId: WORKSPACE,
      sessionId: SESSION,
      principalId: PRINCIPAL,
      items: [{ id: 'i1', kind: 'goal', text: 'surviving checkpoint' }],
    });
    expect(saved.revision).toBe(1);
    expect((await handle.tessera.loadCheckpoint({ workspaceId: WORKSPACE, sessionId: SESSION }))?.id).toBe(saved.id);
    expect((await handle.ports.changes.list(WORKSPACE)).map((record) => record.sequence)).toEqual([1]);
    expect((await handle.ports.ledger.list(WORKSPACE)).map((entry) => entry.action)).toEqual(['checkpoint-saved']);
  });

  it('purge is atomic: a failure in the ledger restores artifact, chunks, tombstone and the content file', async () => {
    const handle = fixture.open();
    const { paths } = handle;
    const alpha = await capture(handle, 'purge-target alpha content');
    const beta = await capture(handle, 'survivor beta content');
    const alphaFile = findContentFileByText(paths.dataDir, 'purge-target alpha content');
    const baselineChanges = await handle.ports.changes.list(WORKSPACE);
    expect(baselineChanges).toHaveLength(2);
    expect((await import('node:fs')).readdirSync(paths.contentDir)).toHaveLength(2);

    installAbortTrigger(paths.databasePath, 'fault_purge_ledger', 'ledger_entries', "NEW.action = 'purged'", 'injected purge fault');
    try {
      await expect(
        handle.tessera.purge({ workspaceId: WORKSPACE, principalId: PRINCIPAL, artifactIds: [alpha.artifact.id] }),
      ).rejects.toThrow(/injected purge fault/);
    } finally {
      dropTrigger(paths.databasePath, 'fault_purge_ledger');
    }

    // Everything is exactly as before the failed purge, including the content file (deferred deletion).
    const content = await handle.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id });
    expect(content.blocks).toEqual([{ kind: 'text', text: 'purge-target alpha content' }]);
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'purge-target' })).hits).toHaveLength(1);
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'survivor' })).hits).toHaveLength(1);
    expect((await handle.ports.changes.list(WORKSPACE)).map((record) => record.kind)).toEqual(['artifact.ingested', 'artifact.ingested']);
    expect((await handle.ports.ledger.list(WORKSPACE)).some((entry) => entry.action === 'purged')).toBe(false);
    expect((await import('node:fs')).readdirSync(paths.contentDir)).toHaveLength(2);
    expect((await import('node:fs')).existsSync(alphaFile.path)).toBe(true);
    expect(await handle.ports.artifacts.get(WORKSPACE, alpha.artifact.id)).toEqual(alpha.artifact);

    // Once the fault is gone the purge completes, then removes the file after commit.
    const purged = await handle.tessera.purge({ workspaceId: WORKSPACE, principalId: PRINCIPAL, artifactIds: [alpha.artifact.id] });
    expect(purged).toEqual({ workspaceId: WORKSPACE, dryRun: false, artifactsRemoved: 1, chunksRemoved: 1, bytesReleased: alpha.artifact.byteSize });
    await expect(handle.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await handle.tessera.search({ workspaceId: WORKSPACE, query: 'purge-target' })).toMatchObject({ hits: [] });
    expect((await handle.tessera.get({ workspaceId: WORKSPACE, artifactId: beta.artifact.id })).artifact.id).toBe(beta.artifact.id);
    expect((await import('node:fs')).existsSync(alphaFile.path)).toBe(false);
    expect((await import('node:fs')).readdirSync(paths.contentDir)).toHaveLength(1);
    expect((await handle.ports.changes.list(WORKSPACE)).map((record) => record.sequence)).toEqual([1, 2, 3]);
    expect((await handle.ports.changes.list(WORKSPACE)).at(-1)).toMatchObject({ kind: 'artifact.purged', entityId: alpha.artifact.id });
  });

  it('analyze commits its output ingest and analyzed ledger entry atomically, outside the runner call', async () => {
    const events: string[] = [];
    const runner: Runner = {
      async run() {
        events.push('runner');
        return { output: [{ kind: 'text', text: 'analysis output content marker' }] };
      },
    };
    const handle = fixture.open({ runner });
    const { paths } = handle;
    const seed = await capture(handle, 'seed for atomic analysis');
    const baselineChanges = await handle.ports.changes.list(WORKSPACE);
    const baselineLedger = await handle.ports.ledger.list(WORKSPACE);
    events.length = 0;

    installAbortTrigger(paths.databasePath, 'fault_analyzed_ledger', 'ledger_entries', "NEW.action = 'analyzed'", 'injected analyzed fault');
    try {
      await expect(
        handle.tessera.analyze({
          workspaceId: WORKSPACE,
          sessionId: SESSION,
          principalId: PRINCIPAL,
          artifactRefs: [{ workspaceId: WORKSPACE, artifactId: seed.artifact.id }],
          language: 'javascript',
          code: 'return 1',
        }),
      ).rejects.toThrow(/injected analyzed fault/);
    } finally {
      dropTrigger(paths.databasePath, 'fault_analyzed_ledger');
    }

    expect(events).toEqual(['runner']);
    expect((await handle.ports.artifacts.listByWorkspace(WORKSPACE)).map((artifact) => artifact.id)).toEqual([seed.artifact.id]);
    expect(await handle.tessera.search({ workspaceId: WORKSPACE, query: 'marker' })).toMatchObject({ hits: [] });
    expect(await handle.ports.changes.list(WORKSPACE)).toEqual(baselineChanges);
    expect(await handle.ports.ledger.list(WORKSPACE)).toEqual(baselineLedger);
    expect((await import('node:fs')).readdirSync(paths.contentDir)).toHaveLength(1);

    const analyzed = await handle.tessera.analyze({
      workspaceId: WORKSPACE,
      sessionId: SESSION,
      principalId: PRINCIPAL,
      artifactRefs: [{ workspaceId: WORKSPACE, artifactId: seed.artifact.id }],
      language: 'javascript',
      code: 'return 1',
    });
    expect(analyzed.artifactId).toBeTypeOf('string');
    expect((await handle.ports.artifacts.listByWorkspace(WORKSPACE)).map((artifact) => artifact.id)).toEqual([
      seed.artifact.id,
      analyzed.artifactId,
    ]);
    expect((await handle.ports.changes.list(WORKSPACE)).map((record) => record.sequence)).toEqual([1, 2]);
    expect((await handle.ports.ledger.list(WORKSPACE)).map((entry) => entry.action)).toEqual(['captured', 'captured', 'analyzed']);
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'analysis' })).hits.length).toBeGreaterThanOrEqual(2);
    expect((await import('node:fs')).readdirSync(paths.contentDir)).toHaveLength(2);
  });

  it('serializes concurrent ingests: duplicates deduplicate, sequences stay contiguous and unique', async () => {
    const handle = fixture.open();
    const distinct = Array.from({ length: 12 }, (_, index) => `concurrent artifact ${index} marker${String(index).padStart(2, '0')}`);
    const inputs = [...distinct, ...distinct];
    const results = await Promise.all(
      inputs.map((text, index) =>
        handle.tessera.ingest({
          workspaceId: WORKSPACE,
          sessionId: index % 2 === 0 ? SESSION : OTHER_SESSION,
          principalId: PRINCIPAL,
          source: { kind: 'tool', name: 'concurrent' },
          content: [{ kind: 'text', text }],
        }),
      ),
    );
    expect(results).toHaveLength(24);
    const byText = new Map<string, typeof results>();
    for (const [index, result] of results.entries()) {
      const text = inputs[index]!;
      const list = byText.get(text) ?? [];
      list.push(result);
      byText.set(text, list);
    }
    expect(byText.size).toBe(12);
    for (const [text, list] of byText) {
      expect(list, text).toHaveLength(2);
      expect(list.filter((result) => result.created)).toHaveLength(1);
      expect(list.filter((result) => result.deduplicated)).toHaveLength(1);
      expect(list[0]!.artifact.id).toBe(list[1]!.artifact.id);
      expect(list[0]!.artifact.id).toMatch(/^art_/);
    }
    const artifacts = await handle.ports.artifacts.listByWorkspace(WORKSPACE);
    expect(artifacts).toHaveLength(12);
    const changes = await handle.ports.changes.list(WORKSPACE);
    expect(changes).toHaveLength(12);
    expect(changes.map((record) => record.sequence)).toEqual(Array.from({ length: 12 }, (_, index) => index + 1));
    expect(new Set(changes.map((record) => record.entityId)).size).toBe(12);
    expect(new Set(changes.map((record) => record.id)).size).toBe(12);
    const report = await handle.tessera.stats({ workspaceId: WORKSPACE });
    expect(report.counts.artifacts).toBe(12);
    expect(report.counts.captures).toBe(12);
    expect(report.counts.deduplicated).toBe(12);
    for (const [index, text] of distinct.entries()) {
      const found = await handle.tessera.search({ workspaceId: WORKSPACE, query: `marker${String(index).padStart(2, '0')}`, limit: 10 });
      expect(found.hits, text).toHaveLength(1);
      expect(found.hits[0]!.artifactId).toBe(byText.get(text)![0]!.artifact.id);
    }
    expect((await import('node:fs')).readdirSync(handle.paths.contentDir)).toHaveLength(12);
  });

  it('serializes concurrent checkpoint saves: exactly one winner per expected revision, the rest CONFLICT', async () => {
    const handle = fixture.open();
    const attempt = (expectedRevision: number, label: string) =>
      handle.tessera.saveCheckpoint({
        workspaceId: WORKSPACE,
        sessionId: SESSION,
        principalId: PRINCIPAL,
        expectedRevision,
        items: [{ id: 'i1', kind: 'goal', text: label }],
      });
    const firstRound = await Promise.allSettled(Array.from({ length: 8 }, (_, index) => attempt(0, `round1-${index}`)));
    expect(firstRound.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejectedFirst = firstRound.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(rejectedFirst).toHaveLength(7);
    for (const result of rejectedFirst) {
      expect(result.reason).toBeInstanceOf(TesseraError);
      expect(result.reason).toMatchObject({ code: 'CONFLICT' });
    }
    expect((await handle.tessera.loadCheckpoint({ workspaceId: WORKSPACE, sessionId: SESSION }))?.revision).toBe(1);
    expect((await handle.ports.checkpoints.listVersions({ workspaceId: WORKSPACE, sessionId: SESSION })).map((item) => item.revision)).toEqual([1]);

    const secondRound = await Promise.allSettled(Array.from({ length: 8 }, (_, index) => attempt(1, `round2-${index}`)));
    expect(secondRound.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(secondRound.filter((result) => result.status === 'rejected')).toHaveLength(7);
    for (const result of secondRound) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'CONFLICT' });
    }
    const versions = await handle.ports.checkpoints.listVersions({ workspaceId: WORKSPACE, sessionId: SESSION });
    expect(versions.map((item) => item.revision)).toEqual([1, 2]);
    expect(versions[1]!.previousCheckpointId).toBe(versions[0]!.id);
    expect((await handle.ports.changes.list(WORKSPACE)).map((record) => record.kind)).toEqual(['checkpoint.saved', 'checkpoint.saved']);
    expect((await handle.ports.ledger.list(WORKSPACE)).map((entry) => entry.action)).toEqual(['checkpoint-saved', 'checkpoint-saved']);

    // A different session is independent and can save its own revision 1 concurrently.
    const [sessionA, sessionB] = await Promise.all([
      attempt(0, 'other-session').catch(() => null),
      handle.tessera.saveCheckpoint({
        workspaceId: WORKSPACE,
        sessionId: OTHER_SESSION,
        principalId: PRINCIPAL,
        expectedRevision: 0,
        items: [{ id: 'i1', kind: 'goal', text: 'other session' }],
      }),
    ]);
    expect(sessionA).toBeNull(); // SESSION is already at revision 2, expected 0 conflicts
    expect(sessionB.revision).toBe(1);
    expect((await handle.tessera.loadCheckpoint({ workspaceId: WORKSPACE, sessionId: OTHER_SESSION }))?.revision).toBe(1);
  });

  it('serializes concurrent direct port writes: change sequences and ids remain unique and ordered', async () => {
    const handle = fixture.open();
    const { ports } = handle;
    const appends = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        ports.changes.append({
          workspaceId: WORKSPACE,
          kind: 'concurrent.event',
          at: `2026-12-18T00:00:${String(index).padStart(2, '0')}.000Z`,
          data: { index },
        }),
      ),
    );
    expect(appends.map((record) => record.sequence).sort((left, right) => left - right)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
    expect(new Set(appends.map((record) => record.sequence)).size).toBe(20);
    expect(new Set(appends.map((record) => record.id)).size).toBe(20);
    const listed = await ports.changes.list(WORKSPACE);
    expect(listed.map((record) => record.sequence)).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
    expect(new Set(listed.map((record) => (record.data as { index: number }).index)).size).toBe(20);

    // Concurrent chunk indexing and ledger appends also serialize without losing rows or corrupting the FTS table.
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        ports.search.indexChunks([makeChunk(`art_conc_${index}:0`, `art_conc_${index}`, `concurrent chunk marker${index}`)]),
      ),
    );
    for (let index = 0; index < 10; index += 1) {
      const found = await ports.search.search({ workspaceId: WORKSPACE, query: `marker${index}`, limit: 10 });
      expect(found.hits).toHaveLength(1);
      expect(found.hits[0]!.chunkId).toBe(`art_conc_${index}:0`);
    }
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        ports.ledger.append({
          id: `ledger_conc_${index}`,
          workspaceId: WORKSPACE,
          action: 'retrieved',
          outcome: 'ok',
          at: `2026-12-18T00:00:${String(index).padStart(2, '0')}.000Z`,
        }),
      ),
    );
    const ledger = await ports.ledger.list(WORKSPACE);
    expect(ledger).toHaveLength(20);
    expect(new Set(ledger.map((entry) => entry.id)).size).toBe(20);
  });

  it('coordinates two store handles on one data directory through SQLite locking (busy timeout)', async () => {
    const dir = fixture.dir();
    const first = fixture.open({ dataDir: dir, busyTimeoutMs: 10_000 });
    const second = fixture.open({ dataDir: dir, busyTimeoutMs: 10_000 });
    expect(first.paths.databasePath).toBe(second.paths.databasePath);

    const work = [
      ...Array.from({ length: 4 }, (_, index) => ({ handle: first, text: `cross-handle first${index}token` })),
      ...Array.from({ length: 4 }, (_, index) => ({ handle: second, text: `cross-handle second${index}token` })),
    ];
    const results = await Promise.all(work.map(({ handle, text }) => capture(handle, text)));
    expect(results.every((result) => result.created)).toBe(true);
    const artifacts = await first.ports.artifacts.listByWorkspace(WORKSPACE);
    expect(artifacts).toHaveLength(8);
    const changes = await first.ports.changes.list(WORKSPACE);
    expect(changes.map((record) => record.sequence)).toEqual(Array.from({ length: 8 }, (_, index) => index + 1));
    expect(new Set(changes.map((record) => record.id)).size).toBe(8);
    for (const { text } of work) {
      const marker = text.split(' ').at(-1)!;
      const fromFirst = await first.tessera.search({ workspaceId: WORKSPACE, query: marker, limit: 10 });
      const fromSecond = await second.tessera.search({ workspaceId: WORKSPACE, query: marker, limit: 10 });
      expect(fromFirst.hits).toHaveLength(1);
      expect(fromSecond.hits).toHaveLength(1);
      expect(fromSecond.hits[0]!.chunkId).toBe(fromFirst.hits[0]!.chunkId);
    }

    // The same content ingested concurrently through two connections deduplicates cleanly.
    const [viaFirst, viaSecond] = await Promise.all([
      capture(first, 'shared cross-handle content'),
      capture(second, 'shared cross-handle content'),
    ]);
    expect(viaFirst.artifact.id).toBe(viaSecond.artifact.id);
    expect([viaFirst.created, viaSecond.created].filter(Boolean)).toHaveLength(1);
    expect([viaFirst.deduplicated, viaSecond.deduplicated].filter(Boolean)).toHaveLength(1);
    expect((await first.ports.artifacts.listByWorkspace(WORKSPACE)).length).toBe(9);
    expect((await first.ports.changes.list(WORKSPACE)).map((record) => record.sequence)).toEqual(
      Array.from({ length: 9 }, (_, index) => index + 1),
    );
    expect((await first.tessera.search({ workspaceId: WORKSPACE, query: 'shared' })).hits).toHaveLength(1);
  });

  it('maps a busy database to a retryable UNAVAILABLE error and recovers after the lock is released', async () => {
    const dir = fixture.dir();
    const handle = fixture.open({ dataDir: dir, busyTimeoutMs: 100 });
    const blocker = new DatabaseSync(handle.paths.databasePath, { timeout: 5_000 });
    try {
      blocker.exec('BEGIN IMMEDIATE');
      try {
        let error: unknown;
        try {
          await capture(handle, 'blocked by writer lock');
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(TesseraError);
        expect(error).toMatchObject({ code: 'UNAVAILABLE', retryable: true });
        expect((error as Error).message).toMatch(/busy|locked|lock/i);
      } finally {
        blocker.exec('ROLLBACK');
      }
    } finally {
      blocker.close();
    }
    // No partial state survived the failed BEGIN IMMEDIATE.
    expect(await handle.ports.artifacts.listByWorkspace(WORKSPACE)).toEqual([]);
    expect(await handle.ports.changes.list(WORKSPACE)).toEqual([]);
    const recovered = await capture(handle, 'after lock release');
    expect(recovered.created).toBe(true);
    expect((await handle.ports.changes.list(WORKSPACE)).map((record) => record.sequence)).toEqual([1]);
  });

  it('close() drains in-flight operations (including a running analysis) before closing the database', async () => {
    let releaseRunner!: () => void;
    let runnerStarted!: () => void;
    const runnerStartedPromise = new Promise<void>((resolve) => {
      runnerStarted = resolve;
    });
    const runnerGate = new Promise<void>((resolve) => {
      releaseRunner = resolve;
    });
    const runner: Runner = {
      async run() {
        runnerStarted();
        await runnerGate;
        return { output: [{ kind: 'text', text: 'drained analysis result' }] };
      },
    };
    const dir = fixture.dir();
    const handle = fixture.open({ dataDir: dir, runner });
    const seed = await capture(handle, 'seed before close');
    const analyzing = handle.tessera.analyze({
      workspaceId: WORKSPACE,
      sessionId: SESSION,
      principalId: PRINCIPAL,
      artifactRefs: [{ workspaceId: WORKSPACE, artifactId: seed.artifact.id }],
      language: 'javascript',
      code: 'return 1',
    });
    await runnerStartedPromise;
    const closing = handle.close();
    // New operations are rejected as soon as close() starts.
    await expect(handle.tessera.search({ workspaceId: WORKSPACE, query: 'seed' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(handle.tessera.ingest({
      workspaceId: WORKSPACE,
      principalId: PRINCIPAL,
      source: { kind: 'tool', name: 'late' },
      content: [{ kind: 'text', text: 'too late' }],
    })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    releaseRunner();
    const analyzed = await analyzing;
    await closing;
    expect(analyzed.artifactId).toBeTypeOf('string');
    // The in-flight analysis committed before close; reopening proves durability.
    await handle.close(); // idempotent
    const reopened = fixture.open({ dataDir: dir });
    expect((await reopened.tessera.get({ workspaceId: WORKSPACE, artifactId: analyzed.artifactId! })).blocks).toEqual([
      { kind: 'text', text: 'drained analysis result' },
    ]);
    expect((await reopened.tessera.search({ workspaceId: WORKSPACE, query: 'drained' })).hits).toHaveLength(1);
    expect((await reopened.ports.changes.list(WORKSPACE)).map((record) => record.sequence)).toEqual([1, 2]);
  });

  it('keeps the latest write when a transaction deletes and re-puts the same content (deferred deletes are last-writer-wins)', async () => {
    const handle = fixture.open();
    const { ports, paths } = handle;
    const stored = await makeStoredContent(WORKSPACE, [{ kind: 'text', text: 'delete and re-put content' }]);
    await ports.contentStore.put(stored);

    // delete -> re-put inside one transaction: the pending unlink from delete must be cancelled.
    await ports.transaction(async () => {
      await ports.contentStore.delete(stored.key);
      expect(await ports.contentStore.get(stored.key)).toBeUndefined();
      expect(await ports.contentStore.put(stored)).toEqual({ created: true });
      expect(await ports.contentStore.get(stored.key)).toEqual(stored);
    });
    expect(await ports.contentStore.get(stored.key)).toEqual(stored);
    expect(contentDirEntries(paths.dataDir)).toHaveLength(1);
    expect(await handle.diagnostics()).toMatchObject({ ok: true, contents: 1, contentFiles: 1, missingContentFiles: 0 });

    // Re-put -> delete inside one transaction: the last write wins, so the row and file are gone after commit.
    await ports.transaction(async () => {
      await ports.contentStore.put(stored);
      await ports.contentStore.delete(stored.key);
    });
    expect(await ports.contentStore.get(stored.key)).toBeUndefined();
    expect(contentDirEntries(paths.dataDir)).toEqual([]);
    expect(await handle.diagnostics()).toMatchObject({ ok: true, contents: 0, contentFiles: 0 });

    // A fresh put -> delete -> re-put cycle in one transaction also keeps the re-put file.
    await ports.transaction(async () => {
      await ports.contentStore.put(stored);
      await ports.contentStore.delete(stored.key);
      expect(await ports.contentStore.put(stored)).toEqual({ created: true });
    });
    expect(await ports.contentStore.get(stored.key)).toEqual(stored);
    expect(contentDirEntries(paths.dataDir)).toHaveLength(1);
  });

  it('serializes diagnostics() with writes so it never reports uncommitted intermediate state', async () => {
    const handle = fixture.open();
    const { ports } = handle;
    const blocks: ContentBlock[] = [{ kind: 'text', text: 'diagnostics await marker content' }];
    const stored = await makeStoredContent(WORKSPACE, blocks);
    const artifact = makeArtifact({ id: 'art_diag_wait', contentHash: stored.contentHash, byteSize: stored.byteSize });
    const chunk = makeChunk('art_diag_wait:0', 'art_diag_wait', 'diagnostics await marker content');
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });

    const tx = ports.transaction(async () => {
      // Intermediate state: artifact row saved but content + chunks not written yet. A diagnostics()
      // that bypassed the queue would observe a transient "missing content" false alarm here.
      await ports.artifacts.save(artifact);
      started();
      await gate;
      await ports.contentStore.put(stored);
      await ports.search.indexChunks([chunk]);
    });
    await startedPromise;
    const diagnosticsPromise = handle.diagnostics();
    release();
    await tx;
    const diag = await diagnosticsPromise;
    expect(diag).toMatchObject({ ok: true, artifacts: 1, contents: 1, chunks: 1, contentFiles: 1, missingContentFiles: 0 });
    // Once idle, diagnostics reports the same committed snapshot.
    expect((await handle.diagnostics()).ok).toBe(true);
  });

  it('rejects close() from inside a transaction instead of deadlocking; the transaction still commits', async () => {
    const handle = fixture.open();
    const { ports } = handle;
    let outcome: { kind: 'rejected'; error: unknown } | { kind: 'closed' } | { kind: 'deadlock' } = { kind: 'deadlock' };
    await ports.transaction(async () => {
      const closeAttempt = handle.close();
      outcome = await Promise.race([
        closeAttempt.then(
          () => ({ kind: 'closed' as const }),
          (error: unknown) => ({ kind: 'rejected' as const, error }),
        ),
        new Promise<{ kind: 'deadlock' }>((resolve) => setTimeout(() => resolve({ kind: 'deadlock' }), 250)),
      ]);
      await ports.changes.append({ workspaceId: WORKSPACE, kind: 'close.guard', at: '2026-12-18T00:00:00.000Z' });
    });
    expect(outcome).toMatchObject({ kind: 'rejected' });
    const closeError = (outcome as { kind: 'rejected'; error: unknown }).error;
    expect(closeError).toBeInstanceOf(TesseraError);
    expect(closeError).toMatchObject({ code: 'INVALID_ARGUMENT', message: /transaction|close/i });
    expect((await handle.ports.changes.list(WORKSPACE)).map((record) => record.sequence)).toEqual([1]);
    // close() works normally once the transaction has finished.
    await handle.close();
    await expect(handle.diagnostics()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  }, 10_000);

  it('shares one writer queue for case-variant or symlinked aliases of the same database path', async () => {
    // A case-variant directory name on Windows, or a symlink on POSIX, resolves to the same SQLite
    // file but produces a different raw path string. The shared queue must be keyed canonically;
    // otherwise the second handle's BEGIN IMMEDIATE busy-waits synchronously on the JS thread that
    // has to finish the first handle's transaction (a deadlock until busy_timeout).
    const root = fixture.dir();
    const directory = join(root, 'StoreDir');
    mkdirSync(directory);
    let alias: string;
    if (process.platform === 'win32') {
      alias = join(root, 'storedir');
    } else {
      alias = join(root, 'store-alias');
      symlinkSync(directory, alias, 'dir');
    }
    expect(alias).not.toBe(directory);
    const first = fixture.open({ dataDir: directory, busyTimeoutMs: 300 });
    const second = fixture.open({ dataDir: alias, busyTimeoutMs: 300 });

    const storedA = await makeStoredContent(WORKSPACE, [{ kind: 'text', text: 'alias queue first content' }]);
    const storedB = await makeStoredContent(WORKSPACE, [{ kind: 'text', text: 'alias queue second content' }]);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const txA = first.ports.transaction(async () => {
      started();
      await gate;
      await first.ports.contentStore.put(storedA);
    });
    await startedPromise;
    const txB = second.ports.transaction(async () => {
      await second.ports.contentStore.put(storedB);
    });
    const both = Promise.allSettled([txA, txB]);
    await new Promise((resolve) => setTimeout(resolve, 60));
    release();
    const [resultA, resultB] = await both;
    expect(resultA.status, resultA.status === 'rejected' ? String(resultA.reason) : '').toBe('fulfilled');
    expect(resultB.status, resultB.status === 'rejected' ? String(resultB.reason) : '').toBe('fulfilled');
    expect(await first.ports.contentStore.get(storedA.key)).toEqual(storedA);
    expect(await second.ports.contentStore.get(storedB.key)).toEqual(storedB);
    expect(await first.diagnostics()).toMatchObject({ ok: true, contents: 2, contentFiles: 2 });
  }, 10_000);
});
