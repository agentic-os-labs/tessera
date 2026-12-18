# DSH probe findings — Tessera Phase 0

Date: 2026-12-18
Harness: DeepSeek Harness `0.3.0-rc.3` for the original live runs recorded below
(`dsh --version` → `0.3.0-rc.3`). The running desktop harness is now
`0.3.0-rc.4`; the probe stays on the 0.3.0 line (`engines.dsh: ^0.3.0-rc.3`,
accepted by rc.4). The follow-up lane (P-01…P-07) is recorded in the final
section; those rows are **implemented and fake-context verified, with live
walks owed** to the coordinator.
Repository: `C:\Workspace\agenticos\tessera`
Probe package: `packages/dsh` (`@agenticos/tessera-dsh 0.0.1`)

## Verdict

**Live-confirmed** in an isolated DSH profile (`DSH_HOME` under `%TEMP%`), with no
real LLM credentials and no changes to the regular desktop profile:

1. The bundle builds with compiled Tessera Core **and** Tessera Client inlined,
   loads in DSH, and executes `apply` (`plugin/apply` observation records
   `coreApiVersion: 1`, `coreModelVersion: 1`, `coreMode`).
2. A real headless DSH agent (driven by a local OpenAI-compatible mock LLM)
   called `tessera_probe` and `tessera_probe_report`; the probe ran real
   Tessera Core `ingest` + `search` (artifact created, `searchable=true`,
   1 search hit) and returned a 60,000-character rendered result.
3. Hook order, pass-through behavior, and DSH spill interaction were captured
   from live calls in both the native tool root and the PTC (`run_code`) root.
4. The model received a spill-bounded 49,932-character result for
   `tessera_probe` (native run), and for PTC the durable
   `tool/ptc-dispatch` log copy was bounded to 49,932 characters while the
   outer `run_code` result was bounded to 49,912 characters.
5. **Remote mode (follow-up, G0 hello path):** with `TESSERA_PROBE_URL` and
   `TESSERA_PROBE_TOKEN` set, `tessera_probe` ran `ingest` + `search` through
   `createRemoteTessera` against a local `node packages/service/lib/cli.js`
   on `127.0.0.1:8797`. The DSH artifact and session were found by direct
   service API `search`/`get`: artifact id, `origin.sessionId` (DSH agent id),
   source call id, and content all matched; the token never appeared in
   observations or reports.

**Key finding:** DSH's spill policy is mounted *outside* this bundle's
listeners, including the listeners this bundle registers with
`{ prepend: true }`. `tools/post-execute` and `tools/ptc-dispatch-log`
observers therefore see the **pre-spill** content (60,000 chars, no spill
notice). The model-facing final result and the durable PTC log copy are
bounded afterwards. `tools/result` (and the durable session log) is the
reliable place to observe the spill-bounded content.

Source-confirmed but not live-tested (rc.3 baseline): real LLM provider
behavior, approval / deny pre-execute outcomes, `post-execute` block or
content replacement, non-`startup` `agent/created` sources, `agent.inject`,
remote network/auth failures live, and PTC combined with remote mode.

> **Follow-up lane update (2026-12-18):** P-01…P-07 below have since been
> implemented in `packages/dsh` and verified with fake-context/unit tests and
> the scoped typecheck/build. The coordinator re-checked the rc.4 baseline
> (native, PTC, remote exit 0; 60,000 raw at post-execute → 49,932
> model-facing). None of the new behaviors is claimed live-confirmed until the
> coordinator's W-P01…W-P07 walks; see the final section for status, commands
> and what remains unproved.

## Files built

| Path | Purpose |
|---|---|
| [`packages/dsh/package.json`](../../packages/dsh/package.json) | `@agenticos/tessera-dsh`, `private`, ESM, `dsh.bundle.patch`, `engines.dsh: ^0.3.0-rc.3`; core and client are `workspace:*` **devDependencies** only (bundled at build time) |
| [`packages/dsh/cordis.patch.yml`](../../packages/dsh/cordis.patch.yml) | Bundle row `tessera-dsh-probe`; defaults `captureArguments/observeOuter/observeResult`; commented optional `injectResumeNote`, `resumeNoteText`, `replaceLargeResults`, `replaceMinChars`, `replacePreviewChars`, `replaceToolNames`, `execToolEnabled`, `remoteTimeoutMs`, `remoteUrl`, `remoteToken` (matches the current file) |
| [`packages/dsh/tsconfig.json`](../../packages/dsh/tsconfig.json) | Typecheck config for src + tests |
| [`packages/dsh/scripts/build.mjs`](../../packages/dsh/scripts/build.mjs) | esbuild build + self-contained bundle checks |
| [`packages/dsh/src/index.ts`](../../packages/dsh/src/index.ts) | `apply`, config resolution (state dir, timeout, injection/replacement gate), execution decision, tool registration, five hook registrations, observations |
| [`packages/dsh/src/tools.ts`](../../packages/dsh/src/tools.ts) | `tessera_probe` and `tessera_probe_report` definitions, schemas, renderers, report summaries (spill, injections, replacements, schema costs, execution decision), typed error fields |
| [`packages/dsh/src/core-bridge.ts`](../../packages/dsh/src/core-bridge.ts) | Imports `createInMemoryTessera` + version symbols from `@agenticos/tessera-core` and `createRemoteTessera` from `@agenticos/tessera-client`; selects local or remote `Tessera`; `exercise` (ingest+search), `captureText` (ingest+read-back verify with typed recovery fields), `coreErrorFields`; remote timeout wired |
| [`packages/dsh/src/replace.ts`](../../packages/dsh/src/replace.ts) | P-03 post-execute content replacement: threshold/allowlist checks, strictly bounded `[Tessera artifact]` pointer, fail-open, per-call idempotence (non-empty callId only) |
| [`packages/dsh/src/resume-note.ts`](../../packages/dsh/src/resume-note.ts) | P-02 bounded frozen user-role notice message construction for `Agent.inject` |
| [`packages/dsh/src/schema-cost.ts`](../../packages/dsh/src/schema-cost.ts) | P-06 projected schema cost measurement (`chars`/UTF-8 `bytes`/`ceil(bytes/4)`) |
| [`packages/dsh/src/content.ts`](../../packages/dsh/src/content.ts) | Content block shape stats, spill-notice detection, safe previews/truncation, `errorText` |
| [`packages/dsh/src/observe.ts`](../../packages/dsh/src/observe.ts) | In-memory ring + best-effort JSONL append |
| [`packages/dsh/src/types.ts`](../../packages/dsh/src/types.ts) | Local structural types for the DSH 0.3.0 line (verified against current 0.3.0-rc.4; original live evidence on rc.3; no `@deepseek-ai/*` build dependency) |
| [`packages/dsh/tests/plugin.test.ts`](../../packages/dsh/tests/plugin.test.ts) | 17 fake-context unit tests (13 local/hook + 4 remote-mode/config) for the rc.3 baseline |
| [`packages/dsh/tests/followup.test.ts`](../../packages/dsh/tests/followup.test.ts) | 21 fake-context tests for P-02…P-07 (injection, replacement, execution decision, state dir, schema cost, remote edges) |
| [`packages/dsh/tests/schema-cost.test.ts`](../../packages/dsh/tests/schema-cost.test.ts) | 4 unit tests for schema estimation, UTF-8 bytes, and totals |
| [`packages/dsh/tests/review-fixes.test.ts`](../../packages/dsh/tests/review-fixes.test.ts) | 8 review-fix regression tests (allowlist semantics, pointer bound, multi-block counts, empty-callId dedupe, read-back recovery, remote timeout) |
| [`packages/dsh/tests/package.test.ts`](../../packages/dsh/tests/package.test.ts) | 2 manifest guards (`engines.dsh === '^0.3.0-rc.3'`, private ESM, no runtime deps) |
| [`packages/dsh/scripts/mock-llm-server.mjs`](../../packages/dsh/scripts/mock-llm-server.mjs) | Local OpenAI-compatible mock LLM used for the live runs (no external requests); logs tools, bounded `userMessageTexts`, and actual request tool-schema bytes |
| [`packages/dsh/README.md`](../../packages/dsh/README.md) | Usage, config, persistence, limits |
| [`docs/probe/evidence/`](./evidence/) | Captured observations, mock request logs, durable session-event extract, patches/plan, live report output, `lane-followup-gates.txt`, follow-up configs |

**Tests:** **52 tests across 5 files** — `plugin` 17 (rc.3 baseline) + `followup` 21 + `schema-cost` 4 + `review-fixes` 8 + `package` 2.

Build output: `packages/dsh/lib/index.js` — **107,855 bytes** on the current
lane (the rc.3 baseline built 81,686 bytes after remote-mode support; the
current build includes the P-02/P-03/P-06 modules and the expanded report
schema; `lib/` is git-ignored and generated).
The build log reports these bundled modules:

```text
packages\core\lib\version.js, ids.js, errors.js, model.js, operations.js,
ports.js, hash.js, core.js, memory.js, index.js
packages\client\lib\client.js, index.js
```

The build script verifies that `packages/core/lib/*.js` and
`packages/client/lib/*.js` were included, that `lib/index.js` has no runtime
import of `@agenticos/tessera-core`, `@agenticos/tessera-client`, or
`@agenticos/tessera-service`, and that the output exports `name`, `inject`,
and `apply`.

## Environment and isolation

- Isolated home: `%TEMP%\tessera-dsh-probe\dsh-home` (`DSH_HOME` overridden
  for every command). Test profile: `probe`, created from the shipped
  `headless` template.
- Probe data: `%TEMP%\tessera-dsh-probe\run2-native\observations.jsonl`
  (native run), `run3-ptc\observations.jsonl` (PTC run), and
  `run4-remote\observations.jsonl` (remote-mode run), configured with
  `TESSERA_PROBE_DIR`.
- The regular profile (`$env:DSH_PROFILE_DIR` → `~\.dsh\profiles\desktop`) was
  only read for reference; it was never written. `DSH_PROFILE_DIR` was not
  used to drive the probe; `DSH_HOME` redirected `dsh` to the temp home.
- No real API keys were present in the environment and none were used.
  `TESSERA_PROBE_LLM_KEY=probe-dummy-key` is a dummy value for the local mock
  server only. `TESSERA_PROBE_TOKEN=tessera-probe-test-token` is a local
  test-only bearer token for the local Tessera service; it is not a real
  credential.
- Node `v24.19.0` for the repo tooling; DSH's bundled runtime reported Node
  `v24.22.3` in observations.

## Commands run and results

### Build, typecheck, unit tests

```powershell
cd C:\Workspace\agenticos\tessera
pnpm install --filter @agenticos/tessera-dsh
pnpm --filter @agenticos/tessera-dsh typecheck
pnpm --filter @agenticos/tessera-dsh test
pnpm --filter @agenticos/tessera-dsh build
```

| Command | Result |
|---|---|
| `pnpm install --filter @agenticos/tessera-dsh` | Installed `@types/node`, `esbuild`, `typescript`, `vitest`; linked `@agenticos/tessera-core` and `@agenticos/tessera-client`; lockfile updated automatically |
| `pnpm --filter @agenticos/tessera-dsh typecheck` | exit 0 |
| `pnpm --filter @agenticos/tessera-dsh test` | `Test Files 1 passed (1)`, `Tests 17 passed (17)` (after remote-mode tests) |
| `pnpm --filter @agenticos/tessera-dsh build` | exit 0: `Built packages\dsh\lib\index.js (81686 bytes)`; bundled core + client; exports `PROBE_VERSION, apply, buildProbeTool, buildReportTool, inject, name, resolveProbeConfig` |

esbuild environment note: with `esbuild ^0.25.0` pnpm resolved `0.25.12`, and
every write failed with `Failed to write to output file: ... Access is denied`
(even under `%TEMP%`; `Settings`/node child writes worked). The `0.28.2`
binary already present in the store works; the package now declares
`"esbuild": "^0.28.0"` and resolves `0.28.2`. No install/build scripts were
approved or run outside the declared `esbuild` allow entry.

### Install into the isolated profile and compose

