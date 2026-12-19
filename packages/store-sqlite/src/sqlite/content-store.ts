import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  TesseraError,
  type ContentBlock,
  type ContentStore,
  type StoredContent,
} from '@agenticos/tessera-core';
import { mapFsError } from './schema.js';
import type { SqliteRuntime } from './runtime.js';
import {
  assertContentBlocks,
  contentFileNameFor,
  hashBlocks,
  requireInteger,
  requireNonEmptyString,
} from './values.js';

interface ContentRow {
  key: string;
  workspace_id: string;
  content_hash: string;
  byte_size: number;
  file_name: string;
}

export type ContentInspection =
  | { status: 'ok'; content: StoredContent; path: string }
  | { status: 'missing'; path: string }
  | { status: 'corrupt'; path: string; reason: string };

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Validates a stored content payload read from disk; throws UNAVAILABLE when it is not
 * trustworthy. The file must bind to the canonical key, its own internal hash and the
 * authoritative hash supplied by the caller (`contents.content_hash` or the artifact's
 * `contentHash`), so a file whose content was swapped *and* re-hashed is still rejected.
 */
function parseStoredContent(raw: string, expectedKey: string, filePath: string, expectedHash?: string): StoredContent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new TesseraError('UNAVAILABLE', `content file for ${expectedKey} is corrupt (invalid JSON)`, {
      cause: error,
      details: { key: expectedKey, path: filePath },
    });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TesseraError('UNAVAILABLE', `content file for ${expectedKey} is corrupt (payload is not an object)`, {
      details: { key: expectedKey, path: filePath },
    });
  }
  const record = parsed as Record<string, unknown>;
  if (record.key !== expectedKey) {
    throw new TesseraError('UNAVAILABLE', `content file for ${expectedKey} is corrupt (key mismatch)`, {
      details: { key: expectedKey, path: filePath },
    });
  }
  let workspaceId: string;
  let contentHash: string;
  let byteSize: number;
  let blocks: ContentBlock[];
  try {
    workspaceId = requireNonEmptyString(record.workspaceId, 'workspaceId');
    contentHash = requireNonEmptyString(record.contentHash, 'contentHash');
    byteSize = requireInteger(record.byteSize, 'byteSize', 0);
    blocks = assertContentBlocks(record.blocks, 'blocks');
  } catch (error) {
    throw new TesseraError('UNAVAILABLE', `content file for ${expectedKey} is corrupt (${errorMessage(error)})`, {
      cause: error,
      details: { key: expectedKey, path: filePath },
    });
  }
  const actualHash = hashBlocks(blocks);
  if (actualHash !== contentHash) {
    throw new TesseraError(
      'UNAVAILABLE',
      `content file for ${expectedKey} failed the integrity check (content hash mismatch); the file was modified or corrupted`,
      { details: { key: expectedKey, path: filePath, expected: contentHash, actual: actualHash } },
    );
  }
  const canonicalKey = `${workspaceId}:${contentHash}`;
  if (expectedKey !== canonicalKey) {
    throw new TesseraError(
      'UNAVAILABLE',
      `content file for ${expectedKey} failed the integrity check (payload key does not match its workspace/content hash ${canonicalKey})`,
      { details: { key: expectedKey, path: filePath, canonicalKey } },
    );
  }
  if (expectedHash !== undefined && contentHash !== expectedHash) {
    throw new TesseraError(
      'UNAVAILABLE',
      `content file for ${expectedKey} failed the integrity check (content hash ${contentHash} does not match the authoritative hash ${expectedHash})`,
      { details: { key: expectedKey, path: filePath, expected: expectedHash, actual: contentHash } },
    );
  }
  return { key: expectedKey, workspaceId, contentHash, blocks, byteSize };
}

/** The only file name the store will ever read for `key`; a metadata row may not redirect it. */
function resolveContentFilePath(runtime: SqliteRuntime, key: string, fileName?: string): string {
  const derivedName = contentFileNameFor(key);
  if (fileName !== undefined && fileName !== derivedName) {
    throw new TesseraError(
      'UNAVAILABLE',
      `contents.file_name for ${key} ("${fileName}") does not match the derived content file name ("${derivedName}"); refusing to read the file (path traversal or corrupt metadata)`,
      { details: { key, fileName, derivedName } },
    );
  }
  return join(runtime.paths.contentDir, derivedName);
}

function assertContentRow(row: { key: string; workspace_id: string; content_hash: string }): void {
  if (row.key !== `${row.workspace_id}:${row.content_hash}`) {
    throw new TesseraError(
      'UNAVAILABLE',
      `contents row for ${row.key} is corrupt (key does not match workspace_id/content_hash); run repair() or restore the metadata`,
      { details: { key: row.key, workspaceId: row.workspace_id, contentHash: row.content_hash } },
    );
  }
}

/**
 * Reads and validates a content file. Throws a typed UNAVAILABLE error on missing/corrupt
 * content rather than returning data that cannot be trusted; callers that want a
 * non-throwing classification (repair, diagnostics) use `inspectContentFile`.
 */
export function loadStoredContentFile(runtime: SqliteRuntime, key: string, fileName?: string, expectedHash?: string): StoredContent {
  const filePath = resolveContentFilePath(runtime, key, fileName);
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (isNotFound(error)) {
      throw new TesseraError(
        'UNAVAILABLE',
        `content file for ${key} is missing (${filePath}); the artifact cannot be read until the file is restored or the store is repaired`,
        { details: { key, path: filePath } },
      );
    }
    throw mapFsError(`read content file ${filePath}`, error);
  }
  return parseStoredContent(raw, key, filePath, expectedHash);
}

