# Tessera Phase 0 report — Gate G0

**Date:** 18 December 2026  
**Status:** **Gate G0 not yet fully signed off — solely because of the owner-only hosted cloud deployment smoke (`OPS-01`).** Core contracts, the DSH probe, the DSH-to-remote-service hello path, the remote-transport smoke, and the follow-up probe rows P-01…P-07 are complete and live-verified: the coordinator ran W-P01…W-P07 from merged `main` `ddc2875` on DSH **0.3.0-rc.4** (isolated `%TEMP%` `DSH_HOME`, mock LLM only, loopback service); **all seven walks PASS** (raw evidence: [`docs/probe/evidence/followup-rc4/`](./probe/evidence/followup-rc4/README.md); walk summaries: `docs/2026-12-18/WALKS.md` and `WALK-P01.md`…`WALK-P07.md` in the Agentic OS docs). The full merged gate on `ddc2875` reproduced **77 tests** (core 10 + service 9 + client 6 + dsh 52), DSH build **107,855 bytes**, boundary check OK. Hosted deployment is **not done**: the provider is not chosen and no hosted account or credential has been used. The probe stays on the current 0.3.0 line (`engines.dsh: ^0.3.0-rc.3`). Residual limits (mock LLM only, `clear`/`compact` no emitting path in installed rc.4, no cross-process resume-note dedupe, no confined `ctx_execute` runner, PTC program `value` source-confirmed only) are recorded in §6.

The approved scope is **Tessera build plan v3**: a harness-neutral, cloud-shaped core; DSH as first adapter; a local trimmed edition first; a shared cloud service as the product target.

---

## 1. Gate status

| Gate item | Status | Evidence |
|---|---|---|
| 0A neutral model, async operations, ports, explicit scopes, fake/in-memory store | **Done** | `packages/core`; 10 tests |
| Core dependency boundary (no DSH, SQLite, cloud SDK) | **Done** | `node scripts/check-boundary.mjs` passes |
| Core has no runtime dependencies | **Done** | `packages/core/package.json` |
| 0B DSH probe shell loads in an isolated profile and bundles core | **Done — live on rc.3 and rc.4 (W-P01 PASS)** | `docs/probe/dsh-probe-findings.md`; `plugin/apply`, `coreApiVersion: 1`; `dsh plugin add` accepted `engines.dsh: ^0.3.0-rc.3`; [`followup-rc4/w-p01/`](./probe/evidence/followup-rc4/w-p01/) |
| DSH hook order, raw vs spill-bounded content, native tool, PTC log path | **Done — live on rc.3; rc.4 W-P01 PASS**: native 60,000 → 49,932; PTC outer 49,912; remote artifact stored/searchable | same findings; `w-p01/` evidence; rc.3 evidence JSONL |
| `agent/created` startup source | **Done — live on rc.3; W-P02 PASS for `startup` + `resume`** | same findings + follow-up section; [`w-p02/`](./probe/evidence/followup-rc4/w-p02/) |
| `agent.inject` resume note, duplicate avoidance, failure isolation (P-02) | **Done — live-verified (PASS, W-P02)**: startup + resume `injected:true`; note visible in mock requests 1 and 3; baseline absent. Cross-process dedupe not implemented | `packages/dsh/tests/followup.test.ts`; findings P-02; [`w-p02/`](./probe/evidence/followup-rc4/w-p02/) |
| `post-execute` content replacement + spill interaction (P-03) | **Done — live-verified (PASS, W-P03)**: remote pointer 995 with 60,000-char original recovered; PTC variant `isPtc:true` pointer 974; fail-open keeps 6,002-char original; PTC program `value` source-confirmed only | `packages/dsh/tests/followup.test.ts`; findings P-03; [`w-p03/`](./probe/evidence/followup-rc4/w-p03/) |
| Execution/sandbox runner (P-04) | **Done — decision live-verified (PASS, W-P04): disabled-by-default; no execution tool; privileged opt-in refused in the normal negative run with activation warning (exit 0); `--help` negative printed only help** — no confined runner implemented | findings P-04; `plugin/apply.executionTool: disabled`; [`w-p04/`](./probe/evidence/followup-rc4/w-p04/) |
| DSH state directory helper (P-05) | **Done — live-verified (PASS, W-P05)**: `<DSH_HOME>/state/tessera-dsh-probe/observations.jsonl`, `observationDirSource:dsh-state` | findings P-05; `tests/followup.test.ts`; [`w-p05/`](./probe/evidence/followup-rc4/w-p05/) |
| Tool schema token cost (P-06) | **Done — live-verified (PASS, W-P06)**: probe 25 tools / 23,660 B / 5,915 est; baseline 23 / 22,174 B / 5,544 est; delta +2 / +1,486 B / +371 est | findings P-06; `tests/schema-cost.test.ts`; [`w-p06/`](./probe/evidence/followup-rc4/w-p06/) |
| Remote-mode edges: PTC+remote, typed auth/network failure, fail-open (P-07) | **Done — live-verified (PASS, W-P07)**: PTC+remote nested artifact; wrong token `FORBIDDEN`; unreachable immediate `fetch failed` → `UNAVAILABLE`/retryable (~4 ms tool call; timeout path not exercised live); report/host intact; credential absent | findings P-07; `tests/followup.test.ts`; [`w-p07/`](./probe/evidence/followup-rc4/w-p07/) |
| Approval/deny pre-execute outcomes, compaction lifecycle, non-startup sources live | **Not yet probed live** (`startup`/`resume` now live in W-P02) | `clear`/`compact` have no emitting path found in installed rc.4 sources; approval/deny remains open for adapter implementation; the probe never denies |
| 0C remote client/service smoke | **Done — loopback** | 9 service + 6 client tests; CLI smoke on 127.0.0.1; `client` implements the full `Tessera` interface |
| DSH adapter actually calls the remote service in a test profile | **Done — live on rc.3 and rc.4** (W-P01 remote, W-P03 remote, W-P07 PTC+remote) | `remote-run-*` evidence + [`followup-rc4/`](./probe/evidence/followup-rc4/README.md): DSH probe → `createRemoteTessera` → HTTP service → remote artifacts match |
| Hosted cloud deployment smoke (`OPS-01`) | **Not done — blocked on provider selection / credentials (owner-only); the only open G0 item** | no provider chosen, nothing deployed, no external cloud account used; exact action in §6 |

