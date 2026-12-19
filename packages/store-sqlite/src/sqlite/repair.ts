import { readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  TesseraError,
  buildContentChunks,
  type Artifact,
  type BackendDescription,
  type DoctorCheck,
} from '@agenticos/tessera-core';
import type { RepairOptions, RepairReport, StoreDiagnostics } from '../types.js';
import { inspectContentFile, type ContentInspection } from './content-store.js';
import { ARTIFACT_COLUMNS, rowToArtifact, type ArtifactRow } from './artifact-repository.js';
import type { SqliteRuntime } from './runtime.js';
import {
  CHUNKS_FTS_SQL,
  CHUNKS_TABLE_SQL,
  SQLITE_SCHEMA_VERSION,
  readSchemaVersions,
} from './schema.js';
import { SqliteSearchIndex } from './search-index.js';
import { contentFileNameFor, requireNonEmptyString } from './values.js';

interface ContentRow {
  key: string;
  workspace_id: string;
  content_hash: string;
  byte_size: number;
  file_name: string;
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function listContentDir(runtime: SqliteRuntime): string[] {
  try {
    return readdirSync(runtime.paths.contentDir);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

function isCanonicalContentRow(row: { key: string; workspace_id: string; content_hash: string }): boolean {
  return row.key === `${row.workspace_id}:${row.content_hash}`;
}

/**
 * Drops and recreates the derived search tables (full rebuild). The FTS table is independent
 * (its own rowids), so dropping `chunks` alone can leave orphan FTS rows that would collide
 * with rebuilt chunk rowids; rebuilding both from scratch removes that class of inconsistency.
 */
function resetDerivedTables(runtime: SqliteRuntime): void {
  runtime.db.exec('DROP TABLE IF EXISTS chunks_fts; DROP TABLE IF EXISTS chunks;');
  runtime.db.exec(CHUNKS_TABLE_SQL);
  runtime.db.exec(CHUNKS_FTS_SQL);
}

/** Scoped rebuild: clear the target workspace's chunks and any orphan FTS rows, keeping other workspaces intact. */
async function clearWorkspaceIndex(runtime: SqliteRuntime, searchIndex: SqliteSearchIndex, workspaceId: string): Promise<void> {
  runtime.db.exec('DELETE FROM chunks_fts WHERE rowid NOT IN (SELECT rowid FROM chunks)');
  await searchIndex.deleteWorkspace(workspaceId);
}

/**
 * Verifies authoritative content, optionally rebuilds the derived search projection from
 * artifacts + content files, recovers lost content metadata rows, and cleans orphan files.
 * Runs in one transaction through the runtime queue, so it never races a writer in this
 * process. Do not run `repair()` from two processes at once while writes are in flight.
 */
export async function repairStore(runtime: SqliteRuntime, options: RepairOptions = {}): Promise<RepairReport> {
  if (options === null || typeof options !== 'object') throw new TesseraError('INVALID_ARGUMENT', 'repair options must be an object');
  const workspaceFilter = options.workspaceId === undefined ? undefined : requireNonEmptyString(options.workspaceId, 'workspaceId');
  if (options.rebuildSearch !== undefined && typeof options.rebuildSearch !== 'boolean') {
    throw new TesseraError('INVALID_ARGUMENT', 'rebuildSearch must be a boolean');
  }
  if (options.cleanOrphanFiles !== undefined && typeof options.cleanOrphanFiles !== 'boolean') {
    throw new TesseraError('INVALID_ARGUMENT', 'cleanOrphanFiles must be a boolean');
  }
  const rebuildSearch = options.rebuildSearch ?? true;
  const cleanOrphanFiles = options.cleanOrphanFiles ?? true;

  return runtime.transaction('repair', async () => {
    const db = runtime.db;
    // Recreate/clear the derived search tables. A full rebuild starts from empty derived tables;
    // a scoped rebuild keeps other workspaces and only clears the target plus orphan FTS rows.
    if (rebuildSearch) {
      if (workspaceFilter === undefined) {
        resetDerivedTables(runtime);
      } else {
        db.exec(CHUNKS_TABLE_SQL);
        db.exec(CHUNKS_FTS_SQL);
      }
    } else {
      // Verify-only passes still tolerate a missing derived table; no derived rows are touched.
      db.exec(CHUNKS_TABLE_SQL);
      db.exec(CHUNKS_FTS_SQL);
    }

    const warnings: string[] = [];
    const pending = runtime.retryPendingCleanup();
    warnings.push(...pending.warnings);

    const artifacts: Artifact[] = (
      db.prepare(`SELECT ${ARTIFACT_COLUMNS} FROM artifacts ORDER BY workspace_id ASC, created_at ASC, id ASC`).all() as unknown as ArtifactRow[]
    ).map(rowToArtifact);
    const contentRows = db
      .prepare('SELECT key, workspace_id, content_hash, byte_size, file_name FROM contents ORDER BY key ASC')
      .all() as unknown as ContentRow[];
    const contentByKey = new Map(contentRows.map((row) => [row.key, row]));
    const targetWorkspaces =
      workspaceFilter !== undefined ? [workspaceFilter] : Array.from(new Set(artifacts.map((artifact) => artifact.workspaceId))).sort();
    const targetSet = new Set(targetWorkspaces);
    const targetArtifacts = artifacts.filter((artifact) => targetSet.has(artifact.workspaceId));
    const scopedContentRows = workspaceFilter === undefined ? contentRows : contentRows.filter((row) => row.workspace_id === workspaceFilter);

    const missing = new Set<string>();
    const corrupt = new Set<string>();
    for (const row of scopedContentRows) {
      if (!isCanonicalContentRow(row)) {
        corrupt.add(row.key);
        continue;
      }
      const inspected = inspectContentFile(runtime, row.key, row.file_name, row.content_hash);
      if (inspected.status === 'missing') missing.add(row.key);
      else if (inspected.status === 'corrupt') corrupt.add(row.key);
    }

    let contentsRecovered = 0;
    let chunksRebuilt = 0;
    const searchIndex = new SqliteSearchIndex(runtime);
    const updateSearchable = db.prepare('UPDATE artifacts SET searchable = ? WHERE workspace_id = ? AND id = ?');

    if (rebuildSearch && workspaceFilter !== undefined) {
      await clearWorkspaceIndex(runtime, searchIndex, workspaceFilter);
    }

    for (const artifact of targetArtifacts) {
      const key = `${artifact.workspaceId}:${artifact.contentHash}`;
      const row = contentByKey.get(key);
      let inspected: ContentInspection;
      if (row !== undefined && (!isCanonicalContentRow(row) || row.workspace_id !== artifact.workspaceId || row.content_hash !== artifact.contentHash)) {
        // Metadata row does not describe this artifact's authoritative content: never trust the file.
        inspected = { status: 'corrupt', path: join(runtime.paths.contentDir, contentFileNameFor(key)), reason: 'contents row does not match the artifact workspace/content hash' };
      } else {
        // Always bind the file to the artifact's authoritative content hash as well as its own.
        inspected = inspectContentFile(runtime, key, row?.file_name, artifact.contentHash);
      }
      if (inspected.status === 'ok') {
        if (row === undefined) {
          const fileName = contentFileNameFor(key);
          db.prepare('INSERT INTO contents (key, workspace_id, content_hash, byte_size, file_name, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
            key,
            artifact.workspaceId,
            inspected.content.contentHash,
            inspected.content.byteSize,
            fileName,
            new Date().toISOString(),
          );
          contentByKey.set(key, {
            key,
            workspace_id: artifact.workspaceId,
            content_hash: inspected.content.contentHash,
            byte_size: inspected.content.byteSize,
            file_name: fileName,
          });
          contentsRecovered += 1;
        }
        missing.delete(key);
        corrupt.delete(key);
        if (rebuildSearch) {
          const chunks = buildContentChunks(artifact, inspected.content.blocks);
          if (chunks.length > 0) await searchIndex.indexChunks(chunks);
          chunksRebuilt += chunks.length;
          if (!artifact.searchable) {
            updateSearchable.run(1, artifact.workspaceId, artifact.id);
            artifact.searchable = true;
          }
        }
      } else {
        if (inspected.status === 'missing') {
          missing.add(key);
          corrupt.delete(key);
        } else {
          corrupt.add(key);
          missing.delete(key);
        }
        if (rebuildSearch && artifact.searchable) {
          // Unreadable content must not remain reported as searchable; chunks were cleared above.
          updateSearchable.run(0, artifact.workspaceId, artifact.id);
          artifact.searchable = false;
        }
      }
    }

    let orphanFilesRemoved = 0;
    if (cleanOrphanFiles && workspaceFilter === undefined) {
      const expected = new Set<string>();
      // Use the derived names only: a corrupt/forged contents.file_name must never protect an
      // orphan or redirect cleanup outside content/.
      for (const row of contentByKey.values()) expected.add(contentFileNameFor(row.key));
      for (const artifact of artifacts) expected.add(contentFileNameFor(`${artifact.workspaceId}:${artifact.contentHash}`));
      for (const name of listContentDir(runtime)) {
        if (expected.has(name)) continue;
        try {
          unlinkSync(join(runtime.paths.contentDir, name));
          orphanFilesRemoved += 1;
        } catch (error) {
          if (!isNotFound(error)) warnings.push(`could not remove orphan content file ${name}: ${errorMessage(error)}`);
        }
      }
    }

    return {
      ok: missing.size === 0 && corrupt.size === 0 && warnings.length === 0,
      workspaces: targetWorkspaces,
      artifactsChecked: targetArtifacts.length,
      contentsChecked: scopedContentRows.length,
      contentsMissing: [...missing].sort(),
      contentsCorrupt: [...corrupt].sort(),
      contentsRecovered,
      chunksRebuilt,
      searchIndexRebuilt: rebuildSearch,
      orphanFilesRemoved,
      pendingCleanupRemoved: pending.removed,
      warnings,
    };
  });
}

/**
 * Synchronous health snapshot. Reads and integrity-checks content files to verify
 * missing/corrupt/tampered state. Callers go through `store.diagnostics()` (async, queued) so
 * the snapshot never observes an uncommitted in-flight transaction.
 */
export function collectDiagnostics(
  runtime: SqliteRuntime,
  synchronous: 'full' | 'normal',
  backend: BackendDescription,
): StoreDiagnostics {
  const db = runtime.db;

  let schemaReadable = true;
  let userVersion = 0;
  let recordedVersion = 0;
  try {
    const versions = readSchemaVersions(db);
    userVersion = versions.userVersion;
    recordedVersion = versions.recordedVersion;
  } catch {
    schemaReadable = false;
  }
  const schemaVersion = Math.max(userVersion, recordedVersion);
  const schemaOk = schemaReadable && userVersion === SQLITE_SCHEMA_VERSION && recordedVersion === SQLITE_SCHEMA_VERSION;

  let journalMode = 'unknown';
  try {
    const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
    journalMode = String(journal?.journal_mode ?? 'unknown').toLowerCase();
  } catch {
    journalMode = 'unknown';
  }
  let foreignKeys = false;
  try {
    const row = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined;
    foreignKeys = Number(row?.foreign_keys ?? 0) === 1;
  } catch {
    foreignKeys = false;
  }

  let fts5 = true;
  let fts5Detail = 'chunks_fts readable';
  try {
    db.prepare('SELECT count(*) AS n FROM chunks_fts').get();
  } catch (error) {
    fts5 = false;
    fts5Detail = `chunks_fts unavailable: ${errorMessage(error)}; run repair()`;
  }

  let artifactCount = 0;
  let contentCount = 0;
  let chunkCount = 0;
  let artifactRows: Array<{ workspace_id: string; content_hash: string }> = [];
  let contentRows: Array<{ key: string; workspace_id: string; content_hash: string; file_name: string }> = [];
  let countsReadable = true;
  try {
    artifactCount = Number((db.prepare('SELECT count(*) AS n FROM artifacts').get() as { n: number }).n);
    contentCount = Number((db.prepare('SELECT count(*) AS n FROM contents').get() as { n: number }).n);
    chunkCount = Number((db.prepare('SELECT count(*) AS n FROM chunks').get() as { n: number }).n);
    artifactRows = db.prepare('SELECT workspace_id, content_hash FROM artifacts').all() as unknown as Array<{ workspace_id: string; content_hash: string }>;
    contentRows = db.prepare('SELECT key, workspace_id, content_hash, file_name FROM contents').all() as unknown as Array<{
      key: string;
      workspace_id: string;
      content_hash: string;
      file_name: string;
    }>;
  } catch {
    countsReadable = false;
  }

  let entries: string[] = [];
  try {
    entries = listContentDir(runtime);
  } catch {
    entries = [];
  }
  const contentByKey = new Map(contentRows.map((row) => [row.key, row]));
  const expected = new Set<string>();
  for (const row of contentRows) expected.add(contentFileNameFor(row.key));
  for (const row of artifactRows) expected.add(contentFileNameFor(`${row.workspace_id}:${row.content_hash}`));
  const orphanFiles = entries.filter((name) => !expected.has(name));
  const contentFiles = entries.filter((name) => name.endsWith('.json') && !name.startsWith('.tmp-')).length;

  const missing = new Set<string>();
  const corrupt = new Set<string>();
  for (const row of contentRows) {
    if (!isCanonicalContentRow(row)) {
      corrupt.add(row.key);
      continue;
    }
    const inspected = inspectContentFile(runtime, row.key, row.file_name, row.content_hash);
    if (inspected.status === 'missing') missing.add(row.key);
    else if (inspected.status === 'corrupt') corrupt.add(row.key);
  }
  for (const row of artifactRows) {
    const key = `${row.workspace_id}:${row.content_hash}`;
    const contentRow = contentByKey.get(key);
    if (contentRow !== undefined) {
      // A content row exists for this artifact; the content-row pass above already verified it.
      continue;
    }
    // Without a `contents` row the ContentStore cannot resolve the artifact; a corrupt file or a
    // forged path is distinguished from a merely missing metadata row so repair/diagnostics stay actionable.
    const inspected = inspectContentFile(runtime, key, undefined, row.content_hash);
    if (inspected.status === 'corrupt') corrupt.add(key);
    else missing.add(key);
  }

  const pendingCleanup = runtime.cleanupWarnings.length;
  const checks: DoctorCheck[] = [
    {
      name: 'schema-version',
      ok: schemaOk,
      detail: `schema ${schemaVersion} (migration ${recordedVersion}), supported ${SQLITE_SCHEMA_VERSION}`,
    },
    { name: 'journal-mode', ok: journalMode === 'wal', detail: `journal_mode=${journalMode}` },
    { name: 'foreign-keys', ok: foreignKeys, detail: `foreign_keys=${foreignKeys ? 1 : 0}` },
    { name: 'fts5', ok: fts5, detail: fts5Detail },
    {
      name: 'content-files',
      ok: countsReadable && missing.size === 0 && corrupt.size === 0,
      detail: `${artifactCount} artifact(s), ${contentCount} content row(s), ${missing.size} missing, ${corrupt.size} corrupt`,
    },
    {
      name: 'content-orphans',
      ok: orphanFiles.length === 0,
      detail: orphanFiles.length === 0 ? 'no orphan content files' : `${orphanFiles.length} orphan content file(s); run repair()`,
    },
    {
      name: 'pending-cleanup',
      ok: pendingCleanup === 0,
      detail: pendingCleanup === 0 ? 'no pending content-file cleanup' : `${pendingCleanup} content file deletion(s) pending; run repair()`,
    },
  ];

  return {
    ok: checks.every((check) => check.ok),
    dataDir: runtime.paths.dataDir,
    databasePath: runtime.paths.databasePath,
    schemaVersion,
    expectedSchemaVersion: SQLITE_SCHEMA_VERSION,
    journalMode,
    foreignKeys,
    synchronous,
    fts5,
    artifacts: artifactCount,
    contents: contentCount,
    chunks: chunkCount,
    contentFiles,
    orphanContentFiles: orphanFiles.length,
    missingContentFiles: missing.size,
    corruptContentFiles: corrupt.size,
    pendingCleanup,
    checks,
    backend,
  };
}
