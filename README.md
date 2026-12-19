# Tessera

**Tessera** is the context and memory layer of **Agentic OS**: a harness-neutral engine that captures durable artifacts, makes them searchable, keeps evidence-linked session checkpoints, and is designed to become a shared cloud service.

The repository now spans **Phase 2 (Tessera Local)** on top of the Phase 1 durable store:

- **`@agenticos/tessera-store-sqlite`** — production local store: SQLite + FTS5 + immutable content files behind the core ports (migrations, transactions, repair/rebuild, diagnostics, measured baseline).
- **`@agenticos/tessera-dsh`** — production DSH adapter (Phase 2 / TL-03): default tools `ctx_search`, `ctx_get`, `ctx_resume` (pointer recovery and session checkpoints), opt-in admin tools `ctx_stats`/`ctx_doctor`/`ctx_purge`, automatic capture + bounded pointer replacement after verified storage, checkpoint-derived resume notes via `Agent.inject`, honest usage/retrieval ledger facts, workspace mapping, local SQLite (default) and remote-service modes, fail-open capture/resume, and self-contained packaging. `ctx_execute` is absent (`execToolEnabled:true` refused).

The adapter lane's scoped gates are green (typecheck, **132 tests**, 278,900-byte self-contained bundle, boundary OK; triple-review should-fix delta applied — see [`packages/dsh/README.md`](packages/dsh/README.md) and [`docs/dsh-adapter.md`](docs/dsh-adapter.md)). **Coordinator live walks W-TL-02…W-TL-05 on isolated/regular DSH profiles and release metadata (TL-04) are pending after merge**; nothing in this tree claims live DSH verification for the production adapter yet. Gate G0's only open item remains the owner-only hosted cloud deployment smoke (`OPS-01`), which Tessera Local does not require.

- **[DSH adapter contract & decisions](docs/dsh-adapter.md)**: production adapter surface, capture/replacement state machine, resume notes, ledger/accounting contract, decisions L1–L15, verification evidence and coordinator walk recipes.
- **[DSH adapter README](packages/dsh/README.md)**: tools, full configuration table/defaults, data location/privacy, capture/resume behavior, failure policy, known limits.
- **[Architecture](docs/architecture.md)**: package boundaries, domain model, store and adapter decisions.
- **[Phase 0 report — Gate G0](docs/phase0-report.md)** and **[DSH probe findings](docs/probe/dsh-probe-findings.md)**: historical Phase 0 evidence (the probe tools/observation surface is removed from production; see the probe-history note in the adapter README).

## Packages

| Package | Role |
|---|---|
| `@agenticos/tessera-core` | Harness-neutral model, operations and ports. No DSH, SQLite or cloud-provider imports. Includes a minimal in-memory reference implementation for contract fixtures/tests. |
| `@agenticos/tessera-store-sqlite` | Production local store (Phase 1 / TL-01): SQLite + FTS5 + immutable content files behind all core ports, with migrations, atomic ingest/checkpoint/purge via an optional core transaction seam, repair/rebuild, diagnostics and a performance baseline. Uses Node built-in `node:sqlite`; no new runtime dependencies. |
| `@agenticos/tessera-client` | Remote implementation of the `Tessera` operations over a versioned JSON API. |
| `@agenticos/tessera-service` | Minimal HTTP service that exposes the core operations; Phase 0 smoke only, auth/workspace policy is a stub. |
| `@agenticos/tessera-dsh` | Production DeepSeek Harness adapter (Phase 2 / TL-03, DSH 0.3.0 line, `engines.dsh: ^0.3.0-rc.3`): real tools, automatic capture + verified bounded pointer replacement, resume notes, workspace mapping, ledger facts, local SQLite store under `<DSH_HOME>/data/tessera-dsh` and optional remote mode. Self-contained bundle inlining core + store-sqlite + client (no workspace runtime import; `node:sqlite` builtin). No `ctx_execute` (disabled-by-default; privileged opt-in refused). |

## Ground rules

- **Cloud-shaped from day one.** Core operations are asynchronous, explicitly scoped and transport-neutral. An in-process core and a remote client implement the same interface.
- **One core, many edges.** DSH is the first harness adapter. Storage and transport are replaceable behind ports.
- **Workspace artifacts are shared; session checkpoints are private by default.** Provenance travels with every artifact; every core call receives explicit `{workspaceId, sessionId, principalId}` (no ambient cwd/process state).
- **No silent loss.** A pointer is returned only after content is committed, searchable and read back exactly. A failed ingest/verification leaves the caller's normal result intact. Checkpoint saves are optimistic-revision-checked (no silent lost update).
- **Honest accounting.** Estimated avoided/retrieval tokens are kept separate from provider-reported actual usage; estimates are never labelled as actual usage.

## Development

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

`pnpm test` builds first so the workspace packages can resolve the emitted `lib/`; the build is ordered topologically (core → service/client/dsh). The boundary check (`node scripts/check-boundary.mjs`) fails if `packages/core` imports host, database or cloud-provider code or gains a forbidden dependency.

Scoped gates (each runs standalone; the DSH package builds core/store/client first only when their `lib/` outputs are missing):

```sh
pnpm --filter @agenticos/tessera-store-sqlite typecheck
pnpm --filter @agenticos/tessera-store-sqlite test
pnpm --filter @agenticos/tessera-store-sqlite build

pnpm --filter @agenticos/tessera-dsh typecheck
pnpm --filter @agenticos/tessera-dsh test
pnpm --filter @agenticos/tessera-dsh build
node scripts/check-boundary.mjs
```

See [`packages/store-sqlite/README.md`](packages/store-sqlite/README.md) for the store API, data layout, migrations, transaction/atomicity semantics, search/chunking policy, repair/recovery and measured performance, and [`packages/dsh/README.md`](packages/dsh/README.md) + [`docs/dsh-adapter.md`](docs/dsh-adapter.md) for the production DSH adapter.
