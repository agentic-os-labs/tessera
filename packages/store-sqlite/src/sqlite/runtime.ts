import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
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
interface SharedQueue {
  queue: OperationQueue;
  refs: number;
}

const sharedQueues = new Map<string, SharedQueue>();

/**
 * Canonical queue key: the real path of the database file, lowercased on Windows. Raw path
 * strings differ for case variants, 8.3 short names, junctions/symlinks and relative inputs,
 * all of which name the same SQLite file; keying the shared queue by the raw string would split
 * one database into two queues and reintroduce the in-process busy-wait deadlock across handles.
 */
export function canonicalQueueKey(databasePath: string): string {
  let canonical: string;
  try {
    canonical = realpathSync.native(databasePath);
  } catch {
    try {
      canonical = resolve(realpathSync.native(dirname(databasePath)), basename(databasePath));
    } catch {
      canonical = resolve(databasePath);
    }
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function acquireQueue(queueKey: string): OperationQueue {
  let entry = sharedQueues.get(queueKey);
  if (entry === undefined) {
    entry = { queue: new OperationQueue(), refs: 0 };
    sharedQueues.set(queueKey, entry);
  }
  entry.refs += 1;
  return entry.queue;
}

/** Drops a shared queue entry once the last runtime for that database path has closed. */
function releaseQueue(queueKey: string): void {
  const entry = sharedQueues.get(queueKey);
  if (entry === undefined) return;
  entry.refs -= 1;
  if (entry.refs <= 0) sharedQueues.delete(queueKey);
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
  private readonly queueKey: string;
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
    this.queueKey = canonicalQueueKey(paths.databasePath);
    this.queue = acquireQueue(this.queueKey);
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
    const deleteSnapshot = [...context.deferredDeletes];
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
      // Restore the full pending-delete snapshot: an inner put may have cancelled an outer
      // deferred delete, which must come back if the inner work rolls back.
      context.deferredDeletes.length = 0;
      context.deferredDeletes.push(...deleteSnapshot);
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

  /**
   * Cancels a pending deferred unlink for `path` (last writer wins): a re-put of the same
   * content in the same transaction must not have its fresh file removed at commit.
   */
  cancelDeferredDelete(path: string): void {
    const context = this.txStorage.getStore();
    if (context === undefined) return;
    for (let index = context.deferredDeletes.length - 1; index >= 0; index -= 1) {
      if (context.deferredDeletes[index] === path) context.deferredDeletes.splice(index, 1);
    }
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
    if (this.txStorage.getStore() !== undefined) {
      // Awaiting close inside a transaction callback would deadlock: the close task waits for
      // the transaction that is waiting for close. Reject instead; the transaction can finish.
      return Promise.reject(
        new TesseraError('INVALID_ARGUMENT', 'close() cannot be called from inside a store transaction; finish the transaction first'),
      );
    }
    this.closing = true;
    this.closePromise = (async () => {
      try {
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
      } finally {
        // Release the shared queue entry even if closing the connection failed.
        releaseQueue(this.queueKey);
      }
    })();
    return this.closePromise;
  }
}