**Conclusion:** Phase 0 has retired the highest-risk assumptions about DSH replacement, PTC and the local↔remote operation contract; the follow-up rows P-01…P-07 are live-verified on rc.4 and closed. The full G0 gate cannot be declared closed until the owner-only hosted environment decision (`OPS-01`) is made — that is the only open G0 item. No Phase 1 production persistence work should assume a cloud topology before that decision.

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
> in **§4.1**, and the coordinator's full merged gate on `ddc2875` (77 tests,
> 107,855 bytes, boundary OK) is in **§4.2**; those supersede these counts for
> the current tree.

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

The follow-up rows were built and fake-context verified by the lane; the
coordinator then merged, ran the full gate on merged `main` (§4.2), and
live-walked W-P01…W-P07 (all PASS). See
`docs/probe/dsh-probe-findings.md` §"Probe-followup lane" and
[`docs/probe/evidence/followup-rc4/`](./probe/evidence/followup-rc4/README.md).

### 4.2 Full merged gate on `main` + coordinator live walks — 2026-12-18

Merged `main` at `ddc2875` (`--no-ff` merge of `lane/probe-followup`); raw walk
evidence committed at `9196778`. Coordinator-reproduced full root gate on
`ddc2875`:

| Command | Exit | Result |
|---|---:|---|
| `pnpm build` | 0 | core → service → client → dsh; DSH output **107,855 bytes** self-contained |
| `pnpm typecheck` | 0 | clean |
| `pnpm test` | 0 | **77 tests** — core 10 + service 9 + client 6 + dsh 52 (5 files: plugin 17, followup 21, schema-cost 4, review-fixes 8, package 2); build-first |
| boundary check (inside `pnpm test`) | 0 | OK |

Live walks from merged `main` `ddc2875` on **DSH 0.3.0-rc.4** in an isolated
`%TEMP%\tessera-dsh-probe-rc4\dsh-home`, headless profile from the shipped
template, mock LLM only, loopback Tessera service on `127.0.0.1:8797` with a
test-only token; the active desktop profile/installation was not modified:
**W-P01…W-P07 all PASS**. Summaries: `docs/2026-12-18/WALKS.md` and
`WALK-P01.md`…`WALK-P07.md` (Agentic OS docs, outside this repository); raw
evidence: [`docs/probe/evidence/followup-rc4/`](./probe/evidence/followup-rc4/README.md)
(33 raw files + README).

