import type {
  ArtifactRepository,
  BackendDescription,
  ChangeLog,
  CheckpointRepository,
  Clock,
  ContentStore,
  CorePorts,
  DoctorCheck,
  IdGenerator,
  LedgerRepository,
  Runner,
  SearchIndex,
  Tessera,
} from '@agenticos/tessera-core';

/** Options common to the low-level store and the ready-to-use Tessera handle. */
export interface SqliteStoreOptions {
  /**
   * Directory holding the SQLite database (`tessera.sqlite`, plus WAL/SHM while open) and the
   * immutable content files (`content/<sha256(key)>.json`). Created recursively if missing.
   * Relative paths resolve against the process working directory at open time; pass an absolute
   * path from host code so the store location never depends on ambient state.
   */
  dataDir: string;
  /** Clock used for store-assigned timestamps and exposed to the core; defaults to the system clock. */
  clock?: Clock;
  /** ID generator for change records and exposed to the core; defaults to `randomIds`. */
  ids?: IdGenerator;
  /** SQLite busy timeout in milliseconds for contention with other connections/processes. Default 5000. */
  busyTimeoutMs?: number;
  /**
   * WAL synchronous mode. `full` (default) fsyncs each commit for durability across OS crashes;
   * `normal` is faster but a power loss may roll back the most recent commit (never corrupt).
   */
  synchronous?: 'full' | 'normal';
}

export interface CreateSqliteTesseraOptions extends SqliteStoreOptions {
  /** Host-supplied analysis runner; passed through to the core. */
  runner?: Runner;
}

/** Resolved on-disk locations owned by the store. */
export interface StorePaths {
  dataDir: string;
  databasePath: string;
  contentDir: string;
}

/** The complete core port set implemented by this package, plus the transaction seam. */
export interface SqlitePorts extends CorePorts {
  contentStore: ContentStore;
  artifacts: ArtifactRepository;
  checkpoints: CheckpointRepository;
  search: SearchIndex;
  ledger: LedgerRepository;
  changes: ChangeLog;
  clock: Clock;
  ids: IdGenerator;
  describe: () => BackendDescription;
  transaction<T>(work: () => Promise<T>): Promise<T>;
}

export interface RepairOptions {
  /** Restrict verification/rebuild to one workspace; orphan-file cleanup is skipped in that mode. */
  workspaceId?: string;
  /** Rebuild the derived chunks/FTS projection from authoritative artifacts and content (default true). */
  rebuildSearch?: boolean;
  /** Remove content files not referenced by any artifact or content row (default true; full repair only). */
  cleanOrphanFiles?: boolean;
}

export interface RepairReport {
  ok: boolean;
  workspaces: string[];
  artifactsChecked: number;
  contentsChecked: number;
  /** Content keys referenced by artifacts that could not be read (missing file or missing metadata row). */
  contentsMissing: string[];
  /** Content keys whose file is unreadable, invalid, or fails the content-hash integrity check. */
  contentsCorrupt: string[];
  /** Content metadata rows re-adopted from valid content files (recovery from lost `contents` rows). */
  contentsRecovered: number;
  chunksRebuilt: number;
  searchIndexRebuilt: boolean;
  orphanFilesRemoved: number;
  pendingCleanupRemoved: number;
  warnings: string[];
}

export interface StoreDiagnostics {
  ok: boolean;
  dataDir: string;
  databasePath: string;
  schemaVersion: number;
  expectedSchemaVersion: number;
  journalMode: string;
  foreignKeys: boolean;
  synchronous: 'full' | 'normal';
  fts5: boolean;
  artifacts: number;
  contents: number;
  chunks: number;
  contentFiles: number;
  orphanContentFiles: number;
  missingContentFiles: number;
  corruptContentFiles: number;
  pendingCleanup: number;
  checks: DoctorCheck[];
  backend: BackendDescription;
}

export interface SqliteStore {
  /** Low-level core ports; host code should normally use `tessera` (or `createCore(store.ports)`). */
  ports: SqlitePorts;
  paths: StorePaths;
  describe(): BackendDescription;
  /** Verify content and rebuild the derived search index; see README. Safe to run on open or on demand. */
  repair(options?: RepairOptions): Promise<RepairReport>;
  /**
   * Health snapshot for doctor/diagnostics surfaces. Async and serialized through the store
   * queue: it waits for any in-flight transaction/port call to finish, so it never observes
   * uncommitted intermediate state (and never reports a transient false alarm during capture).
   * Rejects with UNAVAILABLE if the store is closed or closing. Inside a `ports.transaction`
   * callback it observes that transaction's uncommitted state (internal use only).
   */
  diagnostics(): Promise<StoreDiagnostics>;
  /**
   * Close the SQLite connection. Awaits in-flight Tessera operations and queued port calls;
   * new operations are rejected once closing starts. Idempotent.
   */
  close(): Promise<void>;
}

export interface SqliteTesseraHandle extends SqliteStore {
  /** Ready-to-use core operations wired to this store (and the optional Runner). */
  tessera: Tessera;
}
