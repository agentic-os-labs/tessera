# Tessera

**Tessera** is the context and memory layer of **Agentic OS**: a harness-neutral engine that captures durable artifacts, makes them searchable, keeps evidence-linked session checkpoints, and is designed to become a shared cloud service.

The repository now spans **Phase 2 (Tessera Local)** on top of the Phase 1 durable store:

- **`@agenticos/tessera-store-sqlite`** — production local store: SQLite + FTS5 + immutable content files behind the core ports (migrations, transactions, repair/rebuild, diagnostics, measured baseline).
- **`@agenticos/tessera-dsh`** — production DSH adapter (Phase 2 / TL-03) and release packaging (TL-04, `0.1.0`): default tools `ctx_search`, `ctx_get`, `ctx_resume` (pointer recovery and session checkpoints), opt-in admin tools `ctx_stats`/`ctx_doctor`/`ctx_purge`, automatic capture + bounded pointer replacement after verified storage, checkpoint-derived resume notes via `Agent.inject`, honest usage/retrieval ledger facts, workspace mapping, local SQLite (default) and remote-service modes, fail-open capture/resume, and a self-contained installable bundle (`locale/en.json` display metadata, one-image `docs/DETAIL.md` + `docs/preview.svg`, original `icon.svg`, MIT `LICENSE`, 10-file packed tarball). `ctx_execute` is absent (`execToolEnabled:true` refused).

The adapter and packaging lanes' scoped gates are green (typecheck, **149 tests / 12 files**, 278,900-byte self-contained bundle, boundary OK, `pnpm pack --dry-run` 10-file `0.1.0` tarball; adapter triple-review should-fix delta applied; release metadata TL-04 in place — see [`packages/dsh/README.md`](packages/dsh/README.md) and [`docs/dsh-adapter.md`](docs/dsh-adapter.md)). **Coordinator live walks W-TL-02…W-TL-05 on isolated/regular DSH 0.3.0-rc.4 profiles, the regular-profile 0.1.0 install, and the controlled with/without cost A/B are complete and live-verified** (see [Token and cost savings](#token-and-cost-savings-controlled-ab-2026-12-19) and [Testing and evidence](#testing-and-evidence) below). Gate G0's only open item remains the owner-only hosted cloud deployment smoke (`OPS-01`), which Tessera Local does not require.

- **[DSH adapter contract & decisions](docs/dsh-adapter.md)**: production adapter surface, capture/replacement state machine, resume notes, ledger/accounting contract, decisions L1–L20, verification evidence and coordinator walk recipes.
- **[DSH adapter README](packages/dsh/README.md)**: tools, full configuration table/defaults, data location/privacy, capture/resume behavior, failure policy, release metadata, install paths, known limits.
- **[Architecture](docs/architecture.md)**: package boundaries, domain model, store and adapter decisions.
- **[Phase 0 report — Gate G0](docs/phase0-report.md)** and **[DSH probe findings](docs/dsh-probe-findings.md)**: historical Phase 0 evidence (the probe tools/observation surface is removed from production; see the probe-history note in the adapter README).

## Packages

| Package | Role |
|---|---|
| `@agenticos/tessera-core` | Harness-neutral model, operations and ports. No DSH, SQLite or cloud-provider imports. Includes a minimal in-memory reference implementation for contract fixtures/tests. |
| `@agenticos/tessera-store-sqlite` | Production local store (Phase 1 / TL-01): SQLite + FTS5 + immutable content files behind all core ports, with migrations, atomic ingest/checkpoint/purge via an optional core transaction seam, repair/rebuild, diagnostics and a performance baseline. Uses Node built-in `node:sqlite`; no new runtime dependencies. |
| `@agenticos/tessera-client` | Remote implementation of the `Tessera` operations over a versioned JSON API. |
| `@agenticos/tessera-service` | Minimal HTTP service that exposes the core operations; Phase 0 smoke only, auth/workspace policy is a stub. |
| `@agenticos/tessera-dsh` | Production DeepSeek Harness adapter (Phase 2 / TL-03) and release packaging (TL-04) at `0.1.0` (DSH 0.3.0 line, `engines.dsh: ^0.3.0-rc.3`): real tools, automatic capture + verified bounded pointer replacement, resume notes, workspace mapping, ledger facts, local SQLite store under `<DSH_HOME>/data/tessera-dsh` and optional remote mode. Self-contained bundle inlining core + store-sqlite + client (no workspace runtime import; `node:sqlite` builtin), plus Plugin Manager metadata (`locale/en.json`, `docs/DETAIL.md` + `preview.svg`, `icon.svg`, `LICENSE`) and a 10-file tarball. No `ctx_execute` (disabled-by-default; privileged opt-in refused). |

