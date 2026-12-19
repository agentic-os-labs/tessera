# Tessera architecture — Phase 0 working notes

**Date:** 18 December 2026  
**Status:** Phase 0 implementation notes; evolves with the approved v3 build plan.

The plan of record is the Agentic OS design doc **Tessera build plan v3** (`docs/2026-12-18/2026-12-18-tessera-build-plan-v3.md` in the `agenticos` workspace). This file records how the Phase 0 repository binds that plan to concrete packages and contracts.

## 1. One product, one core, local and cloud modes

```text
Harness adapters (first: DSH)
        |
        +-- local mode:  adapter -> Tessera core in-process -> local store ports
        |
        +-- cloud mode:  adapter -> Remote client -> Tessera service -> core -> hosted store ports
```

Tessera Local is the embedded/private edition. Tessera Cloud is the committed extension for shared workspaces, cross-agent/harness context, sync, trace history and analytics. Both implement the same `Tessera` operation contract.

## 2. Package boundaries

| Package | Owns | Must not contain |
|---|---|---|
| `@agenticos/tessera-core` | Domain model, operations, ports, hashing/chunking helpers, Phase 0 in-memory reference | DSH/Cordis, a database engine, a cloud provider SDK, model-vendor code |
| `@agenticos/tessera-store-sqlite` | Production local store: SQLite + FTS5 + immutable content files behind the core ports; migrations, transaction seam, repair/diagnostics, performance baseline | DSH/Cordis/host code, cloud-provider SDKs, business rules that belong to the core |
| `@agenticos/tessera-service` | HTTP transport, auth/workspace policy edge (stub in Phase 0) and service composition | Harness-specific behaviour |
| `@agenticos/tessera-client` | Remote implementation of `Tessera` over the versioned HTTP API | Core business rules duplicated from the service |
| `@agenticos/tessera-dsh` | Production DSH adapter (Phase 2 / TL-03): tools/hooks, session → workspace mapping, capture/replacement, resume notes, usage/ledger facts, local SQLite and remote wiring; release metadata/packaging (TL-04, `0.1.0`): `locale/en.json`, one-image `docs/DETAIL.md` + `preview.svg`, original `icon.svg`, exports/`files`, packed tarball | Core store or search implementation; DSH/Cordis imports in core/store; a second source of truth for scope or ledger facts |

`scripts/check-boundary.mjs` enforces the core side. Core currently has **zero runtime dependencies**; the SQLite store has only the core as a runtime dependency and uses Node built-ins (`node:sqlite`, `node:fs`, `node:path`, `node:crypto`, `node:async_hooks`).

## 3. Cloud-shaped core decisions

### 3.1 Async, transport-neutral operations

`Tessera` in `packages/core/src/operations.ts` is the single operation contract:

- ingest
- get
- search
- saveCheckpoint
- loadCheckpoint
- record
- stats
- doctor
- purge
- analyze

All requests and results are plain JSON-safe DTOs. No SQLite row, native handle or host object appears in the signature. The in-process core and the remote client both implement this interface.

**Decision refinement vs v3 §6:** v3 sketched `analyze(request, runner)`. The concrete contract is `analyze(request)` with `Runner` supplied to the core assembly as a port. Passing a `Runner` object across a remote call would not be transport-neutral and would let a client supply arbitrary execution. The service owns its runner; a local adapter configures a host-confined runner. If no runner is configured, the operation fails with `RUNNER_UNAVAILABLE`.

### 3.2 Stable identity

- `contentHash` = SHA-256 of the canonical content representation.
- `artifactId` = `art_` + first 32 hex chars of `SHA-256(workspaceId + NUL + contentHash)`.
- Identical content in the same workspace deduplicates to the same artifact ID, including across independent stores/machines using the same workspace ID.
- The same content in two different workspaces gets different artifact IDs and separate content records, so a shared store does not leak cross-workspace existence through content dedupe.
- Workspace, session and principal IDs are explicit strings supplied by the caller/adapter. The core does not generate them from process state.

### 3.3 Content blocks

Harness-neutral blocks are `text`, `data` (structured JSON) and `binary` (reference metadata only). The core preserves all three. It indexes text and structured data into chunks; binary blocks are stored by reference and not indexed. Attachment bytes remain owned by the host/content provider.

### 3.4 Ingestion-before-visible

Phase 0 in-memory core order:

1. put immutable content;
2. index chunks;
3. save artifact metadata (`searchable: true`);
4. append change record and ledger entry.