| Walk | Row | Result | Key observed values |
|---|---|---|---|
| W-P01 | P-01 | PASS | native 60,000→49,932; PTC outer 49,912; remote artifact `art_0b4099da…` searchable; `executionTool:disabled`; engines range accepted by `dsh plugin add` |
| W-P02 | P-02 | PASS | `agent/created` startup + resume `injected:true`; note visible in mock requests 1 and 3; baseline absent |
| W-P03 | P-03 | PASS | remote pointer 995, original 60,000 via service `get`; PTC `isPtc:true` pointer 974; fail-open keeps 6,002-char original |
| W-P04 | P-04 | PASS | `executionTool:disabled`; `execToolEnabled:true` refused with warning (exit 0) in the normal negative run (`--help` negative printed only help), no `plugin/apply`, 23-tool baseline list, no probe/exec tool |
| W-P05 | P-05 | PASS | `<DSH_HOME>/state/tessera-dsh-probe`, `observationDirSource:dsh-state` |
| W-P06 | P-06 | PASS | +2 tools / +1,486 wire bytes / +371 est tokens (25/23,660 vs 23/22,174) |
| W-P07 | P-07 | PASS | PTC+remote nested `art_bd9753a9…`; wrong token `FORBIDDEN`; unreachable immediate `fetch failed` → `UNAVAILABLE`/retryable (~4 ms tool call; 5,000 ms timeout not exercised live); report intact; credential absent |

Residual limits (not failures) are listed in §6 and in the evidence README.

---

## 5. DSH live findings — the important ones

Full detail and raw evidence: [`docs/probe/dsh-probe-findings.md`](./probe/dsh-probe-findings.md), [`docs/probe/evidence/`](./probe/evidence/).

Environment: DSH **0.3.0-rc.3** for the original runs below; the follow-up walks W-P01…W-P07 ran on **0.3.0-rc.4** (`%TEMP%\tessera-dsh-probe-rc4\dsh-home`). Both used an isolated `DSH_HOME` under `%TEMP%`, a profile created from the shipped `headless` template, and a local OpenAI-compatible mock LLM only (no external credentials). The regular desktop profile was not modified.

### 5.1 Replacement is real; its order relative to spill is now known

- DSH's built-in `dsh-spill-policy` is composed **outside** the Tessera probe's listeners, even those registered with `{ prepend: true }`.
- Native probe result of 60,000 chars:
  - `tools/post-execute` observers (prepended and default) saw the **raw 60,000 chars, no spill notice**.
  - final `tools/result` and the model's next request saw **49,932 chars** with the spill notice; DSH spill file held all 60,000 bytes.
- Order observed: `pre-execute enter → allow → tool execute → post-execute [prepended enter → default enter → default decision → prepended decision] → tools/result → model`.
- Consequence: a normal Tessera `post-execute` listener can capture the full pre-spill artifact. If it returns a small pointer as `content`, spill bounds that pointer afterwards (a small pointer passes through). The rc.3 probe was observe-only; **P-03 implements this replacement** (default listener, ingest → read-back verify → strictly bounded pointer, fail-open, never `value`), fake-context verified with spill-order simulation and **live-verified in W-P03**: the remote run returned the 995-char pointer in `tools/result` and mock request 2 (no spill) while the 60,000-char original stayed recoverable from the service; the PTC+nested variant saw pointer 974 in the durable dispatch log/inspect output and the outer `run_code` not replaced.

### 5.2 PTC (`run_code`) is safe if the adapter respects the split