export function inspectContentFile(runtime: SqliteRuntime, key: string, fileName?: string, expectedHash?: string): ContentInspection {
  let filePath: string;
  try {
    filePath = resolveContentFilePath(runtime, key, fileName);
  } catch (error) {
    return { status: 'corrupt', path: join(runtime.paths.contentDir, contentFileNameFor(key)), reason: errorMessage(error) };
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return { status: 'missing', path: filePath };
    return { status: 'corrupt', path: filePath, reason: errorMessage(error) };
  }
  try {
    return { status: 'ok', content: parseStoredContent(raw, key, filePath, expectedHash), path: filePath };
  } catch (error) {
    return { status: 'corrupt', path: filePath, reason: errorMessage(error) };
  }
}

/** Writes a file atomically via a same-directory temp file + rename. */
function writeFileAtomic(filePath: string, data: string): void {
  const tempPath = join(dirname(filePath), `.tmp-${randomUUID()}`);
  try {
    writeFileSync(tempPath, data, 'utf8');
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // The temp file may not have been created; the original error is what matters.
    }
    throw mapFsError(`write content file ${filePath}`, error);
  }
}

function validateStoredContentInput(content: StoredContent): StoredContent {
  if (content === null || typeof content !== 'object') {
    throw new TesseraError('INVALID_ARGUMENT', 'content must be a StoredContent object');
  }
  const key = requireNonEmptyString(content.key, 'content.key');
  const workspaceId = requireNonEmptyString(content.workspaceId, 'content.workspaceId');
  const contentHash = requireNonEmptyString(content.contentHash, 'content.contentHash');
  const byteSize = requireInteger(content.byteSize, 'content.byteSize', 0);
  const blocks = assertContentBlocks(content.blocks, 'content.blocks');
  const canonicalKey = `${workspaceId}:${contentHash}`;
  if (key !== canonicalKey) {
    throw new TesseraError(
      'INVALID_ARGUMENT',
      `content.key must be the canonical '<workspaceId>:<contentHash>' form (expected ${canonicalKey}, got ${key})`,
    );
  }
  return { key, workspaceId, contentHash, blocks, byteSize };
}

/**
 * Immutable content files + metadata rows. Files are written before the metadata row and the
 * row only commits with the enclosing core transaction. Content is addressed by
 * `workspaceId:contentHash`; the same hash in two workspaces is stored twice on purpose so a
 * shared store never leaks cross-workspace existence through dedupe. Reads verify the
 * canonical content hash before returning blocks.
 */
export class SqliteContentStore implements ContentStore {
  constructor(private readonly runtime: SqliteRuntime) {}

  async put(content: StoredContent): Promise<{ created: boolean }> {
    const normalized = validateStoredContentInput(content);
    return this.runtime.write('content.put', () => {
      const db = this.runtime.db;
      const existing = db
        .prepare('SELECT key, workspace_id, content_hash, byte_size, file_name FROM contents WHERE key = ?')
        .get(normalized.key) as ContentRow | undefined;
      if (existing !== undefined) {
        // Immutable: replaying a key never overwrites stored content; still fail loudly if the
        // existing file is missing or corrupt so a broken store is never masked as a dedupe hit.
        assertContentRow(existing);
        loadStoredContentFile(this.runtime, normalized.key, existing.file_name, existing.content_hash);
        return { created: false };
      }
      const actualHash = hashBlocks(normalized.blocks);
      if (actualHash !== normalized.contentHash) {
        throw new TesseraError('INVALID_ARGUMENT', `contentHash for ${normalized.key} does not match the canonical content`);
      }
      const filePath = join(this.runtime.paths.contentDir, contentFileNameFor(normalized.key));
      const existed = existsSync(filePath);
      writeFileAtomic(filePath, JSON.stringify(normalized));
      if (!existed) this.runtime.trackCreatedFile(filePath);
      try {
        db.prepare(
          'INSERT INTO contents (key, workspace_id, content_hash, byte_size, file_name, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(normalized.key, normalized.workspaceId, normalized.contentHash, normalized.byteSize, basename(filePath), new Date().toISOString());
        // Last writer wins: this put supersedes any deferred unlink of the same path in this transaction.
        this.runtime.cancelDeferredDelete(filePath);
      } catch (error) {
        // A transaction rollback cleans tracked files; clean here too for a direct (non-transactional) failure.
        if (!existed) this.runtime.discardCreatedFiles([filePath]);
        throw error;
      }
      return { created: true };
    });
  }

  async get(key: string): Promise<StoredContent | undefined> {
    requireNonEmptyString(key, 'content key');
    return this.runtime.read('content.get', () => {
      const row = this.runtime.db
        .prepare('SELECT key, workspace_id, content_hash, byte_size, file_name FROM contents WHERE key = ?')
        .get(key) as ContentRow | undefined;
      if (row === undefined) return undefined;
      assertContentRow(row);
      return loadStoredContentFile(this.runtime, key, row.file_name, row.content_hash);
    });
  }

  async delete(key: string): Promise<void> {
    requireNonEmptyString(key, 'content key');
    return this.runtime.write('content.delete', () => {
      const db = this.runtime.db;
      const row = db.prepare('SELECT key FROM contents WHERE key = ?').get(key) as { key: string } | undefined;
      if (row !== undefined) db.prepare('DELETE FROM contents WHERE key = ?').run(key);
      // Never follow a metadata-supplied file name when deleting: only the derived path inside content/.
      const filePath = join(this.runtime.paths.contentDir, contentFileNameFor(key));
      if (this.runtime.currentTx() !== undefined) {
        // Deleting the file before commit would break purge rollback; unlink only after a successful commit.
        this.runtime.deferFileDelete(filePath);
      } else {
        try {
          unlinkSync(filePath);
        } catch (error) {
          if (!isNotFound(error)) throw mapFsError(`delete content file ${filePath}`, error);
        }
      }
    });
  }
}
