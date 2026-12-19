import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TesseraError } from '@agenticos/tessera-core';

/** Current on-disk schema version. Forward-only: bump together with a new migration entry. */
export const SQLITE_SCHEMA_VERSION = 1;

export interface SqlExecTarget {
  exec(sql: string): void;
}

export function sqliteErrorInfo(error: unknown): { code?: string; errcode?: number; errstr?: string; message: string } {
  if (error instanceof Error) {
    const candidate = error as Error & { code?: unknown; errcode?: unknown; errstr?: unknown };
    return {
      ...(typeof candidate.code === 'string' ? { code: candidate.code } : {}),
      ...(typeof candidate.errcode === 'number' ? { errcode: candidate.errcode } : {}),
      ...(typeof candidate.errstr === 'string' ? { errstr: candidate.errstr } : {}),
      message: error.message,
    };
  }
  return { message: String(error) };
}

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_IOERR = 10;
const SQLITE_CORRUPT = 11;
const SQLITE_FULL = 13;
const SQLITE_CANTOPEN = 14;
const SQLITE_CONSTRAINT = 19;
const SQLITE_NOTADB = 26;
const SQLITE_READONLY = 8;

/**
 * Maps SQLite and filesystem errors to the typed core error taxonomy. `TesseraError`s pass
 * through unchanged so validation/conflict errors keep their code and message.
 */
export function mapSqliteError(operation: string, error: unknown): TesseraError {
  if (error instanceof TesseraError) return error;
  const info = sqliteErrorInfo(error);
  const base = info.errcode === undefined ? undefined : info.errcode & 0xff;
  if (base === SQLITE_BUSY || base === SQLITE_LOCKED) {
    return new TesseraError('UNAVAILABLE', `${operation}: SQLite database is busy or locked (${info.message}); retry the operation`, {
      retryable: true,
      cause: error,
      details: info,
    });
  }
  if (base === SQLITE_CORRUPT || base === SQLITE_NOTADB) {
    return new TesseraError(
      'UNAVAILABLE',
      `${operation}: SQLite database is corrupt or not a database file (${info.message}); restore from backup or recreate the store`,
      { cause: error, details: info },
    );
  }
  if (base === SQLITE_IOERR || base === SQLITE_CANTOPEN || base === SQLITE_FULL || base === SQLITE_READONLY) {
    return new TesseraError('UNAVAILABLE', `${operation}: SQLite storage error (${info.message})`, { cause: error, details: info });
  }
  if (base === SQLITE_CONSTRAINT) {
    // 1555 = PRIMARY KEY, 2067 = UNIQUE; 1299 = NOT NULL, 275 = CHECK, 787 = FOREIGN KEY; 1811 = trigger RAISE.
    if (info.errcode === 1555 || info.errcode === 2067) {
      return new TesseraError('CONFLICT', `${operation}: ${info.message}`, { cause: error, details: info });
    }
    if (info.errcode === 1299 || info.errcode === 275 || info.errcode === 787) {
      return new TesseraError('INVALID_ARGUMENT', `${operation}: ${info.message}`, { cause: error, details: info });
    }
    return new TesseraError('INTERNAL', `${operation}: ${info.message}`, { cause: error, details: info });
  }
  // A missing/derived search table (or a malformed FTS index) means the rebuildable projection is
  // gone, not that the caller did something wrong: surface it as UNAVAILABLE and point at repair().
  if (base === 1 && /no such table|no such index|malformed|fts5:|database disk image/i.test(info.message)) {
    return new TesseraError('UNAVAILABLE', `${operation}: the derived search index or schema is missing or corrupt (${info.message}); run repair()`, {
      cause: error,
      details: info,
    });
  }
  return new TesseraError('INTERNAL', `${operation}: ${info.message}`, { cause: error, details: info });
}

/** Maps filesystem errors to UNAVAILABLE/INVALID_ARGUMENT with the path and operation in the message. */
export function mapFsError(operation: string, error: unknown): TesseraError {
  if (error instanceof TesseraError) return error;
  const info = sqliteErrorInfo(error);
  return new TesseraError('UNAVAILABLE', `${operation}: ${info.message}`, { cause: error, details: info });
}

export function ensureDirectory(path: string, label: string): void {
  try {
    mkdirSync(path, { recursive: true });
  } catch (error) {
    throw mapFsError(`create ${label} ${path}`, error);
  }
}

/**
 * Probes for FTS5 support with a temporary virtual table (never touches the store schema).
 * A Node build without FTS5 fails here with one clear, actionable error instead of a
 * mysterious failure later when the search table is first used.
 */
export function assertFts5Available(target: SqlExecTarget): void {
  try {
    target.exec('CREATE VIRTUAL TABLE temp.tessera_fts5_probe USING fts5(text); DROP TABLE temp.tessera_fts5_probe;');
  } catch (cause) {
    throw new TesseraError(
      'UNAVAILABLE',
      'SQLite FTS5 is unavailable in this Node.js runtime; @agenticos/tessera-store-sqlite requires Node.js >= 22.19 built with SQLite FTS5 enabled.',
      { cause, details: { sqlite: sqliteErrorInfo(cause) } },
    );
  }
}