- Text-only nested PTC calls: `tools/post-execute` sees raw 60,000; nested `tools/result` is 60,000 (spill skips this path), because the program already received the full canonical value.
- `tools/ptc-dispatch-log` sees raw 60,000; **after** Tessera's listener returns, DSH's spill bounds the durable log copy to 49,932 with a spill path.
- Outer `run_code` result: raw ~63k → final 49,912 with spill notice; model received 49,912.
- Consequence: never replace `value`; hook `tools/ptc-dispatch-log` for durable log capture; use `tools/result` / session log to observe post-spill final output. The program's structured value is not broken by content/log replacement.
- **Follow-up (P-03, live-verified W-P03):** the probe has a config-gated replacement mode (default off). Its default `tools/post-execute` listener ingests the complete text result through the selected core, verifies read-back, and returns a bounded `[Tessera artifact]` pointer as `content` (never `value`); any failure returns the original decision unchanged. Because spill bounds after `next()` and the pointer is small, the pointer survives unchanged. Fake-context tests cover success, fail-open, PTC value, non-text/error/small preservation, idempotence, and both spill orders; W-P03 live-confirmed the pointer, the PTC nested variant (durable dispatch/inspect pointer, outer `run_code` not replaced; the program's canonical `value` is source-confirmed only), and fail-open leaving the 6,002-char `pwsh` original in place.

### 5.3 `agent/created` and `Agent.inject`

- `agent/created` fires live at startup (`source: 'startup'`). Its contract is serial and awaited; a throwing listener fails creation, so a real resume listener must catch everything.
- `Agent.inject(UserMessage)` exists and queues context for the next pre-step without waking an idle agent (`dsh-agent/src/runtime-types.ts`, `dsh-agent-loop/src/agent.ts`). DSH 0.3.0-rc.4's `SessionStartSource` is `startup | resume | clear | compact`; installed creation paths emit `startup` (create) and `resume` (`--session-id`), and no emitting path for `clear`/`compact` was found in the installed packages.
- **Follow-up (P-02, live-verified W-P02):** config-gated (default off) `Agent.inject` on `agent/created`: a bounded (≤4000 chars), frozen user-role notice `{ id, role: 'user', content: [{type:'text',text}], source: { kind: 'tessera-probe', form: 'notice', summary } }`; deduplicated per agent id within one plugin instance/process (cross-process duplicates not prevented; each new process injects once on its creation); missing injector/id and injector throws are recorded and never fail creation. Outcome (`injected`, `injectAttempted`, `injectFailure`, `injectDuplicate`, `injectNoteChars`, `injectNoteSource`) is recorded on `agent/created` and surfaced by the report. W-P02 (session `session-61c481f4-e636-4cdf-9646-c0d79d6050d2`) observed `injected:true` for `source:"startup"` and `source:"resume"`, with the note marker present in mock requests 1 and 3 and absent from the baseline. `clear`/`compact` have no emitting path in installed rc.4 packages; cross-process resume-note dedupe is not implemented.

### 5.4 Sandbox

DSH exposes `ctx.sandbox.confine`, `ctx.sandboxPolicy`, `ctx.subprocess`, and the confined Node PTC runtime. It is same-world file-access confinement, file effects only; Windows ACL enforcement reports partial. `ctx.sandbox.confine` must fail closed (`SANDBOX_UNAVAILABLE`) and silent unconfined passthrough is forbidden; `ctx.sandboxPolicy.resolve()` owns the per-session policy.

**Follow-up decision (P-04, live-verified W-P04):** the probe registers **no execution tool**. `execToolEnabled` defaults `false`, and `true` is refused at plugin activation before any tool or listener registers (`plugin/apply.executionTool: "disabled"`, `executionDecision: "disabled-by-default"`); W-P04 observed the refusal in the normal mock-backed negative run as an activation warning (`dsh: warning: 1 entry did not activate` + refusal error in `negative-normal.txt`), exit 0, no `plugin/apply`, and the 23-tool baseline list with no probe/exec tool (the `--help` negative run printed only help, exit 0). A future Tessera `ctx_execute` must resolve the session policy, run only `ctx.sandbox.confine`-wrapped argv through `ctx.subprocess` (or reuse the confined PTC runtime), handle partial enforcement and denial classification, and never bypass the sandbox; those points remain unproved (see findings P-04).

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

The follow-up rc.4 walks re-verified remote mode from merged `main` `ddc2875`: W-P01 remote (no replacement, `coreMode:"remote"`, artifact `art_0b4099da1339dc3cf51be54896553590`, 60,000 → 49,932 unchanged, no `tools/replace`), W-P03 remote replacement (pointer 995, original 60,000 recovered via service `get`, artifact `art_277cfc8faae86840f4c8f86951b71000`), and W-P07 PTC+remote (nested artifact `art_bd9753a935feb4d736ee74f37adae855`), wrong token (`FORBIDDEN`), and unreachable service (immediate `fetch failed`, ~4 ms tool call → `UNAVAILABLE`/retryable; the 5,000 ms timeout was not exercised live). All used the same loopback Phase 0 service and test-only token. Evidence: [`docs/probe/evidence/followup-rc4/`](./probe/evidence/followup-rc4/README.md).

---

## 6. What is still open before G0 sign-off

**Open G0 item — owner-blocked (no agent-side substitute):**

1. **Hosted cloud deployment smoke (`OPS-01`)** — **not done**. Provider not selected; no credentials used; no deploy performed. G0's "minimal test service in the chosen hosted environment" cannot be claimed. **Exact owner action:** choose a hosted provider/account and supply a test credential (plus target host/region) so the loopback service can be deployed and smoke-tested, **or** explicitly accept that the loopback service satisfies Phase 0's transport goal and move hosted deployment to the cloud phase (G3). This is the only item preventing G0 sign-off.

**Closed by the follow-up lane + coordinator rc.4 walks (P-01…P-07, 2026-12-18; all PASS, merged `main` `ddc2875`):**

2. **DSH 0.3.0-rc.4 re-verification + engines line (P-01) — PASS (W-P01)** — `engines.dsh` kept at `^0.3.0-rc.3` (current 0.3.0 line only; accepted by rc.4; rejects 0.1/0.2/0.4); native 60,000 → 49,932, PTC outer 49,912, remote `coreMode:"remote"` with artifact `art_0b4099da…` searchable and no `tools/replace`.
3. **`agent.inject` + `agent/created` sources (P-02) — PASS (W-P02)** — startup + resume each `injected:true` (`injectNoteChars:113`), note marker visible in mock requests 1 and 3, baseline absent. `clear`/`compact` have no emitting path in installed rc.4 packages (fake-context only); cross-process resume-note dedupe is not implemented (each new process injects once per agent creation; per-process duplicate avoidance is unit-tested only).
4. **Replacement behavior (P-03) — PASS (W-P03)** — remote pointer 995 with the 60,000-char original recovered via service `get`; PTC variant `isPtc:true` pointer 974, durable dispatch/inspect pointer, outer `run_code` not replaced; fail-open keeps the 6,002-char `pwsh` original (`ingest-failed`/`UNAVAILABLE`). PTC program canonical `value` is source-confirmed only.
5. **Execution/sandbox decision (P-04) — PASS (W-P04)** — disabled by default, no execution tool, privileged `execToolEnabled:true` refused in the normal negative run with an activation warning (exit 0; the `--help` negative run printed only help), no `plugin/apply`, 23-tool baseline list. No confined `ctx_execute` runner is implemented; confined path, partial Windows ACL enforcement and approval/deny remain unproved.
6. **DSH data-directory helper (P-05) — PASS (W-P05)** — default observation file `<DSH_HOME>/state/tessera-dsh-probe/observations.jsonl`, `observationDirSource:"dsh-state"`; `observationDir`/`TESSERA_PROBE_DIR` overrides kept. No default `~/.dsh` fallback run (isolated home used deliberately).
7. **Tool schema token cost (P-06) — PASS (W-P06)** — probe 25 tools / 23,660 wire bytes / 5,915 est; baseline 23 / 22,174 / 5,544; delta +2 / +1,486 B / +371 est; exact tokenizer counts not used (`ceil(bytes/4)`).
8. **Remote-mode edge cases (P-07) — PASS (W-P07)** — PTC+remote nested artifact `art_bd9753a9…`; wrong token `FORBIDDEN`/non-retryable; unreachable → immediate `fetch failed` (~4 ms tool call) with `UNAVAILABLE`/retryable; report/host intact; credential absent. The 5,000 ms `remoteTimeoutMs` timeout path was not exercised live (the whole `dsh` invocation was ~5,034 ms); a black-holed endpoint, live timeout behavior, real TLS and production auth remain unverified (hanging-ingest/read-back timeouts are unit-tested).

**Residual limits (not walk failures, carried forward):** mock LLM only / no real provider call; `clear`/`compact` no emitting path in installed rc.4; no cross-process resume-note dedupe; no confined `ctx_execute` runner; PTC program `value` source-confirmed only; approval/deny outcomes not probed live; local in-memory store loses artifacts on process exit; exact tokenizer counts not used; real sandbox enforcement source-reviewed only; hosted deployment not done (`OPS-01`). None of these invalidates the core contracts. Evidence for the closed rows: [`docs/probe/evidence/followup-rc4/`](./probe/evidence/followup-rc4/README.md) and `docs/2026-12-18/WALKS.md`.

---

## 7. Decisions requested from the owner

- **Cloud environment for the smoke (`OPS-01`):** which hosted provider/account/credential should the Phase 0 test service use (or accept loopback-only for G0 and defer hosting to G3)? This is the only open G0 item.
- **Phase 1 start:** the Phase 0 follow-ups are now done and live-verified. Start Phase 1 generic core engine (`store-sqlite`) now while `OPS-01` is decided, or hold Phase 1 until `OPS-01` is resolved? The plan says no Phase 1 work assumes something G0 contradicts; none of the open items contradicts the current core.

---

## 8. Recommended next step

G0 has one open item: the owner-only hosted cloud deployment smoke (`OPS-01`). If the owner chooses a hosted provider/account/credential, deploy the Phase 0 service there and run the smoke; if the owner accepts loopback-only for G0 (deferring hosting to G3), G0 can be signed off without it. In parallel, Phase 1 core engine (SQLite/FTS5 implementation behind ports) can start: the DSH feasibility items P-01…P-07 are live-verified and closed. Do not deploy or claim a hosted cloud setup until the provider decision is made.
