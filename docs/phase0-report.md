# Tessera Phase 0 report — Gate G0

**Date:** 18 December 2026  
**Status:** **Gate G0 not yet fully signed off.** Core contracts, the DSH probe, the DSH-to-remote-service hello path, and the remote-transport smoke are complete and verified. A hosted cloud deployment smoke is the only remaining G0 item; the provider is not chosen and no hosted account or credential has been used.

The approved scope is **Tessera build plan v3**: a harness-neutral, cloud-shaped core; DSH as first adapter; a local trimmed edition first; a shared cloud service as the product target.

---

## 1. Gate status

| Gate item | Status | Evidence |
|---|---|---|
| 0A neutral model, async operations, ports, explicit scopes, fake/in-memory store | **Done** | `packages/core`; 10 tests |
| Core dependency boundary (no DSH, SQLite, cloud SDK) | **Done** | `node scripts/check-boundary.mjs` passes |
| Core has no runtime dependencies | **Done** | `packages/core/package.json` |
| 0B DSH probe shell loads in an isolated profile and bundles core | **Done — live** | `docs/probe/dsh-probe-findings.md`; `plugin/apply`, `coreApiVersion: 1` |
| DSH hook order, raw vs spill-bounded content, native tool, PTC log path | **Done — live with local mock LLM** | same findings; evidence JSONL |
| `agent/created` startup source | **Done — live** | same findings |
| `agent.inject`, non-startup sources, approval/deny, compaction, execution/sandbox runner | **Source-confirmed only / not yet probed** | listed in findings; needs Phase 0 follow-up before adapter implementation depends on them |
| 0C remote client/service smoke | **Done — loopback** | 9 service + 6 client tests; CLI smoke on 127.0.0.1; `client` implements the full `Tessera` interface |
| DSH adapter actually calls the remote service in a test profile | **Done — live** | `remote-run-*` evidence: DSH probe → `createRemoteTessera` → HTTP service → remote artifacts match |
| Hosted cloud deployment smoke | **Not done — blocked on provider selection / credentials** | no provider chosen, nothing deployed, no external cloud account used |

**Conclusion:** Phase 0 has retired the highest-risk assumptions about DSH replacement, PTC and the local↔remote operation contract. The full G0 gate cannot be declared closed until a hosted environment decision is made. No Phase 1 production persistence work should assume a cloud topology before that decision.

---

## 2. What exists

Repository: `C:\Workspace\agentic-os-labs\tessera` (Tessera only; not the Agentic OS docs repo).

| Package | Files / role | Runtime deps |
|---|---|---|
| `@agenticos/tessera-core` | `src/{model,operations,ports,core,memory,hash,ids,errors,version}.ts`; neutral contracts + Phase 0 in-memory reference | none |
| `@agenticos/tessera-dsh` | `src/` probe bundle: 2 native tools, 5 hook observers, local + remote core mode, mock LLM driver for live tests; `lib/index.js` self-contained with core and client inlined | only host-provided Node |
| `@agenticos/tessera-service` | Node built-in HTTP JSON API, bearer auth edge, operation dispatch, 8 MiB body cap, CLI | `@agenticos/tessera-core` |
| `@agenticos/tessera-client` | `createRemoteTessera`, full `Tessera` implementation, `TesseraError` reconstruction | `@agenticos/tessera-core` (wire types are type-only from service) |

`pnpm-workspace.yaml` / lockfile / root scripts exist. Generated `lib/` is git-ignored.

---

## 3. Contracts and decisions landed

Full detail: [`docs/architecture.md`](./architecture.md).

- **One async `Tessera` interface**: `ingest`, `get`, `search`, `saveCheckpoint`, `loadCheckpoint`, `record`, `stats`, `doctor`, `purge`, `analyze`. DTOs are plain JSON.
- **Stable IDs**: content hash SHA-256 of canonical content; artifact ID = `art_` + hash of `workspaceId + NUL + contentHash`. Same content in one workspace dedupes; same content in different workspaces gets separate IDs/content.
- **Content blocks**: text, structured data, binary reference. All preserved; binary bytes remain host-owned.
- **Ingest-before-visible** in the reference core: content put → chunks indexed → artifact saved as searchable → change + ledger appended.
- **Checkpoints** are session-scoped, revisioned with optimistic concurrency (`expectedRevision`; `CONFLICT` on stale/missing), and carry evidence locators (`artifactId`, optional chunk/block/path/offsets).
- **Search hits** carry `sourcePath` and Unicode offsets for later evidence highlighting.
- **Ledger honesty**: original/displayed bytes, estimated avoided tokens, retrieval-cost tokens and host-reported usage are separate fields. `stats` reports gross avoided, retrieval cost and net separately.
- **Change log** is per-workspace ordered with a monotonic sequence; ingest/checkpoint/purge append records, purge writes an `artifact.purged` tombstone.
- **Analyze refinement:** `analyze(request)` uses a `Runner` port configured on the core assembly, not a runner argument. A remote client cannot supply arbitrary execution; local assembly supplies a host-confined runner.
- **Phase 0 in-memory implementation is not production storage**: no SQLite/FTS5, migrations, WAL, crash recovery, outbox or sync. Those remain Phase 1/cloud work.

