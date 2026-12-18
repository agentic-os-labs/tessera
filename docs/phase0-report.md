# Tessera Phase 0 report — Gate G0

**Date:** 18 December 2026  
**Status:** **Gate G0 not yet fully signed off.** Core contracts, the DSH probe, the DSH-to-remote-service hello path, and the remote-transport smoke are complete and verified on DSH 0.3.0-rc.3. The follow-up probe rows P-01…P-07 are implemented and fake-context/unit/typecheck/build verified (lane `probe-followup`); their live walks (W-P01…W-P07) are **owed to the coordinator** and are not claimed live-confirmed here. A hosted cloud deployment smoke (`OPS-01`) remains the only owner-blocked G0 item; the provider is not chosen and no hosted account or credential has been used. The running harness is now 0.3.0-rc.4; the probe stays on the current 0.3.0 line (`engines.dsh: ^0.3.0-rc.3`).

The approved scope is **Tessera build plan v3**: a harness-neutral, cloud-shaped core; DSH as first adapter; a local trimmed edition first; a shared cloud service as the product target.

---

## 1. Gate status

| Gate item | Status | Evidence |
|---|---|---|
| 0A neutral model, async operations, ports, explicit scopes, fake/in-memory store | **Done** | `packages/core`; 10 tests |
| Core dependency boundary (no DSH, SQLite, cloud SDK) | **Done** | `node scripts/check-boundary.mjs` passes |
| Core has no runtime dependencies | **Done** | `packages/core/package.json` |
| 0B DSH probe shell loads in an isolated profile and bundles core | **Done — live on 0.3.0-rc.3**; rc.4 baseline recheck by coordinator | `docs/probe/dsh-probe-findings.md`; `plugin/apply`, `coreApiVersion: 1`; full W-P01 (rc.4) owed |
| DSH hook order, raw vs spill-bounded content, native tool, PTC log path | **Done — live on 0.3.0-rc.3 with local mock LLM**; rc.4 baseline recheck matches (60,000 → 49,932) | same findings; evidence JSONL |
| `agent/created` startup source | **Done — live on 0.3.0-rc.3**; non-startup sources implemented for P-02 | same findings + final follow-up section |
| `agent.inject` resume note, duplicate avoidance, failure isolation (P-02) | **Implemented — fake-context/unit verified; live walk W-P02 owed** | `packages/dsh/tests/followup.test.ts`; findings P-02 |
| `post-execute` content replacement + spill interaction (P-03) | **Implemented — fake-context/unit verified; live walk W-P03 owed** | `packages/dsh/tests/followup.test.ts`; findings P-03 |
| Execution/sandbox runner (P-04) | **Decided: disabled-by-default; no execution tool registered; privileged opt-in refused** — source-read only, no live execution tool | findings P-04; `plugin/apply.executionTool: disabled` |
| DSH state directory helper (P-05) | **Implemented — state path under `<DSH_HOME>/state/tessera-dsh-probe`; unit/typecheck verified; live W-P05 owed** | findings P-05; `tests/followup.test.ts` |
| Tool schema token cost (P-06) | **Implemented — measured locally + actual mock payload bytes; unit/typecheck verified; live W-P06 owed** | findings P-06; `tests/schema-cost.test.ts` |
| Remote-mode edges: PTC+remote, typed auth/network failure, fail-open (P-07) | **Implemented — fake-context/unit verified; live W-P07 owed** | findings P-07; `tests/followup.test.ts` |
| Approval/deny pre-execute outcomes, compaction lifecycle, non-startup sources live | **Not yet probed live** | `clear`/`compact` have no emitting path found in installed rc.4 sources; approval/deny remains open for adapter implementation |
| 0C remote client/service smoke | **Done — loopback** | 9 service + 6 client tests; CLI smoke on 127.0.0.1; `client` implements the full `Tessera` interface |
| DSH adapter actually calls the remote service in a test profile | **Done — live on 0.3.0-rc.3**; rc.4 baseline recheck by coordinator | `remote-run-*` evidence: DSH probe → `createRemoteTessera` → HTTP service → remote artifacts match |
| Hosted cloud deployment smoke (`OPS-01`) | **Not done — blocked on provider selection / credentials (owner-only)** | no provider chosen, nothing deployed, no external cloud account used |

