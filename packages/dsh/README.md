# @agenticos/tessera-dsh

Phase 0 feasibility probe for the DeepSeek Harness (DSH) adapter of Tessera.
It is a **host-only** DSH bundle that proves the core dependency, tool
registration, and tool/agent hook behavior without touching the regular
desktop profile.

Target harness: DSH `0.3.0-rc.3` (`engines.dsh: ^0.3.0-rc.3`).

This is a disposable Phase 0 probe fixture. It intentionally ships no
locale, icon, or detail-document resources (the host-plugin display metadata
checklist allows that for a test fixture), so it is not intended as a
publishable Plugin Manager entry; it is installed into an isolated test
profile through the DSH CLI (`dsh plugin ... add`) or a local directory link.

## What it does

- Bundles the compiled `@agenticos/tessera-core` (`packages/core/lib`) and
  `@agenticos/tessera-client` (`packages/client/lib`) into `lib/index.js`, so
  installing this package directory into a DSH profile does not need a
  workspace link, a published package, or runtime dependencies. Both are
  build-time devDependencies only.
- Supports two interchangeable `Tessera` implementations behind the probe:
  - **local (default):** `createInMemoryTessera()` from
    `@agenticos/tessera-core`;
  - **remote (optional):** `createRemoteTessera()` from
    `@agenticos/tessera-client`, calling the versioned HTTP service at
    `remoteUrl` with `remoteToken`.
- Registers two native tools:
  - `tessera_probe` — runs a real `ingest` + `search` through the selected
    implementation (local core or remote service), returns `coreMode`
    (`local`/`remote`), `remoteUrl`, artifact id / searchable flag / hit
    count, and can append `padChars` of filler to its rendered output to
    exercise DSH result retention. `fail: true` throws an intentional error.
  - `tessera_probe_report` — returns counts by hook, recent observation
    events, and every observed content list where a DSH spill notice was
    detected.
- Registers observe-only, exception-safe listeners:
  - `tools/pre-execute` — records request and decision; always returns
    `next()` unchanged (the probe never adds a denial or approval).
  - `tools/post-execute` — records tool name, `isError`, content block
    types/lengths, and spill-notice flags; returns the `next()` decision
    unchanged. Registered both normally and with `{ prepend: true }` so the
    observed waterfall order is visible.
  - `tools/ptc-dispatch-log` — records the `run_code` sub-dispatch log copy
    shape; returns `next()` content unchanged. Also registered normally and
    prepended.
  - `tools/result` — records the authoritative final result (the reliable
    place to see the spill-bounded model-facing content).
  - `agent/created` — records agent id, source, and session id; never throws
    and never injects.
- Never rewrites content, never blocks, and never injects messages.
  `injectOnCreate` is not implemented (always false); there is no content
  replacement path in the probe.
- Persists observations to a JSONL file. Recording is best-effort: an
  unwritable directory never fails a tool call or agent creation; records
  stay in memory and `tessera_probe_report` still reads them.

## Build, typecheck, test

```powershell
cd C:\Workspace\agentic-os-labs\tessera
pnpm install --filter @agenticos/tessera-dsh
pnpm --filter @agenticos/tessera-dsh typecheck
pnpm --filter @agenticos/tessera-dsh test
pnpm --filter @agenticos/tessera-dsh build
```

`build` runs `scripts/build.mjs` (esbuild) and checks that:

1. `packages/core/lib/*.js` and `packages/client/lib/*.js` were bundled into
   `lib/index.js`;
2. `lib/index.js` has no remaining `@agenticos/tessera-core`,
   `@agenticos/tessera-client`, or `@agenticos/tessera-service` runtime import;
3. the output exports `name`, `inject`, and `apply`.

`lib/` is generated and git-ignored; run `build` before installing the
package into a profile. `scripts/build.mjs` requires `packages/core/lib` and
`packages/client/lib` to exist (`pnpm --filter @agenticos/tessera-core build`
and `pnpm --filter @agenticos/tessera-client build`).

Environment note: esbuild `0.25.12` could not write output files in the
development environment (`Failed to write to output file ... Access is
denied`, even under `%TEMP%`); esbuild `0.28.2` works, so the devDependency is
`^0.28.0`.

## Install into an isolated test profile only

Never install into the regular `desktop` profile for probe work. Point
`DSH_HOME` at a temporary directory and use the CLI's `plugin` command; it
links the local package and adds `@agenticos/tessera-dsh` to
`dsh.profile.bundles`.