---

## 4. Verification run (all commands exit 0)

```powershell
cd C:\Workspace\agentic-os-labs\tessera
pnpm build
pnpm test
```

Results:

| Suite | Tests | Result |
|---|---:|---|
| `packages/core` | 10 | pass — ingest/search/get, dedupe/workspace separation, deterministic identity, structured/binary preservation, chunk range, checkpoint conflict/evidence, ledger honesty, purge/tombstone, runner-gated analyze, doctor/errors |
| `packages/dsh` | 17 | pass — fake-ctx registrations, pass-through, exception safety, config, tool schemas/report, local/remote mode resolution, remote error mapping and token redaction |
| `packages/service` | 9 | pass — all operations over HTTP, auth, error mapping, limits, runner gating |
| `packages/client` | 6 | pass — full contract, timeout/abort/network errors, unauthorized/503 mapping, normalized DTO equivalence with in-process core |
| **Total** | **42** | **all pass** |

Additional checks:

- `pnpm build`: core → service → client → dsh; DSH output 81,686 bytes self-contained with all 10 core modules and the client inlined, no remaining `@agenticos/tessera-core` / `@agenticos/tessera-client` runtime import; exports `name`, `inject`, `apply`.
- `pnpm typecheck`: passes for core, service, client, dsh after a clean ordered build.
- `node scripts/check-boundary.mjs`: OK — no harness, DB-engine, cloud-provider or model-vendor imports in core; no `process.cwd()`, no core runtime dependencies.
- Service CLI live smoke on `127.0.0.1:8791` (killed after): `/health` 200, authenticated ingest/search/get/stats/checkpoint, missing auth 401, wrong token 403, analyze with no runner 503, then process stopped.

---

## 5. DSH live findings — the important ones

Full detail and raw evidence: [`docs/probe/dsh-probe-findings.md`](./probe/dsh-probe-findings.md), [`docs/probe/evidence/`](./probe/evidence/).

Environment: DSH **0.3.0-rc.3**, isolated `DSH_HOME` under `%TEMP%`, profile created from shipped `headless` template, local OpenAI-compatible mock LLM only (no external credentials). Regular desktop profile was not modified.

### 5.1 Replacement is real; its order relative to spill is now known

- DSH's built-in `dsh-spill-policy` is composed **outside** the Tessera probe's listeners, even those registered with `{ prepend: true }`.
- Native probe result of 60,000 chars:
  - `tools/post-execute` observers (prepended and default) saw the **raw 60,000 chars, no spill notice**.
  - final `tools/result` and the model's next request saw **49,932 chars** with the spill notice; DSH spill file held all 60,000 bytes.
- Order observed: `pre-execute enter → allow → tool execute → post-execute [prepended enter → default enter → default decision → prepended decision] → tools/result → model`.
- Consequence: a normal Tessera `post-execute` listener can capture the full pre-spill artifact. If it returns a small pointer as `content`, spill bounds that pointer afterwards (a small pointer passes through). Exact replacement-by-Tessera is still to be tested; the probe was observe-only.

### 5.2 PTC (`run_code`) is safe if the adapter respects the split

- Text-only nested PTC calls: `tools/post-execute` sees raw 60,000; nested `tools/result` is 60,000 (spill skips this path), because the program already received the full canonical value.
- `tools/ptc-dispatch-log` sees raw 60,000; **after** Tessera's listener returns, DSH's spill bounds the durable log copy to 49,932 with a spill path.
- Outer `run_code` result: raw ~63k → final 49,912 with spill notice; model received 49,912.
- Consequence: never replace `value`; hook `tools/ptc-dispatch-log` for durable log capture; use `tools/result` / session log to observe post-spill final output. The program's structured value is not broken by content/log replacement.

### 5.3 `agent/created` and `Agent.inject`

- `agent/created` fires live at startup (`source: 'startup'`). Its contract is serial and awaited; a throwing listener fails creation, so a real resume listener must catch everything.
- `Agent.inject(UserMessage)` exists and queues context for the next pre-step without waking an idle agent (`dsh-agent/src/runtime-types.ts`, `dsh-agent-loop/src/agent.ts`). Live injection, non-startup sources, duplicate avoidance and compaction remain unprobed.

