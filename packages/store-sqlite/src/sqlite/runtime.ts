import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, unlinkSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { TesseraError, randomIds, systemClock, type Clock, type IdGenerator } from '@agenticos/tessera-core';
import type { StorePaths } from '../types.js';
import { mapSqliteError } from './schema.js';

interface TxContext {
  /** Content files created in this transaction; deleted if the transaction rolls back. */
  createdFiles: string[];
  /** Content files whose metadata row was deleted in this transaction; unlinked only after commit. */
  deferredDeletes: string[];
  savepointCounter: number;
}

interface OperationContext {
  active: true;
}

interface PendingCleanup {
  path: string;
  error: string;
}

/** FIFO promise queue: only one callback touches the synchronous SQLite connection outside a transaction. */
class OperationQueue {
  private tail: Promise<void> = Promise.resolve();

  runExclusive<T>(work: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(() => work());
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

/**
 * One queue per database path per process. Two store handles on the same data directory in the
 * same process must not fight over SQLite's write lock: `DatabaseSync` busy-waits synchronously
 * on the JS thread, so a second in-process connection waiting for a first connection's async
 * transaction would block the event loop that has to finish that transaction. Sharing the queue
 * serialises them cooperatively. Cross-process contention still uses SQLite's busy timeout.
 */
const sharedQueues = new Map<string, OperationQueue>();

function queueFor(databasePath: string): OperationQueue {
  let queue = sharedQueues.get(databasePath);
  if (queue === undefined) {
    queue = new OperationQueue();
    sharedQueues.set(databasePath, queue);
  }
  return queue;
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Owns the single synchronous SQLite connection and makes async core operations safe on it:
 *
 * - every external port call or transaction runs through a FIFO queue, so only one operation
 *   uses the connection outside a transaction;
 * - `transaction()` opens `BEGIN IMMEDIATE`, runs the work under `AsyncLocalStorage`, and
 *   commits or rolls back; port calls made inside the work join the open transaction instead
 *   of deadlocking on the queue;
 * - nested `transaction()` calls (for example a store caller re-entering) become SQLite
 *   savepoints, so an inner rollback keeps the outer work and an outer rollback removes all;
 * - content files created in a transaction are removed on rollback, and content files deleted
 *   in a transaction are unlinked only after commit (deferred deletion keeps purge atomic);
 * - `close()` waits for in-flight Tessera operations (tracked across async runner calls) and
 *   queued port calls before closing the connection.
 */
export class SqliteRuntime {
  private readonly txStorage = new AsyncLocalStorage<TxContext>();
  private readonly operationStorage = new AsyncLocalStorage<OperationContext>();
  private readonly queue: OperationQueue;
  private readonly pendingCleanup: PendingCleanup[] = [];
  private readonly activeWaiters: Array<() => void> = [];
  private activeOperations = 0;
  private closing = false;
  private closed = false;
  private closePromise: Promise<void> | undefined;

  constructor(
    readonly db: DatabaseSync,
    readonly paths: StorePaths,
    readonly clock: Clock = systemClock,
    readonly ids: IdGenerator = randomIds,
    readonly synchronous: 'full' | 'normal' = 'full',
  ) {
    this.queue = queueFor(paths.databasePath);
  }

  get cleanupWarnings(): readonly PendingCleanup[] {
    return this.pendingCleanup;
  }

  /** Current open transaction context, if the caller is running inside `transaction()`. */
  currentTx(): TxContext | undefined {
    return this.txStorage.getStore();
  }

  /** Rejects calls made after close began unless they belong to an already-running Tessera operation. */
  assertAccepting(operation: string): void {
    if (this.closed) throw new TesseraError('UNAVAILABLE', `${operation}: sqlite Tessera store is closed`);
    if (this.closing && this.operationStorage.getStore()?.active !== true) {
      throw new TesseraError('UNAVAILABLE', `${operation}: sqlite Tessera store is closing; no new operations are accepted`);
    }
  }

  private assertNotClosed(operation: string): void {
    if (this.closed) throw new TesseraError('UNAVAILABLE', `${operation}: sqlite Tessera store is closed`);
  }

  /**
   * Tracks a complete Tessera operation (including async hashing and a host Runner call) so
   * `close()` can drain it and its port calls are allowed to finish while closing.
   */
  runOperation<T>(operation: string, work: () => Promise<T>): Promise<T> {
    if (this.closed || (this.closing && this.operationStorage.getStore()?.active !== true)) {
      return Promise.reject(new TesseraError('UNAVAILABLE', `${operation}: sqlite Tessera store is closed`));
    }
    this.activeOperations += 1;
    return this.operationStorage.run({ active: true }, async () => {
      try {
        return await work();
      } catch (error) {
        throw mapSqliteError(operation, error);
      } finally {
        this.activeOperations -= 1;
        if (this.activeOperations === 0) {
          for (const resolve of this.activeWaiters.splice(0)) resolve();
        }
      }
    });
  }

  /** Runs a read-only port call: joins the open transaction or takes the queue. */
  async read<T>(operation: string, work: () => T | Promise<T>): Promise<T> {
    if (this.txStorage.getStore() !== undefined) return this.guard(operation, work);
    this.assertAccepting(operation);
    return this.queue.runExclusive(async () => {
      this.assertNotClosed(operation);
      return this.guard(operation, work);
    });
  }

  /** Runs a mutating port call atomically: joins the open transaction or opens one. */
  async write<T>(operation: string, work: () => T | Promise<T>): Promise<T> {
    if (this.txStorage.getStore() !== undefined) return this.guard(operation, work);
    return this.transaction(operation, async () => this.guard(operation, work));
  }

  /**
   * Runs `work` in a transaction. Outside a transaction this takes the queue and runs
   * `BEGIN IMMEDIATE` ... `COMMIT`/`ROLLBACK`; inside one it creates a savepoint.
   * Errors already mapped to `TesseraError` keep their code and message.
   */
  async transaction<T>(operation: string, work: () => Promise<T>): Promise<T> {
    const current = this.txStorage.getStore();
    if (current !== undefined) return this.nestedTransaction(operation, current, work);
    this.assertAccepting(operation);
    return this.queue.runExclusive(async () => {
      this.assertNotClosed(operation);
      try {
        this.db.exec('BEGIN IMMEDIATE');
      } catch (error) {
        throw mapSqliteError(`${operation} (begin)`, error);
      }
      const context: TxContext = { createdFiles: [], deferredDeletes: [], savepointCounter: 0 };
      let result: T;
      try {
        result = await this.txStorage.run(context, work);
      } catch (error) {
        this.safeExec('ROLLBACK');
        this.discardCreatedFiles(context.createdFiles);
        throw mapSqliteError(operation, error);
      }
      try {
        this.db.exec('COMMIT');
      } catch (error) {
        this.safeExec('ROLLBACK');
        this.discardCreatedFiles(context.createdFiles);
        throw mapSqliteError(`${operation} (commit)`, error);
      }
      this.flushDeferredDeletes(context.deferredDeletes);
      return result;
    });
  }

  private async nestedTransaction<T>(operation: string, context: TxContext, work: () => Promise<T>): Promise<T> {
    const savepoint = `tessera_sp_${context.savepointCounter++}`;
    const createdMark = context.createdFiles.length;
    const deleteMark = context.deferredDeletes.length;
    try {
      this.db.exec(`SAVEPOINT ${savepoint}`);
    } catch (error) {
      throw mapSqliteError(`${operation} (savepoint)`, error);
    }
    try {
      const result = await work();
      this.db.exec(`RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      this.safeExec(`ROLLBACK TO ${savepoint}`);
      this.safeExec(`RELEASE ${savepoint}`);
      this.discardCreatedFiles(context.createdFiles.splice(createdMark));
      context.deferredDeletes.length = deleteMark;
      throw mapSqliteError(operation, error);
    }
  }

  private async guard<T>(operation: string, work: () => T | Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw mapSqliteError(operation, error);
    }
  }

  private safeExec(sql: string): void {
    try {
      this.db.exec(sql);
    } catch {
      // Best-effort rollback/release; the original operation error is the one surfaced.
    }
  }

  /** Records a file created in the current transaction so rollback can remove it. */
  trackCreatedFile(path: string): void {
    this.txStorage.getStore()?.createdFiles.push(path);
  }

  /** Defers a content-file unlink until the current transaction commits. */
  deferFileDelete(path: string): void {
    this.txStorage.getStore()?.deferredDeletes.push(path);
  }

  /** Removes files created during a rolled-back transaction (or failed direct put). */
  discardCreatedFiles(paths: string[]): void {
    for (const path of paths) {
      try {
        unlinkSync(path);
      } catch (error) {
        if (!isNotFound(error)) this.pendingCleanup.push({ path, error: errorMessage(error) });
      }
    }
  }

  /** Unlinks files whose metadata row was deleted by a committed transaction. */
  flushDeferredDeletes(paths: string[]): void {
    for (const path of paths) {
      try {
        unlinkSync(path);
      } catch (error) {
        if (!isNotFound(error)) this.pendingCleanup.push({ path, error: errorMessage(error) });
      }
    }
  }

  /** Retries content-file unlinks that failed after an earlier commit; used by repair(). */
  retryPendingCleanup(): { removed: number; warnings: string[] } {
    const pending = this.pendingCleanup.splice(0);
    let removed = 0;
    const warnings: string[] = [];
    for (const item of pending) {
      try {
        if (existsSync(item.path)) {
          unlinkSync(item.path);
          removed += 1;
        }
      } catch (error) {
        if (!isNotFound(error)) {
          this.pendingCleanup.push(item);
          warnings.push(`pending cleanup ${item.path}: ${errorMessage(error)}`);
        }
      }
    }
    return { removed, warnings };
  }

  /** Marks the store closed after draining in-flight operations; rejects new operations immediately. */
  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      while (this.activeOperations > 0) {
        await new Promise<void>((resolve) => {
          this.activeWaiters.push(resolve);
        });
      }
      await this.queue.runExclusive(() => {
        if (this.closed) return;
        try {
          this.db.close();
        } catch (error) {
          throw mapSqliteError('close SQLite database', error);
        }
        this.closed = true;
      });
    })();
    return this.closePromise;
  }
}