```powershell
$root = Join-Path $env:TEMP 'tessera-dsh-probe'
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_DIR = Join-Path $root 'probe-data'
New-Item -ItemType Directory -Force -Path $env:DSH_HOME | Out-Null

# Create a throwaway profile from the shipped headless template.
dsh --profile probe --from-default-profile headless --dump-config > $null

# Link this package and add it to the profile's bundle list.
dsh plugin --profile probe add (Resolve-Path .\packages\dsh).Path

# Verify composition.
dsh --profile probe --dump-config | Select-String -Pattern 'tessera-dsh-probe' -Context 0,5
```

The row comes from this package's `cordis.patch.yml`:

```yaml
- insert:
    - id: tessera-dsh-probe
      name: '@agenticos/tessera-dsh'
      config:
        captureArguments: true
        observeOuter: true
        observeResult: true
```

## Run a real headless probe with a local mock LLM

The live probe in `docs/probe/dsh-probe-findings.md` used a local
OpenAI-compatible mock server so no credentials or paid services were
needed. It is included for reproduction:

```powershell
# Terminal 1: local mock provider (no external requests)
$env:MOCK_LLM_PORT = '17991'
$env:MOCK_LLM_LOG = Join-Path $root 'mock-llm-requests.jsonl'
node .\packages\dsh\scripts\mock-llm-server.mjs

# Terminal 2: headless agent using the mock provider and probe bundle
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_DIR = Join-Path $root 'probe-data'
$env:TESSERA_PROBE_LLM_KEY = 'probe-dummy-key'   # dummy: local mock only
$patch = (Resolve-Path .\docs\probe\evidence\configs\mock-profile.patch.yml).Path
dsh --profile probe --patch $patch --json "Run the Tessera probe and report the result."
```

`mock-profile.patch.yml` points the `llm-pi-ai` provider at
`http://127.0.0.1:17991/v1` and sets `agent-default-model`; it is a `--patch`
overlay and is never written into the regular profile. The mock's default
plan calls `tessera_probe` (with `padChars: 60000`), then
`tessera_probe_report`, then answers.

For the PTC (`run_code`) path, use a second mock on port `17992` with
`MOCK_LLM_PLAN` set to `docs/probe/evidence/configs/ptc-plan.json`, and
`--patch ...\docs\probe\evidence\configs\ptc-profile.patch.yml` (disables
`tool-registry-native`, enables `tool-registry-ptc`; the headless template
disables PTC by default).

## Remote mode (Tessera service hello path)

Local core mode is the default and is unchanged when neither remote setting
is present. To call the Tessera HTTP service instead, set both the URL and
token (row config or environment):

| Config | Environment | Meaning |
|---|---|---|
| `remoteUrl` | `TESSERA_PROBE_URL` | Absolute service base URL, e.g. `http://127.0.0.1:8797` |
| `remoteToken` | `TESSERA_PROBE_TOKEN` | Bearer token; never written to observations, reports, or tool output |

Config values win over environment values independently. Both must resolve to
non-empty strings; if only one half is present the probe stays on the local
core, records a `remoteWarning` in `plugin/apply`, and reports `coreMode:
local`. An invalid URL or empty token when both are present fails plugin
activation with `TesseraError` from `createRemoteTessera`. The token is a
separate option and is never included in the recorded `remoteUrl`.

The probe's `tessera_probe` then runs the same `ingest` + `search` through
`createRemoteTessera`; the service workspace is `ws_dsh_probe`, `sessionId`
is the DSH agent/session id, `principalId` is `dsh_probe`, and `source` is
`{ kind: 'tool', name: 'tessera_probe', callId }`. The returned
`artifactId` can be verified directly with the service's `search`/`get`
operations.

Reproduction (isolated profile; uses the test-only token in the findings):

```powershell
# Terminal 1: local Tessera service
cd C:\Workspace\agentic-os-labs\tessera
$env:TESSERA_TOKEN = 'tessera-probe-test-token'   # test-only value
$env:TESSERA_PORT = '8797'
node .\packages\service\lib\cli.js

# Terminal 2: mock LLM, then headless DSH in remote mode
$root = Join-Path $env:TEMP 'tessera-dsh-probe'
$env:DSH_HOME = Join-Path $root 'dsh-home'
$env:TESSERA_PROBE_DIR = Join-Path $root 'run4-remote'
$env:TESSERA_PROBE_LLM_KEY = 'probe-dummy-key'
$env:TESSERA_PROBE_URL = 'http://127.0.0.1:8797'
$env:TESSERA_PROBE_TOKEN = 'tessera-probe-test-token'
$patch = (Resolve-Path .\docs\probe\evidence\configs\mock-profile.patch.yml).Path
dsh --profile probe --patch $patch --json "Call tessera_probe and tessera_probe_report."
```

The live remote run and direct service verification are recorded in
`docs/probe/dsh-probe-findings.md` and
`docs/probe/evidence/remote-run-*`.

## Configuration

Row config or `TESSERA_PROBE_DIR` environment variable:

