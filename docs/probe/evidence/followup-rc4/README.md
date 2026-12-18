# Follow-up live walks — DSH 0.3.0-rc.4 (run 2026-12-18-tessera-g0)

Coordinator-only live evidence collected from merged `main` at `ddc2875` (after merge of `lane/probe-followup`), on **DSH 0.3.0-rc.4**; raw evidence committed at `9196778`. All runs used an isolated `DSH_HOME` at `%TEMP%\tessera-dsh-probe-rc4\dsh-home` and profiles created from the shipped `headless` template. The active desktop profile/installation was not modified. The mock LLM server and the local Tessera service were started/stopped by the coordinator for these runs; no external network or real credentials were used.

Full merged gate reproduced on `ddc2875`: `pnpm build`/`typecheck`/`test` exit 0 — **77 tests** (core 10 + service 9 + client 6 + dsh 52), DSH build **107,855 bytes**, boundary check OK.

**Nothing here uses a real LLM provider.** All model calls went to `packages/dsh/scripts/mock-llm-server.mjs`. The service uses the test-only bearer token `tessera-probe-test-token`.

## Walk index

| Walk | Row | Result | Key observed values | Raw evidence |
|---|---|---|---|---|
| W-P01 | P-01 | PASS | native: 60,000 → 49,932 model-facing; PTC: outer `run_code` 49,912; remote: `coreMode=remote`, artifact stored/searchable | `w-p01/` |
| W-P02 | P-02 | PASS | `agent/created` startup + resume each `injected:true`; note visible in mock requests 1 and 3; absent in baseline | `w-p02/` |
| W-P03 | P-03 | PASS | pointer 995 chars, model sees 995, original 60,000 recovered from service; PTC variant `isPtc:true` pointer 974; fail-open keeps 6,002-char original | `w-p03/` |
| W-P04 | P-04 | PASS | `executionTool:disabled`; `execToolEnabled:true` refused with warning, no `plugin/apply`, no probe/exec tool offered | `w-p04/` |
| W-P05 | P-05 | PASS | default observation file under `<DSH_HOME>/state/tessera-dsh-probe`, `observationDirSource:dsh-state` | `w-p05/` |
| W-P06 | P-06 | PASS | probe adds +2 tools, +1,486 wire schema bytes, +371 estimated tokens vs probe-less baseline | `w-p06/` |
| W-P07 | P-07 | PASS | PTC+remote `nested:true`, `coreMode:remote`; wrong token → `FORBIDDEN`; unreachable → immediate `fetch failed` (~4 ms tool call) → `UNAVAILABLE` retryable; 5,000 ms timeout not exercised live; hooks/report intact | `w-p07/` |

Walk summaries are in the Agentic OS workspace docs, **outside this repository** (plain paths, not links): `docs/2026-12-18/WALKS.md` (index) and `WALK-P01.md`…`WALK-P07.md`. This directory holds the raw evidence: 33 files under `w-p01/`…`w-p07/` plus this README.

## Per-walk evidence files

### w-p01 — rc.4 baseline (native, PTC, remote)
- `native-mock.jsonl`, `native-observations.jsonl` — mock request 2 `lastToolChars=49932`; 18 observations; `plugin/apply` local/execution disabled/schema costs/remoteTimeoutMs 5000.
- `ptc-mock.jsonl`, `ptc-observations.jsonl` — 33 observations; outer `run_code` result 49,912 with spill; mock request 2 `lastToolChars=49912`, `toolCount=1` (run_code only).
- `remote-mock.jsonl`, `remote-observations.jsonl` — `coreMode: remote`, no `tools/replace`, 49,932 spill bound; artifact `art_0b4099da1339dc3cf51be54896553590`; service search found it (1 hit).

### w-p02 — `agent.inject` resume notes
- `inject-mock.jsonl` — requests 1–4 have `noteSeen=true` (request 1 startup, request 3 resume; 2 and 4 are the report follow-ups); baseline W-P01 request 1 is false.
- `observations.jsonl` — `agent/created` startup and resume both `injected:true`, `injectAttempted:true`, `injectFailure:""`, `injectNoteChars:113`, `injectNoteSource:"tessera-probe"`.
- `run1.jsonl` / `run2.jsonl` — headless JSON streams for fresh and `--session-id` resume.