```powershell
$root = Join-Path $env:TEMP 'tessera-dsh-probe'
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_DIR = Join-Path $root 'probe-data'
dsh --profile probe --from-default-profile headless --dump-config > $null
dsh plugin --profile probe add (Resolve-Path .\packages\dsh).Path
dsh --profile probe --dump-config > (Join-Path $root 'composed-config.yml')
```

Observed:

- `dsh plugin ... add` output: `+ @agenticos/tessera-dsh 0.0.1 <- ..\...\packages\dsh`;
  the temp profile's `package.json` gained
  `"@agenticos/tessera-dsh": "link:C:/Workspace/agenticos/tessera/packages/dsh"`
  and added `@agenticos/tessera-dsh` to `dsh.profile.bundles` automatically.
- `dsh --profile probe --dump-config` exited 0 with empty stderr and included:

```yaml
# == @agenticos/tessera-dsh
- id: tessera-dsh-probe
  name: '@agenticos/tessera-dsh'
  config:
    captureArguments: true
    observeOuter: true
    observeResult: true
```

The install is a local directory link (no packed tarball was tested).

### Load proof without an LLM call (`--help`)

`dsh --profile probe --help` boots the headless app and loads plugins without
making a model request. With `TESSERA_PROBE_DIR` pointing at a fresh
directory, `observations.jsonl` was created containing:

```json
{"seq":1,"at":"2026-12-18T15:15:23.528Z","pid":181900,"kind":"plugin/apply","plugin":"@agenticos/tessera-dsh","pluginVersion":"0.0.1","node":"v24.22.3","observationDir":"C:\\Users\\TOMSEB~1\\AppData\\Local\\Temp\\tessera-dsh-probe\\probe-data","observationFile":"C:\\Users\\TOMSEB~1\\AppData\\Local\\Temp\\tessera-dsh-probe\\probe-data\\observations.jsonl","captureArguments":true,"observeOuter":true,"observeResult":true,"maxPreviewChars":160,"maxRecords":5000,"injectOnCreate":false,"coreApiVersion":1,"coreModelVersion":1}
```

This is live proof that the installed bundle loaded and that the bundled core
version symbols are present at runtime.

### Default-provider attempt (expected credential failure)

Running the headless agent without a key (`dsh --profile probe --json "..."`)
exited 1 with:

```text
MISSING_CREDENTIAL: llm-deepseek: no API key for provider route "deepseek-official"; ...
```

Before the error, the session started and the probe recorded:

```json
{"seq":2,"kind":"agent/created","agentId":"session-daa5c9c6-9968-4a6f-a83b-3ceaafb7694c","source":"startup","sessionId":"session-daa5c9c6-9968-4a6f-a83b-3ceaafb7694c","injectOnCreate":false}
```

So `agent/created` fires live during headless startup. No real provider call
was made.

## Live run 2 — native tools with local mock LLM

Terminal 1 (local mock, no external requests):

```powershell
cd C:\Workspace\agenticos\tessera\packages\dsh
$root = Join-Path $env:TEMP 'tessera-dsh-probe'
$env:MOCK_LLM_PORT = '17991'
$env:MOCK_LLM_LOG = Join-Path $root 'mock-llm-requests.jsonl'
$env:MOCK_LLM_MESSAGE = 'tessera live probe two with spill evidence'
node scripts\mock-llm-server.mjs
```

Terminal 2:

```powershell
$root = Join-Path $env:TEMP 'tessera-dsh-probe'
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_DIR = Join-Path $root 'run2-native'
$env:TESSERA_PROBE_LLM_KEY = 'probe-dummy-key'
$patch = (Resolve-Path .\docs\probe\evidence\configs\mock-profile.patch.yml).Path
dsh --profile probe --patch $patch --json "Run the Tessera probe: call tessera_probe with message live-probe-2 and padChars 60000, then call tessera_probe_report, and report the result."
```

Result: exit 0; `--json` events showed `tool_call` for `tessera_probe`
(`padChars: 60000`), then `tessera_probe_report`, then the final text:

```text
Probe complete. I called tessera_probe and tessera_probe_report.
```

The mock provider log confirms the tools were offered to the model (25 tools,
including `tessera_probe` and `tessera_probe_report`) and that the **second
model request received 49,932 characters** for the tool result:

- [`evidence/native-run-mock-llm-requests.jsonl`](./evidence/native-run-mock-llm-requests.jsonl)
  — request 1: 25 tools, `hasProbeTools=True`; request 2:
  `toolResultCount=1`, `lastToolChars=49932`; request 3:
  `toolResultCount=2`, `lastToolChars=2252`.

### Observed hook order (native)

Sequence from [`evidence/native-run-observations.jsonl`](./evidence/native-run-observations.jsonl)
(JSONL `seq` 1–18):

| seq | kind | phase / stage | tool | observed content |
|---:|---|---|---|---|
| 1 | `plugin/apply` | — | — | core v1/1, observation file, flags |
| 2 | `agent/created` | — | — | agent/session `session-f5b7…`, source `startup` |
| 3 | `tools/pre-execute` | enter / default | `tessera_probe` | args preview `{"message":"tessera live probe two with spill evidence","padChars":60000}` |
| 4 | `tools/pre-execute` | decision / default | `tessera_probe` | `decisionKind: allow`, keys `["kind"]` |
| 5 | `tool/execute` | enter | `tessera_probe` | message, padChars |
| 6 | `tool/execute` | exit | `tessera_probe` | `ok: true`, artifact `art_a2d838f6…`, `emittedChars: 60000` |
| 7 | `tools/post-execute` | enter / **prepended** | `tessera_probe` | `isError: false`, `blockTypes: ["text"]`, `textLengths: [60000]`, **spill flags false** |
| 8 | `tools/post-execute` | enter / default | `tessera_probe` | same: 60,000 chars, spill false |
| 9 | `tools/post-execute` | decision / default | `tessera_probe` | `accept`, `replacedContent: false`, source `result.content`, `decisionTextLengths: [60000]`, spill false |
| 10 | `tools/post-execute` | decision / **prepended** | `tessera_probe` | same: 60,000 chars, spill false |
| 11 | `tools/result` | final | `tessera_probe` | `textLengths: [49932]`, `firstTextHasSpillNotice: true`, `anyTextHasSpillNotice: true`, `lastTextEndsWithSpillNotice: true` |
| 12–13 | `tools/pre-execute` | enter, decision | `tessera_probe_report` | allow |
| 14–17 | `tools/post-execute` | enter/decision × prepended/default | `tessera_probe_report` | 2,252 chars, no spill |
| 18 | `tools/result` | final | `tessera_probe_report` | 2,252 chars, no spill |

`tools/result` seq 11 tail (recorded in `lastTextTail`, 160-char cap):

```text
B~1\AppData\Local\Temp\dsh-spill-ykjxs9\session-0680809cfea6\026b003c3d47-tessera_probe.txt. Use read with offset/limit, or grep this path to search within it.)
```

The DSH spill file for that call was 60,000 bytes
(`%TEMP%\dsh-spill-ykjxs9\session-0680809cfea6\026b003c3d47-tessera_probe.txt`),
and the model's next request received 49,932 characters — matching
`tools/result`. The spill notice is appended at the end, so the bounded
result starts with the probe text (first text block is the whole 49,932-char
text; `firstTextHasSpillNotice` is true because the notice is inside that
block).

Note: the headless `--json` `tool_result` event printed an 8,192-char result
with `truncated: true`; that JSON field is **not** the model-visible content.
The provider request log (`49,932` chars) and `tools/result` agree on what the
model saw.

### `tessera_probe_report` live output

The second tool call returned 2,252 characters; full text in
[`evidence/native-run-report-tool-output.txt`](./evidence/native-run-report-tool-output.txt):

```text
Tessera DSH probe report.
observations: 13 retained in memory (0 dropped); file=...\run2-native\observations.jsonl exists=true lines=13
write errors: 0
core: apiVersion=1 modelVersion=1
counts: agent/created=1, plugin/apply=1, tool/execute=2, tools/post-execute=4, tools/pre-execute=4, tools/result=1
spill observations: 1
  #11 tools/result[final] tool=tessera_probe first=true any=true
events (last 13, sinceSeq=0):
  #1 plugin/apply ...
  #2 agent/created agent/created id=session-f5b7... source=startup
  #3 tools/pre-execute[default] pre-execute enter tool=tessera_probe args={...}
  #4 tools/pre-execute[default] pre-execute decision=allow tool=tessera_probe
  ...
```

The report tool itself was called live and its output was accepted by the
model on the next step.

## Live run 3 — PTC (`run_code`) with local mock LLM

PTC is disabled in the shipped headless template, so the test overlay
disables `tool-registry-native` and enables `tool-registry-ptc`
([`evidence/configs/ptc-profile.patch.yml`](./evidence/configs/ptc-profile.patch.yml)).
The mock plan
([`evidence/configs/ptc-plan.json`](./evidence/configs/ptc-plan.json)) has the
model call `run_code` with a program that does:

```ts
inspect(await tools.tessera_probe({ message: 'ptc live probe from mock llm', padChars: 60000 }));
inspect(await tools.tessera_probe_report({ limit: 40 }));
```

Terminal 1: `MOCK_LLM_PORT=17992`, `MOCK_LLM_PLAN=...\ptc-plan.json`,
`MOCK_LLM_LOG=...\ptc-llm-requests.jsonl`, `node scripts\mock-llm-server.mjs`.
Terminal 2: same as run 2 but `TESSERA_PROBE_DIR=...\run3-ptc` and
`--patch ...\docs\probe\evidence\configs\ptc-profile.patch.yml`.

Result: exit 0. The mock log shows request 1 tools `["run_code"]` (the probe
tools are bindings, not direct tools), a `run_code` call, and request 2 with
`lastToolChars=49912` — the model saw the spill-bounded `run_code` result.

### Observed hook order (PTC)

From [`evidence/ptc-run-observations.jsonl`](./evidence/ptc-run-observations.jsonl):

1. `#1 plugin/apply`, `#2 agent/created` (`source=startup`).
2. `#3–4` `tools/pre-execute` for direct `run_code` (allow).
3. `#5–6` `tools/pre-execute` for nested `tessera_probe` (allow).
4. `#7–8` `tool/execute` for nested `tessera_probe` (60,000 chars emitted).
5. `#9–12` `tools/post-execute` for the nested call, order
   **prepended enter → default enter → default decision → prepended decision**;
   all show 60,000 chars and **no spill notice**.
6. `#13` `tools/result` (nested `tessera_probe`) shows 60,000 chars, no spill.
7. `#14–17` `tools/ptc-dispatch-log` for `tessera_probe`, same nested order
   (prepended enter → default enter → default decision → prepended decision);
   all show 60,000 chars, `decisionChanged: false`, no spill; `parentTool:
   run_code`, `subCallId: call_chatcmpl-probe-1:ptc:1`.
8. `#18–28`: same patterns for the nested `tessera_probe_report` call
   (3,155 chars, no spill; `subCallId: …:ptc:2`).
9. `#29–32` `tools/post-execute` for the outer `run_code`:
   `blockTypes: ["text","text"]`, `textLengths: [63157, 49]`; no spill at
   this layer.
10. `#33` `tools/result` for outer `run_code`: `textLengths: [49912]`,
    spill notice true.

### Durable session evidence

The session log (`%TEMP%\tessera-dsh-probe\dsh-home\sessions\...\session-bd152243-...\session.v4.jsonl.zstd`)
was decompressed (Node 24 `zlib.zstdDecompressSync`, one frame per appended
batch) and inspected with a read-only script. Extract:
[`evidence/ptc-run-durable-session-events.txt`](./evidence/ptc-run-durable-session-events.txt).

