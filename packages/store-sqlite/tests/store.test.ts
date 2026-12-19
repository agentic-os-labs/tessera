import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { TesseraError, canonicalContent } from '@agenticos/tessera-core';
import { SQLITE_SCHEMA_VERSION, createSqliteTessera } from '../src/index.js';
import { assertFts5Available } from '../src/sqlite/schema.js';
import {
  PRINCIPAL,
  SESSION,
  StoreFixture,
  WORKSPACE,
  contentDirEntries,
  contentFileNames,
  execOnDatabase,
  findContentFileByText,
  makeStoredContent,
  queryOnDatabase,
  runOnDatabase,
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

function expectTesseraError(fn: () => unknown, code: string, pattern?: RegExp): TesseraError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TesseraError);
  const typed = caught as TesseraError;
  expect(typed.code).toBe(code);
  if (pattern !== undefined) expect(typed.message).toMatch(pattern);
  return typed;
}

describe('SQLite store lifecycle, layout, migrations and diagnostics', () => {
  it('creates a missing data directory with the documented layout and starts healthy', async () => {
    const root = fixture.dir();
    const dataDir = join(root, 'nested', 'deep', 'store');
    const handle = fixture.open({ dataDir });
    expect(handle.paths.dataDir).toBe(resolve(dataDir));
    expect(handle.paths.databasePath).toBe(join(resolve(dataDir), 'tessera.sqlite'));
    expect(handle.paths.contentDir).toBe(join(resolve(dataDir), 'content'));
    expect(existsSync(handle.paths.databasePath)).toBe(true);
    expect(existsSync(handle.paths.contentDir)).toBe(true);

    const described = { content: 'sqlite-content-files', repository: 'sqlite', search: 'sqlite-fts5', changeLog: 'sqlite' };
    expect(handle.describe()).toEqual(described);
    expect(await handle.ports.describe?.()).toEqual(described);
    const doctor = await handle.tessera.doctor();
    expect(doctor.ok).toBe(true);
    expect(doctor.checks.find((check) => check.name === 'content-store')?.detail).toBe('sqlite-content-files');
    expect(doctor.checks.find((check) => check.name === 'repository')?.detail).toBe('sqlite');
    expect(doctor.checks.find((check) => check.name === 'search-index')?.detail).toBe('sqlite-fts5');
    expect(doctor.checks.find((check) => check.name === 'change-log')?.detail).toBe('sqlite');

    const diagnostics = await handle.diagnostics();
    expect(diagnostics.ok).toBe(true);
    expect(diagnostics.dataDir).toBe(resolve(dataDir));
    expect(diagnostics.databasePath).toBe(handle.paths.databasePath);
    expect(diagnostics.schemaVersion).toBe(SQLITE_SCHEMA_VERSION);
    expect(diagnostics.expectedSchemaVersion).toBe(SQLITE_SCHEMA_VERSION);
    expect(SQLITE_SCHEMA_VERSION).toBe(1);
    expect(diagnostics.journalMode).toBe('wal');
    expect(diagnostics.foreignKeys).toBe(true);
    expect(diagnostics.synchronous).toBe('full');
    expect(diagnostics.fts5).toBe(true);
    expect(diagnostics).toMatchObject({
      artifacts: 0,
      contents: 0,
      chunks: 0,
      contentFiles: 0,
      orphanContentFiles: 0,
      missingContentFiles: 0,
      corruptContentFiles: 0,
      pendingCleanup: 0,
      backend: described,
    });
    const checks = new Map(diagnostics.checks.map((check) => [check.name, check]));
    for (const name of ['schema-version', 'journal-mode', 'foreign-keys', 'fts5', 'content-files', 'content-orphans', 'pending-cleanup']) {
      expect(checks.get(name)?.ok, name).toBe(true);
    }
    expect(diagnostics.checks.every((check) => check.ok)).toBe(true);

    expect(queryOnDatabase<{ user_version: number }>(handle.paths.databasePath, 'PRAGMA user_version')[0]!.user_version).toBe(1);
    expect(queryOnDatabase<{ journal_mode: string }>(handle.paths.databasePath, 'PRAGMA journal_mode')[0]!.journal_mode).toBe('wal');
    expect(queryOnDatabase<{ version: number; name: string }>(handle.paths.databasePath, 'SELECT version, name FROM schema_migrations ORDER BY version')).toEqual([
      { version: 1, name: 'initial-store' },
    ]);

    // The durability knob is explicit and reported.
    const normal = fixture.open({ synchronous: 'normal' });
    expect((await normal.diagnostics()).synchronous).toBe('normal');
    expect((await normal.diagnostics()).ok).toBe(true);
  });

  it('rejects invalid options with typed errors and fails clearly on corrupt or unopenable data directories', () => {
    expectTesseraError(() => createSqliteTessera({ dataDir: '' }), 'INVALID_ARGUMENT', /dataDir/);
    expectTesseraError(() => createSqliteTessera({ dataDir: '   ' }), 'INVALID_ARGUMENT', /dataDir/);
    expectTesseraError(() => createSqliteTessera({ dataDir: fixture.dir(), busyTimeoutMs: -1 }), 'INVALID_ARGUMENT', /busyTimeoutMs/);
    expectTesseraError(() => createSqliteTessera({ dataDir: fixture.dir(), busyTimeoutMs: Number.NaN }), 'INVALID_ARGUMENT', /busyTimeoutMs/);
    expectTesseraError(
      () => createSqliteTessera({ dataDir: fixture.dir(), synchronous: 'unsafe' as never }),
      'INVALID_ARGUMENT',
      /synchronous/,
    );

    // Data directory path that is a regular file cannot be created.
    const root = fixture.dir();
    const asFile = join(root, 'not-a-directory');
    writeFileSync(asFile, 'file');
    expectTesseraError(() => createSqliteTessera({ dataDir: asFile }), 'UNAVAILABLE', /data directory|not a directory|EEXIST|ENOTDIR/i);

    // A garbage database file fails clearly instead of silently starting empty.
    const corruptDir = fixture.dir();
    writeFileSync(join(corruptDir, 'tessera.sqlite'), 'this is definitely not a sqlite database');
    const corrupt = expectTesseraError(() => createSqliteTessera({ dataDir: corruptDir }), 'UNAVAILABLE', /database|not a database|corrupt|unable to open/i);
    expect(corrupt.retryable).toBe(false);

    // The FTS5 probe reports a missing FTS5 build with one clear, actionable error.
    const calls: string[] = [];
    expect(() => assertFts5Available({ exec: (sql: string) => { calls.push(sql); } })).not.toThrow();
    expect(calls[0]).toMatch(/fts5/i);
    let ftsError: unknown;
    try {
      assertFts5Available({
        exec() {
          throw new Error('no such module: fts5');
        },
      });
    } catch (error) {
      ftsError = error;
    }
    expect(ftsError).toBeInstanceOf(TesseraError);
    expect(ftsError).toMatchObject({ code: 'UNAVAILABLE', retryable: false });
    expect((ftsError as Error).message).toMatch(/FTS5 is unavailable/i);
    expect((ftsError as Error).message).toMatch(/Node/);
  });

  it('applies migrations idempotently and rejects databases from a newer schema version', async () => {
    const dir = fixture.dir();
    const first = fixture.open({ dataDir: dir });
    await first.close();
    expect(queryOnDatabase<{ n: number }>(join(dir, 'tessera.sqlite'), 'SELECT count(*) AS n FROM schema_migrations')[0]!.n).toBe(1);

    const second = fixture.open({ dataDir: dir });
    expect((await second.diagnostics()).ok).toBe(true);
    await second.close();
    const third = fixture.open({ dataDir: dir });
    expect((await third.diagnostics()).ok).toBe(true);
    await third.close();
    expect(queryOnDatabase<{ n: number }>(join(dir, 'tessera.sqlite'), 'SELECT count(*) AS n FROM schema_migrations')[0]!.n).toBe(1);
    expect(queryOnDatabase<{ user_version: number }>(join(dir, 'tessera.sqlite'), 'PRAGMA user_version')[0]!.user_version).toBe(1);

    // Forward-only: a database stamped with a newer user_version is not silently downgraded.
    const newerVersionDir = fixture.dir();
    const h1 = fixture.open({ dataDir: newerVersionDir });
    await h1.close();
    execOnDatabase(join(newerVersionDir, 'tessera.sqlite'), 'PRAGMA user_version = 2');
    expectTesseraError(() => createSqliteTessera({ dataDir: newerVersionDir }), 'UNAVAILABLE', /newer|unsupported/i);

    // Forward-only: an unknown migration row is also rejected.
    const newerRowDir = fixture.dir();
    const h2 = fixture.open({ dataDir: newerRowDir });
    await h2.close();
    runOnDatabase(
      join(newerRowDir, 'tessera.sqlite'),
      'INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)',
      99,
      'future-migration',
      '2026-12-18T00:00:00.000Z',
    );
    expectTesseraError(() => createSqliteTessera({ dataDir: newerRowDir }), 'UNAVAILABLE', /newer|unsupported/i);
  });

  it('rejects operations after close and makes close idempotent', async () => {
    const dir = fixture.dir();
    const handle = fixture.open({ dataDir: dir });
    const ingested = await capture(handle, 'before close');
    await handle.close();
    await handle.close(); // idempotent

    // diagnostics() is async and serialized through the store queue; closed stores reject with UNAVAILABLE.
    await expect(handle.diagnostics()).rejects.toMatchObject({ code: 'UNAVAILABLE', message: /closed/i });
    await expect(capture(handle, 'after close')).rejects.toMatchObject({ code: 'UNAVAILABLE', message: /closed/i });
    await expect(handle.tessera.search({ workspaceId: WORKSPACE, query: 'before' })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(handle.tessera.get({ workspaceId: WORKSPACE, artifactId: ingested.artifact.id })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
    await expect(handle.ports.contentStore.get(`${WORKSPACE}:${ingested.artifact.contentHash}`)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
    await expect(handle.ports.transaction(async () => 'nope')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    await expect(handle.repair()).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    // Static description is still readable; reopening the same directory works and keeps the data.
    expect(handle.describe().search).toBe('sqlite-fts5');
    const reopened = fixture.open({ dataDir: dir });
    expect((await reopened.tessera.get({ workspaceId: WORKSPACE, artifactId: ingested.artifact.id })).blocks).toEqual([
      { kind: 'text', text: 'before close' },
    ]);
  });

  it('keeps artifacts, content files, search index, checkpoints, changes and ledger across close/reopen', async () => {
    const dir = fixture.dir();
    const first = fixture.open({ dataDir: dir });
    const alpha = await capture(first, 'durable alpha content');
    const beta = await capture(first, 'durable beta content');
    await first.tessera.saveCheckpoint({
      workspaceId: WORKSPACE,
      sessionId: SESSION,
      principalId: PRINCIPAL,
      title: 'Durable',
      items: [{ id: 'i1', kind: 'fact', text: 'persisted across restart', evidence: [{ artifactId: alpha.artifact.id, blockIndex: 0 }] }],
    });
    await first.tessera.record({
      workspaceId: WORKSPACE,
      sessionId: SESSION,
      principalId: PRINCIPAL,
      action: 'replaced',
      originalBytes: 1000,
      displayedBytes: 120,
      avoidedTokensEstimate: 220,
      retrievalTokensEstimate: 30,
      detail: { note: 'persisted detail', nested: { zero: 0, flag: false, list: [1, 'x', null] } },
    });
    const before = {
      hits: await first.tessera.search({ workspaceId: WORKSPACE, query: 'durable', limit: 10 }),
      checkpoint: await first.tessera.loadCheckpoint({ workspaceId: WORKSPACE, sessionId: SESSION }),
      changes: await first.ports.changes.list(WORKSPACE),
      ledger: await first.ports.ledger.list(WORKSPACE),
      stats: await first.tessera.stats({ workspaceId: WORKSPACE }),
    };
    expect(before.hits.hits).toHaveLength(2);
    expect(before.changes.map((record) => record.sequence)).toEqual([1, 2, 3]);
    await first.close();
    // A clean close leaves only the database and the immutable content files.
    expect(contentFileNames(dir)).toHaveLength(2);
    expect(contentDirEntries(dir).every((name) => name.endsWith('.json'))).toBe(true);
    expect(existsSync(join(dir, 'tessera.sqlite'))).toBe(true);

    const second = fixture.open({ dataDir: dir });
    expect(await second.diagnostics()).toMatchObject({ ok: true, schemaVersion: 1, artifacts: 2, contents: 2, chunks: 2, contentFiles: 2 });
    expect((await second.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id })).blocks).toEqual([
      { kind: 'text', text: 'durable alpha content' },
    ]);
    expect((await second.tessera.get({ workspaceId: WORKSPACE, artifactId: beta.artifact.id })).artifact).toEqual(beta.artifact);
    const afterHits = await second.tessera.search({ workspaceId: WORKSPACE, query: 'durable', limit: 10 });
    expect(afterHits).toEqual(before.hits);
    expect(await second.tessera.search({ workspaceId: WORKSPACE, query: 'durab', limit: 10 })).toEqual(before.hits);
    expect(await second.tessera.loadCheckpoint({ workspaceId: WORKSPACE, sessionId: SESSION })).toEqual(before.checkpoint);
    expect(await second.ports.changes.list(WORKSPACE)).toEqual(before.changes);
    expect(await second.ports.ledger.list(WORKSPACE)).toEqual(before.ledger);
    const afterStats = await second.tessera.stats({ workspaceId: WORKSPACE });
    expect(afterStats.counts).toEqual(before.stats.counts);
    expect(afterStats.bytes).toEqual(before.stats.bytes);
    expect(afterStats.tokens).toEqual(before.stats.tokens);
    expect(afterStats.usage).toEqual(before.stats.usage);

    // Dedupe state survives the restart: re-ingesting alpha does not duplicate storage or change logs.
    const repeated = await capture(second, 'durable alpha content');
    expect(repeated.created).toBe(false);
    expect(repeated.deduplicated).toBe(true);
    expect(repeated.artifact.id).toBe(alpha.artifact.id);
    expect(contentFileNames(dir)).toHaveLength(2);
    expect((await second.ports.changes.list(WORKSPACE)).map((record) => record.sequence)).toEqual([1, 2, 3]);

    // New writes continue the persisted sequence.
    const gamma = await capture(second, 'gamma after reopen');
    expect(gamma.created).toBe(true);
    expect((await second.ports.changes.list(WORKSPACE)).map((record) => record.sequence)).toEqual([1, 2, 3, 4]);
    expect((await second.tessera.search({ workspaceId: WORKSPACE, query: 'gamma' })).hits).toHaveLength(1);
    await second.close();

    const third = fixture.open({ dataDir: dir });
    expect((await third.tessera.search({ workspaceId: WORKSPACE, query: 'gamma' })).hits).toHaveLength(1);
    expect(await third.diagnostics()).toMatchObject({ ok: true, artifacts: 3, contents: 3, contentFiles: 3 });
  });

  it('stores immutable content files keyed by workspace + hash and deduplicates storage', async () => {
    const handle = fixture.open();
    const { paths } = handle;
    const alpha = await capture(handle, 'content file alpha');
    const sameAgain = await capture(handle, 'content file alpha');
    expect(sameAgain.artifact.id).toBe(alpha.artifact.id);
    expect(contentFileNames(paths.dataDir)).toHaveLength(1);
    expect(await handle.diagnostics()).toMatchObject({ artifacts: 1, contents: 1, contentFiles: 1, chunks: 1 });

    const otherWorkspace = await capture(handle, 'content file alpha', { workspaceId: 'ws_other_file' });
    expect(otherWorkspace.artifact.id).not.toBe(alpha.artifact.id);
    expect(otherWorkspace.artifact.contentHash).toBe(alpha.artifact.contentHash);
    expect(contentFileNames(paths.dataDir)).toHaveLength(2);
    expect(await handle.diagnostics()).toMatchObject({ artifacts: 2, contents: 2, contentFiles: 2, chunks: 2 });

    // Layout: content/<sha256(key)>.json contains the exact StoredContent payload.
    const located = findContentFileByText(paths.dataDir, 'content file alpha');
    const key = `${WORKSPACE}:${alpha.artifact.contentHash}`;
    expect(located.content).toEqual({
      key,
      workspaceId: WORKSPACE,
      contentHash: alpha.artifact.contentHash,
      blocks: [{ kind: 'text', text: 'content file alpha' }],
      byteSize: alpha.artifact.byteSize,
    });
    expect(located.name).toBe(`${createHash('sha256').update(key, 'utf8').digest('hex')}.json`);
    // The second workspace's identical content lives in a separate file keyed by its workspace.
    const otherContent = readFileSync(
      join(paths.contentDir, `${createHash('sha256').update(`${'ws_other_file'}:${otherWorkspace.artifact.contentHash}`, 'utf8').digest('hex')}.json`),
      'utf8',
    );
    expect(JSON.parse(otherContent)).toMatchObject({ workspaceId: 'ws_other_file', key: `ws_other_file:${otherWorkspace.artifact.contentHash}` });
    // No temporary files linger after successful writes.
    expect(contentDirEntries(paths.dataDir).every((name) => name.endsWith('.json'))).toBe(true);

    // Content bytes are stable across a second read.
    const rawBefore = readFileSync(located.path);
    await handle.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id });
    expect(readFileSync(located.path).equals(rawBefore)).toBe(true);
  });

  it('detects missing, corrupt, tampered and orphan content through diagnostics (and never returns corrupt data)', async () => {
    const handle = fixture.open();
    const { paths } = handle;
    const alpha = await capture(handle, 'alphamarker content');
    await capture(handle, 'betamarker content');
    const alphaFile = findContentFileByText(paths.dataDir, 'alphamarker content');
    const betaFile = findContentFileByText(paths.dataDir, 'betamarker content');
    const alphaRaw = readFileSync(alphaFile.path);
    const betaRaw = readFileSync(betaFile.path);
    const alphaKey = `${WORKSPACE}:${alpha.artifact.contentHash}`;
    expect(await handle.diagnostics()).toMatchObject({ ok: true, artifacts: 2, contents: 2, chunks: 2, contentFiles: 2 });
    expect((await handle.diagnostics()).checks.every((check) => check.ok)).toBe(true);

    // Orphan content files and stale temp files are reported but never treated as data.
    writeFileSync(join(paths.contentDir, 'orphan-deadbeef.json'), '{}');
    writeFileSync(join(paths.contentDir, '.tmp-stale'), 'partial');
    const withOrphans = await handle.diagnostics();
    expect(withOrphans.ok).toBe(false);
    expect(withOrphans.orphanContentFiles).toBe(2);
    expect(withOrphans.contentFiles).toBe(3);
    expect(withOrphans.checks.find((check) => check.name === 'content-orphans')).toMatchObject({ ok: false });
    // Reads of real data are unaffected.
    expect((await handle.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id })).artifact.id).toBe(alpha.artifact.id);
    const orphanRepair = await handle.repair();
    expect(orphanRepair).toMatchObject({ ok: true, orphanFilesRemoved: 2 });
    expect(await handle.diagnostics()).toMatchObject({ ok: true, orphanContentFiles: 0, contentFiles: 2 });
    expect(contentDirEntries(paths.dataDir)).toHaveLength(2);

    // Missing content file: get() fails with UNAVAILABLE; search is repaired only by repair().
    unlinkSync(alphaFile.path);
    await expect(handle.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: /content|missing|unavailable/i,
    });
    const missing = await handle.diagnostics();
    expect(missing.ok).toBe(false);
    expect(missing.missingContentFiles).toBe(1);
    expect(missing.corruptContentFiles).toBe(0);
    expect(missing.checks.find((check) => check.name === 'content-files')).toMatchObject({ ok: false });
    const missingRepair = await handle.repair();
    expect(missingRepair.ok).toBe(false);
    expect(missingRepair.contentsMissing).toContain(alphaKey);
    expect(missingRepair.contentsCorrupt).toEqual([]);
    expect(missingRepair.searchIndexRebuilt).toBe(true);
    expect(missingRepair.chunksRebuilt).toBe(1); // only beta remains readable
    expect(await handle.tessera.search({ workspaceId: WORKSPACE, query: 'alphamarker' })).toMatchObject({ hits: [] });
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'betamarker' })).hits).toHaveLength(1);
    expect(await handle.ports.artifacts.get(WORKSPACE, alpha.artifact.id)).toMatchObject({ searchable: false });
    expect(await handle.diagnostics()).toMatchObject({ ok: false, missingContentFiles: 1 });

    // Restoring the authoritative file lets repair() rebuild the index and the searchable flag.
    writeFileSync(alphaFile.path, alphaRaw);
    const restored = await handle.repair();
    expect(restored).toMatchObject({ ok: true, contentsMissing: [], contentsCorrupt: [], chunksRebuilt: 2 });
    expect((await handle.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id })).blocks).toEqual([
      { kind: 'text', text: 'alphamarker content' },
    ]);
    expect(await handle.ports.artifacts.get(WORKSPACE, alpha.artifact.id)).toMatchObject({ searchable: true });
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'alphamarker' })).hits).toHaveLength(1);
    expect((await handle.diagnostics()).ok).toBe(true);

    // Corrupt (non-JSON) content: get() refuses to return data; repair reports and de-indexes.
    writeFileSync(betaFile.path, '{not valid json');
    await expect(handle.tessera.get({ workspaceId: WORKSPACE, artifactId: (await handle.ports.artifacts.listByWorkspace(WORKSPACE)).find((artifact) => artifact.contentHash !== alpha.artifact.contentHash)!.id })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
    const corrupt = await handle.diagnostics();
    expect(corrupt.ok).toBe(false);
    expect(corrupt.corruptContentFiles).toBe(1);
    expect(corrupt.missingContentFiles).toBe(0);
    const corruptRepair = await handle.repair();
    expect(corruptRepair.ok).toBe(false);
    expect(corruptRepair.contentsCorrupt).toHaveLength(1);
    expect(corruptRepair.contentsMissing).toEqual([]);
    expect(corruptRepair.chunksRebuilt).toBe(1);
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'betamarker' })).hits).toEqual([]);
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'alphamarker' })).hits).toHaveLength(1);
    writeFileSync(betaFile.path, betaRaw);
    expect(await handle.repair()).toMatchObject({ ok: true, chunksRebuilt: 2 });
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'betamarker' })).hits).toHaveLength(1);

    // Tampered content (valid JSON, wrong hash): integrity is verified on read and by diagnostics/repair.
    const tampered = JSON.parse(readFileSync(alphaFile.path, 'utf8')) as { blocks: Array<{ kind: string; text?: string }> };
    tampered.blocks[0]!.text = 'alphamarker content TAMPERED';
    writeFileSync(alphaFile.path, JSON.stringify(tampered));
    await expect(handle.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: /integrity|hash|corrupt|mismatch/i,
    });
    expect(await handle.diagnostics()).toMatchObject({ ok: false, corruptContentFiles: 1 });
    expect(await handle.repair()).toMatchObject({ ok: false, contentsCorrupt: [alphaKey] });
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'alphamarker' })).hits).toEqual([]);
    writeFileSync(alphaFile.path, alphaRaw);
    expect(await handle.repair()).toMatchObject({ ok: true, chunksRebuilt: 2 });
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'alphamarker' })).hits).toHaveLength(1);
  });

  it('recovers missing content metadata rows from the authoritative content files and artifacts', async () => {
    const handle = fixture.open();
    const { paths } = handle;
    const alpha = await capture(handle, 'recover metadata alpha');
    const key = `${WORKSPACE}:${alpha.artifact.contentHash}`;
    const file = findContentFileByText(paths.dataDir, 'recover metadata alpha');

    // Simulate a database that lost the content metadata row while the immutable file survived.
    runOnDatabase(paths.databasePath, 'DELETE FROM contents WHERE key = ?', key);
    expect(await handle.ports.contentStore.get(key)).toBeUndefined();
    // Without its metadata row the content port cannot resolve the artifact; the core maps that to NOT_FOUND.
    await expect(handle.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: /unavailable|content/i,
    });
    const before = await handle.diagnostics();
    expect(before.ok).toBe(false);
    expect(before.missingContentFiles).toBe(1);
    expect(before.contents).toBe(0);

    const repair = await handle.repair();
    expect(repair).toMatchObject({ ok: true, contentsMissing: [], contentsCorrupt: [], chunksRebuilt: 1 });
    expect(repair.contentsRecovered).toBe(1);
    expect(await handle.diagnostics()).toMatchObject({ ok: true, contents: 1, artifacts: 1, chunks: 1, contentFiles: 1, missingContentFiles: 0 });
    expect((await handle.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id })).blocks).toEqual([
      { kind: 'text', text: 'recover metadata alpha' },
    ]);
    expect(await handle.ports.contentStore.get(key)).toEqual(file.content);
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'recover' })).hits).toHaveLength(1);
    // A recovered metadata row is durable across reopen.
    await handle.close();
    const reopened = fixture.open({ dataDir: paths.dataDir });
    expect(await reopened.diagnostics()).toMatchObject({ ok: true, contents: 1, artifacts: 1, chunks: 1, contentFiles: 1 });
    expect((await reopened.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id })).blocks).toEqual([
      { kind: 'text', text: 'recover metadata alpha' },
    ]);
  });

  it('binds content files to the canonical key, the authoritative row hash and the derived file name', async () => {
    const handle = fixture.open();
    const { paths } = handle;
    const alpha = await capture(handle, 'binding alpha content');
    const key = `${WORKSPACE}:${alpha.artifact.contentHash}`;
    const file = findContentFileByText(paths.dataDir, 'binding alpha content');
    const originalRaw = readFileSync(file.path);

    // 1. Tampered file with a recomputed internal hash: hash(blocks) === file.contentHash holds,
    //    but the hash no longer matches the authoritative `contents` row / canonical key.
    const tamperedText = 'binding alpha content TAMPERED';
    const tamperedBlocks = [{ kind: 'text' as const, text: tamperedText }];
    const recomputedHash = createHash('sha256').update(canonicalContent(tamperedBlocks), 'utf8').digest('hex');
    writeFileSync(
      file.path,
      JSON.stringify({
        ...file.content,
        blocks: tamperedBlocks,
        contentHash: recomputedHash,
        byteSize: new TextEncoder().encode(tamperedText).byteLength,
      }),
    );
    await expect(handle.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: /integrity|hash|mismatch|expected|correct|key/i,
    });
    expect(await handle.diagnostics()).toMatchObject({ ok: false, corruptContentFiles: 1 });
    expect(await handle.repair()).toMatchObject({ ok: false, contentsCorrupt: [key] });
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'binding' })).hits).toEqual([]);
    writeFileSync(file.path, originalRaw);
    expect(await handle.repair()).toMatchObject({ ok: true, contentsCorrupt: [], chunksRebuilt: 1 });
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'binding' })).hits).toHaveLength(1);

    // 2. Path traversal: a metadata row pointing outside content/ must never be followed, even
    //    when the outside file is a valid payload for the same key.
    const outsidePath = join(paths.dataDir, 'outside-content.json');
    writeFileSync(outsidePath, originalRaw);
    runOnDatabase(paths.databasePath, 'UPDATE contents SET file_name = ? WHERE key = ?', '../outside-content.json', key);
    await expect(handle.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: /file_name|file name|derived|traversal|corrupt|metadata/i,
    });
    expect(await handle.diagnostics()).toMatchObject({ ok: false, corruptContentFiles: 1 });
    expect(await handle.repair()).toMatchObject({ ok: false, contentsCorrupt: [key] });
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'binding' })).hits).toEqual([]);
    expect(existsSync(outsidePath)).toBe(true);
    // Restoring the derived file name lets repair recover the index.
    runOnDatabase(paths.databasePath, 'UPDATE contents SET file_name = ? WHERE key = ?', file.name, key);
    expect(await handle.repair()).toMatchObject({ ok: true, contentsCorrupt: [], chunksRebuilt: 1 });
    expect((await handle.tessera.search({ workspaceId: WORKSPACE, query: 'binding' })).hits).toHaveLength(1);
    expect((await handle.tessera.get({ workspaceId: WORKSPACE, artifactId: alpha.artifact.id })).blocks).toEqual([
      { kind: 'text', text: 'binding alpha content' },
    ]);

    // 3. Content keys must be the canonical workspace:contentHash form the core uses.
    const stored = await makeStoredContent(WORKSPACE, [{ kind: 'text', text: 'non canonical key' }]);
    await expect(handle.ports.contentStore.put({ ...stored, key: 'custom-key' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: /key|canonical|workspace/i,
    });
  });
});