A returned pointer exists only after content and index are committed. Search is derived data. **Phase 1 (TL-01, 2026-12-18)** closes the transaction question for the local store with an optional pure arc: `CorePorts.transaction?<T>(work: () => Promise<T>): Promise<T>` (see §5). The core wraps ingest (including dedupe), checkpoint save, real purge and the write phase of analyze in one transaction when the seam is present. Ingest/checkpoint/purge validate and hash before opening the transaction; `analyze`'s `Runner` runs outside it, and its output content (which only exists after the runner returns) is validated and hashed inside the write transaction. The hosted store's outbox/ingestion protocol remains a cloud-phase decision.

### 3.5 Checkpoints and provenance

- Checkpoints are session-scoped and revisioned.
- A write must present the current `expectedRevision` when a checkpoint exists; a missing/stale revision returns `CONFLICT`. No silent lost update.
- Checkpoint items carry optional `EvidenceRef` locators: `artifactId`, optional `chunkId`, `blockIndex`, path and Unicode code-point offsets, plus a note.
- Search hits carry `sourcePath`, `start` and `end` so evidence can later point back to original content.

### 3.6 Ledger honesty

Ledger entries keep separate fields for:

- original and displayed bytes,
- estimated avoided tokens (gross),
- estimated retrieval tokens (cost),
- host-reported usage (input/output/cache tokens), stored as `usage` entries.

`stats()` reports avoided gross, retrieval cost and net separately. It never labels estimated result reduction as actual model usage.

### 3.7 Change log and tombstones

Every ingest, checkpoint save and purge appends a per-workspace ordered `ChangeRecord` with a monotonic `sequence`. Purge writes an `artifact.purged` tombstone. This is the seam for later local-to-cloud sync and audit; Phase 0 does not implement replication.

### 3.8 Purge and scope

Phase 0 purge removes artifacts by explicit IDs, by `before` timestamp or by explicit `everything: true`; `dryRun` reports the intended count without changing data. The service auth stub is not production authorization; membership/role policy and full workspace isolation belong to the cloud service phase (G3).

## 4. DSH adapter position

DSH-specific concerns remain in `@agenticos/tessera-dsh`:

- native tools and hooks;
- session → working directory → workspace mapping;
- capture/replace policy relative to the built-in spill pipeline;
- resume note injection;
- PTC nested policy (pass-through by default; opt-in capture/replace never touches `value`);
- execution (absent in v1: no `ctx_execute`; `execToolEnabled: true` is refused — P-04/D10);
- plugin configuration and packaging.

**Production adapter (Phase 2 / TL-03, 2026-12-18, base `2c0427a`):** the probe surface (`tessera_probe`, `tessera_probe_report`, JSONL observations, prepended observers) is removed. The production adapter registers `ctx_search`, `ctx_get`, `ctx_resume` by default and `ctx_stats`/`ctx_doctor`/`ctx_purge` only with `adminTools: true`; captures large successful text results in the default `tools/post-execute` listener (raw pre-spill result) and returns a strictly bounded pointer only after ingest + exact read-back verification (never `value`; fail-open; own `ctx_*` and `run_code` hard-excluded; nested PTC passes through by default); injects bounded checkpoint-derived resume notes through `Agent.inject` on `agent/created` (process-local dedupe, timeout-bounded, never fails creation; no compaction re-inject); records `replaced`/`retrieved`/`search`/`fallback`/`error`/`usage` ledger facts without duplicating core entries; maps session → cwd → deterministic `ws_dsh_<hash>` workspace with an explicit `workspaceId` override and explicit scope on every core call (a selected non-local host with no usable cwd stays unresolved, never local fallback); uses the production SQLite store under `<DSH_HOME>/data/tessera-dsh` locally and preserves the remote client (`remoteUrl`/`remoteToken`, sanitized URL, token never recorded; `remoteTimeoutMs` bounds each request — see the per-operation request-count table); degrades activation on local store-open failure and fails activation on invalid config, invalid remote construction or `execToolEnabled: true`. The full contract, decisions L1–L20, verification evidence (132 tests, 278,900-byte self-contained bundle, boundary OK, parent-failing proof, triple-review delta) and coordinator walk recipes are in [`docs/dsh-adapter.md`](./dsh-adapter.md) and [`packages/dsh/README.md`](../packages/dsh/README.md). **Live walks (W-TL-02…W-TL-05) and regular-profile install are coordinator-owned and pending after merge; nothing in Phase 2 is claimed live-verified by the adapter lane.**

