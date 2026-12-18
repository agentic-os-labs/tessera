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
| `@agenticos/tessera-service` | HTTP transport, auth/workspace policy edge (stub in Phase 0) and service composition | Harness-specific behaviour |
| `@agenticos/tessera-client` | Remote implementation of `Tessera` over the versioned HTTP API | Core business rules duplicated from the service |
| `@agenticos/tessera-dsh` | DSH tools/hooks/session mapping/packaging | Core store or search implementation |

`scripts/check-boundary.mjs` enforces the core side. Core currently has **zero runtime dependencies**.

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

A returned pointer exists only after content and index are committed. Search is derived data. Phase 1's production store will use a database transaction/outbox and idempotent ingestion protocol; the port set will be refined to express that without changing the user-visible invariant.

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
- PTC dispatch log capture;
- resume note injection;
- execution through a confined host runner;
- plugin configuration and packaging.

**Phase 0 follow-up status (probe-followup lane + coordinator walks, 2026-12-18):** the probe implements config-gated real `post-execute` content replacement (default listener; ingest → read-back verify → bounded pointer; fail-open; never `value`; cooperates with an enclosing spill policy), config-gated bounded `Agent.inject` resume notes on `agent/created` (deduplicated per agent id within one plugin instance/process; cross-process duplicates are not prevented; failure-isolated), typed remote failure recording, a short per-request remote timeout (`remoteTimeoutMs`, default 5000 ms), and a default observation state path under `<DSH_HOME>/state/tessera-dsh-probe` mirroring `@deepseek-ai/dsh-home-paths`. These were implemented and fake-context/unit/typecheck verified in the lane, then **live-verified by coordinator walks W-P01…W-P07 from merged `main` `ddc2875` on DSH 0.3.0-rc.4** — all seven PASS (raw evidence: [`followup-rc4/`](./probe/evidence/followup-rc4/README.md); walk summaries `docs/2026-12-18/WALKS.md` + `WALK-P01.md`…`WALK-P07.md` in the Agentic OS docs). The probe stays on the DSH 0.3.0 line (`engines.dsh: ^0.3.0-rc.3`; current runtime 0.3.0-rc.4) with no 0.1/0.2 back-support.

**Live-confirmed vs remaining limits:** replacement returns a 995-char pointer with the original recoverable (W-P03); PTC nested replacement is `isPtc:true`, pointer 974, durable dispatch/inspect pointer, outer `run_code` not replaced (W-P03); resume notes reach the model on startup and resume (W-P02); execution stays disabled and `execToolEnabled:true` is refused in the normal negative run (W-P04); state default and schema cost are as designed (W-P05/W-P06); remote PTC/auth/network edges are typed (W-P07 — the unreachable case failed immediately with `fetch failed`, so the 5,000 ms `remoteTimeoutMs` timeout path was not exercised live). Remaining: hosted cloud deployment (`OPS-01`, owner-only), real LLM provider never called (mock only), `clear`/`compact` have no emitting path in installed rc.4, cross-process resume-note dedupe is not implemented, no confined `ctx_execute` runner, PTC program canonical `value` is source-confirmed only, approval/deny not probed live, and the Phase 0 in-memory store loses artifacts on process exit.

Phase 0 probe details and live findings are in `docs/probe/` (follow-up walks: [`probe/evidence/followup-rc4/`](./probe/evidence/followup-rc4/README.md)) and the Agentic OS precheck note (`2026-12-18-dsh-feasibility-precheck.md`).

## 5. Phase 0 reference implementation vs production

`createInMemoryTessera()` is a deliberate Phase 0 contract exerciser and smoke backend. It is **not** the production local engine:

- no SQLite/FTS5 persistence, migrations, WAL or crash recovery;
- simple substring/token search, not FTS5 ranking;
- no transactions/outbox across ports;
- no encryption, retention jobs or sync replication.

The production local store (`store-sqlite`), service hardening and sync arrive in later phases. Keeping the reference implementation small lets the operation contract, error taxonomy and remote client be tested now without pretending the persistence problem is solved.

## 6. Open decisions to close in later phases

- Hosted database, object storage, search engine and deployment topology.
- Authentication provider and workspace membership model.
- Ingestion transaction/outbox design for the hosted store.
- Bidirectional sync protocol, conflict policy and deletion propagation.
- Local SQLite schema and migration strategy.
- Token estimation strategy and exact performance budgets. (The probe's P-06 schema-cost measurement uses exact UTF-8 bytes and `ceil(bytes/4)` only as an estimate; W-P06 measured a payload delta of +2 tools / +1,486 wire bytes / +371 estimated tokens.)
- Hosted deployment topology and provider — the only open Gate G0 item (`OPS-01`, owner-only); the Phase 0 service ran on loopback only.
- DSH execution runner selection — **Phase 0 decision (P-04, live-verified W-P04):** disabled by default; no execution tool is registered and a privileged opt-in is refused. A future `ctx_execute` must resolve the session `ctx.sandboxPolicy` and run only `ctx.sandbox.confine`-wrapped argv (or reuse the confined PTC runtime) through `ctx.subprocess`; the confined path, partial Windows ACL enforcement and approval/deny remain unproved.