export const CHUNKS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  session_id TEXT,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  text TEXT NOT NULL,
  source_path TEXT NOT NULL,
  start_offset INTEGER,
  end_offset INTEGER,
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_workspace_artifact ON chunks (workspace_id, artifact_id);
CREATE INDEX IF NOT EXISTS idx_chunks_workspace_session ON chunks (workspace_id, session_id);
`;

/** FTS5 tokenizer aligned with the core tokenizer: Unicode letters/digits, underscore kept, diacritics kept, case-folded. */
export const CHUNKS_FTS_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  text,
  tokenize="unicode61 remove_diacritics 0 tokenchars '_'"
);
`;

const SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS contents (
  key TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  file_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contents_workspace_hash ON contents (workspace_id, content_hash);

CREATE TABLE IF NOT EXISTS artifacts (
  workspace_id TEXT NOT NULL,
  id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  estimated_tokens INTEGER NOT NULL CHECK (estimated_tokens >= 0),
  block_kinds TEXT NOT NULL,
  has_structured_data INTEGER NOT NULL CHECK (has_structured_data IN (0, 1)),
  has_binary INTEGER NOT NULL CHECK (has_binary IN (0, 1)),
  origin TEXT NOT NULL,
  searchable INTEGER NOT NULL CHECK (searchable IN (0, 1)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, content_hash)
);
CREATE INDEX IF NOT EXISTS idx_artifacts_workspace_created ON artifacts (workspace_id, created_at, id);

CREATE TABLE IF NOT EXISTS checkpoints (
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  previous_checkpoint_id TEXT,
  title TEXT,
  items TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, session_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_session ON checkpoints (workspace_id, session_id, revision);

CREATE TABLE IF NOT EXISTS ledger_entries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  workspace_id TEXT NOT NULL,
  session_id TEXT,
  principal_id TEXT,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL,
  at TEXT NOT NULL,
  tool TEXT,
  artifact_id TEXT,
  original_bytes INTEGER,
  displayed_bytes INTEGER,
  avoided_tokens_estimate REAL,
  retrieval_tokens_estimate REAL,
  duration_ms REAL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_ledger_workspace_seq ON ledger_entries (workspace_id, seq);
CREATE INDEX IF NOT EXISTS idx_ledger_workspace_session ON ledger_entries (workspace_id, session_id, seq);

CREATE TABLE IF NOT EXISTS changes (
  workspace_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  entity_id TEXT,
  revision INTEGER,
  at TEXT NOT NULL,
  data TEXT,
  PRIMARY KEY (workspace_id, sequence)
);
CREATE INDEX IF NOT EXISTS idx_changes_workspace_sequence ON changes (workspace_id, sequence);
`;

export interface Migration {
  version: number;
  name: string;
  up(db: DatabaseSync): void;
}

/**
 * Forward-only migrations. Never edit an applied migration; append a new version and bump
 * SQLITE_SCHEMA_VERSION. Tables are created without cross-table foreign keys on purpose:
 * immutable content, artifacts, checkpoints and the append-only ledger/change log are
 * independent ports (and tombstones/ledger entries must outlive purged artifacts), so
 * referential coupling belongs to the operations, not SQLite cascades. `PRAGMA foreign_keys`
 * remains enabled for future tables.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial-store',
    up(db) {
      db.exec(SCHEMA_V1_SQL);
      db.exec(CHUNKS_TABLE_SQL);
      db.exec(CHUNKS_FTS_SQL);
    },
  },
];

export interface MigrationResult {
  fromVersion: number;
  toVersion: number;
  applied: number[];
}

export function readSchemaVersions(db: DatabaseSync): { userVersion: number; recordedVersion: number } {
  const userRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const recorded = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get() as { version?: number } | undefined;
  return { userVersion: Number(userRow?.user_version ?? 0), recordedVersion: Number(recorded?.version ?? 0) };
}

function isBusyError(error: unknown): boolean {
  const errcode = sqliteErrorInfo(error).errcode;
  if (errcode === undefined) return false;
  const base = errcode & 0xff;
  return base === SQLITE_BUSY || base === SQLITE_LOCKED;
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  // Synchronous sleep without a dependency: blocks this thread only, never spins.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Retries one synchronous SQLite step while it fails with SQLITE_BUSY/LOCKED, up to `timeoutMs`.
 * SQLite's busy handler covers most statement waits, but the WAL-mode transition and the first
 * migration on a freshly created database can still surface SQLITE_BUSY when several processes
 * open the same file at once; those steps retry here until the lock clears.
 */
export function withBusyRetry<T>(timeoutMs: number, operation: () => T): T {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    try {
      return operation();
    } catch (error) {
      if (!isBusyError(error) || Date.now() >= deadline) throw error;
      sleepSync(Math.min(25, Math.max(1, deadline - Date.now())));
    }
  }
}

function runMigrationsOnce(db: DatabaseSync): MigrationResult {
  let inTransaction = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;
    // Re-read everything under the write lock: another process may have applied migrations while
    // we were opening, so only the state observed inside this transaction decides what runs next.
    db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    const rows = db.prepare('SELECT version, name FROM schema_migrations ORDER BY version ASC').all() as unknown as Array<{
      version: number;
      name: string;
    }>;
    const known = new Map(MIGRATIONS.map((migration) => [migration.version, migration]));
    const userRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const fromVersion = Number(userRow?.user_version ?? 0);
    let current = fromVersion;
    for (const row of rows) {
      const version = Number(row.version);
      if (!known.has(version)) {
        throw new TesseraError(
          'UNAVAILABLE',
          `database schema version ${version} ("${row.name}") is newer than supported version ${SQLITE_SCHEMA_VERSION}; upgrade @agenticos/tessera-store-sqlite or restore a compatible backup`,
        );
      }
      current = Math.max(current, version);
    }
    if (current > SQLITE_SCHEMA_VERSION) {
      throw new TesseraError(
        'UNAVAILABLE',
        `database schema version ${current} is newer than supported version ${SQLITE_SCHEMA_VERSION}; upgrade @agenticos/tessera-store-sqlite or restore a compatible backup`,
      );
    }
    const pending = MIGRATIONS.filter((migration) => migration.version > current);
    const applied: number[] = [];
    for (const migration of pending) {
      migration.up(db);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        new Date().toISOString(),
      );
      db.exec(`PRAGMA user_version = ${migration.version}`);
      applied.push(migration.version);
    }
    // Keep the header stamp consistent with the migration table (also repairs a crash between writes).
    const finalVersion = Math.max(current, ...applied);
    if (fromVersion !== finalVersion) db.exec(`PRAGMA user_version = ${finalVersion}`);
    db.exec('COMMIT');
    inTransaction = false;
    return { fromVersion, toVersion: finalVersion, applied };
  } catch (error) {
    if (inTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The original migration error is the actionable one; SQLite rolls back on close anyway.
      }
    }
    throw error;
  }
}

/**
 * Forward-only migration runner. The whole pending set runs in one `BEGIN IMMEDIATE`
 * transaction after re-reading the schema state inside the lock, so concurrent first opens
 * serialise: the first process applies the migrations, the others observe the committed
 * version and skip them. A busy lock is retried up to `retryTimeoutMs`.
 */
export function runMigrations(db: DatabaseSync, retryTimeoutMs = 5_000): MigrationResult {
  try {
    return withBusyRetry(retryTimeoutMs, () => runMigrationsOnce(db));
  } catch (error) {
    throw mapSqliteError('run migrations', error);
  }
}

export interface OpenDatabaseOptions {
  databasePath: string;
  busyTimeoutMs: number;
  synchronous: 'full' | 'normal';
}

export interface OpenDatabaseResult {
  db: DatabaseSync;
  migration: MigrationResult;
}

export function openConfiguredDatabase(options: OpenDatabaseOptions): OpenDatabaseResult {
  try {
    mkdirSync(dirname(options.databasePath), { recursive: true });
  } catch (error) {
    throw mapFsError(`create database directory ${dirname(options.databasePath)}`, error);
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(options.databasePath, { timeout: options.busyTimeoutMs });
    db.exec(`PRAGMA busy_timeout = ${Math.floor(options.busyTimeoutMs)}`);
    db.exec('PRAGMA foreign_keys = ON');
    // Switching a freshly created database to WAL takes a write lock; concurrent first opens
    // can observe SQLITE_BUSY here, so retry until the winner's WAL mode is visible.
    const database = db;
    withBusyRetry(options.busyTimeoutMs, () => {
      const journal = database.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: string } | undefined;
      const journalMode = String(journal?.journal_mode ?? '').toLowerCase();
      if (journalMode !== 'wal') {
        throw new TesseraError('UNAVAILABLE', `could not enable SQLite WAL mode on ${options.databasePath} (journal_mode=${journalMode || 'unknown'})`);
      }
      return journalMode;
    });
    db.exec(`PRAGMA synchronous = ${options.synchronous === 'full' ? 'FULL' : 'NORMAL'}`);
  } catch (error) {
    try {
      db?.close();
    } catch {
      // Opening failed; the original error describes why.
    }
    throw mapSqliteError(`open SQLite database ${options.databasePath}`, error);
  }
  try {
    assertFts5Available(db);
    const migration = runMigrations(db, options.busyTimeoutMs);
    return { db, migration };
  } catch (error) {
    try {
      db.close();
    } catch {
      // Opening failed; the original error describes why.
    }
    throw mapSqliteError(`initialize SQLite database ${options.databasePath}`, error);
  }
}
