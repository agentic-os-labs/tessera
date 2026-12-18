# DSH probe findings — Tessera Phase 0

Date: 2026-12-18
Harness: DeepSeek Harness `0.3.0-rc.3` (`dsh --version` → `0.3.0-rc.3`)
Repository: `C:\Workspace\agentic-os-labs\tessera` (the lead brief said `agenticos-labs`; the actual checkout is `agentic-os-labs`)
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

Source-confirmed but not live-tested: real LLM provider behavior, approval /
deny pre-execute outcomes, `post-execute` block or content replacement, non-
`startup` `agent/created` sources, `agent.inject`, remote network/auth
failures live, and PTC combined with remote mode.

## Files built

| Path | Purpose |
|---|---|
| [`packages/dsh/package.json`](../../packages/dsh/package.json) | `@agenticos/tessera-dsh`, `private`, ESM, `dsh.bundle.patch`, `engines.dsh: ^0.3.0-rc.3`; core and client are `workspace:*` **devDependencies** only (bundled at build time) |
| [`packages/dsh/cordis.patch.yml`](../../packages/dsh/cordis.patch.yml) | Bundle row `tessera-dsh-probe`, config `captureArguments/observeOuter/observeResult`; commented optional `remoteUrl`/`remoteToken` |
| [`packages/dsh/tsconfig.json`](../../packages/dsh/tsconfig.json) | Typecheck config for src + tests |
| [`packages/dsh/scripts/build.mjs`](../../packages/dsh/scripts/build.mjs) | esbuild build + self-contained bundle checks |
| [`packages/dsh/src/index.ts`](../../packages/dsh/src/index.ts) | `apply`, config resolution, tool registration, five hook registrations, observations |
| [`packages/dsh/src/tools.ts`](../../packages/dsh/src/tools.ts) | `tessera_probe` and `tessera_probe_report` definitions, schemas, renderers, report summaries |
| [`packages/dsh/src/core-bridge.ts`](../../packages/dsh/src/core-bridge.ts) | Imports `createInMemoryTessera` + version symbols from `@agenticos/tessera-core` and `createRemoteTessera` from `@agenticos/tessera-client`; selects local or remote `Tessera` and runs real `ingest` + `search` |
| [`packages/dsh/src/content.ts`](../../packages/dsh/src/content.ts) | Content block shape stats, spill-notice detection, safe previews |
| [`packages/dsh/src/observe.ts`](../../packages/dsh/src/observe.ts) | In-memory ring + best-effort JSONL append |
| [`packages/dsh/src/types.ts`](../../packages/dsh/src/types.ts) | Local structural types for DSH 0.3.0-rc.3 (no `@deepseek-ai/*` build dependency) |
| [`packages/dsh/tests/plugin.test.ts`](../../packages/dsh/tests/plugin.test.ts) | 17 fake-context unit tests (13 local/hook + 4 remote-mode/config) |
| [`packages/dsh/scripts/mock-llm-server.mjs`](../../packages/dsh/scripts/mock-llm-server.mjs) | Local OpenAI-compatible mock LLM used for the live runs (no external requests) |
| [`packages/dsh/README.md`](../../packages/dsh/README.md) | Usage, config, persistence, limits |
| [`docs/probe/evidence/`](./evidence/) | Captured observations, mock request logs, durable session-event extract, patches/plan, live report output |

Build output: `packages/dsh/lib/index.js` (81,686 bytes after remote-mode
support; `lib/` is git-ignored and generated). The build log reports these
bundled modules:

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
cd C:\Workspace\agentic-os-labs\tessera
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
  `"@agenticos/tessera-dsh": "link:C:/Workspace/agentic-os-labs/tessera/packages/dsh"`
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
cd C:\Workspace\agentic-os-labs\tessera\packages\dsh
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
cd C:\Workspace\agentic-os-labs\tessera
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
cd C:\Workspace\agentic-os-labs\tessera\packages\dsh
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
cd C:\Workspace\agentic-os-labs\tessera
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
cd C:\Workspace\agentic-os-labs\tessera
$env:TESSERA_TOKEN = 'tessera-probe-test-token'
$env:TESSERA_PORT = '8797'
node .\packages\service\lib\cli.js

# Terminal 2: local mock LLM
cd C:\Workspace\agentic-os-labs\tessera\packages\dsh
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
