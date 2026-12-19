import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  canonicalContent,
  measureContent,
  sha256Hex,
  type Clock,
  type ContentBlock,
  type IdGenerator,
  type StoredContent,
} from '@agenticos/tessera-core';
import {
  createSqliteTessera,
  type CreateSqliteTesseraOptions,
  type SqliteTesseraHandle,
} from '../src/index.js';

export const WORKSPACE = 'ws_store';
export const OTHER_WORKSPACE = 'ws_store_other';
export const PRINCIPAL = 'user_store';
export const SESSION = 'session_store';
export const OTHER_SESSION = 'session_store_other';

export function makeTempDir(prefix = 'tessera-store-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
}

/** Monotonic deterministic clock for tests. Each call advances by stepMs. */
export function sequenceClock(startIso = '2026-12-18T00:00:00.000Z', stepMs = 1000): Clock {
  let tick = 0;
  const start = Date.parse(startIso);
  return {
    now: () => new Date(start + stepMs * tick++).toISOString(),
  };
}

/** Deterministic ID generator: `<prefix>_id_1`, `<prefix>_id_2`, ... */
export function sequenceIds(): IdGenerator {
  let counter = 0;
  return {
    newId: (prefix: string) => `${prefix}_id_${++counter}`,
  };
}

/**
 * Tracks stores and data directories for a test file. Call `cleanup()` from `afterEach`:
 * every tracked store is closed first, then every tracked directory is removed with retries
 * (Windows can briefly hold SQLite WAL handles).
 */
export class StoreFixture {
  private readonly dirs: string[] = [];
  private readonly handles: SqliteTesseraHandle[] = [];

  dir(prefix = 'tessera-store-'): string {
    const dir = makeTempDir(prefix);
    this.dirs.push(dir);
    return dir;
  }

  open(options: Partial<CreateSqliteTesseraOptions> & { dataDir?: string } = {}): SqliteTesseraHandle {
    const dataDir = options.dataDir ?? this.dir();
    const handle = createSqliteTessera({ ...options, dataDir });
    this.handles.push(handle);
    return handle;
  }

  track(handle: SqliteTesseraHandle): SqliteTesseraHandle {
    this.handles.push(handle);
    return handle;
  }

  async cleanup(): Promise<void> {
    for (const handle of this.handles.splice(0).reverse()) {
      try {
        await handle.close();
      } catch {
        // A test may already have closed the store or closed the database.
      }
    }
    for (const dir of this.dirs.splice(0)) {
      try {
        removeDir(dir);
      } catch {
        // Best-effort temp cleanup; the OS temp directory is not part of the assertion surface.
      }
    }
  }
}

export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

/** Opens a second SQLite connection to the store database for black-box fault injection/inspection. */
export function execOnDatabase(databasePath: string, sql: string): void {
  const db = new DatabaseSync(databasePath, { timeout: 10_000 });
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

export function queryOnDatabase<T>(databasePath: string, sql: string, ...params: Array<string | number | null>): T[] {
  const db = new DatabaseSync(databasePath, { timeout: 10_000 });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

export function runOnDatabase(databasePath: string, sql: string, ...params: Array<string | number | null>): void {
  const db = new DatabaseSync(databasePath, { timeout: 10_000 });
  try {
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

/** Installs a RAISE(ABORT) trigger that makes one write fail after earlier writes in the same operation. */
export function installAbortTrigger(databasePath: string, name: string, table: string, when: string, message: string): void {
  execOnDatabase(
    databasePath,
    `CREATE TRIGGER ${name} BEFORE INSERT ON ${table} WHEN ${when} BEGIN SELECT RAISE(ABORT, '${message}'); END`,
  );
}

export function dropTrigger(databasePath: string, name: string): void {
  execOnDatabase(databasePath, `DROP TRIGGER IF EXISTS ${name}`);
}

export function contentFileNames(dataDir: string): string[] {
  try {
    return readdirSync(join(dataDir, 'content'))
      .filter((name) => name.endsWith('.json') && !name.startsWith('.tmp-'))
      .sort();
  } catch {
    return [];
  }
}

/** All entries in the content directory, including temp files left by an interrupted write. */
export function contentDirEntries(dataDir: string): string[] {
  try {
    return readdirSync(join(dataDir, 'content')).sort();
  } catch {
    return [];
  }
}

export async function makeStoredContent(workspaceId: string, blocks: ContentBlock[]): Promise<StoredContent> {
  const contentHash = await sha256Hex(canonicalContent(blocks));
  const { byteSize } = measureContent(blocks);
  return { key: `${workspaceId}:${contentHash}`, workspaceId, contentHash, blocks, byteSize };
}

export interface LocatedContentFile {
  name: string;
  path: string;
  content: StoredContent;
}

/** Locates the immutable content file whose text block contains `needle` (black-box, no store internals). */
export function findContentFileByText(dataDir: string, needle: string): LocatedContentFile {
  const dir = join(dataDir, 'content');
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const filePath = join(dir, name);
    const raw = readFileSync(filePath, 'utf8');
    try {
      const content = JSON.parse(raw) as StoredContent;
      if (content.blocks.some((block) => block.kind === 'text' && block.text.includes(needle))) {
        return { name, path: filePath, content };
      }
    } catch {
      // Not JSON (a test corruption); skip while locating a known-good file.
    }
  }
  throw new Error(`no content file containing ${JSON.stringify(needle)}`);
}