```text
[tool/call] name=run_code callId=call_chatcmpl-probe-1
[tool/ptc-dispatch-start] name=tessera_probe subCallId=call_chatcmpl-probe-1:ptc:1
[tool/ptc-dispatch] name=tessera_probe subCallId=call_chatcmpl-probe-1:ptc:1 isError=false blocks=text:49932 textLen=49932
  tail: ...\n\n(Omitted 10308 bytes. Full formatted result stored at: C:\Users\TOMSEB~1\AppData\Local\Temp\dsh-spill-T7qDGC\session-c334b9decb47\b68f4439b2da-tessera_probe.txt. Use read with offset/limit, or grep this path to search within it.)
[tool/ptc-dispatch-start] name=tessera_probe_report subCallId=call_chatcmpl-probe-1:ptc:2
[tool/ptc-dispatch] name=tessera_probe_report subCallId=call_chatcmpl-probe-1:ptc:2 isError=false blocks=text:3155 textLen=3155
[tool/result] callId=call_chatcmpl-probe-1 blocks=text:49912 textLen=49912
  tail: ...\n\n(Omitted 13529 bytes. Full formatted result stored at: C:\Users\TOMSEB~1\AppData\Local\Temp\dsh-spill-T7qDGC\session-c334b9decb47\7109a41b3465-run_code.txt. Use read with offset/limit, or grep this path to search within it.)
```

This proves that:

- the **durable `tool/ptc-dispatch` log copy** for `tessera_probe` is
  spill-bounded to **49,932** chars (omitted 10,308 bytes), even though the
  `tools/ptc-dispatch-log` observer saw the raw 60,000 chars and
  `decisionChanged: false`;
- the outer `run_code` result is spill-bounded to **49,912** chars (omitted
  13,529 bytes);
- the nested replay of the subcall result inside the program/durable log is
  therefore handled by `tools/ptc-dispatch-log`'s spill listener *after* the
  probe's listeners run.

The spill locator's session segment in the path is a DSH-owned spill-owner
id and did not equal the public session id (`session-bd152243…`) in this run;
the locator is returned by DSH and is usable for read/grep. That detail is
not part of the probe contract and was not investigated further.

### Why the observers miss the spill

Source and live evidence agree:

- `@deepseek-ai/dsh-spill-policy/src/index.ts` registers
  `tools/post-execute` and `tools/ptc-dispatch-log` with
  `{ prepend: true }`, calls `next()`, then bounds the content on its way
  out.
- In this profile the spill plugin is composed before `@agenticos/tessera-dsh`.
  Registering our own listeners with `{ prepend: true }` put them *before the
  default tail* (`#7` before `#8`, `#9` before `#10` in the native run) but
  still **inside** spill-policy: the decision returned from `next()` in the
  prepended observer is still 60,000 chars, and the spill bounds after it
  returns.
- `tools/result` (emitted after `post-execute` settlement in
  `dsh-tools/src/pipeline.ts`) sees 49,932 and the spill notice. The next
  model request also sees 49,932.
- For PTC nested calls, `dsh-spill-policy/src/index.ts` skips the
  `post-execute` bound for text-only bindings
  (`if (exec.parent !== undefined && !hasImages) return decision`) and bounds
  the durable log copy in `tools/ptc-dispatch-log` instead. Live run 3
  matches: nested `tools/result` is 60,000 with no spill; durable
  `tool/ptc-dispatch` is 49,932.

Implication for the real adapter: use `tools/result` for the final
model-visible outcome. If post-spill content must be observed inside
`tools/post-execute` or `tools/ptc-dispatch-log`, the bundle must be composed
*before* `spill-policy` (or the spill behavior must be re-evaluated with a
different listener order); registering with `{ prepend: true }` alone does
not get outside an already-prepended spill policy.

## Follow-up live run 4 — remote mode against local Tessera service (G0 hello path)

### Implementation

- [`packages/dsh/package.json`](../../packages/dsh/package.json) adds
  `@agenticos/tessera-client: workspace:*` as a devDependency alongside the
  core devDependency. `pnpm install --filter @agenticos/tessera-dsh` linked
  both.
- [`src/core-bridge.ts`](../../packages/dsh/src/core-bridge.ts) now imports
  `createRemoteTessera` from `@agenticos/tessera-client`. With no remote
  config it still calls `createInMemoryTessera()` exactly as before; with
  both `remoteUrl` and `remoteToken` it constructs
  `createRemoteTessera({ baseUrl, token })` and uses that `Tessera` for the
  same `ingest` + `search`. Build output grew from 70,262 to 81,686 bytes;
  `packages/client/lib/client.js` + `index.js` are bundled and the build
  check rejects any remaining runtime import of core/client/service.
- Config resolution in [`src/index.ts`](../../packages/dsh/src/index.ts):
  `remoteUrl`/`remoteToken` (row config) or `TESSERA_PROBE_URL` /
  `TESSERA_PROBE_TOKEN` (environment); config wins per field. **Both** are
  required for remote mode. If only one half is present the probe stays on
  the local core, records `remoteWarning` in `plugin/apply`, and reports
  `coreMode: local`. An invalid URL or empty token when both are present
  throws `TesseraError` from `createRemoteTessera` at plugin activation.
  The token is never placed in `remoteUrl`, observations, reports, or tool
  output; `displayRemoteUrl()` strips userinfo/query/fragment from the
  recorded URL.
- `tessera_probe` and `tessera_probe_report` output and rendered text now
  include `coreMode` (`local`/`remote`) and `remoteUrl`; the report line is
  `core: mode=remote url=http://127.0.0.1:8797 apiVersion=1 modelVersion=1`.
  Local-mode output for existing fields is unchanged apart from those two
  added fields.
- Unit tests grew to 17: remote resolution/precedence/missing-half fallback;
  remote `createRemoteTessera` path with a stubbed `fetch` (URLs, bearer
  header, ingest/search body, `coreMode: remote`, token absent from
  observations + report + JSONL); remote service error envelope surfacing
  as a tool failure and being recorded; one-half local fallback warning.

### Commands

Terminal 1 — local Tessera service (in-memory, test-only token):

```powershell
cd C:\Workspace\agenticos\tessera
$env:TESSERA_TOKEN = 'tessera-probe-test-token'   # test-only, not a real credential
$env:TESSERA_PORT = '8797'
$env:TESSERA_HOST = '127.0.0.1'
node .\packages\service\lib\cli.js
```

Observed startup output (also in
[`evidence/remote-run-service-log.txt`](./evidence/remote-run-service-log.txt)):

```text
Tessera service listening on http://127.0.0.1:8797
  health: http://127.0.0.1:8797/health
  ops:    POST http://127.0.0.1:8797/v1/ops/{operation}  (or POST http://127.0.0.1:8797/v1/ops with {"op","input"})
  backend: in-memory (no runner; analyze returns 503 RUNNER_UNAVAILABLE)
```

`GET http://127.0.0.1:8797/health` → `{"ok":true,"service":"tessera","apiVersion":1}`.

Terminal 2 — local mock LLM (same server as runs 2/3):

```powershell
cd C:\Workspace\agenticos\tessera\packages\dsh
$root = Join-Path $env:TEMP 'tessera-dsh-probe'
$env:MOCK_LLM_PORT = '17991'
$env:MOCK_LLM_LOG = Join-Path $root 'remote-llm-requests.jsonl'
$env:MOCK_LLM_MESSAGE = 'remote hello from dsh probe'
node scripts\mock-llm-server.mjs
```

Terminal 3 — headless DSH in the isolated profile, remote mode:

```powershell
$root = Join-Path $env:TEMP 'tessera-dsh-probe'
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_DIR = Join-Path $root 'run4-remote'
$env:TESSERA_PROBE_LLM_KEY = 'probe-dummy-key'
$env:TESSERA_PROBE_URL = 'http://127.0.0.1:8797'
$env:TESSERA_PROBE_TOKEN = 'tessera-probe-test-token'
$patch = (Resolve-Path .\docs\probe\evidence\configs\mock-profile.patch.yml).Path
dsh --profile probe --patch $patch --json "Run the Tessera probe: call tessera_probe with message remote hello from dsh probe and padChars 0, then call tessera_probe_report, and report the result."
```

Exit 0; the mock's default plan still used `padChars: 60000` (so the same
spill path was exercised). `--json` events:

```text
[tool_call] tool=tessera_probe input={"message":"remote hello from dsh probe","padChars":60000}
[tool_result] callId=call_chatcmpl-probe-1 status=completed resultLen=8192 truncated=True
[tool_call] tool=tessera_probe_report input={"limit":40}
[tool_result] callId=call_chatcmpl-probe-2 status=completed resultLen=2260 truncated=
[final] Probe complete. I called tessera_probe and tessera_probe_report.
```

Direct service verification was then run with Node `fetch` (script in the
session; results saved to
[`evidence/remote-run-service-verification.json`](./evidence/remote-run-service-verification.json)):

```js
const search = await post('search', { workspaceId: 'ws_dsh_probe', query: 'remote hello from dsh probe', limit: 5 });
const get = await post('get', { ref: { workspaceId: 'ws_dsh_probe', artifactId } });
```

### Results

Observations ([`evidence/remote-run-observations.jsonl`](./evidence/remote-run-observations.jsonl)):

| seq | kind | observed |
|---:|---|---|
| 1 | `plugin/apply` | `coreMode: "remote"`, `remoteUrl: "http://127.0.0.1:8797"`, `remoteWarning: ""`, core v1/1 |
| 2 | `agent/created` | `agentId: "session-1014c805-49b7-403e-b043-152f328511fb"`, `sessionId` same, `source: "startup"` |
| 3–4 | `tools/pre-execute` | `tessera_probe`, decision `allow` |
| 5–6 | `tool/execute` | exit `ok:true`, `artifactId: "art_9b21830299b8fc18640e3a03f2341c3b"`, `created:true`, `searchable:true`, `searchHits:1`, `emittedChars:60000` |
| 7–10 | `tools/post-execute` | raw 60,000 chars, spill flags false (same ordering as native run 2) |
| 11 | `tools/result` | `textLengths: [49932]`, spill notice true (model next request also saw 49,932) |
| 12–17 | `tools/pre-execute` / `post-execute` | `tessera_probe_report`, 2,260 chars, no spill |
| 18 | `tools/result` | `tessera_probe_report`, 2,260 chars, no spill |

Mock provider log
([`evidence/remote-run-mock-llm-requests.jsonl`](./evidence/remote-run-mock-llm-requests.jsonl)):
request 1 offered 25 tools; request 2 `lastToolChars=49932` with
`lastToolPreview` starting:

```text
Tessera core probe ok.
message: remote hello from dsh probe
core: mode=remote url=http://127.0.0.1:8797 apiVersion=1 modelVersion=1 workspace=ws_dsh_probe
artifact: art_9b21830299b8fc18640e3a03f2341c3b created=true searchable=true
search: 1 hit(s)
```

Report tool output
([`evidence/remote-run-report-tool-output.txt`](./evidence/remote-run-report-tool-output.txt))
starts:

```text
Tessera DSH probe report.
observations: 13 retained in memory (0 dropped); file=...\run4-remote\observations.jsonl exists=true lines=13
write errors: 0
core: mode=remote url=http://127.0.0.1:8797 apiVersion=1 modelVersion=1
counts: agent/created=1, plugin/apply=1, tool/execute=2, tools/post-execute=4, tools/pre-execute=4, tools/result=1
spill observations: 1
  #11 tools/result[final] tool=tessera_probe first=true any=true
```

Direct service API verification — all assertions true
([`evidence/remote-run-service-verification.json`](./evidence/remote-run-service-verification.json)):

```json
{
  "artifactFoundBySearch": true,
  "searchHits": 1,
  "artifactIdMatches": true,
  "sessionIdMatches": true,
  "principalId": "dsh_probe",
  "sourceName": "tessera_probe",
  "sourceCallId": "call_chatcmpl-probe-1",
  "sourceCallIdMatches": true,
  "contentTextMatches": true,
  "searchable": true
}
```

The service stored artifact `art_9b21830299b8fc18640e3a03f2341c3b` with
`origin.sessionId = session-1014c805-49b7-403e-b043-152f328511fb` (the DSH
agent/session id from `agent/created`), `origin.principalId = dsh_probe`,
`origin.source = { kind: "tool", name: "tessera_probe", callId:
"call_chatcmpl-probe-1" }`, one text block equal to the probe message, and
`searchable: true`. `POST /v1/ops/search` for workspace `ws_dsh_probe` and
query `remote hello from dsh probe` returned that artifact.

