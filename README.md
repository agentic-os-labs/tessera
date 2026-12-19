# Tessera

**Tessera** is the context and memory layer of **Agentic OS**: a harness-neutral engine that captures durable artifacts, makes them searchable, keeps evidence-linked session checkpoints, and is designed to become a shared cloud service.

This repository started in **Phase 0** — contracts, the first DSH feasibility probe, and a minimal remote-transport smoke — and now includes the **Phase 1 durable local store** (`@agenticos/tessera-store-sqlite`, SQLite + FTS5 + immutable content files behind the core ports). It is not a finished product yet: the DSH plugin is still the Phase 0 probe, and Gate G0's owner-only hosted cloud smoke (`OPS-01`) remains open. The current build plan lives in the Agentic OS design docs (`docs/2026-12-18/2026-12-18-tessera-build-plan-v3.md` in the `agenticos` workspace).

The probe follow-up rows P-01…P-07 were **live-walked on DSH 0.3.0-rc.4** from merged `main` `ddc2875` and all seven walks PASS (W-P01…W-P07; raw evidence in [`docs/probe/evidence/followup-rc4/`](docs/probe/evidence/followup-rc4/README.md)); the full merged gate reproduced 77 tests and a 107,855-byte DSH bundle. **Gate G0 is not yet fully signed off solely because of the owner-only hosted cloud deployment smoke (`OPS-01`).** Known limits: mock LLM only (no real provider call), `clear`/`compact` have no emitting path in installed rc.4, no cross-process resume-note dedupe, no confined `ctx_execute` runner, PTC program `value` source-confirmed only, and the Phase 0 DSH probe still uses the in-memory reference (the durable local store is now available behind the same core ports for the production adapter).

- **[Phase 0 report — Gate G0](docs/phase0-report.md)**: what is verified, what is still open, and the next decisions.
- **[DSH probe findings](docs/probe/dsh-probe-findings.md)**: live evidence for hook order, DSH spill, PTC and remote mode, plus the rc.4 follow-up walks.
- **[Architecture](docs/architecture.md)**: package boundaries, domain model and Phase 0 decisions.

## Packages

| Package | Role |
|---|---|
| `@agenticos/tessera-core` | Harness-neutral model, operations and ports. No DSH, SQLite or cloud-provider imports. Includes a minimal in-memory reference implementation for Phase 0. |
| `@agenticos/tessera-store-sqlite` | Production local store (Phase 1 / TL-01): SQLite + FTS5 + immutable content files behind all core ports, with migrations, atomic ingest/checkpoint/purge via an optional core transaction seam, repair/rebuild, diagnostics and a performance baseline. Uses Node built-in `node:sqlite`; no new runtime dependencies. |
| `@agenticos/tessera-client` | Remote implementation of the `Tessera` operations over a versioned JSON API. |
| `@agenticos/tessera-service` | Minimal HTTP service that exposes the core operations; Phase 0 smoke only, auth/workspace policy is a stub. |
| `@agenticos/tessera-dsh` | DeepSeek Harness probe bundle (Phase 0, 0.3.0 line): tools, observe-only hooks plus config-gated result replacement (bounded pointer after ingest) and resume-note injection, local in-memory mode and remote-service mode, DSH state-directory default. Live-walked on DSH 0.3.0-rc.4 (W-P01…W-P07). No execution tool (P-04 disabled-by-default). Not yet the production adapter. |

## Ground rules

- **Cloud-shaped from day one.** Core operations are asynchronous, explicitly scoped and transport-neutral. An in-process core and a remote client implement the same interface.
- **One core, many edges.** DSH is the first harness adapter. Storage and transport are replaceable behind ports.
- **Workspace artifacts are shared; session checkpoints are private by default.** Provenance travels with every artifact.
- **No silent loss.** A pointer is returned only after content is committed and searchable. A failed ingest leaves the caller's normal result intact.

## Development

```sh
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

`pnpm test` builds first so the workspace packages can resolve the core's emitted `lib/`; the build is ordered topologically (core → service/client/dsh).

The boundary check (`node scripts/check-boundary.mjs`) fails if `packages/core` imports host, database or cloud-provider code or gains a forbidden dependency.

The local store's own gates (they build the core first, so each runs standalone):

```sh
pnpm --filter @agenticos/tessera-store-sqlite typecheck
pnpm --filter @agenticos/tessera-store-sqlite test
pnpm --filter @agenticos/tessera-store-sqlite build
```

See [`packages/store-sqlite/README.md`](packages/store-sqlite/README.md) for the store API, data layout, migrations, transaction/atomicity semantics, search/chunking policy, repair/recovery and measured performance.