### w-p03 — real content replacement
- `replace-mock.jsonl`, `replace-observations.jsonl` — `tools/replace` replaced/ingested/remote/recovered 60,000 → pointer 995; model request 2 sees 995; no spill.
- `service-verification.json`, `service-search-verification.json` — `get` returns 60,000-char block for `art_277cfc8faae86840f4c8f86951b71000`; `search` returns that artifact as the top hit (the saved verification has 3 hits, after later runs added artifacts to the same service instance).
- `ptc-mock.jsonl`, `ptc-observations.jsonl`, `ptc-durable-session-events.txt` — nested `tessera_probe` `isPtc:true` replaced 60,000 → pointer 974 (report pointer 979); durable `tool/ptc-dispatch` copy and inspect output are pointers; outer `run_code` `tools/replace` `replaced:false`, `reason:"tool-not-allowed"` (not replaced by the probe); session extract lines show the `[Tessera artifact]` marker. Local in-memory PTC artifact is gone after process exit.
- `failopen-mock.jsonl`, `failopen-observations.jsonl` — unreachable remote: `tools/replace` `replaced:false`, `reason:"ingest-failed"`, `errorCode:"UNAVAILABLE"`, `retryable:true`; `pwsh` result kept at 6,002 chars.

### w-p04 — execution/sandbox decision
- `positive-observations.jsonl` — `executionTool:"disabled"`, `executionDecision:"disabled-by-default"`, reason recorded.
- `negative-normal.txt`, `negative-mock.jsonl`, `negative-help.txt` — normal mock-backed negative run: `execToolEnabled:true` activation warning (`dsh: warning: 1 entry did not activate` + refusal), exit 0, no `observations.jsonl` (no `plugin/apply`), tool list = 23 baseline tools with no probe/exec tool; the `--help` negative run (`negative-help.txt`) exited 0 and printed only help (warning not captured; stdout-only help output).

### w-p05 — data-directory helper
- `observations.jsonl` — from `<DSH_HOME>/state/tessera-dsh-probe/observations.jsonl`, `observationDirSource:"dsh-state"`; `TESSERA_PROBE_DIR` unset for this run.

### w-p06 — tool schema cost
- `probe-mock.jsonl` — request 1: 25 tools, 23,660 schema bytes, 5,915 estimated tokens; `probeToolSchemas`: `tessera_probe` 825 B/207 est, `tessera_probe_report` 661 B/166 est.
- `baseline-mock.jsonl` — probe-less `baseline` profile: 23 tools, 22,174 bytes, 5,544 est. Payload delta: +2 tools, +1,486 bytes, +371 estimated tokens.

### w-p07 — remote-mode edges
- `ptc-remote-mock.jsonl`, `ptc-remote-observations.jsonl`, `ptc-remote-service-verification.json` — `nested:true`, `coreMode:remote`; artifact `art_bd9753a935feb4d736ee74f37adae855` with `origin.sessionId` matching the DSH agent and source `tool/tessera_probe`.
- `wrong-auth-mock.jsonl`, `wrong-auth-observations.jsonl` — wrong token: `tessera_probe` error `TesseraError/FORBIDDEN`, retryable false; report still runs; credential absent from observations, DSH output, and mock log.
- `unreachable-mock.jsonl`, `unreachable-observations.jsonl` — unreachable service: immediate connection failure (`fetch failed`; `tool/execute` enter `2026-12-18T21:05:37.829Z` → exit `21:05:37.833Z`, ~4 ms) → `TesseraError/UNAVAILABLE`, retryable true; report still runs; credential absent. The whole `dsh` invocation took ~5,034 ms; the 5,000 ms timeout was not exercised live.

## Not proved / limits

- No real LLM provider was called (mock only); no real hosted Tessera deployment (hosted 0C smoke is owner-only `OPS-01`).
- `clear` and `compact` `agent/created` sources are not emitted by any installed DSH 0.3.0-rc.4 path found; they are fake-context-tested only.
- Cross-process resume-note deduplication is not implemented; each new `dsh` process injects once on its agent creation (documented limit).
- The PTC program's canonical `value` preservation is source-confirmed; the live PTC walk proves the pointer in the durable dispatch log/inspect output and that the outer `run_code` was not replaced by the probe, not an independent read of the program's `value`.
- No confined `ctx_execute` runner exists (P-04 decision: disabled by default, `true` refused).
- Exact tokenizer counts were not used; schema token figures are `ceil(bytes/4)` estimates.
- The 5,000 ms `remoteTimeoutMs` timeout path was not exercised live: W-P07's unreachable run failed immediately (`fetch failed`, ~4 ms tool call). A black-holed (accept-but-never-respond) endpoint was not live-run; hanging-ingest/read-back timeout paths are unit-tested.
- Approval/deny pre-execute outcomes and non-local execution hosts were not probed live.
- The Phase 0 in-memory store loses artifacts on process exit (local mode); remote mode was used for the post-exit recovery proof.
- The active desktop profile/installation was untouched; all runs used the isolated temp home.
