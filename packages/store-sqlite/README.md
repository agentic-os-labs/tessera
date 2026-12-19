# @agenticos/tessera-store-sqlite

Production local store for Tessera: **SQLite + FTS5 + immutable content files** behind the
`@agenticos/tessera-core` ports. It is the durable, searchable backend for Tessera Local and
implements every core port (`ContentStore`, `ArtifactRepository`, `CheckpointRepository`,
`SearchIndex`, `LedgerRepository`, `ChangeLog`) plus the optional `CorePorts.transaction`
seam.

- Node built-in `node:sqlite` (`DatabaseSync`) and built-ins only (`node:fs`, `node:path`,
  `node:crypto`, `node:async_hooks`, `node:perf_hooks` in tests). **No native modules and no
  new runtime dependencies**; the only dependency is `@agenticos/tessera-core` (workspace).
- No DSH, Cordis, host, service or client imports. Works in any Node ≥ 22.19 runtime with
  FTS5 (verified on Node 24.19, SQLite 3.53.3).
- The core stays database-free: storage, churn and locking live here.

## Quick start

```ts
import { createSqliteTessera } from '@agenticos/tessera-store-sqlite';

const store = createSqliteTessera({
  dataDir: '/var/lib/tessera', // or %LOCALAPPDATA%\Tessera; created if missing
  // runner?: Runner           // host-confined analysis runner, passed to the core
});

try {
  const ingested = await store.tessera.ingest({
    workspaceId: 'ws_local',
    sessionId: 'session_1',
    principalId: 'user_1',
    source: { kind: 'tool', name: 'read', callId: 'call_1' },
    content: [{ kind: 'text', text: 'The invoice total is 420.00 CAD for account northwind.' }],
  });

  const found = await store.tessera.search({ workspaceId: 'ws_local', query: 'northwind invoice' });
  const content = await store.tessera.get({ workspaceId: 'ws_local', artifactId: ingested.artifact.id });

  const doctor = await store.tessera.doctor(); // core health checks + backend names
  const diagnostics = store.diagnostics(); // store-level schema/journal/FTS/content checks
  const repair = await store.repair(); // verify content + rebuild derived search index
  void found; void content; void doctor; void diagnostics; void repair;
} finally {
  await store.close(); // drains in-flight operations, then closes SQLite
}
```