**Release metadata & packaging (Phase 2 / TL-04, 2026-12-18, base `17cd308`):** version `0.1.0` (`private: true`, MIT; runtime `PLUGIN_VERSION` aligned and guarded); `locale/en.json` with `meta.title: Tessera`, an honest `meta.description` (capability, exact tools/usage, data location/privacy, added tool-schema surface, limits, disabling effects) and `meta.detail: docs/DETAIL.md`; `docs/DETAIL.md` containing exactly one image line and `docs/preview.svg` (`640×300`, self-contained, text-free, opaque backdrop readable in light/dark, one capture→pointer→recover example); original `icon.svg` (`36×36` mosaic-T mark, no tile/background, no text/style/image/script/foreignObject); exports `.`, `./locale/*.json`, `./icon`, `./package.json`; `files` = `lib`, `cordis.patch.yml`, `locale/*.json`, `docs`, `icon.svg`, `README.md`, `LICENSE`; MIT `LICENSE` copied from the repository root; `prepack` builds the self-contained bundle; metadata/SVG/LICENSE/pack guards in `packages/dsh/tests/{package,packaging}.test.ts` and the package README's install/release section. `pnpm pack --dry-run --json` packs exactly 10 files into `agenticos-tessera-dsh-0.1.0.tgz` (`cordis.patch.yml`, `docs/DETAIL.md`, `docs/preview.svg`, `icon.svg`, `lib/index.js`, `lib/index.js.map`, `LICENSE`, `locale/en.json`, `package.json`, `README.md`); no tarball is committed. **Actual install (tarball/directory), HMR reload, new-session tool visibility and the rendered Plugins page remain coordinator-owned TL-05 and unverified in the packaging lane.**

**Probe history (historical):** the Phase 0 probe implemented config-gated `post-execute` replacement, resume notes, typed remote failure recording, a short per-request timeout and an observation path under `<DSH_HOME>/state/tessera-dsh-probe`; these were **live-verified by coordinator walks W-P01…W-P07 from merged `main` `ddc2875` on DSH 0.3.0-rc.4** — all seven PASS (raw evidence: [`followup-rc4/`](./probe/evidence/followup-rc4/README.md); walk summaries in the Agentic OS docs). The probe-generation design facts (hook order/spill, PTC, remote edges, execution refusal, schema cost) remain the evidence base cited by the production design note [`docs/progress/tessera-local/dsh-recon.md`](./progress/tessera-local/dsh-recon.md); probe tools/config are no longer part of the default surface. Phase 0 probe details and live findings are in `docs/probe/` and the Agentic OS precheck note (`2026-12-18-dsh-feasibility-precheck.md`).

**Live-confirmed vs remaining limits (probe evidence carried into production design):** DSH 0.3.0-rc.4 `tools/post-execute` sees raw pre-spill content and an enclosing spill policy bounds `decision.content ?? result.content` after `next()`; `agent.inject` notices are model-visible on startup and resume; `execToolEnabled:true` is refused at activation; `node:sqlite` + FTS5 works in DSH's Electron runtime. Remaining: production live walks/install are pending (coordinator), hosted cloud deployment (`OPS-01`, owner-only), real LLM provider never called (mock only), `clear`/`compact` have no emitting path in installed rc.4 and compaction re-inject is not implemented (D9), no confined `ctx_execute` runner (D10), exact per-tool token attribution and replaced-call DSH spill baseline are not obtainable (recorded honestly), and the Phase 0 in-memory store is no longer used by the adapter.

## 5. Phase 0 reference implementation vs production local store

`createInMemoryTessera()` is a deliberate Phase 0 contract exerciser and smoke backend. It is **not** the production local engine:

- no SQLite/FTS5 persistence, migrations, WAL or crash recovery;
- simple substring/token search, not FTS5 ranking;
- no transactions/outbox across ports;
- no encryption, retention jobs or sync replication.

The production local store is **`@agenticos/tessera-store-sqlite`** (Phase 1 / TL-01, built 2026-12-18; full API and measured numbers in [`packages/store-sqlite/README.md`](../packages/store-sqlite/README.md)):

