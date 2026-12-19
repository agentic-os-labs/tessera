import { join, resolve } from 'node:path';
import {
  TesseraError,
  createCore,
  type BackendDescription,
  type Tessera,
} from '@agenticos/tessera-core';
import type {
  CreateSqliteTesseraOptions,
  RepairOptions,
  RepairReport,
  SqlitePorts,
  SqliteStore,
  SqliteStoreOptions,
  SqliteTesseraHandle,
  StoreDiagnostics,
  StorePaths,
} from './types.js';
import { SqliteArtifactRepository } from './sqlite/artifact-repository.js';
import { SqliteChangeLog } from './sqlite/change-log.js';
import { SqliteCheckpointRepository } from './sqlite/checkpoint-repository.js';
import { SqliteContentStore } from './sqlite/content-store.js';
import { SqliteLedgerRepository } from './sqlite/ledger-repository.js';
import { SqliteRuntime } from './sqlite/runtime.js';
import { collectDiagnostics, repairStore } from './sqlite/repair.js';
import { ensureDirectory, openConfiguredDatabase } from './sqlite/schema.js';
import { SqliteSearchIndex } from './sqlite/search-index.js';

const BACKEND_DESCRIPTION: BackendDescription = {
  content: 'sqlite-content-files',
  repository: 'sqlite',
  search: 'sqlite-fts5',
  changeLog: 'sqlite',
};

interface ValidatedOptions {
  dataDir: string;
  busyTimeoutMs: number;
  synchronous: 'full' | 'normal';
  clock?: SqliteStoreOptions['clock'];
  ids?: SqliteStoreOptions['ids'];
}

function validateOptions(options: SqliteStoreOptions): ValidatedOptions {
  if (options === null || typeof options !== 'object') {
    throw new TesseraError('INVALID_ARGUMENT', 'sqlite store options must be an object');
  }
  if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
    throw new TesseraError('INVALID_ARGUMENT', 'dataDir must be a non-empty string');
  }
  const busyTimeoutMs = options.busyTimeoutMs ?? 5_000;
  if (typeof busyTimeoutMs !== 'number' || !Number.isFinite(busyTimeoutMs) || busyTimeoutMs < 0 || !Number.isInteger(busyTimeoutMs)) {
    throw new TesseraError('INVALID_ARGUMENT', 'busyTimeoutMs must be a non-negative integer');
  }
  const synchronous = options.synchronous ?? 'full';
  if (synchronous !== 'full' && synchronous !== 'normal') {
    throw new TesseraError('INVALID_ARGUMENT', "synchronous must be 'full' or 'normal'");
  }
  if (options.clock !== undefined && (typeof options.clock !== 'object' || typeof options.clock.now !== 'function')) {
    throw new TesseraError('INVALID_ARGUMENT', 'clock must provide now()');
  }
  if (options.ids !== undefined && (typeof options.ids !== 'object' || typeof options.ids.newId !== 'function')) {
    throw new TesseraError('INVALID_ARGUMENT', 'ids must provide newId()');
  }
  return {
    dataDir: resolve(options.dataDir),
    busyTimeoutMs,
    synchronous,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.ids === undefined ? {} : { ids: options.ids }),
  };
}

function buildStore(options: ValidatedOptions): { store: SqliteStore; runtime: SqliteRuntime } {
  ensureDirectory(options.dataDir, 'data directory');
  const contentDir = join(options.dataDir, 'content');
  ensureDirectory(contentDir, 'content directory');
  const paths: StorePaths = {
    dataDir: options.dataDir,
    databasePath: join(options.dataDir, 'tessera.sqlite'),
    contentDir,
  };
  const { db } = openConfiguredDatabase({
    databasePath: paths.databasePath,
    busyTimeoutMs: options.busyTimeoutMs,
    synchronous: options.synchronous,
  });
  let runtime: SqliteRuntime;
  try {
    runtime = new SqliteRuntime(db, paths, options.clock, options.ids, options.synchronous);
  } catch (error) {
    try {
      db.close();
    } catch {
      // Opening failed; the original error describes why.
    }
    throw error;
  }
  const describe = (): BackendDescription => ({ ...BACKEND_DESCRIPTION });
  const contentStore = new SqliteContentStore(runtime);
  const artifacts = new SqliteArtifactRepository(runtime);
  const checkpoints = new SqliteCheckpointRepository(runtime);
  const search = new SqliteSearchIndex(runtime);
  const ledger = new SqliteLedgerRepository(runtime);
  const changes = new SqliteChangeLog(runtime);
  const ports: SqlitePorts = {
    contentStore,
    artifacts,
    checkpoints,
    search,
    ledger,
    changes,
    clock: runtime.clock,
    ids: runtime.ids,
    describe,
    transaction: <T>(work: () => Promise<T>): Promise<T> => runtime.transaction('core.transaction', work),
  };
  const store: SqliteStore = {
    ports,
    paths,
    describe,
    repair: (repairOptions?: RepairOptions): Promise<RepairReport> => repairStore(runtime, repairOptions),
    diagnostics: (): Promise<StoreDiagnostics> =>
      runtime.read('diagnostics', () => collectDiagnostics(runtime, options.synchronous, describe())),
    close: (): Promise<void> => runtime.close(),
  };
  return { store, runtime };
}

/**
 * Opens the local store and exposes the low-level core ports plus maintenance operations.
 * Opening is synchronous: it creates `dataDir`/`content`, opens SQLite in WAL mode, probes
 * FTS5 and applies forward-only migrations. Throws a typed `TesseraError` on failure.
 */
export function openSqliteStore(options: SqliteStoreOptions): SqliteStore {
  return buildStore(validateOptions(options)).store;
}

/**
 * Opens the local store and wires it to `createCore`, returning the ready-to-use `Tessera`
 * operations together with `close()`, `repair()`, `diagnostics()`, `describe()` and `paths`.
 * The adapter/host needs only `{ dataDir }`; see the package README for the exact API.
 */
export function createSqliteTessera(options: CreateSqliteTesseraOptions): SqliteTesseraHandle {
  const validated = validateOptions(options);
  if (options.runner !== undefined && (typeof options.runner !== 'object' || options.runner === null || typeof options.runner.run !== 'function')) {
    throw new TesseraError('INVALID_ARGUMENT', 'runner must provide run(request)');
  }
  const { store, runtime } = buildStore(validated);
  const core = createCore(store.ports, options.runner === undefined ? {} : { runner: options.runner });
  const tessera: Tessera = {
    ingest: (input) => runtime.runOperation('tessera.ingest', () => core.ingest(input)),
    get: (ref, range) => runtime.runOperation('tessera.get', () => core.get(ref, range)),
    search: (request) => runtime.runOperation('tessera.search', () => core.search(request)),
    saveCheckpoint: (input) => runtime.runOperation('tessera.saveCheckpoint', () => core.saveCheckpoint(input)),
    loadCheckpoint: (scope) => runtime.runOperation('tessera.loadCheckpoint', () => core.loadCheckpoint(scope)),
    record: (entry) => runtime.runOperation('tessera.record', () => core.record(entry)),
    stats: (query) => runtime.runOperation('tessera.stats', () => core.stats(query)),
    doctor: () => runtime.runOperation('tessera.doctor', () => core.doctor()),
    purge: (request) => runtime.runOperation('tessera.purge', () => core.purge(request)),
    analyze: (request) => runtime.runOperation('tessera.analyze', () => core.analyze(request)),
  };
  return { ...store, tessera };
}