`ingest`, `get`, `search`, `saveCheckpoint`, `loadCheckpoint`, `record`, `stats`, `doctor`,
`purge` and `analyze` have exactly the shapes and semantics documented by
`@agenticos/tessera-core`; the same contract suite runs against the in-memory reference and
this store (see [Tests and gates](#tests-and-gates)).

## Public API

Everything is exported from the package root:

```ts
import {
  createSqliteTessera, // ready-to-use handle with tessera + maintenance
  openSqliteStore, // low-level ports + maintenance, no core wiring
  SQLITE_SCHEMA_VERSION,
  type SqliteStoreOptions,
  type CreateSqliteTesseraOptions,
  type SqliteTesseraHandle,
  type SqliteStore,
  type SqlitePorts,
  type StorePaths,
  type RepairOptions,
  type RepairReport,
  type StoreDiagnostics,
} from '@agenticos/tessera-store-sqlite';
```

### `createSqliteTessera(options): SqliteTesseraHandle`

Opens (or creates) the store, applies migrations and wires it to `createCore`. Synchronous;
throws `TesseraError` on invalid options, corrupt/unopenable data, a newer schema, or missing
FTS5.

`options: CreateSqliteTesseraOptions`:

| Option | Meaning |
|---|---|
| `dataDir` (required) | Directory for `tessera.sqlite` + `content/`. Created recursively if missing. Relative paths resolve against `process.cwd()` at open time; pass an absolute path from host code. Blank values throw `INVALID_ARGUMENT`. |
| `runner?` | Host-supplied `Runner` port for `analyze`; if omitted, `analyze` fails with `RUNNER_UNAVAILABLE`. |
| `clock?` | `Clock` exposed to the core (artifact/checkpoint/ledger timestamps). Defaults to `systemClock`. Store-internal metadata (content-row `created_at`) uses system time and does **not** consume the injected clock, so deterministic clocks tick identically to the in-memory fake. |
| `ids?` | `IdGenerator` exposed to the core and used for change-record ids. Defaults to `randomIds`. |
| `busyTimeoutMs?` | SQLite busy timeout for cross-process contention. Default `5000`; non-negative integer. |
| `synchronous?` | WAL synchronous mode: `'full'` (default; durable across OS crash) or `'normal'` (faster; a power loss may roll back the latest commit, never corrupt the database). |

The returned handle has:

| Member | Meaning |
|---|---|
| `tessera: Tessera` | The core operations wired to this store. All ten operations are wrapped so `close()` can drain operations that span async work (hashing, a host `Runner` call). |
| `ports: SqlitePorts` | The underlying port implementations (for `createCore(store.ports, ...)` or advanced composition). Includes `transaction<T>(work)` and `describe`. |
| `paths: StorePaths` | Resolved `{ dataDir, databasePath, contentDir }`. |
| `describe(): BackendDescription` | `{ content: 'sqlite-content-files', repository: 'sqlite', search: 'sqlite-fts5', changeLog: 'sqlite' }`; feeds `tessera.doctor()`. |
| `diagnostics(): StoreDiagnostics` | Synchronous health snapshot (schema, journal mode, foreign keys, FTS5, counts, content-file verification, orphan list, pending cleanup, checks). Throws `UNAVAILABLE` if the store is closed/closing. |
| `repair(options?): Promise<RepairReport>` | Verify content, optionally rebuild the search index, recover lost content metadata, clean orphan files. See [Repair and recovery](#repair-and-recovery). |
| `close(): Promise<void>` | Idempotent. Rejects new operations immediately, waits for in-flight `tessera.*` operations and queued port calls, then closes SQLite. |

### `openSqliteStore(options): SqliteStore`

Same open/validation/layout as above but without creating a core `Tessera`; returns
`{ ports, paths, describe, repair, diagnostics, close }`. Use it when assembling the core
yourself or when testing ports directly.

### Ports and error taxonomy

All failures surfaced to callers are `TesseraError` (from core) with a code:
`INVALID_ARGUMENT`, `NOT_FOUND`, `CONFLICT`, `LIMIT_EXCEEDED`, `UNAVAILABLE`, `INTERNAL`
(`RUNNER_UNAVAILABLE` comes from the core). Notably:

- `UNAVAILABLE` — closed store, missing/corrupt/tampered content file, dropped/corrupt derived
  search index (message points at `repair()`), corrupt database, newer schema, filesystem or
  FTS5 problems; busy/locked SQLite is `UNAVAILABLE` with `retryable: true`.
- `CONFLICT` — checkpoint revision mismatch (`save()` inside the write transaction), unique
  artifact `(workspace_id, content_hash)` collision, duplicate primary key.
- `NOT_FOUND` — absent artifact, or an artifact whose content metadata row is missing (the
  core maps an unresolved `ContentStore.get` to `NOT_FOUND`; run `repair()` to recover a lost
  row from the content file).
- `INVALID_ARGUMENT` — invalid options, malformed port payloads, validating errors that the
  core does not already catch.

## Data layout

```text
<dataDir>/
  tessera.sqlite          SQLite database (WAL mode; -wal / -shm while open)
  content/
    <sha256(workspaceId + ":" + contentHash)>.json   immutable StoredContent payload
```

- **Content files are authoritative** for blocks: `{ key, workspaceId, contentHash, blocks,
  byteSize }` (`StoredContent` verbatim). Directories are created on open; files are written
  atomically via a same-directory `.tmp-*` file + rename.
- Content is keyed by `workspaceId:contentHash`. Identical content in two workspaces is stored
  twice (different keys and artifact ids) on purpose, so a shared store never leaks
  cross-workspace existence through dedupe.
- The `contents` table holds metadata (`key`, `workspace_id`, `content_hash`, `byte_size`,
  `file_name`, `created_at`). `get()` reads the row, then verifies the file's key, shape and
  SHA-256 canonical content hash before returning blocks. A missing file, invalid JSON or hash
  mismatch throws `UNAVAILABLE` — corrupted data is never returned.
- Replaying `put()` for an existing key returns `{ created: false }` and never overwrites
  content. `delete()` removes the metadata row and unlinks the file only **after** the
  enclosing transaction commits.

### Schema (version 1)

| Table | Contents |
|---|---|
| `schema_migrations` | Applied migration versions (`version`, `name`, `applied_at`). `PRAGMA user_version` mirrors the latest version. |
| `contents` | Content metadata (`contents` above); index on `(workspace_id, content_hash)`. |
| `artifacts` | Artifact metadata: `(workspace_id, id)` PK, `UNIQUE (workspace_id, content_hash)`, JSON `block_kinds`/`origin`, integer flags, `created_at`. `listByWorkspace` orders by `(created_at, id)` like the fake. |
| `checkpoints` | `(workspace_id, id)` PK, `UNIQUE (workspace_id, session_id, revision)`, JSON `items`, optional `previous_checkpoint_id`/`title`. `latest` = highest revision. |
| `chunks` | Derived search projection: `id` PK, workspace/artifact/session/ordinal, `text`, JSON `source_path`, `start_offset`/`end_offset`, JSON `source`, `created_at`; indexes on `(workspace_id, artifact_id)` and `(workspace_id, session_id)`. |
| `chunks_fts` | FTS5 virtual table over `chunks.text` (`unicode61`, `remove_diacritics 0`, `tokenchars '_'`), joined by `rowid`. |
| `ledger_entries` | Append-only ledger with autoincrement `seq` (insertion order), unique `id`, all optional ledger fields and JSON `detail`. |
| `changes` | Append-only per-workspace change feed: `(workspace_id, sequence)` PK, unique `id`, `kind`, optional `entity_id`/`revision`, JSON `data`. |

`PRAGMA foreign_keys = ON` is set (and reported in diagnostics). Version 1 intentionally has
**no cross-table foreign keys**: content, artifacts, checkpoints and the append-only
ledger/change log are independent ports, and ledger entries/tombstones must outlive purged
artifacts. Referential consistency belongs to the core operations and the transaction seam,
not SQLite cascades.

### Migrations

Forward-only and versioned: `MIGRATIONS` in `src/sqlite/schema.ts`; bump
`SQLITE_SCHEMA_VERSION` and append a migration — never edit an applied one. On every open:

1. `PRAGMA journal_mode = WAL` (fails clearly if WAL cannot be enabled), `foreign_keys = ON`,
   `busy_timeout`, `synchronous = FULL|NORMAL`;
2. an FTS5 probe (`CREATE VIRTUAL TABLE temp... USING fts5`) — if absent, opening fails with
   `UNAVAILABLE` and a clear "requires Node.js >= 22.19 built with SQLite FTS5" message;
3. pending migrations run in order, each in its own `BEGIN IMMEDIATE ... COMMIT`, recording
   `schema_migrations` and `PRAGMA user_version` together;
4. a database stamped newer than `SQLITE_SCHEMA_VERSION` (either `user_version` or an unknown
   `schema_migrations` row) is rejected with `UNAVAILABLE` — never downgraded.

Reopening is idempotent: no migration reruns, no data is rewritten.

## Transactions, atomicity and concurrency

The core calls content put → search index → artifact save → change → ledger as separate async
port calls. `CorePorts.transaction` is an optional pure seam:

```ts
transaction?<T>(work: () => Promise<T>): Promise<T>;
```

When present, the core wraps **ingest** (including the dedupe path), **saveCheckpoint**,
**purge** (real purge; a dry run only reads and opens no transaction), and the write phase of
**analyze** (output ingest + analyzed ledger entry; the `Runner` itself runs **outside** the
transaction so no write lock is held during host execution). Validation and content hashing
happen before the transaction, so invalid input never takes a write lock. When absent
(in-memory fake), every port call commits on its own and behaviour is unchanged.

The SQLite store implements the seam with a single synchronous `DatabaseSync` connection:

- **One queue per database path per process.** External port calls and transactions take a
  FIFO queue. `DatabaseSync` busy-waits synchronously on the JS thread, so two handles in one
  process on the same data file share the same queue instead of blocking each other's
  transaction; cross-process writers use SQLite's `busy_timeout` (`BEGIN IMMEDIATE`) and busy
  errors map to retryable `UNAVAILABLE`.
- **Transactions** run `BEGIN IMMEDIATE` … `COMMIT`/`ROLLBACK` under `AsyncLocalStorage`.
  Port calls made inside the transaction join it (`currentTx()`), so the core's five writes
  commit or roll back together. Nested `transaction()` calls become SQLite savepoints: an
  inner rollback keeps outer work; an outer rollback removes everything.
- **Content files**: a file created inside a transaction is tracked and removed on rollback;
  a file deleted inside a transaction (purge) is unlinked only after commit. A failed ingest
  or checkpoint/purge/analyze write leaves no artifact, chunk, change, ledger entry, content
  row or file behind, and the next change reuses the rolled-back sequence number.
- **Concurrency**: concurrent ingests of duplicate content deduplicate to one artifact;
  concurrent checkpoint saves with the same `expectedRevision` produce exactly one winner and
  `CONFLICT` for the rest; concurrent change-log appends get unique contiguous sequences.
- **Close**: `close()` marks the store closing (new operations fail with `UNAVAILABLE`), waits
  for in-flight `tessera.*` operations (tracked across `Runner` calls) and queued port calls,
  then closes SQLite. Await or call `close()` from a finally block; it is idempotent. A
  `tessera.*` operation that began before `close()` may finish and commit; anything started
  after `close()` is rejected.

Failure injection in tests uses SQLite `RAISE(ABORT)` triggers on late writes (ledger,
tombstones, checkpoint changes) to prove full rollback of content files, index rows,
artifacts, checkpoints and tombstones.

## Search semantics

`tessera.search({ workspaceId, query, limit?, maxSnippetChars?, sessionId?, artifactIds? })`
uses FTS5 for matching/ranking and the core's shared pure helpers for tokenization and
snippets, so the fake and the SQLite store select the same chunks for the same query:

- **Tokens**: runs of Unicode letters/numbers/underscore, lowercased (`tokenizeSearchTerms`).
  Underscore is kept; hyphens, punctuation, whitespace and emoji separate tokens.
- **Matching**: each query token is a literal **prefix** match (`"token"*`); tokens are
  OR-ed. `north` matches `northwind`; `invoic` matches `invoice`; `foo` matches `foo_bar`;
  `café` is not matched by `cafe` (diacritics are preserved). An empty/punctuation-only query
  returns no hits.
- **Safety**: queries are built only from quoted, prefixed literal tokens. FTS5 operators
  (`AND`/`OR`/`NOT`/`NEAR`), column filters (`col:`), `*`, quotes, parentheses, `^`, `-`,
  `+`, semicolons, `%`, `_`, NUL and SQL/FTS injection shapes are tokenized and matched as
  ordinary words or ignored — they never act as syntax and never throw. Queries with no
  tokens return `{ hits: [], truncated: false }`.
- **Ranking**: BM25 (`score = -bm25`, finite and positive; higher is better), `ORDER BY
  rank ASC, chunkId ASC` for a deterministic tie-break. Scores are not numerically identical
  to the fake's occurrence-count score; hit identity and fields are.
- **Filters**: workspace equality is always applied; `sessionId` matches the chunk's origin
  session; `artifactIds` restricts to that set (empty array → no hits). Filters are applied in
  SQL before ranking/limit.
- **Limits**: core clamps `limit` to 1…50 (default 8) and `maxSnippetChars` to 80…4000
  (default 400). Direct port calls normalize non-finite limits to the default and clamp to
  1…50 / 1…4000. `truncated` is true when more matches exist than the returned limit.
- **Snippets**: built by the core's `buildSnippet` in Unicode code points: anchored on the
  earliest query-term occurrence, payload ≤ `maxSnippetChars`, plus at most two `…` code
  points. `start`/`end` are code point offsets into the chunk's source text field;
  `sourcePath` is `['blocks', blockIndex, ...]`; `source`, `sessionId` (when present),
  `createdAt` and `ordinal` are preserved. `estimatedTokens` is the core's estimate over the
  returned snippets.

## Chunking policy (shared with the core)

`chunkText` and `buildContentChunks` live in `@agenticos/tessera-core` (`chunking.ts`) and are
used by both `createCore` ingest and the store's `repair()`, so chunks can be rebuilt without
duplicating policy:

- **1200 code points per chunk, up to 120 code points of overlap** (`DEFAULT_CHUNK_MAX_CHARS`,
  `DEFAULT_CHUNK_OVERLAP`). A non-final chunk prefers a natural boundary — line break, then
  any whitespace — scanned backwards from the hard limit, but only within the last part of the
  window (`max(step, ceil(maxChars/2))`), keeping overlap bounded and forward progress
  guaranteed. Text without boundaries falls back to a hard cut. It never splits a surrogate
  pair. `maxChars` must be a positive integer; overlap is clamped to `0…maxChars-1`.
- Text blocks use their text; data blocks use `JSON.stringify(value, null, 2)`; binary blocks
  are not indexed. Chunk ids are `${artifactId}:${ordinal}`; `ordinal` increases across
  blocks; `sourcePath` is `['blocks', blockIndex]`; `start`/`end` are code point offsets into
  that field; `source` and `createdAt` come from `artifact.origin`.
- Evidence locators round-trip: a checkpoint evidence ref `{ artifactId, chunkId,
  blockIndex, path, start, end }` saved through `saveCheckpoint` is returned unchanged and
  `Array.from(sourceText).slice(start, end).join('')` is the exact chunk text.

## Repair and recovery

The search index (`chunks`, `chunks_fts`) is **derived**; content files and artifacts are
authoritative. `repair(options?)`:

1. recreates `chunks`/`chunks_fts` if the derived tables were lost;
2. verifies content files referenced by artifacts and by `contents` rows (integrity = key,
   shape, SHA-256 of canonical blocks):
   - **missing metadata row + valid file** → re-inserts `contents` from the file
     (`contentsRecovered`);
   - **missing file** → recorded in `contentsMissing`; the artifact is removed from the search
     index and marked `searchable: false` (it stays stored and `get()` throws `UNAVAILABLE`
     until the file returns);
   - **invalid JSON / hash mismatch / unreadable** → recorded in `contentsCorrupt`; same
     de-indexing. Corrupt files are left in place for forensics;
3. when `rebuildSearch` is true (default), clears the derived projection for each target
   workspace and rebuilds it from artifact metadata + verified content using the shared
   chunker; restores `searchable: true` for readable artifacts;
4. when `cleanOrphanFiles` is true and no `workspaceId` filter is given, removes files in
   `content/` not referenced by any artifact or `contents` row, including stale `.tmp-*` files;
5. retries deferred content-file deletions that failed after an earlier commit
   (`pendingCleanupRemoved`), reporting any remaining `warnings`.

`RepairReport`: `{ ok, workspaces, artifactsChecked, contentsChecked, contentsMissing,
contentsCorrupt, contentsRecovered, chunksRebuilt, searchIndexRebuilt, orphanFilesRemoved,
pendingCleanupRemoved, warnings }`. `ok` is false when anything is missing/corrupt or a
cleanup warning remains. Repair is maintenance, not a user mutation: it never writes change
records, ledger entries, checkpoints or artifacts' content.

Options: `{ workspaceId?, rebuildSearch?, cleanOrphanFiles? }`. A workspace-scoped repair only
verifies/rebuilds that workspace's artifacts/content and **skips orphan-file cleanup** (files
are not workspace-labelled on disk). `rebuildSearch: false` is a verify-only pass.

`diagnostics()` reports `{ ok, dataDir, databasePath, schemaVersion, expectedSchemaVersion,
journalMode, foreignKeys, synchronous, fts5, artifacts, contents, chunks, contentFiles,
orphanContentFiles, missingContentFiles, corruptContentFiles, pendingCleanup, checks,
backend }` with checks `schema-version`, `journal-mode`, `foreign-keys`, `fts5`,
`content-files`, `content-orphans`, `pending-cleanup`. It verifies content hashes, so
tampered files are reported (`corruptContentFiles`) even when valid JSON parses. `tessera.doctor()`
reports core checks (`api-version`, `model-version`, backend names); use both for a complete
doctor surface.

**Corrupt/missing content behaviour:** `get()` throws `UNAVAILABLE` with a clear message when
the file is missing, invalid or hash-mismatched; a missing metadata row yields `NOT_FOUND` from
the core (recoverable with `repair()` when the file exists). `search()` fails loudly
(`UNAVAILABLE`, pointing at `repair()`) if the derived tables are gone. After a repair that
de-indexes unreadable artifacts, those artifacts no longer appear in search until their files
are restored and `repair()` runs again. `repair()` is intended for single-writer maintenance;
do not run it concurrently with writes from another process.

## Limits and non-goals

- Local single-machine store: no sync, replication, sharing, encryption at rest, retention
  jobs, quotas or auth (service/cloud concerns).
- Checkpoints are session-private by scoping only (`workspaceId` + `sessionId`); there is no
  API to promote/share them yet.
- Search is token-prefix, not arbitrary substring: `arget` does not match `target`; use a
  token prefix. The in-memory reference's old substring convenience was aligned to token
  prefix so the shared contract suite is identical on both backends.
- One process may open multiple handles on the same data directory (serialized in-process);
  concurrent processes are supported through SQLite WAL + `busy_timeout`, but `DatabaseSync`
  busy waits block the JS thread up to `busyTimeoutMs` — keep writes short and local.
- `repair()` / orphan cleanup assume no other process is writing to `content/` at that moment.
- `analyze` still requires an explicit `Runner`; the store never executes code itself.
- No retention policy on ledger/change rows; purge removes artifacts/content/chunks/tombstones
  and writes ledger/change entries, never deletes history.
- Node's `node:sqlite` is still marked experimental in `@types/node`; the API used here
  (`DatabaseSync`, `prepare/run/get/all/exec/close`) is stable across Node 22.19+/24.x, and
  opening probes FTS5 and WAL explicitly.

## Performance baseline

Measured by `tests/performance.test.ts` on this machine (Windows, Node v24.19.0, SQLite
3.53.3, WAL + `synchronous=FULL`, 60,000-character text → 56 chunks, 6 runs, median; final
gate run before commit):

| Operation | Median | Min | Max |
|---|---|---|---|
| `ingest` (new 60,000-char text artifact: hash, content file, 56 FTS chunks, artifact, change, ledger, commit) | 29.1 ms | 26.8 ms | 43.4 ms |
| `search` (unique marker, limit 8, 200-char snippet) | 1.02 ms | 0.87 ms | 5.36 ms |
| `get` (full 60,000-char artifact, integrity hash verified) | 2.08 ms | 1.85 ms | 4.20 ms |
| `ingest` dedupe (same content again) | 6.28 ms | — | — |
| `search` (common term `lorem`, limit 8, 400-char snippet) | 3.06 ms | — | — |

Across three full-suite runs the medians were ingest 29.1–39.4 ms (an early first run
included JIT/warm-up and reached 174.7 ms max), search 1.02–1.06 ms, get 2.08–2.50 ms,
dedupe ingest 6.3–7.8 ms, common-term search 3.1 ms. Treat ~30–40 ms ingest and ~1–3 ms
search/get as the baseline. The suite asserts generous ceilings (ingest < 2 s, search/get
< 1 s, combined hot path < 3 s) so it does not flake on slower machines; re-run
`pnpm --filter @agenticos/tessera-store-sqlite test` and look for the `PERF_BASELINE` log
line for current numbers.

## Tests and gates

```sh
pnpm --filter @agenticos/tessera-store-sqlite typecheck
pnpm --filter @agenticos/tessera-store-sqlite test
pnpm --filter @agenticos/tessera-store-sqlite build
pnpm --filter @agenticos/tessera-core test
node scripts/check-boundary.mjs
```

The test suite (70 tests across 6 files) covers:

- **Shared contract suite** (`tests/contract-suite.ts`, 19 tests × 2 backends): run unchanged
  against the in-memory reference and SQLite — ingest/search/get/provenance, dedupe and
  stable ids, structured/binary preservation, chunking + evidence locators, checkpoint
  versioning/conflicts/privacy, ledger honesty/filters/order, change log monotonicity and
  tombstones, purge by id/before/everything + dry run + re-ingest, analyze runner gating,
  doctor/typed errors, and direct port contracts for `ContentStore`, `ArtifactRepository`,
  `CheckpointRepository` and `SearchIndex`.
- **Cross-backend parity** (`tests/contract.test.ts`): a corpus, query set (operators,
  prefixes, accents, CJK, long text), checkpoints, purge, changes, ledger and stats produce
  identical artifacts, hits, snippets, locators, records and reports on the fake and SQLite;
  only scores may differ.
- **Store lifecycle** (`tests/store.test.ts`): layout and missing dir creation, idempotent
  migrations, newer-schema rejection, corrupt DB/dataDir errors, FTS5 probe, close/reopen
  durability, closed-store errors, content layout/key hashing, missing/corrupt/tampered/orphan
  diagnostics, metadata-row recovery.
- **Atomicity/concurrency** (`tests/transactions.test.ts`): port transaction rollback
  (including created content file), savepoints, injected-failure rollback for ingest,
  checkpoint, purge and analyze, concurrent ingests/checkpoints/port writes, two handles on
  one database, busy → retryable `UNAVAILABLE`, `close()` draining a running analysis.
- **Search safety** (`tests/search.test.ts`): hostile FTS/SQL queries, literal operators,
  prefixes/underscores/Unicode, deterministic tie-break, Unicode snippet caps, direct-request
  validation and limit normalization.
- **Repair** (`tests/repair.test.ts`): dropped derived tables, deleted/tampered chunk text,
  workspace-scoped/verify-only repair, orphan cleanup, empty store.
- **Performance** (`tests/performance.test.ts`): 60,000-character ingest/search/get baseline.

Parent-failing evidence for the new tests (core chunking/search/transaction tests failed on
base `3e6524b`; the store suite failed with the package absent) is recorded in the run ledger
`docs/progress/tessera-local/store-sqlite.md`.