- **Storage:** `node:sqlite` (`DatabaseSync`), WAL, `foreign_keys = ON`, configurable busy timeout, `synchronous = FULL` by default (`NORMAL` opt-in). No native modules and no new runtime dependencies. The package floor is `engines.node >= 22.19` (repository policy), but the `node:sqlite` API used here is **verified only on Node 24.19 / SQLite 3.53.3**; 22.x/23.x are not verified in this lane and opening probes FTS5/WAL explicitly.
- **Durability and layout:** `<dataDir>/tessera.sqlite` plus immutable content files under `<dataDir>/content/<sha256(workspaceId:contentHash)>.json`; metadata rows in `contents`, `artifacts`, `checkpoints`, `ledger_entries`, `changes` and the derived `chunks`/`chunks_fts` projection. Schema version 1, forward-only migrations stamped in `schema_migrations` + `PRAGMA user_version`; idempotent on reopen, rejects newer schemas and corrupt databases with typed `UNAVAILABLE` errors. FTS5 availability is probed at open with a clear failure message.
- **Transactions / atomicity:** the store implements `CorePorts.transaction` over its single synchronous connection: a per-database-path in-process FIFO queue (shared across handles, keyed by the canonical real path so case variants/symlinks share one queue; entries reference-counted/evicted), `AsyncLocalStorage` transaction context so port calls join the open transaction, `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK`, and SQLite savepoints for nested transactions. Content files created inside a transaction are removed on rollback; content files deleted by purge are unlinked only after commit, and pending deletes are last-writer-wins per path (a re-put cancels the pending unlink; a savepoint rollback restores cancelled outer deletes). A late-write fault injected with a SQLite `RAISE(ABORT)` trigger rolls back content, index, artifact, checkpoint, change, ledger and file state completely. `close()` drains in-flight operations (including a running `Runner` in `analyze`) before closing; new operations are rejected once closing starts, and `close()` called from inside a transaction callback is rejected with `INVALID_ARGUMENT` instead of deadlocking. Cross-process contention uses SQLite locking with busy errors mapped to retryable `UNAVAILABLE`; concurrent first opens of a fresh database are serialized (schema state re-read under `BEGIN IMMEDIATE`, WAL/migration busy retried; tested with 10 processes).
- **Search:** FTS5 `unicode61` (`remove_diacritics 0`, `tokenchars '_'`) with the core's shared tokenizer: case-insensitive, **token-prefix** matching, OR-ed terms, BM25 ranking with a deterministic `chunkId` tie-break. Queries are built only from quoted literal tokens, so FTS operators/punctuation/SQL-injection shapes never act as syntax or throw. Snippets use the core's code-point-bounded builder, anchored on the first token that starts with a query term (not a raw substring inside a longer token) and safe when lowercasing changes length; `sourcePath` (`['blocks', blockIndex]`) and code-point `start`/`end` locators round-trip into checkpoint evidence. The in-memory fake's matching was aligned to token-prefix so the shared contract suite has the same **matching set, snippets and fields** on both backends. **Ranking order and limited top-N are backend-local** (fake occurrence counts vs BM25; pinned with an agreeing ordered corpus and an explicit mixed-length divergence case), and **Unicode case folding has documented edge limits** (JS `toLowerCase` vs FTS5 `unicode61` differ for `İ`; Greek/ß/café agree). Adapters treat rank order as backend-local.
- **Chunking:** the production policy is shared in `packages/core/src/chunking.ts`: 1200 code points per chunk with up to 120 overlap, preferring line/whitespace boundaries within the window, falling back to hard cuts, never splitting surrogate pairs; text + pretty-printed JSON data indexed, binary skipped. The store's repair path calls the same `buildContentChunks`, so rebuilds cannot drift from ingest.
- **Recovery:** search is derived; `repair()` performs a full rebuild by dropping and recreating **both** `chunks` and `chunks_fts` (handling loss of only `chunks`, only `chunks_fts`, `DELETE FROM chunks` with orphan FTS rows, or both), rebuilds from artifacts + verified content, re-adopts `contents` rows from valid files when metadata was lost, de-indexes and marks unreadable artifacts non-searchable, reports missing/corrupt content and cleans orphan/temp files (expected names derived from keys, never from metadata `file_name`). Content reads are bound to the authoritative row/key hash **and** the derived file name: `get()` verifies the canonical key, derived `file_name` (path traversal rejected), shape and SHA-256 of blocks, and rejects a tampered file even when its internal hash was recomputed to match the swapped blocks. `diagnostics()` is **async and queued behind writes/transactions** (so it never observes uncommitted intermediate state; it reports schema/journal/foreign-keys/FTS5/content/orphan/pending-cleanup checks and verifies content binding).
- **Measured baseline (this machine, Node 24.19, 60,000-char artifact → 56 chunks, median of 6 runs; final delta gate run):** ingest 26.6 ms, search 0.88 ms, get 2.12 ms, dedupe ingest 4.9 ms, common-term search 1.9 ms (across runs: ingest 22.3–39.4 ms, search 0.88–1.06 ms, get 1.40–2.50 ms). Full numbers and ceilings are in the store README.
- **Still not production:** no encryption at rest, retention/pruning jobs, automatic `VACUUM`/FTS `OPTIMIZE`, sync/replication, cross-device sharing, auth or quotas; `repair()` assumes single-writer maintenance; `diagnostics()`/`repair()` block the JS thread while hashing content; `get()` is a two-read non-snapshot; durability is subject to OS/drive write caches despite `synchronous=FULL`; `node:sqlite` is still flagged experimental in Node's typings and verified only on Node 24.19 (plus DSH's Electron Node 24.22.3 / SQLite 3.54.1 in the adapter design recon). **The production DSH adapter uses this store by default** under `<DSH_HOME>/data/tessera-dsh` (Phase 2 / TL-03; [`docs/dsh-adapter.md`](./dsh-adapter.md)); `repair()` is not exposed as a model tool in v1 (offline maintenance only).