Token handling checks:

- `TESSERA_PROBE_TOKEN` was absent from `remote-run-observations.jsonl` and
  from the report tool output (`grep`/`Select-String` found no match;
  `service-verification.json` records `tokenRecorded: false`).
- The service was stopped after verification; its backend is in-memory, so
  the artifact lives only for the duration of the service process.

Evidence files added:

- [`remote-run-observations.jsonl`](./evidence/remote-run-observations.jsonl)
- [`remote-run-mock-llm-requests.jsonl`](./evidence/remote-run-mock-llm-requests.jsonl)
- [`remote-run-service-verification.json`](./evidence/remote-run-service-verification.json)
- [`remote-run-report-tool-output.txt`](./evidence/remote-run-report-tool-output.txt)
- [`remote-run-headless-summary.txt`](./evidence/remote-run-headless-summary.txt)
- [`remote-run-service-log.txt`](./evidence/remote-run-service-log.txt)

### Local-mode recheck after the remote change

To confirm the default path stayed local after adding remote mode, the same
headless mock run was repeated with **no** `TESSERA_PROBE_URL` /
`TESSERA_PROBE_TOKEN` and no remote row config. Exit 0; observations
([`evidence/local-recheck-observations.jsonl`](./evidence/local-recheck-observations.jsonl))
show `plugin/apply` with `coreMode: "local"`, `remoteUrl: ""`,
`remoteWarning: ""`; `tool/execute` exit has
`artifactId: "art_41e483ed9eda85f54fbbe12df716bd67"`, `created: true`,
`searchable: true`, `searchHits: 1`; `tools/result` is 49,932 chars with the
spill notice. The mock provider request log
([`evidence/local-recheck-mock-llm-requests.jsonl`](./evidence/local-recheck-mock-llm-requests.jsonl))
shows the model-visible text contained `core: mode=local` and received
49,932 chars. Default local mode is unchanged.

## Flag/pass-through behavior verified

- `tools/pre-execute`: live allow decisions; unit tests confirm deny/ask are
  returned unchanged (the probe never overrides another policy).
- `tools/post-execute`: live accept decisions returned by identity; unit
  tests confirm block/accept/replace decisions are returned unchanged, and
  that the observer records both the raw `result` and the returned
  decision's content.