**Conclusion:** Phase 0 has retired the highest-risk assumptions about DSH replacement, PTC and the local↔remote operation contract. The full G0 gate cannot be declared closed until a hosted environment decision is made. No Phase 1 production persistence work should assume a cloud topology before that decision.

---

## 2. What exists

Repository: `C:\Workspace\agenticos\tessera` (Tessera only; not the Agentic OS docs repo).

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

## 4. Verification run (original pre-follow-up full gate, DSH 0.3.0-rc.3; all commands exit 0)

> This table is the original pre-follow-up full-gate run: `packages/dsh` had 17
> tests and the build produced 81,686 bytes at that point. The follow-up lane's
> scoped verification (52 dsh tests, 107,855-byte build, review-fix delta) is
> in **§4.1** and supersedes these counts for the current tree; the full root
> gate on the merged revision is still coordinator-owned.

```powershell
cd C:\Workspace\agenticos\tessera
pnpm build
pnpm test
```

Results (original run):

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

### 4.1 Follow-up lane (P-01…P-07) scoped verification — 2026-12-18

Run in the `probe-followup` worktree on branch `lane/probe-followup`; no root
full gate, no live DSH/service/mock runs, no core/service/client source edits
(`packages/core` and `packages/client` were built only so the dsh test/build
could resolve their `lib/`):