Service hardening and sync arrive in later phases. Keeping the reference implementation small lets the operation contract, error taxonomy and remote client be tested without pretending the persistence problem is solved; the store is a separate assembly of the same core behind the same ports, and G1's contract suite runs unchanged against both.

## 6. Open decisions to close in later phases

- Hosted database, object storage, search engine and deployment topology.
- Authentication provider and workspace membership model.
- Ingestion transaction/outbox design for the hosted store.
- Bidirectional sync protocol, conflict policy and deletion propagation.
- ~~Local SQLite schema and migration strategy.~~ **Decided (Phase 1, TL-01):** schema v1 in `packages/store-sqlite/src/sqlite/schema.ts`, forward-only migrations in `schema_migrations` + `PRAGMA user_version`, WAL + `foreign_keys = ON`, no cross-table FKs in v1 (independent ports; audit/tombstones must outlive artifacts); see §5 and the store README.
- Token estimation strategy and exact performance budgets. (The production adapter measures its registered tool schema surface with exact UTF-8 bytes and `ceil(bytes/4)` as an estimate in `plugin/apply`/`ctx_doctor`; the probe's P-06 measured a payload delta of +2 tools / +1,486 wire bytes / +371 estimated tokens. Ledger `avoidedTokensEstimate`/`retrievalTokensEstimate` remain estimates separate from provider-reported `usage`; W-TL-02/03 walks should record the production schema delta.)
- Local search semantics and chunking policy. **Decided (Phase 1, TL-01; refined in delta review):** token-prefix OR search over FTS5 with BM25 ranking and shared token-start/code-point snippets; 1200/120 code-point boundary-aware chunking shared by ingest and rebuild. Matching set/snippets/fields are shared with the fake; ranking order/top-N and `İ` case folding are backend-local (documented and pinned in tests). Adapters treat rank order as backend-local. Store diagnostics API is `async diagnostics(): Promise<StoreDiagnostics>`, queued behind transactions; see §5.
- Hosted deployment topology and provider — the only open Gate G0 item (`OPS-01`, owner-only); the Phase 0 service ran on loopback only.
- DSH execution runner selection — **Phase 0 decision (P-04, live-verified W-P04), retained in production (D10):** disabled by default; no execution tool is registered and a privileged opt-in is refused at activation. A future `ctx_execute` must resolve the session `ctx.sandboxPolicy` and run only `ctx.sandbox.confine`-wrapped argv (or reuse the confined PTC runtime) through `ctx.subprocess`; the confined path, partial Windows ACL enforcement and approval/deny remain unproved.
- DSH compaction re-inject — **decided for v1 (D9):** not implemented and `resumeNoteOnCompaction: true` is refused; `agent/created` has no installed `clear`/`compact` emitter and `session/event` `compaction/end` is only a post-commit best-effort signal. A guaranteed post-compaction note would need a host change; deferred.
- DSH adapter packaging/install — **Phase 2 / TL-04–TL-05:** release metadata (`0.1.0`), locale/icon/detail, exports/`files` and the packed file list are implemented in TL-04 (verified by `pnpm pack --dry-run`; no tarball committed); actual tarball/directory install, live walks and regular-profile install are coordinator-owned TL-05 and pending (`packages/dsh/README.md` §Install and release metadata has the steps; `docs/dsh-adapter.md` §6 has the walk recipes).