## Installing in DeepSeek Harness

`@agenticos/tessera-dsh` is a private local bundle (`private: true`, not
npm-published) for the DSH 0.3.0 line. From `packages/dsh`, `pnpm pack` builds
the self-contained `lib/index.js` and writes
`agenticos-tessera-dsh-0.1.0.tgz`; install that tarball (recommended, durable)
or the package directory through Plugin Manager / `plugin_manager install_bundle`,
or the `dsh plugin add` CLI fallback. Plugin Manager lists it as **Tessera**
with the `locale/en.json` title/description, the one-image `docs/DETAIL.md` +
`docs/preview.svg` detail page and `icon.svg`. A local-directory install
records a pnpm `link:` to this checkout; the tarball copies the bundle into the
profile. Full release metadata, exports/files, install steps and the
host-without-cwd rule are in
[`packages/dsh/README.md`](packages/dsh/README.md#install-and-release-metadata).

## Token and cost savings (controlled A/B, 2026-12-19)

A controlled with/without Tessera A/B on **DSH 0.3.0-rc.4** and the real provider/model
(`opengateway` / `deepseek/deepseek-v4.1-flash-eco`) measured **16 fresh-session pairs
(32 runs)**: medium (~20.8k chars) and large (~83.2k chars) tool outputs × no-retrieval
and targeted-retrieval scenarios × 4 repeats per cell (2 `off→on`, 2 `on→off`).
Costs use the official `deepseek-flash` **off-peak** prices; all runs were off-peak
(peak rates are 2×).

| Metric | Without Tessera | With Tessera | Saved |
|---|---:|---:|---:|
| Cost (USD) | $0.068173 | $0.026079 | **$0.042094 (61.7%)** |
| Total tokens | 2,254,313 | 957,183 | **1,297,130 (57.5%)** |

Mean per-cell savings: medium no-retrieval **51.3%**, medium targeted **36.1%**,
large no-retrieval **76.7%**, large targeted **69.8%**. All 16 pairs saved; per-pair
savings ranged from $0.000414 (12.3%) to $0.004864 (81.1%).

- Large-result savings are incremental over **DSH's built-in spill**: baseline saw
  49,931 chars; treatment saw a ~960-char pointer.
- Absolute dollars are small at official Flash prices; the percentage is the main
  result. Retrieval strategy matters: one targeted run paged `ctx_get` three times and
  had negative token savings while still costing less; actual OpenGateway billing may
  differ from the official Flash reference.
- Full method, conditions, caveats, per-run results, prompts, raw `--json` output,
  session logs, test store and scripts: [`docs/probe/ab-2026-12-19/REPORT.md`](docs/probe/ab-2026-12-19/REPORT.md),
  [`runs/summary.json`](docs/probe/ab-2026-12-19/runs/summary.json), and
  [`verification/recompute-from-session-logs.txt`](docs/probe/ab-2026-12-19/verification/recompute-from-session-logs.txt).

## Testing and evidence

- **Automated tests:** `packages/store-sqlite/tests` (81), `packages/dsh/tests` (149),
  `packages/core/tests` (31), `packages/service/tests` (9), `packages/client/tests` (6)
  — **276 tests** via `pnpm test` (which also runs the boundary check).
- **Live cost A/B evidence:** [`docs/probe/ab-2026-12-19/`](docs/probe/ab-2026-12-19/) —
  report, per-run results/analysis, raw prompts and DSH output, session logs, isolated
  test store, scripts and the independent recomputation from committed session logs.
- **Live product walks (W-TL-01…W-TL-05) and earlier probe/follow-up evidence:** kept
  **local-only** under `local/probe/evidence/` and ignored by git (machine-specific
  walk artifacts). Tracked findings are [`docs/dsh-probe-findings.md`](docs/dsh-probe-findings.md);
  the adapter contract and verification summary are [`docs/dsh-adapter.md`](docs/dsh-adapter.md).
- **Packaging/display checks:** `packages/dsh/tests/packaging.test.ts` and
  `package.test.ts`; `pnpm pack --dry-run` from `packages/dsh`.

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

# packaging (writes no tarball with --dry-run)
cd packages/dsh && pnpm pack --dry-run --json
```

See [`packages/store-sqlite/README.md`](packages/store-sqlite/README.md) for the store API, data layout, migrations, transaction/atomicity semantics, search/chunking policy, repair/recovery and measured performance, and [`packages/dsh/README.md`](packages/dsh/README.md) + [`docs/dsh-adapter.md`](docs/dsh-adapter.md) for the production DSH adapter.