### 5.4 Sandbox

DSH exposes `ctx.sandbox.confine`, `ctx.sandboxPolicy`, `ctx.subprocess`, and the confined Node PTC runtime. It is same-world file-access confinement, file effects only; Windows ACL enforcement reports partial. The supported path for Tessera's own `ctx_execute` runner remains a Phase 0 follow-up before any execution tool is enabled.

### 5.5 Product consequence

DSH already ships automatic head/tail preview + recovery file for oversized text/image results. Tessera's value is not "shrink output" alone. Local value must be searchable indexed memory, evidence-linked checkpoints/resume, provenance, and (later) shared cloud context/analytics. Replacing DSH's pointer only makes sense if Tessera gives better retrieval/analysis.

### 5.6 Remote mode live run (DSH → Tessera service)

The DSH probe now supports an optional `remoteUrl` + `remoteToken` (config or `TESSERA_PROBE_URL` / `TESSERA_PROBE_TOKEN`). With a token-authenticated loopback Tessera service on `127.0.0.1:8797`, a real headless DSH agent called `tessera_probe` and the tool invoked `createRemoteTessera` instead of the in-memory core:

- `plugin/apply` recorded `coreMode: "remote"`, `remoteUrl: "http://127.0.0.1:8797"`.
- `agent/created` id `session-1014c805-49b7-403e-b043-152f328511fb`.
- Tool execution created remote artifact `art_9b21830299b8fc18640e3a03f2341c3b`, `searchable: true`, one search hit.
- A direct service API `search` + `get` verified the same artifact, content, `origin.sessionId` equal to the DSH agent id, `origin.principalId = dsh_probe`, and source `{kind: "tool", name: "tessera_probe", callId: "call_chatcmpl-probe-1"}`.
- The bearer token did not appear in observations, report output, or evidence; `tokenRecorded: false`.
- Local mode recheck after the change still produced `coreMode: "local"` and the same 49,932-char spill bound.

Evidence: [`remote-run-service-verification.json`](./probe/evidence/remote-run-service-verification.json), [`remote-run-observations.jsonl`](./probe/evidence/remote-run-observations.jsonl), [`remote-run-headless-summary.txt`](./probe/evidence/remote-run-headless-summary.txt), [`remote-run-service-log.txt`](./probe/evidence/remote-run-service-log.txt), and [`docs/probe/dsh-probe-findings.md`](./probe/dsh-probe-findings.md) §"Follow-up live run 4".

This is the G0 remote hello-path in a test profile. The service was the Phase 0 in-memory service on loopback, not a hosted deployment.

---

## 6. What is still open before G0 sign-off

1. **Hosted cloud environment** — provider not selected; no credentials used; no deploy performed. G0's "minimal test service in the chosen hosted environment" cannot be claimed. This needs an owner decision about the provider and a test account/credential, or explicit acceptance that the loopback service satisfies Phase 0's transport goal and hosted deployment moves to the cloud phase.
2. **`agent.inject` live behavior** — a follow-up probe should verify injection on `startup`/`resume`/`clear`/`compact`, source/kind shape, no duplicate notes, failure isolation.
3. **Execution/sandbox runner** — prove the supported way for Tessera `ctx_execute` to run through DSH confinement (or decide it is disabled-by-default privileged).
4. **DSH data-directory helper** — identify for plugin-owned state. Current probe uses `$TESSERA_PROBE_DIR`/temp only.
5. **Tool schema token cost** — probe tools were offered (25 tools in native run) but schema token cost was not measured against baseline.
6. **Replacement behavior** — actual `post-execute` content replacement by Tessera (not just observation), plus spill interaction after replacement.
7. **Remote-mode edge cases** — PTC + remote combined and live auth/network failure were not live-run (unit/source-tested only).

None of these invalidates the core contracts. They are the remaining Phase 0 evidence items and should be closed before Phase 2 adapter work depends on them.

---

## 7. Decisions requested from the owner

- **Cloud environment for the smoke:** which hosted provider/account should the Phase 0 test service use (or accept loopback-only for G0 and defer hosting to G3)?
- **Continue Phase 0 follow-ups first** (inject, execution/sandbox, real replacement, schema cost) or treat 0A+0B+loopback 0C as sufficient to start Phase 1 generic core engine? The plan says no Phase 1 work assumes something G0 contradicts; none of the open items contradicts the current core.

---

## 8. Recommended next step

Proceed with Phase 1 core engine (SQLite/FTS5 implementation behind ports) **in parallel** with closing the remaining DSH feasibility items and the DSH→remote-service smoke. Do not deploy or claim a hosted cloud setup until the provider decision is made.
