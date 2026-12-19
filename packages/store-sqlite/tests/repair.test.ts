import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { TesseraError } from '@agenticos/tessera-core';
import {
  OTHER_SESSION,
  OTHER_WORKSPACE,
  PRINCIPAL,
  SESSION,
  StoreFixture,
  WORKSPACE,
  contentFileNames,
  execOnDatabase,
  queryOnDatabase,
} from './helpers.js';

const fixture = new StoreFixture();
afterEach(async () => {
  await fixture.cleanup();
});

function capture(handle: ReturnType<StoreFixture['open']>, text: string, extra: { sessionId?: string; workspaceId?: string } = {}) {
  return handle.tessera.ingest({
    workspaceId: extra.workspaceId ?? WORKSPACE,
    sessionId: extra.sessionId ?? SESSION,
    principalId: PRINCIPAL,
    source: { kind: 'tool', name: 'read' },
    content: [{ kind: 'text', text }],
  });
}

describe('repair() and search-index rebuild', () => {
  it('rebuilds a lost or corrupted derived search index from authoritative artifacts and content', async () => {
    const handle = fixture.open();
    const { paths } = handle;
    const alpha = await capture(handle, `${'alpha chunk filler '.repeat(120)}needle-alpha-marker ${'tail '.repeat(40)}`);
    const beta = await capture(handle, 'repair beta needle content');
    const other = await capture(handle, 'other workspace needle content', { workspaceId: OTHER_WORKSPACE });
    const checkpoint = await handle.tessera.saveCheckpoint({
      workspaceId: WORKSPACE,
      sessionId: OTHER_SESSION,
      principalId: PRINCIPAL,
      items: [{ id: 'i1', kind: 'goal', text: 'repair keeps checkpoints' }],
    });
    const baselineChanges = await handle.ports.changes.list(WORKSPACE);
    const baselineLedger = await handle.ports.ledger.list(WORKSPACE);
    const baselineHits = await handle.tessera.search({ workspaceId: WORKSPACE, query: 'needle', limit: 10 });
    expect(baselineHits.hits).toHaveLength(2);
    expect(await handle.diagnostics()).toMatchObject({ ok: true, artifacts: 3, chunks: 5, contents: 3, contentFiles: 3 });

    // Simulate a completely lost derived index (chunks + FTS tables dropped) while authoritative data survives.
    execOnDatabase(paths.databasePath, 'DROP TABLE chunks_fts; DROP TABLE chunks;');
    // Search must fail loudly (never silently return empty) while the derived index is missing.
    await expect(handle.tessera.search({ workspaceId: WORKSPACE, query: 'needle' })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: /chunks_fts|no such table|repair/i,
    });
    expect(queryOnDatabase<{ n: number }>(paths.databasePath, "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'chunks'")[0]!.n).toBe(0);

    const report = await handle.repair();
    expect(report.ok).toBe(true);
    expect(report.searchIndexRebuilt).toBe(true);
    expect(report.workspaces).toEqual([OTHER_WORKSPACE, WORKSPACE].sort());
    expect(report.artifactsChecked).toBe(3);
    expect(report.contentsChecked).toBe(3);
    expect(report.chunksRebuilt).toBe(5);
    expect(report.contentsMissing).toEqual([]);
    expect(report.contentsCorrupt).toEqual([]);
    expect(report.orphanFilesRemoved).toBe(0);
    expect(report.contentsRecovered).toBe(0);

    // Search is restored with the same hits and snippets, and the derived counts agree.
    const rebuiltHits = await handle.tessera.search({ workspaceId: WORKSPACE, query: 'needle', limit: 10 });
    expect(rebuiltHits.hits.map((hit) => hit.chunkId).sort()).toEqual(baselineHits.hits.map((hit) => hit.chunkId).sort());
    expect(rebuiltHits.hits.map((hit) => hit.snippet).sort()).toEqual(baselineHits.hits.map((hit) => hit.snippet).sort());
    expect((await handle.tessera.search({ workspaceId: OTHER_WORKSPACE, query: 'needle' })).hits).toHaveLength(1);
    expect(await handle.diagnostics()).toMatchObject({ ok: true, artifacts: 3, chunks: 5, contents: 3, contentFiles: 3 });
    expect((await handle.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id })).blocks[0]).toMatchObject({
      kind: 'text',
    });
    expect(await handle.tessera.get({ workspaceId: WORKSPACE, artifactId: beta.artifact.id })).toMatchObject({ totalBlocks: 1 });
    expect(await handle.tessera.get({ workspaceId: OTHER_WORKSPACE, artifactId: other.artifact.id })).toMatchObject({ totalBlocks: 1 });
    // Repair is maintenance, not a user mutation: authoritative logs, checkpoints and searchable flags are untouched.
    expect(await handle.ports.changes.list(WORKSPACE)).toEqual(baselineChanges);
    expect(await handle.ports.ledger.list(WORKSPACE)).toEqual(baselineLedger);
    expect(await handle.tessera.loadCheckpoint({ workspaceId: WORKSPACE, sessionId: OTHER_SESSION })).toEqual(checkpoint);
    expect(await handle.ports.artifacts.get(WORKSPACE, alpha.artifact.id)).toMatchObject({ searchable: true });

    // Repeating repair is idempotent and rebuilds the same index.
    const second = await handle.repair();
    expect(second).toMatchObject({ ok: true, chunksRebuilt: 5, orphanFilesRemoved: 0, contentsRecovered: 0 });
    expect(await handle.tessera.search({ workspaceId: WORKSPACE, query: 'needle', limit: 10 })).toEqual(rebuiltHits);
  });

  it('rebuilds the index after a logical index deletion (deleteWorkspace) and after chunk text is tampered with', async () => {
    const handle = fixture.open();
    const { paths } = handle;
    await capture(handle, 'logical delete alpha content');
    await capture(handle, 'logical delete beta content');
    await handle.ports.search.deleteWorkspace(WORKSPACE);
    expect(await handle.tessera.search({ workspaceId: WORKSPACE, query: 'logical' })).toMatchObject({ hits: [] });
    const rebuilt = await handle.repair();
    expect(rebuilt).toMatchObject({ ok: true, chunksRebuilt: 2 });
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'logical' })).hits).toHaveLength(2);

    // Corrupt the stored chunk projection text: FTS still matches, but the derived snippet is inconsistent until repair.
    execOnDatabase(paths.databasePath, "UPDATE chunks SET text = 'tampered chunk text'");
    const inconsistent = await handle.tessera.search({ workspaceId: WORKSPACE, query: 'logical' });
    expect(inconsistent.hits).toHaveLength(2);
    expect(inconsistent.hits.every((hit) => !hit.snippet.includes('logical'))).toBe(true);
    expect((await handle.diagnostics()).ok).toBe(true); // chunks are derived and not integrity-checked by diagnostics; repair fixes them.
    const repaired = await handle.repair();
    expect(repaired).toMatchObject({ ok: true, chunksRebuilt: 2 });
    const consistent = await handle.tessera.search({ workspaceId: WORKSPACE, query: 'logical' });
    expect(consistent.hits).toHaveLength(2);
    expect(consistent.hits.every((hit) => hit.snippet.includes('logical'))).toBe(true);
  });

  it('rebuilds when only chunks is lost, only chunks_fts is lost, or chunk rows are deleted leaving orphan FTS rows', async () => {
    const scenarios: Array<[string, string]> = [
      ['chunks table dropped while FTS rows remain', 'DROP TABLE chunks;'],
      ['FTS table dropped while chunk rows remain', 'DROP TABLE chunks_fts;'],
      ['chunk rows deleted while FTS rows remain', 'DELETE FROM chunks;'],
      ['both derived tables dropped', 'DROP TABLE chunks_fts; DROP TABLE chunks;'],
    ];
    for (const [label, breakSql] of scenarios) {
      const handle = fixture.open();
      const { paths } = handle;
      const alpha = await capture(handle, `repair scenario ${label} alpha`);
      const beta = await capture(handle, `repair scenario ${label} beta`);
      expect((await handle.diagnostics()).ok, label).toBe(true);
      execOnDatabase(paths.databasePath, breakSql);

      // Before repair, search either fails loudly (derived table missing) or returns nothing (orphan rows).
      let searchableBeforeRepair = true;
      try {
        const before = await handle.tessera.search({ workspaceId: WORKSPACE, query: 'scenario', limit: 10 });
        searchableBeforeRepair = before.hits.length === 2;
      } catch (error) {
        expect(error, label).toBeInstanceOf(TesseraError);
        expect(error, label).toMatchObject({ code: 'UNAVAILABLE' });
        searchableBeforeRepair = false;
      }
      expect(searchableBeforeRepair, label).toBe(false);

      const report = await handle.repair();
      expect(report, label).toMatchObject({
        ok: true,
        searchIndexRebuilt: true,
        chunksRebuilt: 2,
        contentsMissing: [],
        contentsCorrupt: [],
      });
      const restored = await handle.tessera.search({ workspaceId: WORKSPACE, query: 'scenario', limit: 10 });
      expect(restored.hits.map((hit) => hit.artifactId).sort(), label).toEqual([alpha.artifact.id, beta.artifact.id].sort());
      expect((await handle.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id })).blocks[0], label).toMatchObject({ kind: 'text' });
      expect(await handle.diagnostics(), label).toMatchObject({ ok: true, artifacts: 2, chunks: 2, contents: 2, contentFiles: 2 });
      await handle.close();
    }
  });

  it('supports workspace-scoped repair and a read-only verification pass without rebuild', async () => {
    const handle = fixture.open();
    const { paths } = handle;
    await capture(handle, 'ws scoped alpha content');
    await capture(handle, 'ws scoped other content', { workspaceId: OTHER_WORKSPACE });
    execOnDatabase(paths.databasePath, 'DELETE FROM chunks_fts; DELETE FROM chunks;');
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'scoped' })).hits).toEqual([]);
    expect((await handle.tessera.search({ workspaceId: OTHER_WORKSPACE, query: 'scoped' })).hits).toEqual([]);

    // Verify-only pass: reports content health, rebuilds nothing.
    const verifyOnly = await handle.repair({ rebuildSearch: false });
    expect(verifyOnly).toMatchObject({ ok: true, searchIndexRebuilt: false, chunksRebuilt: 0, artifactsChecked: 2, contentsChecked: 2 });
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'scoped' })).hits).toEqual([]);

    // Scoped rebuild touches only the requested workspace.
    const scoped = await handle.repair({ workspaceId: OTHER_WORKSPACE });
    expect(scoped.ok).toBe(true);
    expect(scoped.workspaces).toEqual([OTHER_WORKSPACE]);
    expect(scoped.searchIndexRebuilt).toBe(true);
    expect(scoped.artifactsChecked).toBe(1);
    expect(scoped.chunksRebuilt).toBe(1);
    expect((await handle.tessera.search({ workspaceId: OTHER_WORKSPACE, query: 'scoped' })).hits).toHaveLength(1);
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'scoped' })).hits).toEqual([]);

    const full = await handle.repair();
    expect(full).toMatchObject({ ok: true, artifactsChecked: 2, chunksRebuilt: 2 });
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'scoped' })).hits).toHaveLength(1);

    // Scoped repair never removes files belonging to other workspaces (orphan cleanup is full-repair only).
    const orphan = 'orphan-scoped-check.json';
    const { writeFileSync } = await import('node:fs');
    writeFileSync(`${paths.contentDir}/${orphan}`, '{}');
    const scopedWithOrphan = await handle.repair({ workspaceId: WORKSPACE });
    expect(scopedWithOrphan.orphanFilesRemoved).toBe(0);
    expect(existsSync(`${paths.contentDir}/${orphan}`)).toBe(true);
    expect((await handle.repair()).orphanFilesRemoved).toBe(1);
    expect(contentFileNames(paths.dataDir)).toHaveLength(2);
  });

  it('repairs an empty store cleanly and leaves no stray state', async () => {
    const handle = fixture.open();
    const report = await handle.repair();
    expect(report).toMatchObject({
      ok: true,
      workspaces: [],
      artifactsChecked: 0,
      contentsChecked: 0,
      contentsMissing: [],
      contentsCorrupt: [],
      contentsRecovered: 0,
      chunksRebuilt: 0,
      searchIndexRebuilt: true,
      orphanFilesRemoved: 0,
      pendingCleanupRemoved: 0,
      warnings: [],
    });
    expect((await handle.diagnostics()).ok).toBe(true);
    // The store still works after maintenance on empty tables.
    const ingested = await capture(handle, 'first artifact after empty repair');
    expect(ingested.created).toBe(true);
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'empty' })).hits).toHaveLength(1);
  });
});