| Command | Exit | Result |
|---|---:|---|
| `pnpm --filter @agenticos/tessera-core build` | 0 | prerequisite generated `lib/` (no source change) |
| `pnpm --filter @agenticos/tessera-client build` | 0 | prerequisite generated `lib/` (no source change) |
| `pnpm --filter @agenticos/tessera-dsh typecheck` | 0 | clean |
| `pnpm --filter @agenticos/tessera-dsh test` | 0 | `Test Files 5 passed (5)`, `Tests 52 passed (52)` — plugin 17 (original baseline), followup 21, schema-cost 4, review-fixes 8, package guards 2 |
| `pnpm --filter @agenticos/tessera-dsh build` | 0 | `Built packages\dsh\lib\index.js (107855 bytes)`; core + client bundled; exports include `name`, `inject`, `apply`, `resolveProbeConfig`, `EXECUTION_DECISION`, `EXECUTION_REASON`, `STATE_OWNER` |
| engines guard (automated) | 0 | `tests/package.test.ts` pins `engines.dsh === '^0.3.0-rc.3'` and rejects 0.1/0.2/`<0.4.0-0` widening strings |
| engines check (read-only, installed `semver` with DSH's `includePrerelease: true` rule) | 0 | `^0.3.0-rc.3`: rc.2 false, rc.3 true, rc.4 true, 0.3.0 true, 0.3.9 true, 0.4.0 false, 0.2.9 false, 0.1.7-rc.2 false |

Parent-failing proof: the 21 `followup.test.ts` cases (plus the absent
`schema-cost` module) failed on base `712e1db`; the 8 `review-fixes.test.ts`
cases failed on the first lane commit `4537807` (allowlist empty semantics,
pointer bound, multi-block counts, empty-callId dedupe, `remoteTimeoutMs`
default/wiring, read-back recovery fields ×2). Full transcripts:
`docs/probe/evidence/lane-followup-gates.txt` (base parent) and the ledger.

The follow-up rows are **built and fake-context verified**, not live-verified;
see `docs/probe/dsh-probe-findings.md` §"Probe-followup lane". The coordinator
owns the merge, the full gate on merged `main`, and the live walks W-P01…W-P07.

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
- Consequence: a normal Tessera `post-execute` listener can capture the full pre-spill artifact. If it returns a small pointer as `content`, spill bounds that pointer afterwards (a small pointer passes through). The rc.3 probe was observe-only; **P-03 now implements this replacement** (default listener, ingest → read-back verify → strictly bounded pointer, fail-open, never `value`), fake-context verified with spill-order simulation — live W-P03 (including the PTC+nested variant) is still owed.

### 5.2 PTC (`run_code`) is safe if the adapter respects the split

- Text-only nested PTC calls: `tools/post-execute` sees raw 60,000; nested `tools/result` is 60,000 (spill skips this path), because the program already received the full canonical value.
- `tools/ptc-dispatch-log` sees raw 60,000; **after** Tessera's listener returns, DSH's spill bounds the durable log copy to 49,932 with a spill path.
- Outer `run_code` result: raw ~63k → final 49,912 with spill notice; model received 49,912.
- Consequence: never replace `value`; hook `tools/ptc-dispatch-log` for durable log capture; use `tools/result` / session log to observe post-spill final output. The program's structured value is not broken by content/log replacement.
- **Follow-up (P-03, implemented; W-P03 owed):** the probe now has a config-gated replacement mode (default off). Its default `tools/post-execute` listener ingests the complete text result through the selected core, verifies read-back, and returns a bounded `[Tessera artifact]` pointer as `content` (never `value`); any failure returns the original decision unchanged. Because spill bounds after `next()` and the pointer is small, the pointer survives unchanged. Fake-context tests cover success, fail-open, PTC value, non-text/error/small preservation, idempotence, and both spill orders.

### 5.3 `agent/created` and `Agent.inject`

- `agent/created` fires live at startup (`source: 'startup'`). Its contract is serial and awaited; a throwing listener fails creation, so a real resume listener must catch everything.
- `Agent.inject(UserMessage)` exists and queues context for the next pre-step without waking an idle agent (`dsh-agent/src/runtime-types.ts`, `dsh-agent-loop/src/agent.ts`). DSH 0.3.0-rc.4's `SessionStartSource` is `startup | resume | clear | compact`; installed creation paths emit `startup` (create) and `resume` (`--session-id`), and no emitting path for `clear`/`compact` was found in the installed packages.
- **Follow-up (P-02, implemented; W-P02 owed):** config-gated (default off) `Agent.inject` on `agent/created`: a bounded (≤4000 chars), frozen user-role notice `{ id, role: 'user', content: [{type:'text',text}], source: { kind: 'tessera-probe', form: 'notice', summary } }`; deduplicated per agent id within one plugin instance/process (cross-process duplicates not prevented; each new process injects once on its creation); missing injector/id and injector throws are recorded and never fail creation. Outcome (`injected`, `injectAttempted`, `injectFailure`, `injectDuplicate`, `injectNoteChars`, `injectNoteSource`) is recorded on `agent/created` and surfaced by the report. Live startup + resume recipe is in findings P-02; `clear`/`compact` live proof is not obtainable from the headless profile.

### 5.4 Sandbox

DSH exposes `ctx.sandbox.confine`, `ctx.sandboxPolicy`, `ctx.subprocess`, and the confined Node PTC runtime. It is same-world file-access confinement, file effects only; Windows ACL enforcement reports partial. `ctx.sandbox.confine` must fail closed (`SANDBOX_UNAVAILABLE`) and silent unconfined passthrough is forbidden; `ctx.sandboxPolicy.resolve()` owns the per-session policy.

**Follow-up decision (P-04):** the probe registers **no execution tool**. `execToolEnabled` defaults `false`, and `true` is refused at plugin activation before any tool or listener registers (`plugin/apply.executionTool: "disabled"`, `executionDecision: "disabled-by-default"`). A future Tessera `ctx_execute` must resolve the session policy, run only `ctx.sandbox.confine`-wrapped argv through `ctx.subprocess` (or reuse the confined PTC runtime), handle partial enforcement and denial classification, and never bypass the sandbox; those points remain unproved (see findings P-04).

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

**Owner-blocked (no agent-side substitute):**

1. **Hosted cloud environment (`OPS-01`)** — provider not selected; no credentials used; no deploy performed. G0's "minimal test service in the chosen hosted environment" cannot be claimed. This needs an owner decision about the provider and a test account/credential, or explicit acceptance that the loopback service satisfies Phase 0's transport goal and hosted deployment moves to the cloud phase.

**Implemented by the follow-up lane (fake-context/unit/typecheck/build verified); live walks W-P01…W-P07 owed to the coordinator:**

2. **DSH 0.3.0-rc.4 re-verification + engines line (P-01)** — `engines.dsh` kept at `^0.3.0-rc.3` (current 0.3.0 line only; accepted by rc.4; rejects 0.1/0.2/0.4); coordinator rc.4 baseline recheck passed; full W-P01 rerun + `WALK-P01.md` owed.
3. **`agent.inject` + `agent/created` sources (P-02)** — config-gated, bounded, exception-safe note injection implemented (default off); dedupe is per agent id within one plugin instance/process (cross-process duplicates not prevented; each new process injects once on its creation); source union handled; `startup`/`resume` live recipe plus model-visible assertion via mock `userMessageTexts` provided; `clear`/`compact` have no emitting path in installed rc.4 sources (fake-context covered only); W-P02 owed.
4. **Execution/sandbox runner (P-04)** — decision recorded: disabled by default, no execution tool registered, privileged opt-in refused; confined-runner path explicitly unproved; W-P04 positive/negative check owed (negative accepts nonzero exit **or** an activation warning naming the refusal, with no `plugin/apply` and no exec tool; actual exit code recorded).
5. **DSH data-directory helper (P-05)** — default observation state path now resolves under `<DSH_HOME>/state/tessera-dsh-probe` (mirrors `@deepseek-ai/dsh-home-paths`; local mirror trims `DSH_HOME`, documented difference), with `observationDir`/`TESSERA_PROBE_DIR` overrides kept; W-P05 owed (uses the common isolated home; no new home).
6. **Tool schema token cost (P-06)** — local projection measurement at apply/report + exact mock-request wire schema bytes in `scripts/mock-llm-server.mjs`; the two are not expected to be equal (wire wrapper is larger) — use the probe-less baseline payload delta; W-P06 owed.
7. **Replacement behavior (P-03)** — real `post-execute` content replacement implemented behind `replaceLargeResults` (default off): complete text ingest → read-back verify → strictly bounded pointer (`previewChars + 1024`, fields bounded); fail-open including typed read-back recovery fields; never `value`; PTC value safe while durable dispatch-log/`inspect()` content changes; spill cooperation reasoned + fake-context simulated; `replaceToolNames: []` means none; W-P03 live walk (incl. PTC variant) owed.
8. **Remote-mode edge cases (P-07)** — PTC nested calls use the same remote bridge (`nested` recorded); `remoteTimeoutMs` (default 5000 ms, worst-case operation ~2×) wired into the client so a hanging remote cannot hold the host result for 30–60 s; auth/network failures map to typed `TesseraError` fields recorded in observations, host hooks intact, replacement fail-open; wrong-token/unreachable/PTC-remote recipes provided (fresh mock per sub-run); W-P07 owed.

None of these invalidates the core contracts. P-01…P-07 close the Phase 0 evidence gaps in code and tests; they are not live-verified until the coordinator's walks, and hosted deployment remains owner-only.

---

## 7. Decisions requested from the owner

- **Cloud environment for the smoke:** which hosted provider/account should the Phase 0 test service use (or accept loopback-only for G0 and defer hosting to G3)?
- **Continue Phase 0 follow-ups first** (inject, execution/sandbox, real replacement, schema cost) or treat 0A+0B+loopback 0C as sufficient to start Phase 1 generic core engine? The plan says no Phase 1 work assumes something G0 contradicts; none of the open items contradicts the current core.

---

## 8. Recommended next step

Proceed with Phase 1 core engine (SQLite/FTS5 implementation behind ports) **in parallel** with closing the remaining DSH feasibility items and the DSH→remote-service smoke. Do not deploy or claim a hosted cloud setup until the provider decision is made.