- `tools/ptc-dispatch-log`: live calls returned `next()` content identity;
  the returned content object was unchanged (`decisionChanged: false` in
  the probe's raw view) and durable spill happened outside it.
- `agent/created`: live `source=startup`, agent/session ids; no injection;
  unit tests show a throwing getter in the payload cannot throw out of the
  listener.
- Failure safety: unit tests point the observation directory at a path under
  a regular file so `mkdir` fails; `pre-execute`, `post-execute`,
  `ptc-dispatch-log`, and `agent/created` still pass through, and the report
  still reads in-memory records with `writeErrors > 0`. `next()` failures are
  recorded and rethrown (not swallowed).

## Probe persistence and config

- Row config in `cordis.patch.yml`:
  `captureArguments: true`, `observeOuter: true`, `observeResult: true`.
- Effective observation directory: config `observationDir`, else
  `$env:TESSERA_PROBE_DIR`, else `<os tmpdir>\tessera-dsh-probe`.
  File name: `observations.jsonl` by default.
- Config keys: `observationDir`, `fileName`, `captureArguments`,
  `observeOuter`, `observeResult`, `maxPreviewChars` (default 160),
  `maxRecords` (default 5000), plus optional `remoteUrl`/`remoteToken`
  (or `TESSERA_PROBE_URL`/`TESSERA_PROBE_TOKEN`). See
  [`packages/dsh/README.md`](../../packages/dsh/README.md).
- JSONL records are one object per line with `seq`, `at`, `pid`, `kind`;
  content fields are recorded as `blockTypes`, `textLengths`, `firstTextPreview`,
  `lastTextTail`, and `*HasSpillNotice` flags (prefixed `decision*` for the
  returned decision). `seq` is monotonic per plugin instance; memory is a
  bounded ring, the JSONL file is append-only.
- The report tool reads memory + file line count; in the live native run
  `total=13` and `fileLines=13`, `writeErrors=0`.
- Privacy note: `captureArguments: true` records a truncated argument
  preview in the JSONL; set it to `false` if probe tool arguments may carry
  sensitive data. `tessera_probe` arguments are probe-only in this phase.

## Live-confirmed vs source-confirmed vs unverified

**Live-confirmed (isolated profile, DSH 0.3.0-rc.3):**

- bundle install/composition row; `apply` runs; bundled core version symbols
  (`coreApiVersion: 1`, `coreModelVersion: 1`);
- `agent/created` fires with `source=startup` for a headless session;
- native tool call `tessera_probe`: pre-execute allow, tool execute, real core
  ingest+search (artifact id, `searchable=true`, 1 hit), 60,000-char render;
- `tools/post-execute` / `tools/ptc-dispatch-log` observer ordering and
  pass-through; `tools/result` final observer;
- spill policy behavior: post-execute observers see 60,000 raw; `tools/result`
  and the next model request see 49,932; durable PTC dispatch copy 49,932;
  outer run_code result 49,912; spill files exist (60,000 bytes for native);
- `tessera_probe_report` live call and its output;
- PTC `run_code` path: only `run_code` direct tool, probe tools as bindings,
  nested hooks and `tools/ptc-dispatch-log` all fire;
- **remote mode**: `plugin/apply` records `coreMode: remote` +
  `remoteUrl: http://127.0.0.1:8797`; `tessera_probe` calls the local service
  through `createRemoteTessera`; direct service `search`/`get` find the
  artifact (`art_9b218302…`) with `origin.sessionId` equal to the DSH agent
  id (`session-1014c805…`), source call id `call_chatcmpl-probe-1`, and
  matching content; token absent from observations/reports; spill behavior
  unchanged (post-execute 60,000 raw, `tools/result` and next model request
  49,932).

**Source-confirmed only (read in installed DSH sources):**

- `ctx.tools.register` accepts plain JSON-schema ToolDefinition with
  `output: { schema, render }`; `assertToolDefinition` validates
  `output.schema`; parameters may be open JSON Schema.
- `tools/pre-execute`/`post-execute` are waterfall; `tools/result` is emit;
  `tools/ptc-dispatch-log` is waterfall; `agent/created` is serial/awaited.
- spill-policy prepend + `next()`-before-bound; PTC text-only skip.
- `Agent.inject` exists (`dsh-agent` runtime types) but was not used.

**Not verified / not implemented:**

- real LLM provider (streaming, replay, retries) — only the local mock was
  used; no credentials were available and none were borrowed;
- approval/deny/`ask` outcomes live; non-`startup` agent sources live;
  `agent.inject` behavior live;
- replacing content or blocking in `post-execute` (deliberately not
  implemented; the probe is observe-only);
- post-spill content inside `tools/post-execute`/`tools/ptc-dispatch-log`
  (not achievable with the current composition order; observed via
  `tools/result` and durable session log instead);
- non-local execution hosts (`host: 'bound'`/explicit) and packed-tarball
  installation (the test profile used a local directory link);
- PTC sandbox escalation / approvals, and PTC runtime modes other than the
  headless default;
- remote mode combined with PTC `run_code` (the same `CoreBridge` is used for
  both, but only the native root was live-tested in remote mode);
- remote network/auth failures live (a service `FORBIDDEN` envelope is
  covered by a stubbed-fetch unit test, not a live wrong-token run);
- remote service startup from DSH itself (the service was started manually
  for the probe) and any production deployment/TLS/auth beyond the local
  Phase 0 service.

## Exact next commands for the lead

Reproduce build + unit tests:

```powershell
cd C:\Workspace\agenticos\tessera
pnpm install --filter @agenticos/tessera-dsh
pnpm --filter @agenticos/tessera-dsh typecheck
pnpm --filter @agenticos/tessera-dsh test
pnpm --filter @agenticos/tessera-dsh build
```

Probe install/composition and a minimal live run (isolated profile; does not
touch the regular profile):

```powershell
$root = Join-Path $env:TEMP 'tessera-dsh-probe'
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_DIR = Join-Path $root 'probe-data'
New-Item -ItemType Directory -Force -Path $env:DSH_HOME | Out-Null
dsh --profile probe --from-default-profile headless --dump-config > $null
dsh plugin --profile probe add (Resolve-Path .\packages\dsh).Path
dsh --profile probe --dump-config | Select-String -Pattern 'tessera-dsh-probe' -Context 0,5

# Terminal 1 (optional live mock run; no external network):
$env:MOCK_LLM_PORT = '17991'
$env:MOCK_LLM_LOG = Join-Path $root 'mock-llm-requests.jsonl'
node .\packages\dsh\scripts\mock-llm-server.mjs

# Terminal 2:
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_DIR = Join-Path $root 'probe-data'
$env:TESSERA_PROBE_LLM_KEY = 'probe-dummy-key'
$patch = (Resolve-Path .\docs\probe\evidence\configs\mock-profile.patch.yml).Path
dsh --profile probe --patch $patch --json "Run the Tessera probe and report the result."
Get-Content (Join-Path $env:TESSERA_PROBE_DIR 'observations.jsonl')
```

To reproduce the PTC run, start the mock on port `17992` with
`MOCK_LLM_PLAN=(Resolve-Path .\docs\probe\evidence\configs\ptc-plan.json).Path`
and use `--patch (Resolve-Path .\docs\probe\evidence\configs\ptc-profile.patch.yml).Path`.

If G0 needs a real-model confirmation, configure a real provider row in the
**isolated** profile via a `--patch` overlay and a credential in that isolated
environment; do not reuse or modify the regular profile. No such run was
performed here.

Remote-mode hello path against the local service (isolated profile; test-only
token):

```powershell
# Terminal 1: local Tessera service
cd C:\Workspace\agenticos\tessera
$env:TESSERA_TOKEN = 'tessera-probe-test-token'
$env:TESSERA_PORT = '8797'
node .\packages\service\lib\cli.js

# Terminal 2: local mock LLM
cd C:\Workspace\agenticos\tessera\packages\dsh
$root = Join-Path $env:TEMP 'tessera-dsh-probe'
$env:MOCK_LLM_PORT = '17991'
$env:MOCK_LLM_MESSAGE = 'remote hello from dsh probe'
node .\scripts\mock-llm-server.mjs

# Terminal 3: remote-mode headless DSH
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_DIR = Join-Path $root 'run4-remote'
$env:TESSERA_PROBE_LLM_KEY = 'probe-dummy-key'
$env:TESSERA_PROBE_URL = 'http://127.0.0.1:8797'
$env:TESSERA_PROBE_TOKEN = 'tessera-probe-test-token'
$patch = (Resolve-Path .\docs\probe\evidence\configs\mock-profile.patch.yml).Path
dsh --profile probe --patch $patch --json "Call tessera_probe and tessera_probe_report."

# Verify directly against the service (replace ARTIFACT_ID with the value from
# tool/execute exit / the report output):
$headers = @{ Authorization = 'Bearer tessera-probe-test-token' }
$body = @{ workspaceId = 'ws_dsh_probe'; query = 'remote hello from dsh probe' } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8797/v1/ops/search' -Headers $headers -ContentType 'application/json' -Body $body
$getBody = @{ ref = @{ workspaceId = 'ws_dsh_probe'; artifactId = 'ARTIFACT_ID' } } | ConvertTo-Json -Depth 5
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8797/v1/ops/get' -Headers $headers -ContentType 'application/json' -Body $getBody
```

The exact verification output from this run is
[`evidence/remote-run-service-verification.json`](./evidence/remote-run-service-verification.json):
`artifactFoundBySearch`, `artifactIdMatches`, `sessionIdMatches`,
`sourceCallIdMatches`, `contentTextMatches`, and `searchable` are all `true`,
with `principalId: "dsh_probe"` and `sourceName: "tessera_probe"`.

## Recommendation for the Phase 1 adapter

- Keep the host-only bundle shape (`dsh.bundle.patch`, `apply`, `inject:
  ['tools']`) and keep the runtime output self-contained by bundling
  `@agenticos/tessera-core` and `@agenticos/tessera-client`; keep both as
  build-time dependencies only. The probe already proves the remote client
  fits the same `Tessera` seam as the in-memory core: switching is one
  construction branch in `core-bridge.ts`.
- Use `ctx.tools.register` with plain JSON schemas and a canonical
  `output: { schema, render }`; both native and PTC bindings accepted it.
- Keep local/remote selection in probe config/environment (URL + token; token
  never recorded) and expose the mode/endpoint in tool and report output so
  the active backend is visible in evidence.
- Capture the model-visible outcome from `tools/result`; do not expect
  `tools/post-execute` to show spill-bounded content in the current
  composition.
- For durable PTC dispatch copies, either read the session log
  (`tool/ptc-dispatch`) / durable events or compose the adapter before
  `spill-policy` if a post-spill `ptc-dispatch-log` view is required.
- Treat all observation writes as best-effort and keep the host behavior
  unchanged on failure; the fake-context tests cover that contract.

---

## Probe-followup lane (2026-12-18) — P-01…P-07 implemented; live walks owed

Run `2026-12-18-tessera-g0`, lane `probe-followup`, branch `lane/probe-followup`.
Everything in this section was implemented and verified with fake-context/unit
tests, scoped typecheck and scoped build **in the lane**. Live DSH runs are
coordinator-only; nothing below is claimed live-confirmed until the
coordinator's W-P01…W-P07 walks and `WALK-*.md` evidence exist.

The original live evidence above was collected on **0.3.0-rc.3**. The running
harness is now **0.3.0-rc.4**. Coordinator pre-check on rc.4 (isolated temp
`DSH_HOME`): baseline native probe exit 0 (`60000` raw at post-execute →
`49932` model-facing), PTC exit 0 (outer `run_code` `49912`), remote mode
against the local Tessera service exit 0 (`coreMode=remote`, artifact stored
and searchable). `dsh plugin add` accepted the unchanged
`engines.dsh: ^0.3.0-rc.3`.

### Status table

`BUILT` = implemented + fake-context/unit/typecheck/build verified by the lane;
`live walk owed` = coordinator must run the listed walk. This lane does not
claim any new live result.

| Row | What changed | Lane verification | Live status |
|---|---|---|---|
| P-01 | Range kept at `^0.3.0-rc.3` (verified against DSH's evaluator) + package-manifest guard test; version claims updated; rc.4 rerun commands + plans added | typecheck/test/build; semver-evaluator check (below); `tests/package.test.ts` | baseline rc.4 recheck reported by coordinator; full W-P01 owed |
| P-02 | Config-gated, bounded, exception-safe `Agent.inject` resume note on `agent/created`; per-instance duplicate avoidance; injection outcome recorded; model-visible proof via mock user-message previews | 5 fake-context tests; mock server precedence/redaction discipline; typecheck/test/build | **BUILT; live walk owed (W-P02)** |
| P-03 | Config-gated real `post-execute` content replacement: ingest complete text → verify read-back → strictly bounded pointer; fail-open; never `value`; PTC value safe; spill cooperation; typed read-back failure; remote timeout wiring | 8 fake-context tests + 4 review-fix tests (allowlist semantics, pointer bound, multi-block counts, empty-callId dedupe, read-back recovery, remote timeout); typecheck/test/build | **BUILT; live walk owed (W-P03 incl. PTC variant)** |
| P-04 | Decision: no execution tool; `execToolEnabled` disabled by default and `true` refused; rationale recorded | 2 fake-context tests; source read of `dsh-sandbox`, `dsh-sandbox-policy`, `dsh-ptc-runtime`; typecheck/test/build | **BUILT; live check owed (W-P04)** |
| P-05 | Default observation state path resolved under `<DSH_HOME>/state/tessera-dsh-probe` (mirrors `dsh-home-paths`); `observationDir`/`TESSERA_PROBE_DIR` overrides kept; source recorded | 2 tests (resolution + real write); typecheck/test/build | **BUILT; live walk owed (W-P05)** |
| P-06 | Probe tool schema cost measurement at apply/report; mock server logs actual request tool-schema bytes; payload-delta method | 1 integration + 4 unit tests + 2 manifest guards; typecheck/test/build | **BUILT; live walk owed (W-P06)** |
| P-07 | PTC nested calls use the same remote bridge (`nested` recorded); typed `TesseraError` fields recorded; remote timeout wired; replacement fail-open on remote failure; wrong-token/unreachable/PTC-remote commands | 3 fake-context tests + timeout tests; typecheck/test/build | **BUILT; live walk owed (W-P07)** |

### P-01 — engines range and rc.4 re-verification

`@agenticos/tessera-dsh` keeps `"engines": { "dsh": "^0.3.0-rc.3" }` (unchanged;
no widening, no 0.1/0.2 back-support). DSH's own evaluator
(`dsh-app-boot/src/plugin-compatibility.ts`) decides on `engines.dsh` alone with
`semver.satisfies(runtimeVersion, range, { includePrerelease: true })`. Read-only
check against that rule on the installed `semver`:

```text
0.1.7-rc.2 false   0.2.0 false   0.2.9 false
0.3.0-rc.2 false   0.3.0-rc.3 true   0.3.0-rc.4 true   0.3.0 true
0.3.1 true   0.3.9 true   0.4.0-0 false   0.4.0 false
```

So the range is exactly the current 0.3.0 line (from rc.3 upward): it accepts
the running rc.4 and rejects 0.1/0.2 and 0.4. The previously proposed widening
`>=0.1.7-rc.2 <0.4.0-0` would accept `0.2.5` (verified true), which the owner
policy forbids; it remains reverted.

**W-P01 live rerun recipe (rc.4, isolated profile):**

```powershell
# Fresh isolated root — never the active desktop profile.
$root = Join-Path $env:TEMP 'tessera-dsh-probe-rc4'
$cfg  = (Resolve-Path '.\docs\probe\evidence\configs').Path
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_LLM_KEY = 'probe-dummy-key'
New-Item -ItemType Directory -Force -Path $env:DSH_HOME | Out-Null
dsh --profile probe --from-default-profile headless --dump-config > $null
dsh plugin --profile probe add (Resolve-Path .\packages\dsh).Path
dsh --profile probe --dump-config | Select-String -Pattern 'tessera-dsh-probe' -Context 0,8

# Native run: Terminal 1 mock, then Terminal 2 probe.
# T1:
$env:MOCK_LLM_PORT = '17991'; $env:MOCK_LLM_LOG = Join-Path $root 'p01-native-mock.jsonl'
Remove-Item Env:MOCK_LLM_PLAN -ErrorAction SilentlyContinue
node .\packages\dsh\scripts\mock-llm-server.mjs
# T2:
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_DIR = Join-Path $root 'p01-native'
Remove-Item Env:TESSERA_PROBE_URL, Env:TESSERA_PROBE_TOKEN -ErrorAction SilentlyContinue
dsh --profile probe --patch (Join-Path $cfg 'mock-profile.patch.yml') --json "Run the Tessera probe and report the result."
```

Acceptance for W-P01: exit 0; `plugin/apply` has `coreApiVersion: 1`,
`coreModelVersion: 1`, `coreMode: local`, `executionTool: disabled`,
`toolSchemaCosts` present; `tool/execute` exit `ok:true`, artifact id,
`emittedChars: 60000`; post-execute enter raw 60,000; `tools/result` 49,932 with
spill notice; mock request 2 `lastToolChars=49932`.

Then run the other two W-P01 baselines **with the default row config** (no
`probe-replace.patch.yml`, so replacement is off and `tools/replace` is absent):

- **PTC baseline:** mock on port `17992` with `MOCK_LLM_PLAN=ptc-plan.json`,
  `--patch ptc-profile.patch.yml`, local env; expect only `run_code` offered,
  nested hooks fire, outer `run_code` result 49,912 with spill notice.
- **Remote baseline (explicit, no replacement):** start the local service on
  `8797` and a fresh mock on `17991` (default plan, fresh log), set
  `TESSERA_PROBE_URL=http://127.0.0.1:8797` and
  `TESSERA_PROBE_TOKEN=tessera-probe-test-token`, and run the same native
  command with only `--patch mock-profile.patch.yml`:
  ```powershell
  $env:TESSERA_PROBE_DIR = Join-Path $root 'p01-remote'
  $env:TESSERA_PROBE_URL = 'http://127.0.0.1:8797'
  $env:TESSERA_PROBE_TOKEN = 'tessera-probe-test-token'
  dsh --profile probe --patch (Join-Path $cfg 'mock-profile.patch.yml') --json "Run the Tessera probe and report the result." > (Join-Path $root 'p01-remote.jsonl')
  ```
  Expect `plugin/apply` `coreMode: "remote"`, `remoteTimeoutMs: 5000` (or the
  configured value), the unchanged 60,000 → 49,932 spill behavior, and **no**
  `tools/replace` records. (The replacement-enabled remote run is W-P03, not
  part of the W-P01 baseline.)

Record all three baselines in `WALK-P01.md`. The coordinator's rc.4 baseline
recheck already matched these numbers; the walk attaches the evidence.

### P-02 — `agent.inject` resume note + `agent/created` sources

Implementation (`src/resume-note.ts`, `src/index.ts`):

- Config: `injectResumeNote` (default **false**), `resumeNoteText` (trimmed,
  bounded to 4000 chars; blank uses a built-in note).
- On `agent/created` the probe builds a frozen structural `UserMessage`
  (`{ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source:
  { kind: 'tessera-probe', form: 'notice', summary } }`) and calls
  `agent.inject(message)`. DSH 0.3.0-rc.4 sources: `Agent.inject(UserMessage):
  void` (`dsh-agent/src/runtime-types.ts`), `UserMessage` shape
  (`dsh-llm/src/message.ts`), producer kinds merge-extensible via
  `MessageSourceMap`, inbox persistence only requires a string `id`
  (`dsh-agent-loop/src/inbox.ts`). Plan mode is the shipped precedent
  (`dsh-plan-mode/src/index.ts:500,521`).
- **Deduplication scope:** per agent id **within one plugin instance/process**.
  A repeated `agent/created` for the same id inside one process records
  `injectFailure: 'already-injected'` and does not call `inject` again. Cross-
  process duplicates are **not** prevented: each new `dsh` process (fresh start
  or `--session-id` resume) creates the agent again and injects once for that
  creation, which is the intended resume-note behavior. No persistence-backed
  dedupe exists in Phase 0.
- Fully isolated: `agent/created` is serial and awaited, so a throw would fail
  creation. The listener catches missing agent id (`missing-agent-id`), missing
  injector (`agent-inject-unavailable`), and injector throws
  (`inject-error: ...`), records the outcome, and always returns `undefined`.
- Observation fields: `agentId`, `source`, `sessionId`, `injectOnCreate`,
  `injectAttempted`, `injected`, `injectFailure`, `injectDuplicate`,
  `injectNoteChars`, `injectNoteSource`. `tessera_probe_report` exposes
  `injections[]`.
- Sources: DSH's `SessionStartSource` union is `startup | resume | clear |
  compact`; the listener handles any string. Installed 0.3.0-rc.4 creation
  paths emit only `startup` (fresh create) and `resume` (`--session-id`
  adoption); a scan of all installed `@deepseek-ai/dsh-*` sources found no
  emitting path for `clear`/`compact`. Those two are covered by fake-context
  tests and are **not live-observable** from the headless profile.

**W-P02 live recipe (startup + resume; isolated profile):**

```powershell
$root = Join-Path $env:TEMP 'tessera-dsh-probe-rc4'
$cfg  = (Resolve-Path '.\docs\probe\evidence\configs').Path
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_DIR = Join-Path $root 'p02-inject'
$env:TESSERA_PROBE_LLM_KEY = 'probe-dummy-key'
Remove-Item Env:TESSERA_PROBE_URL, Env:TESSERA_PROBE_TOKEN -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $env:TESSERA_PROBE_DIR | Out-Null

# T1: mock with a 4-step plan (report+text for the fresh run, report+text for resume).
$env:MOCK_LLM_PORT = '17991'
$env:MOCK_LLM_PLAN = Join-Path $cfg 'inject-plan.json'
$env:MOCK_LLM_LOG  = Join-Path $root 'p02-inject-mock.jsonl'
node .\packages\dsh\scripts\mock-llm-server.mjs

# T2: fresh run (startup). Save the JSON stream to read the sessionId.
$out = Join-Path $root 'p02-run1.jsonl'
dsh --profile probe --patch (Join-Path $cfg 'mock-profile.patch.yml') --patch (Join-Path $cfg 'probe-inject.patch.yml') --json "Run the inject probe." > $out
$session = (Get-Content $out | ForEach-Object { $_ | ConvertFrom-Json } | Where-Object { $_.type -eq 'session' } | Select-Object -First 1).sessionId
Write-Output "sessionId=$session"

# T2: resume run on the same session id (source=resume).
dsh --profile probe --patch (Join-Path $cfg 'mock-profile.patch.yml') --patch (Join-Path $cfg 'probe-inject.patch.yml') --json --session-id $session "Resume the inject probe." > (Join-Path $root 'p02-run2.jsonl')

# Inspect outcomes (two processes append to the same observation file).
Get-Content (Join-Path $env:TESSERA_PROBE_DIR 'observations.jsonl') |
  Select-String -Pattern '"kind":"agent/created"|"kind":"tools/replace"'
```

Acceptance: two `agent/created` records — `source: "startup"` then
`source: "resume"` — each with `injected: true`, `injectAttempted: true`,
`injectFailure: ""`, `injectOnCreate: true`, `injectNoteSource:
"tessera-probe"`, `injectNoteChars` equal to the configured note length; the
`tessera_probe_report` tool output (in the JSON stream / session log) shows the
`injections:` lines.

**Model-visible proof (required, not just `Agent.inject()` returning):**
`scripts/mock-llm-server.mjs` now records bounded user-message text previews in
each request log (`userMessageCount`, `userMessageTexts`; first 320 chars per
user message; the Authorization header/token is never logged). Keep the
configured note short enough that its marker phrase is inside the preview (the
default note is). Extract and assert the note reached the model in both the
startup and the resume request:

```powershell
Get-Content (Join-Path $root 'p02-inject-mock.jsonl') | ForEach-Object { $_ | ConvertFrom-Json } |
  Select-Object request, userMessageCount,
    @{ n = 'noteSeen'; e = { ($_.userMessageTexts -join "`n") -like '*Tessera probe resume note*' } }
```

With `inject-plan.json` (report, text, report, text) the fresh run's model calls
are requests 1–2 and the resume run's are requests 3–4; require `noteSeen` true
on request 1 (startup) **and** request 3 (resume), and absent from a baseline
run without `probe-inject.patch.yml`. Also record `injections:` from the
`tessera_probe_report` output. Note: deduplication is per plugin instance, so
each new `dsh` invocation (fresh or resume) injects exactly once for its agent
id; a duplicate `agent/created` for the same id within one process is what the
unit test covers. `clear`/`compact` remain unproved live (no emitting path
found in the installed rc.4 packages).

### P-03 — real `post-execute` content replacement

Implementation (`src/replace.ts`, `src/core-bridge.ts`, `src/index.ts`):

- Config: `replaceLargeResults` (default **false**), `replaceMinChars` (default
  4000), `replacePreviewChars` (default 480; the whole pointer is capped at
  `replacePreviewChars + 1024`). `replaceToolNames`: omitted/null = every tool;
  an explicit list restricts replacement to those names; an explicit empty list
  (`[]`) or a list of only blank names = **none**.
- **Which listener:** the probe's **default** (non-prepended)
  `tools/post-execute` listener. It receives the raw pre-spill result, calls
  `next()` first, and only for a plain `accept` decision (no prior
  `content`/`value`), non-error, non-empty **text-only** result, allowed tool,
  and total chars ≥ `replaceMinChars`, it:
  1. ingests all text blocks through the selected core bridge (`captureText`;
     local core or remote service, source `{ kind: 'tool', name: <tool>,
     callId }`, workspace `ws_dsh_probe`);
  2. reads the artifact back with `get` and requires `searchable === true`
     and block-for-block exact read-back;
  3. returns `{ ...decision, kind: 'accept', content: [pointer] }` where the
     single bounded text block starts `[Tessera artifact]` and contains
     artifact id, workspace, mode/URL, original chars/bytes/block count, and a
     preview bounded to `replacePreviewChars`. Every interpolated field is
     bounded (tool 80, callId 160, ids 96, URL 200, mode 16) and the **whole
     pointer block is strictly capped** at `replacePreviewChars + 1024`
     (`POINTER_OVERHEAD_MAX_CHARS`), so oversized names/URLs cannot inflate the
     model-facing result. Char and byte counts are sums over the individual
     stored blocks (no preview-join separator bytes).
- **Why it survives/cooperates with spill:** the pointer is returned as
  `decision.content`; spill policy (prepended, outside the probe) bounds
  `decision.content ?? result.content` **after** `next()` returns. A small
  pointer under `maxInlineTokens` passes through unchanged. This holds both
  when spill is outside the probe's prepended observer (the live composition)
  and if spill sat between the prepended observer and the default listener;
  the fake-context test simulates both orders (`spill → prepended → default`
  and `prepended → spill → default`). When replacement is off, the raw 60,000
  is bounded by spill to 49,932 as before.
- **Never `value`:** only `content` is set. `value` is untouched, so the
  canonical result (and PTC program values) is preserved. For PTC nested
  calls (`exec.parent !== undefined`) the default listener still replaces the
  `content` projection; **this changes the durable `tool/ptc-dispatch` log copy
  and what the program's `inspect()` displays** (the pointer instead of the
  full 60,000-char text), while the program receives `result.value` unchanged
  (`dsh-tool-registry-ptc/src/ptc.ts:587-626`, `722-725`). W-P03 includes a
  PTC+replacement variant to live-prove this; it is not claimed live yet.
- **Fail-open:** any failure — unsupported decision, error result, non-text
  content, small, tool not allowed, already replaced/already pointer, duplicate
  call, ingest failure, read-back verification failure, internal exception —
  returns the **original decision object** unchanged. Every attempt when
  enabled is recorded as a `tools/replace` observation with `replaced`,
  `reason`, `isPtc`, and on success `artifactId`, `originalChars`,
  `originalBytes`, `pointerChars`, `recovered`, `mode`; on failure `error`,
  `errorCode`, `errorName`, and for read-back failures the typed
  `recoveryError`/`recoveryErrorName`/`recoveryErrorCode`/`recoveryRetryable`
  fields. `tessera_probe_report` exposes `replacements[]` and the rendered
  report includes a `replacements:` section.
- **Idempotence:** a bounded per-call key (`agentId` + `callId` + `tool`) is
  used only when `callId` is non-empty; an empty callId is not used to collapse
  distinct calls. A decision that already carries `content` is left unchanged;
  a pointer already in `result.content` is not re-ingested.
- **Alternatives rejected:** `ToolDefinition.projectContent`/`finalizeContent`
  are synchronous (`finalizeContent` runs after post-execute policy, too late
  to cooperate with spill); `tools/ptc-dispatch-log` only shapes the durable
  PTC log copy and cannot replace native model-facing results; a prepended
  replacement listener would work but couples replacement to `observeOuter`
  and would intercept before an enclosing spill sees the raw content;
  replacing `value` would re-render through the output schema and break PTC.
- **Remote behaviour:** `captureText` uses the same `CoreBridge`/`Tessera`
  instance as `tessera_probe`; remote code is `createRemoteTessera`. Remote
  success calls `POST /v1/ops/ingest` then `POST /v1/ops/get` (stubbed-fetch
  test verifies URLs, bearer header, body, read-back, and token redaction).
  Both calls use the probe's `remoteTimeoutMs` (default **5000 ms**, clamp
  250–60000), wired into the client's `RemoteCoreOptions.timeoutMs`; the
  worst-case replacement stall is therefore about **2× `remoteTimeoutMs`**
  (ingest timeout + read-back `get` timeout; the same 2× bound applies to
  `tessera_probe`'s ingest + search). Remote failure surfaces as
  `TesseraError` (`FORBIDDEN`/`UNAVAILABLE`) and fails open. A read-back `get`
  failure (auth/network/timeout/mismatch) records `verification-failed` with
  the typed `recoveryError*` fields instead of dropping the cause.

**W-P03 live recipe (remote, so the original is recoverable after the run):**

```powershell
$root = Join-Path $env:TEMP 'tessera-dsh-probe-rc4'
$cfg  = (Resolve-Path '.\docs\probe\evidence\configs').Path
$env:DSH_HOME = Join-Path $root 'dsh-home'
New-Item -ItemType Directory -Force -Path (Join-Path $root 'p03-remote') | Out-Null

# T1: local Tessera service (test-only token).
$env:TESSERA_TOKEN = 'tessera-probe-test-token'; $env:TESSERA_PORT = '8797'; $env:TESSERA_HOST = '127.0.0.1'
node .\packages\service\lib\cli.js

# T2: mock with replace plan.
$env:MOCK_LLM_PORT = '17991'
$env:MOCK_LLM_PLAN = Join-Path $cfg 'replace-plan.json'
$env:MOCK_LLM_LOG  = Join-Path $root 'p03-remote-mock.jsonl'
node .\packages\dsh\scripts\mock-llm-server.mjs

# T3: headless DSH in remote mode with replacement enabled.
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_DIR = Join-Path $root 'p03-remote'
$env:TESSERA_PROBE_LLM_KEY = 'probe-dummy-key'
$env:TESSERA_PROBE_URL = 'http://127.0.0.1:8797'
$env:TESSERA_PROBE_TOKEN = 'tessera-probe-test-token'
dsh --profile probe --patch (Join-Path $cfg 'mock-profile.patch.yml') --patch (Join-Path $cfg 'probe-replace.patch.yml') --json "Run the replace probe and report the result." > (Join-Path $root 'p03-run.jsonl')
```

Acceptance / recorded evidence for W-P03:

1. `tools/post-execute` enter (default and prepended) shows raw
   `textLengths: [60000]`, no spill notice.
2. `tools/replace` shows `replaced: true`, `reason: "ingested"`, `mode:
   "remote"`, `created: true`, `searchable: true`, `recovered: true`,
   `recoveredChars: 60000`, `originalChars: 60000`, an `artifactId`, and
   `pointerChars` well under `replacePreviewChars + overhead`.
3. `tools/post-execute` decision (default and prepended) and `tools/result`
   show the bounded pointer (`startsWith "[Tessera artifact]"`), **not** 49,932
   and **no** spill notice; mock request 2 `lastToolChars` is the pointer
   length, not 49,932.
4. Direct service verification of the artifact recorded in `tools/replace`:
   the service envelope is `{ ok: true, result: { artifact, blocks, ... } }`,
   so read the payload under `.result`:
   ```powershell
   $headers = @{ Authorization = 'Bearer tessera-probe-test-token' }
   $getBody = @{ ref = @{ workspaceId = 'ws_dsh_probe'; artifactId = 'ARTIFACT_ID_FROM_TOOLS_REPLACE' } } | ConvertTo-Json -Depth 5
   $artifact = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:8797/v1/ops/get' -Headers $headers -ContentType 'application/json' -Body $getBody
   $artifact.ok                                     # True
   $artifact.result.blocks[0].text.Length           # expect 60000, matching the original result
   $artifact.result.artifact.id                     # ARTIFACT_ID_FROM_TOOLS_REPLACE
   ```
   Also `POST /v1/ops/search` with a phrase from the result (e.g. `Tessera core
   probe ok`) finds the artifact; `tools/replace` + mock log prove the original
   was recoverable and the model-facing result was the bounded pointer.
5. `tessera_probe_report` output has `replacements:` with the artifact and
   `tool schema:` / `execution:` lines; token absent from observations. The
   pointer is strictly bounded: `pointerChars ≤ replacePreviewChars + 1024`
   (e.g. 480 + 1024 = 1504 max with the default), and contains
   `stored: 60000 chars across 1 text block(s), 60000 UTF-8 bytes`.
6. **PTC + replacement variant (live owed; live-confirm the durable-log/inspect
   behavior described in "Never `value`"):** use the PTC profile plus a
   replacement overlay that restricts replacement to the probe tools so the
   outer `run_code` result stays intact:
   ```powershell
   # T2: mock on 17992 with the PTC plan.
   $env:MOCK_LLM_PORT = '17992'; $env:MOCK_LLM_PLAN = Join-Path $cfg 'ptc-plan.json'; $env:MOCK_LLM_LOG = Join-Path $root 'p03-ptc-mock.jsonl'
   node .\packages\dsh\scripts\mock-llm-server.mjs
   # T3: local PTC run with replacement limited to probe tools.
   $env:DSH_HOME = Join-Path $root 'dsh-home'; $env:TESSERA_PROBE_DIR = Join-Path $root 'p03-ptc'
   Remove-Item Env:TESSERA_PROBE_URL, Env:TESSERA_PROBE_TOKEN -ErrorAction SilentlyContinue
   dsh --profile probe --patch (Join-Path $cfg 'ptc-profile.patch.yml') --patch (Join-Path $cfg 'probe-replace-tools.patch.yml') --json "Call run_code to probe and report." > (Join-Path $root 'p03-ptc.jsonl')
   ```
   Expect: nested `tessera_probe` post-execute enter raw 60,000; `tools/replace`
   `isPtc: true`, `replaced: true`, artifact id; nested `tools/post-execute`
   decision pointer; `tools/ptc-dispatch-log` sees the pointer (not 60,000 or
   49,932); durable `tool/ptc-dispatch` copy in the session log is the pointer;
   the program's `inspect()` output shows the pointer while the returned
   `value` object is intact; outer `run_code` is not replaced (allowlist); the
   report shows the replacement and `isPtc: true`. This variant is **unproved
   live** until the coordinator runs it.

Local-mode variant: same run without `TESSERA_PROBE_URL`/`TOKEN`; the pointer
appears and `tools/replace` records `recovered: true` (in-process read-back),
but the Phase 0 local core is in-memory so the artifact is gone after the
process exits — use remote mode for post-exit recovery proof.

Fail-open live recipe (optional; unit-tested): run in remote mode against an
**unreachable** URL (`http://127.0.0.1:8799`, no service) with `replace-plan`
replaced by `replace-failopen-plan.json` (calls `pwsh` to emit 6,000 chars,
then report). `pwsh` succeeds locally; the replacement ingest fails
(`tools/replace`: `replaced: false`, `reason: "ingest-failed"`, `errorCode:
"UNAVAILABLE"`), and `tools/result` + the next model request keep the original
output (spill-bounded, not a pointer). `tessera_probe` itself is not called in
that plan because it would fail against the unreachable service.

### P-04 — `ctx_execute` execution/sandbox decision

Read-only source review on 0.3.0-rc.4:

- `dsh-sandbox/src/index.ts`: `ctx.sandbox.confine(argv, policy, signal)` wraps
  exact argv under a per-call `SandboxPolicy`; it must fail closed
  (`SANDBOX_UNAVAILABLE`) and silent unconfined passthrough is forbidden.
  `SandboxEnforcement` is `'full' | 'partial'`; the Windows ACL runner is
  documented partial.
- `dsh-sandbox-policy/src/index.ts`: `ctx.sandboxPolicy.resolve(request)` owns
  the per-session mode/workspace root; consumers must resolve per execution.
- `dsh-subprocess` is a separate runtime seam; `dsh-ptc-runtime` (Node PTC) is
  the confined program runtime, and `dsh-tool-registry-ptc` already runs
  sub-tools inside it.
- A probe-owned `ctx_execute` would have to resolve the session policy, refuse
  `danger-full-access` unless explicitly privileged, call `ctx.sandbox.confine`
  for its exact argv, spawn via `ctx.subprocess`, and handle partial
  enforcement. Wiring and live-proving that (especially under the Windows ACL
  runner) is not achievable in this lane's no-live-run constraint; offering an
  unconfined tool would bypass the sandbox.

**Decision (option c, narrowed):** no execution tool is registered. Config
`execToolEnabled` defaults `false`; `true` is **refused at plugin activation**
(`tessera-dsh-probe: execToolEnabled is refused — ...`) before any tool or
listener is registered. `plugin/apply` and the report record `executionTool:
"disabled"`, `executionDecision: "disabled-by-default"`, and the reason. No
code path can run a command.

**Unproved / what a future `ctx_execute` must prove:** (1) resolving the
session's `SandboxPolicy` at call time (`ctx.sandboxPolicy.resolve`); (2)
`ctx.sandbox.confine` wrapping the exact argv and failing closed when no backend
is usable; (3) spawning via `ctx.subprocess` (or reusing the confined PTC
runtime) and forwarding cancellation; (4) denial/runner-failure classification
using `ConfinedArgv.denialSignatures`/`runnerFailureRules`; (5) behaviour under
the partial Windows ACL runner and any escalation/approval path; (6) that no
unconfined fallback exists when confinement is unavailable.

**W-P04 live check (no model call needed):**

```powershell
$root = Join-Path $env:TEMP 'tessera-dsh-probe-rc4'
$cfg  = (Resolve-Path '.\docs\probe\evidence\configs').Path
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_DIR = Join-Path $root 'p04-positive'
# Positive: plugin/apply records executionTool=disabled; offered tools exclude any exec tool.
dsh --profile probe --patch (Join-Path $cfg 'mock-profile.patch.yml') --help > $null
Get-Content (Join-Path $env:TESSERA_PROBE_DIR 'observations.jsonl') | Select-Object -First 1

# Negative: execToolEnabled: true must be refused instead of registering an exec tool.
$env:TESSERA_PROBE_DIR = Join-Path $root 'p04-negative'
dsh --profile probe --patch (Join-Path $cfg 'mock-profile.patch.yml') --patch (Join-Path $cfg 'probe-exec-enabled.patch.yml') --help
$exitCode = $LASTEXITCODE
Write-Output "negative exit=$exitCode"
Test-Path (Join-Path $env:TESSERA_PROBE_DIR 'observations.jsonl')   # expect False (no plugin/apply)
```

Record the positive `plugin/apply` (`executionTool: "disabled"`,
`executionDecision: "disabled-by-default"`) and the negative outcome in
`WALK-P04.md`. **Negative acceptance:** the probe is not a required startup
entry, so the activation refusal may surface either as a **nonzero exit** or
as an **activation warning naming `tessera_probe`/`execToolEnabled`/refused
with exit 0** — accept either, and record the actual exit code and the exact
stderr line. Require both: (a) no `plugin/apply` observation was written for
the negative run (the refusal happens before the observer is created), and (b)
no execution tool is offered (native mock run request 1 `tools` list remains
the baseline 25 tools and contains no `tessera_probe_exec`/exec tool). The
`tests/followup.test.ts` P-04 tests assert activation throws and registers zero
tools/listeners in the fake-context path.

### P-05 — DSH data-directory helper

- Supported helper: `@deepseek-ai/dsh-home-paths` (`resolveDshHome`, `dshPath`,
  `dshHomePath`), used by shipped plugins such as `dsh-credentials-local` and
  `dsh-skill-filesystem`. Plugin-owned durable state belongs under the `state`
  category: `dshPath({ category: 'state' }, '<owner>')` →
  `<DSH_HOME>/state/<owner>`; `DSH_HOME` defaults to `~/.dsh`; an empty or
  whitespace `DSH_HOME` is treated as unset; `~`/`~/` expands to the OS home.
- The self-contained bundle does not import `@deepseek-ai/*`, so
  `src/index.ts` applies the same documented rule locally for
  `state/tessera-dsh-probe`. Precedence: `observationDir` (config) >
  `$TESSERA_PROBE_DIR` > `<DSH_HOME>/state/tessera-dsh-probe` (fallback
  `~/.dsh/state/tessera-dsh-probe`). `plugin/apply` records
  `observationDirSource` (`config`/`env`/`dsh-state`).
- No writes outside the resolved observation directory/isolated profile.
- **Known difference from the DSH helper:** this local mirror trims the
  `DSH_HOME` value before resolving; `@deepseek-ai/dsh-home-paths`
  `resolveDshHome` treats a whitespace-only value as unset but passes a
  non-empty value with surrounding spaces through `resolve` untrimmed. Normal
  isolated-home values (no surrounding spaces) behave identically; the
  difference is recorded, not worth a runtime dependency. Small helper
  duplication (`boundText`/`boundField`, `safeString`) is also intentional
  local scope, not a shared module.

**W-P05 live recipe (uses the common isolated home; do not point at a new home):**

```powershell
# Prerequisite: the common W-P01 setup created $root/dsh-home and installed the
# plugin into the `probe` profile. Reuse that home; only unset the explicit
# observation dir so the DSH state default applies.
$root = Join-Path $env:TEMP 'tessera-dsh-probe-rc4'
$cfg  = (Resolve-Path '.\docs\probe\evidence\configs').Path
$env:DSH_HOME = Join-Path $root 'dsh-home'
Remove-Item Env:TESSERA_PROBE_DIR -ErrorAction SilentlyContinue
$env:TESSERA_PROBE_LLM_KEY = 'probe-dummy-key'
# Load proof without a model call (boots the app and applies plugins):
dsh --profile probe --patch (Join-Path $cfg 'mock-profile.patch.yml') --help > $null
$expected = Join-Path $env:DSH_HOME 'state\tessera-dsh-probe\observations.jsonl'
Test-Path $expected
Get-Content $expected | Select-Object -First 1   # observationDirSource: dsh-state ; observationDir: ...\state\tessera-dsh-probe
```

Acceptance: the file exists under `<DSH_HOME>/state/tessera-dsh-probe/` (here
`$root/dsh-home/state/tessera-dsh-probe/`), not under
`%TEMP%\tessera-dsh-probe` or the OS temp root; `plugin/apply` shows
`observationDirSource: "dsh-state"` and the resolved path; nothing is written
under the active desktop profile. Explicit `TESSERA_PROBE_DIR`/`observationDir`
still override (unit-tested and recorded as `env`/`config`).

### P-06 — tool schema token cost

- `src/schema-cost.ts` measures the projected model-facing schema surface
  `{ name, description, parameters }` (what DSH sends to the model; output
  schema and host metadata are not sent): exact `chars`, exact UTF-8 `bytes`,
  and `estimatedTokens = ceil(bytes / 4)` (`estimateMethod:
  "utf8-bytes-div-4"`). No tokenizer dependency.
- `plugin/apply` and `tessera_probe_report` record `toolSchemaCosts` for
  `tessera_probe` and `tessera_probe_report` (the report tool's own schema
  includes the new report fields and is measured after it is built), plus
  `toolSchemaTotalChars/Bytes/EstimatedTokens` and `toolSchemaEstimateMethod`.
- `scripts/mock-llm-server.mjs` now records, for every model request, the
  exact serialized bytes of every offered tool object plus probe-tool details
  (`toolSchemaTotalChars/Bytes/EstimatedTokens`, `probeToolSchemas`), so the
  coordinator can measure real payload schema cost from the mock request log
  without new dependencies.
- Method for the coordinator: run the same mock-backed native run **with** the
  probe bundle and once **without** it (a second isolated profile created from
  the same `headless` template and not given `tessera-dsh`), then compare
  `toolSchemaTotalBytes` in the first request log of each. The difference is
  the actual schema cost the probe adds; `probeToolSchemas` gives the exact
  per-tool bytes (the mock's serialized OpenAI tool wrapper is larger than the
  probe's local `{name,description,parameters}` projection, so prefer the
  payload delta for "actual" cost and the local estimate for quick checks).
  Token counts are estimates (`ceil(bytes/4)`); use a tokenizer offline if an
  exact count is required.

**W-P06 live recipe:**

```powershell
$root = Join-Path $env:TEMP 'tessera-dsh-probe-rc4'
$cfg  = (Resolve-Path '.\docs\probe\evidence\configs').Path
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_LLM_KEY = 'probe-dummy-key'
Remove-Item Env:TESSERA_PROBE_URL, Env:TESSERA_PROBE_TOKEN -ErrorAction SilentlyContinue
# T1: mock (fresh log), T2: native run as in W-P01.
$env:MOCK_LLM_PORT = '17991'; $env:MOCK_LLM_LOG = Join-Path $root 'p06-mock.jsonl'
Remove-Item Env:MOCK_LLM_PLAN -ErrorAction SilentlyContinue
node .\packages\dsh\scripts\mock-llm-server.mjs
# T2:
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_DIR = Join-Path $root 'p06-native'
dsh --profile probe --patch (Join-Path $cfg 'mock-profile.patch.yml') --json "Run the Tessera probe and report the result."
# Extract measurements:
Get-Content (Join-Path $root 'p06-mock.jsonl') | ForEach-Object { $_ | ConvertFrom-Json } |
  Where-Object { $_.request -eq 1 } |
  Select-Object toolCount, toolSchemaTotalChars, toolSchemaTotalBytes, toolSchemaTotalEstimatedTokens, probeToolSchemas
```

Acceptance: request 1 log has `toolCount`, exact schema bytes/token estimate,
and `probeToolSchemas` for `tessera_probe` and `tessera_probe_report`. Do
**not** expect the local `plugin/apply`/report `toolSchemaCosts` bytes to equal
the mock wire bytes: the local measurement covers only DSH's projected
`{name,description,parameters}` surface, while the mock log measures the full
serialized OpenAI tool wrapper `{type:'function',function:{...}}` the model
actually receives (larger). Report both as separate measures: local projection
estimate for quick checks, and the **payload delta** (probe-present profile
minus probe-less baseline profile, same mock run) as the actual added schema
cost to record in `WALK-P06.md`.

### P-07 — remote-mode edge cases

- PTC + remote: the PTC registry dispatches `tessera_probe` as a nested call
  (`exec.parent` set); the tool definition and `CoreBridge` are the same
  objects, so remote selection applies unchanged. `tool/execute` now records
  `nested: true` and `coreMode`. Fake-context test drives the registered tool
  with `parent` set and stubbed `fetch`; verifies `mode=remote`, ingest+search
  URLs, bearer header, body, and `nested` observation.
- Typed failures: `createRemoteTessera` already maps envelopes to
  `TesseraError` (e.g. `FORBIDDEN`) and transport errors to
  `TesseraError('UNAVAILABLE', retryable: true)` (source read; no
  client/core change). `tools.ts` records `errorName`, `errorCode`,
  `retryable` on `tool/execute` exit; the probe rethrows the typed error so DSH
  reports a normal tool failure (`isError`) while hooks, report, and host
  behavior stay intact. With replacement enabled, a large successful result
  whose remote ingest fails returns the original decision unchanged (fail-open;
  `tools/replace`: `ingest-failed`, `errorCode`).
- No new tools are added; remote failure is a single tool-call failure, not a
  plugin failure.

**W-P07 live recipes (service on `127.0.0.1:8797`, test token):**

```powershell
$root = Join-Path $env:TEMP 'tessera-dsh-probe-rc4'
$cfg  = (Resolve-Path '.\docs\probe\evidence\configs').Path
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_LLM_KEY = 'probe-dummy-key'
# T1: service (test-only token):
$env:TESSERA_TOKEN = 'tessera-probe-test-token'; $env:TESSERA_PORT = '8797'; $env:TESSERA_HOST = '127.0.0.1'
node .\packages\service\lib\cli.js
```

(a) **PTC + remote** — mock on port `17992` with `ptc-remote-plan.json` and
`ptc-profile.patch.yml`; remote env + `TESSERA_PROBE_DIR=...\p07-ptc-remote`:

```powershell
# T2:
$env:MOCK_LLM_PORT = '17992'; $env:MOCK_LLM_PLAN = Join-Path $cfg 'ptc-remote-plan.json'; $env:MOCK_LLM_LOG = Join-Path $root 'p07-ptc-remote-mock.jsonl'
node .\packages\dsh\scripts\mock-llm-server.mjs
# T3:
$env:DSH_HOME = Join-Path $root 'dsh-home'; $env:TESSERA_PROBE_DIR = Join-Path $root 'p07-ptc-remote'
$env:TESSERA_PROBE_URL = 'http://127.0.0.1:8797'; $env:TESSERA_PROBE_TOKEN = 'tessera-probe-test-token'
dsh --profile probe --patch (Join-Path $cfg 'ptc-profile.patch.yml') --json "Call run_code to probe the remote Tessera service and report." > (Join-Path $root 'p07-ptc-remote.jsonl')
```

Accept: exit 0; mock request 1 offers only `run_code`; observations
`tool/execute` exit `nested: true`, `coreMode: "remote"`, artifact id; remote
service `get`/`search` finds artifact `origin.sessionId` = DSH agent id,
`source.callId` = sub-call id; report `coreMode: remote`; token absent.

(b) **Wrong token (auth failure)** — service running; start a **fresh** mock on
`17991` with the default plan and a fresh log (the mock plan counter is
process-global; restart it for each sub-run); env
`TESSERA_PROBE_TOKEN='wrong-token'`:

```powershell
# T2 (fresh mock for sub-run b):
$env:MOCK_LLM_PORT = '17991'; $env:MOCK_LLM_LOG = Join-Path $root 'p07-wrong-token-mock.jsonl'
Remove-Item Env:MOCK_LLM_PLAN -ErrorAction SilentlyContinue
node .\packages\dsh\scripts\mock-llm-server.mjs
# T3:
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_URL = 'http://127.0.0.1:8797'; $env:TESSERA_PROBE_TOKEN = 'wrong-token'; $env:TESSERA_PROBE_DIR = Join-Path $root 'p07-wrong-token'
$env:TESSERA_PROBE_LLM_KEY = 'probe-dummy-key'
dsh --profile probe --patch (Join-Path $cfg 'mock-profile.patch.yml') --json "Run the Tessera probe and report the result." > (Join-Path $root 'p07-wrong-token.jsonl')
```

Accept: the `tessera_probe` tool result is an error carrying `FORBIDDEN`
(`invalid bearer token`); observations `tool/execute` exit `ok: false`,
`errorName: "TesseraError"`, `errorCode: "FORBIDDEN"`, `retryable: false`;
`tessera_probe_report` still runs successfully; DSH exit 0 if the mock plan
still returns the final text (the host process stays intact); `wrong-token`
never appears in observations or the report.

(c) **Unreachable service (network failure)** — no service on `8799`; restart
the mock again on `17991` with a fresh log (or use another port and matching
`mock-profile` baseURL; the fresh process resets the plan counter), env
`TESSERA_PROBE_URL='http://127.0.0.1:8799'`, token any non-empty value:

```powershell
# T2 (fresh mock for sub-run c):
$env:MOCK_LLM_PORT = '17991'; $env:MOCK_LLM_LOG = Join-Path $root 'p07-unreachable-mock.jsonl'
Remove-Item Env:MOCK_LLM_PLAN -ErrorAction SilentlyContinue
node .\packages\dsh\scripts\mock-llm-server.mjs
# T3:
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_URL = 'http://127.0.0.1:8799'; $env:TESSERA_PROBE_TOKEN = 'unreachable-token'; $env:TESSERA_PROBE_DIR = Join-Path $root 'p07-unreachable'
$env:TESSERA_PROBE_LLM_KEY = 'probe-dummy-key'
dsh --profile probe --patch (Join-Path $cfg 'mock-profile.patch.yml') --json "Run the Tessera probe and report the result." > (Join-Path $root 'p07-unreachable.jsonl')
```

Accept: tool error `UNAVAILABLE` (the probe's `remoteTimeoutMs`, default 5000
ms, bounds any timeout path; unreachable loopback usually fails immediately);
observations `tool/execute` exit `errorName: "TesseraError"`, `errorCode:
"UNAVAILABLE"`, `retryable: true`; report still succeeds with `coreMode:
remote`; host hooks unaffected. For the replacement fail-open live path, use
the `replace-failopen-plan.json` recipe in P-03 with `probe-replace.patch.yml`
and this unreachable URL (fresh mock again).

### Live-confirmed vs source-confirmed vs unverified (follow-up rows)

**Live-confirmed for the new work:** nothing yet — the coordinator's W-P01…W-P07
walks are owed. Coordinator pre-check on rc.4: baseline native/PTC/remote exit
0 with unchanged spill behavior (60,000 → 49,932); `dsh plugin add` accepted
`^0.3.0-rc.3`.

**Source-confirmed on DSH 0.3.0-rc.4 (read-only):** `Agent.inject(UserMessage)`
shape and `agent/created` payload/source union; `UserMessage` structural shape
and inbox id-only validation; `PostToolDecision` content/value exclusivity and
pipeline application; spill-policy prepend + post-`next()` bounding and PTC
text-only skip; PTC program receives `value`, durable dispatch copy receives
`content`; cordis `prepend` unshift/outermost-first waterfall; sandbox/policy/
subprocess/PTC runtime surface; `dsh-home-paths` state-category convention;
`engines.dsh` evaluator semantics; remote `TesseraError` mapping in the client.

**Fake-context/unit/typecheck/build verified (this lane):** all P-02…P-07
behaviors plus the review-fix delta (allowlist semantics, pointer bound,
multi-block counts, empty-callId dedupe, read-back recovery fields, remote
timeout wiring, manifest guard); see `packages/dsh/README.md` and the tests;
**52 tests across 5 files** pass; typecheck and build exit 0.

**Unverified / owed:**

- All W-P01…W-P07 live walks and their `WALK-*.md` evidence (including the
  PTC+replacement variant and the model-visible resume-note assertion in W-P02).
- `clear` and `compact` `agent/created` sources live (no emitting path found in
  installed rc.4 packages; fake-context covered only).
- Live duplicate-avoidance on repeated `agent/created` for the same id within
  one process (unit-tested). Cross-process duplicates are **not** prevented:
  each new `dsh` process (fresh start or resume) injects once for its own agent
  creation; this is a documented limit, not a persistence defect in Phase 0.
- Live fail-open of replacement against an unreachable remote (unit-tested;
  optional `replace-failopen-plan.json` recipe).
- Live wrong-token/unreachable/PTC+remote combinations (recipes above; not run
  by the lane).
- A confined `ctx_execute` runner (P-04 decision leaves it for a later phase;
  unproved items listed under P-04).
- Hosted cloud deployment (OPS-01, owner-only) and real LLM provider behavior.

### Follow-up evidence files added

- [`evidence/configs/probe-replace.patch.yml`](./evidence/configs/probe-replace.patch.yml)
  — row override enabling `replaceLargeResults` with preview limits (all tools).
- [`evidence/configs/probe-replace-tools.patch.yml`](./evidence/configs/probe-replace-tools.patch.yml)
  — row override enabling replacement only for the probe tools (PTC+replacement
  variant of W-P03; outer `run_code` stays intact).
- [`evidence/configs/probe-inject.patch.yml`](./evidence/configs/probe-inject.patch.yml)
  — row override enabling `injectResumeNote` with a bounded note.
- [`evidence/configs/probe-exec-enabled.patch.yml`](./evidence/configs/probe-exec-enabled.patch.yml)
  — negative check: `execToolEnabled: true` must be refused.
- [`evidence/configs/replace-plan.json`](./evidence/configs/replace-plan.json)
  — mock plan: padded `tessera_probe`, report, final text (W-P03).
- [`evidence/configs/replace-failopen-plan.json`](./evidence/configs/replace-failopen-plan.json)
  — mock plan: `pwsh` large output + report (replacement fail-open check).
- [`evidence/configs/inject-plan.json`](./evidence/configs/inject-plan.json)
  — 4-step plan: report+text for a fresh run and for the resume run (W-P02).
- [`evidence/configs/ptc-remote-plan.json`](./evidence/configs/ptc-remote-plan.json)
  — `run_code` program calling the probe and report against the remote service
  (W-P07).