| Option | Default | Meaning |
|---|---|---|
| `observationDir` | `$TESSERA_PROBE_DIR`, else `<os tmpdir>/tessera-dsh-probe` | Directory for the JSONL file. Resolved to an absolute path. |
| `fileName` | `observations.jsonl` | Plain file name inside `observationDir`; invalid names fall back to the default. |
| `captureArguments` | `true` | Record a truncated pre-execute argument preview and argument keys. Set `false` to omit argument content. |
| `observeOuter` | `true` | Also register `{ prepend: true }` observers for `tools/post-execute` and `tools/ptc-dispatch-log`. |
| `observeResult` | `true` | Register the `tools/result` final-result observer. |
| `maxPreviewChars` | `160` (40–2000) | Preview/tail truncation length. |
| `maxRecords` | `5000` (100–100000) | In-memory ring capacity; older records are dropped from memory only (the JSONL file keeps them). |
| `remoteUrl` | `$TESSERA_PROBE_URL`, else none | Optional remote service base URL; requires `remoteToken`. |
| `remoteToken` | `$TESSERA_PROBE_TOKEN`, else none | Optional bearer token; never recorded. |

### Persistence

Each observation is one JSON object per line in
`<observationDir>/<fileName>`, e.g.:

```json
{"seq":11,"at":"2026-12-18T15:21:35.929Z","pid":158740,"kind":"tools/result","phase":"final","tool":"tessera_probe","callId":"call_chatcmpl-probe-1","agentId":"session-...","isError":false,"blockTypes":["text"],"textLengths":[49932],"firstTextPreview":"Tessera core probe ok....","lastTextTail":"...tessera_probe.txt. Use read with offset/limit, or grep this path to search within it.)","firstTextHasSpillNotice":true,"anyTextHasSpillNotice":true,"lastTextEndsWithSpillNotice":true}
```

Sequence numbers are monotonic per plugin instance. The report tool reads
the in-memory ring plus the persisted file's line count; `fileLines` and
`total` match when writes succeed and no records were dropped.

### Spill detection

The probe recognizes the DSH spill notice text convention (from
`@deepseek-ai/dsh-spill-policy/src/notice.ts`), e.g.
`(Omitted 10308 bytes. Full formatted result stored at: <locator>. <hint>)`.
It is a text heuristic, not proof of origin. In the live run, the
post-execute observers saw the raw 60,000-character content
(`firstTextHasSpillNotice: false`), while `tools/result` and the next model
request saw the bounded 49,932-character content (spill notice true). The
spill policy is prepended before this bundle and bounds after calling
`next()`; this bundle's own `{ prepend: true }` listeners sit inside it. See
the findings document for the exact evidence.

## Tests

`tests/plugin.test.ts` uses a fake DSH context (no real harness) to verify:

- both tools and all hooks are registered, with the expected prepended
  observers;
- pre-execute records request/decision and returns allow/deny unchanged;
- post-execute records block types, lengths, spill flags, and decisions
  without replacing `next()`;
- `tools/ptc-dispatch-log` records the log copy shape and returns the
  content object unchanged;
- `tools/result` and `agent/created` record the expected fields;
- `agent/created` never throws on a hostile payload and never injects;
- observer failures (unwritable observation dir) and `next()` failures do
  not change pass-through behavior (the latter are recorded and rethrown);
- the bundled core performs a real ingest + search, duplicate ingest
  deduplicates, `padChars` reaches the rendered length, and `fail: true`
  rejects;
- remote mode calls `createRemoteTessera` (stubbed `fetch`): verifies the
  service URLs, `Authorization: Bearer` header, ingest/search bodies,
  `coreMode: remote`, and that the token is absent from observations, report,
  and persisted JSONL; a service error envelope surfaces as a tool failure
  and is recorded; supplying only one remote half stays local and records a
  warning;
- the report tool reads memory and file and lists spill observations.

## Known limits / not verified

- No real LLM provider was called; live runs used the local mock server.
  Real-provider streaming/replay compatibility is unverified.
- Remote mode was live-confirmed only against the local Phase 0 service
  (`node packages/service/lib/cli.js`, in-memory backend, shared test token).
  Network failures/TLS/production auth and PTC + remote combined were not
  live-tested (remote failure mapping is unit-tested).
- The probe cannot observe the post-spill `post-execute` or
  `ptc-dispatch-log` decision because spill policy runs outside it; it
  observes the final result via `tools/result` and the durable session
  events in the evidence. See `docs/probe/dsh-probe-findings.md`.
- No `post-execute` replacement/block behavior, approval/deny path,
  non-`startup` `agent/created` source, or `injectOnCreate` behavior is
  implemented or live-tested.
- Only the local-host default is used; execution-host (`host: 'bound'` /
  explicit host) behavior is unverified.
