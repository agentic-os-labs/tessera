# @agenticos/tessera-dsh

Phase 0 feasibility probe for the DeepSeek Harness (DSH) adapter of Tessera.
It is a **host-only** DSH bundle that proves the core dependency, tool
registration, and tool/agent hook behavior without touching the regular
desktop profile.

Target harness line: **DSH 0.3.0** (current runtime verified against
`0.3.0-rc.4`; `engines.dsh: ^0.3.0-rc.3`). The range accepts `0.3.0-rc.3`,
`0.3.0-rc.4`, `0.3.0`, and `0.3.x`; it rejects `0.1.x`/`0.2.x` and `0.4.0`.
DSH's own compatibility evaluator
(`dsh-app-boot/src/plugin-compatibility.ts`) evaluates `engines.dsh` with
`semver.satisfies(runtimeVersion, range, { includePrerelease: true })`; the
narrow range was verified against that rule and by `dsh plugin add` on
0.3.0-rc.4. There is no back-support to the 0.1/0.2 lines.

**Live verification (2026-12-18):** W-P01…W-P07 all passed on DSH 0.3.0-rc.4
from merged `main` `ddc2875` (isolated `%TEMP%` `DSH_HOME`, mock LLM only,
loopback service): rc.4 baseline, resume-note injection, remote + PTC
replacement, execution-tool refusal, DSH state path, schema-cost delta, and
remote failure edges. Raw evidence:
[`docs/probe/evidence/followup-rc4/`](../../docs/probe/evidence/followup-rc4/README.md).
The original rc.3 runs are recorded in `docs/probe/dsh-probe-findings.md`.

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
- Registers two native tools (and never an execution tool):
  - `tessera_probe` — runs a real `ingest` + `search` through the selected
    implementation (local core or remote service), returns `coreMode`
    (`local`/`remote`), `remoteUrl`, artifact id / searchable flag / hit
    count, and can append `padChars` of filler to its rendered output to
    exercise DSH result retention. `fail: true` throws an intentional error.
  - `tessera_probe_report` — returns counts by hook, recent observation
    events, spill observations, resume-note injection outcomes, result
    replacement outcomes, the execution decision, and probe tool schema cost
    estimates.
- Registers exception-safe listeners:
  - `tools/pre-execute` — records request and decision; always returns
    `next()` unchanged (the probe never adds a denial or approval).
  - `tools/post-execute` — records tool name, `isError`, content block
    types/lengths, and spill-notice flags. Observe-only by default. When
    `replaceLargeResults` is enabled, the **default** listener ingests a
    successful text-only result through the selected core and, only after
    ingest + read-back verification succeeds, returns a bounded
    pointer/preview as `content`; any failure returns the original decision
    unchanged (fail-open). `value` is never replaced. Registered both normally
    and with `{ prepend: true }` (the prepended observer is observe-only).
  - `tools/ptc-dispatch-log` — records the `run_code` sub-dispatch log copy
    shape; returns `next()` content unchanged. Also registered normally and
    prepended.
  - `tools/result` — records the authoritative final result (the reliable
    place to see the spill-bounded model-facing content).
  - `agent/created` — records agent id, source (`startup`/`resume`/`clear`/
    `compact`), and session id; never throws. When `injectResumeNote` is
    enabled, it also queues one bounded user-role notice through
    `Agent.inject`, deduplicated per agent id within one plugin
    instance/process (cross-process duplicates are not prevented); a failure
    is recorded and never fails agent creation.
- Defaults stay observe-only: replacement and resume-note injection are
  config-gated and default `false`. The probe never blocks a tool call and
  never registers an execution tool (P-04 decision, below).
- Persists observations to a JSONL file. Recording is best-effort: an
  unwritable directory never fails a tool call or agent creation; records
  stay in memory and `tessera_probe_report` still reads them.

## Build, typecheck, test

```powershell
cd C:\Workspace\agenticos\tessera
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
New-Item -ItemType Directory -Force -Path $env:DSH_HOME | Out-Null

# Create a throwaway profile from the shipped headless template.
dsh --profile probe --from-default-profile headless --dump-config > $null

# Link this package and add it to the profile's bundle list.
dsh plugin --profile probe add (Resolve-Path .\packages\dsh).Path

# Verify composition.
dsh --profile probe --dump-config | Select-String -Pattern 'tessera-dsh-probe' -Context 0,8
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

The mock log records the offered tool names, the model-visible tool result
size, and — for P-06 — the exact serialized schema size of every offered tool
(`toolSchemaTotalChars`, `toolSchemaTotalBytes`,
`toolSchemaTotalEstimatedTokens`, `probeToolSchemas`). Token figures are the
documented `ceil(UTF-8 bytes / 4)` estimate; chars and bytes are exact.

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

Remote failures are typed: `createRemoteTessera` reconstructs service error
envelopes (`FORBIDDEN`, `UNAVAILABLE`, ...) and maps network/timeout failures
to `TesseraError('UNAVAILABLE', retryable: true)`. The probe records
`errorName`, `errorCode`, and `retryable` on the `tool/execute` exit
observation and rethrows the typed error as a normal DSH tool failure. Hook
listeners keep working and replacement fails open (original result kept).

The probe wires its own short per-request budget (`remoteTimeoutMs`, default
**5000 ms**) into `createRemoteTessera` so a hanging service cannot hold the
host tool result for the client's 30 s default. Each probe operation makes two
requests — `tessera_probe`: ingest + search; replacement: ingest + read-back
`get` — so the worst-case stall is about **2× `remoteTimeoutMs`** (≈10 s with
the default). A read-back failure is recorded as `verification-failed` with
typed `recoveryError*` fields, and replacement still returns the original
result.

Reproduction (isolated profile; uses the test-only token in the findings):

```powershell
# Terminal 1: local Tessera service
cd C:\Workspace\agenticos\tessera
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

The original live remote run and direct service verification are recorded in
`docs/probe/dsh-probe-findings.md` and `docs/probe/evidence/remote-run-*`; the
rc.4 follow-up remote walks (W-P01 remote, W-P03 remote replacement, W-P07
PTC+remote / wrong token / unreachable) are in
[`docs/probe/evidence/followup-rc4/`](../../docs/probe/evidence/followup-rc4/README.md).

## Configuration

Row config or environment:

| Option | Default | Meaning |
|---|---|---|
| `observationDir` | `$TESSERA_PROBE_DIR`, else `<DSH_HOME>/state/tessera-dsh-probe` (`~/.dsh/state/tessera-dsh-probe` when `DSH_HOME` is unset) | Directory for the JSONL file. Resolved to an absolute path. |
| `fileName` | `observations.jsonl` | Plain file name inside `observationDir`; invalid names fall back to the default. |
| `captureArguments` | `true` | Record a truncated pre-execute argument preview and argument keys. Set `false` to omit argument content. |
| `observeOuter` | `true` | Also register `{ prepend: true }` observers for `tools/post-execute` and `tools/ptc-dispatch-log`. |
| `observeResult` | `true` | Register the `tools/result` final-result observer. |
| `maxPreviewChars` | `160` (40–2000) | Preview/tail truncation length. |
| `maxRecords` | `5000` (100–100000) | In-memory ring capacity; older records are dropped from memory only (the JSONL file keeps them). |
| `remoteUrl` | `$TESSERA_PROBE_URL`, else none | Optional remote service base URL; requires `remoteToken`. |
| `remoteToken` | `$TESSERA_PROBE_TOKEN`, else none | Optional bearer token; never recorded. |
| `remoteTimeoutMs` | `5000` (250–60000) | Per-request timeout wired into the remote client (`RemoteCoreOptions.timeoutMs`). Worst-case stall is about 2× this value (tool: ingest + search; replacement: ingest + read-back `get`). |
| `injectResumeNote` | `false` | Queue a bounded resume note via `Agent.inject` on `agent/created` (deduplicated per agent id within one plugin instance/process; failure isolated). |
| `resumeNoteText` | built-in note | Note text; trimmed and bounded to 4000 chars (blank uses the default). |
| `replaceLargeResults` | `false` | Ingest an oversized successful text-only result and return a bounded pointer/preview after ingest + read-back verify; fail-open, never replaces `value`. |
| `replaceMinChars` | `4000` (500–1000000) | Minimum total text characters for replacement. |
| `replacePreviewChars` | `480` (80–4000) | Preview length embedded in the returned pointer; the whole pointer block is capped at `replacePreviewChars + 1024`. |
| `replaceToolNames` | all tools | Tool names eligible for replacement. Omitted/null = every tool; an explicit list restricts to those names; `[]` or only blank names = **none**. |
| `execToolEnabled` | `false` | P-04 privileged opt-in. `true` is **refused** at activation; no execution tool is ever registered. |

### Persistence

Observations are one JSON object per line in `<observationDir>/<fileName>`.
The default directory follows DSH's state category layout:
`<DSH_HOME>/state/tessera-dsh-probe` (mirroring
`dshPath({ category: 'state' }, 'tessera-dsh-probe')` from
`@deepseek-ai/dsh-home-paths`; `DSH_HOME` defaults to `~/.dsh`). The
self-contained bundle does not import `@deepseek-ai/*`, so it applies the same
resolution rule locally. `observationDir` and `TESSERA_PROBE_DIR` remain
explicit higher-precedence overrides, and `plugin/apply` records
`observationDirSource` (`config`/`env`/`dsh-state`) plus the resolved path.
No writes happen outside the configured directory or the isolated DSH home.

Sequence numbers are monotonic per plugin instance. The report tool reads
the in-memory ring plus the persisted file's line count; `fileLines` and
`total` match when writes succeed and no records were dropped.

### Spill detection

The probe recognizes the DSH spill notice text convention (from
`@deepseek-ai/dsh-spill-policy/src/notice.ts`), e.g.
`(Omitted 10308 bytes. Full formatted result stored at: <locator>. <hint>)`.
It is a text heuristic, not proof of origin. In the live rc.3 runs and the
coordinator's rc.4 walks (W-P01, W-P03), the post-execute observers saw the raw
60,000-character content (`firstTextHasSpillNotice: false`), while with
replacement off `tools/result` and the next model request saw the bounded
49,932-character content (spill notice true); with replacement on (W-P03) the
995-char pointer reached the model with no spill. The spill policy is prepended
before this bundle and bounds after calling `next()`; this bundle's own
`{ prepend: true }` listeners sit inside it. See the findings document for the
exact evidence.

## Result replacement (P-03)

Enabled with `replaceLargeResults: true`. The probe's **default**
(non-prepended) `tools/post-execute` listener is the one that replaces content:

- It calls `next()` first and only acts on a plain `accept` decision (no
  prior `content`/`value` override), a non-error result whose content is
  non-empty and text-only, a tool allowed by `replaceToolNames` (omitted = all;
  explicit `[]` or only blank names = none), and total text of at least
  `replaceMinChars`.
- It ingests the complete text through the selected core bridge (`captureText`)
  and reads the artifact back with `get`; the pointer is returned only when
  the ingest is searchable and the read-back blocks match exactly.
- The pointer is a single strictly bounded text block beginning
  `[Tessera artifact]` with artifact id, workspace, mode, stored size (chars
  and UTF-8 bytes summed over the stored blocks), and a preview bounded to
  `replacePreviewChars`. Tool/call/URL/id fields are bounded and the whole
  block is capped at `replacePreviewChars + 1024` (`POINTER_OVERHEAD_MAX_CHARS`).
- On any failure (ingest error, non-searchable, read-back verification
  failure/mismatch, exception) it returns the **original decision object**
  unchanged. Small, error, and non-text (image/structured) results are
  preserved. Read-back failures record `verification-failed` with typed
  `recoveryError`/`recoveryErrorName`/`recoveryErrorCode`/`recoveryRetryable`
  fields. `value` is never replaced — including for PTC nested calls, where
  the program receives `result.value` unchanged while the `content` projection
  (the durable `tool/ptc-dispatch` log copy and what the program's `inspect()`
  displays) becomes the pointer.
- It is idempotent per call when `callId` is non-empty: a second pass returns
  the original decision, and an already-replaced decision is left unchanged. An
  empty `callId` is not used as a dedupe key, so distinct calls are not
  collapsed.
- Because the default listener is inside any enclosing spill policy, its
  small pointer is what spill sees; a pointer under budget passes through
  unchanged. This holds whether spill is outside the prepended observer or
  between the prepended observer and the default listener.

`projectContent`/`finalizeContent` were rejected for this: both are
synchronous, and `finalizeContent` runs after post-execute policy (too late to
cooperate with spill); `tools/ptc-dispatch-log` only changes the durable PTC
log copy; replacing `value` would re-render the canonical value and break PTC.

## Resume-note injection (P-02)

Enabled with `injectResumeNote: true`. On every `agent/created` event the probe
builds a frozen user-role notice message
`{ id, role: 'user', content: [{ type: 'text', text }], source: { kind:
'tessera-probe', form: 'notice', summary } }` (the same structural shape DSH's
own `createUserMessage` produces; producer source kinds are merge-extensible)
and calls `agent.inject(message)`. It is bounded to 4000 chars, deduplicated
per agent id **within one plugin instance/process** (a repeated creation for
the same id in that process records `injectFailure: 'already-injected'` and
does not inject again), and wrapped so a throwing or missing injector is
recorded (`injectFailure`) without failing agent creation. Cross-process
duplicates are **not** prevented: each new `dsh` process (fresh start or
`--session-id` resume) creates the agent again and injects once for that
creation, which is the intended resume-note behavior; there is no
persistence-backed dedupe in Phase 0. The observation records `agentId`,
`source`, `injected`, `injectAttempted`, `injectFailure`, `injectDuplicate`,
`injectNoteChars`, and `injectNoteSource`. Default is off
(`injectFailure: 'disabled'`). `scripts/mock-llm-server.mjs` records bounded
`userMessageTexts` previews (first 320 chars per user message, never the
Authorization header/token); W-P02 used that to confirm the note reached the
model in both the startup (request 1) and resume (request 3) requests, absent
from the baseline.

## Execution/sandbox decision (P-04)

**Decision: disabled by default; no execution tool is registered; an explicit
`execToolEnabled: true` is refused at activation.**

DSH exposes `ctx.sandbox.confine(argv, policy, signal)` (fails closed with
`SANDBOX_UNAVAILABLE`, no unconfined passthrough), `ctx.sandboxPolicy.resolve()`
for the per-session policy, `ctx.subprocess`, and the confined Node PTC
runtime. A probe-owned `ctx_execute` would have to resolve the session's
sandbox policy and spawn only the confined argv; wiring and live-proving that
(including the documented partial Windows ACL enforcement) is not achievable
without a live run, and offering an unconfined tool would bypass the sandbox.
The probe therefore exposes no execution tool; `plugin/apply` and the report
record `executionTool: 'disabled'`, `executionDecision: 'disabled-by-default'`,
and the reason. What remains unproved is listed in the findings (P-04).

## Tool schema token cost (P-06)

`plugin/apply` and `tessera_probe_report` include `toolSchemaCosts` for the
registered probe tools: compact JSON of `{ name, description, parameters }`
(DSH's projected model-facing surface), with exact `chars` and UTF-8 `bytes`
and `estimatedTokens = ceil(bytes / 4)` (`toolSchemaEstimateMethod:
'utf8-bytes-div-4'`). This is an estimate, not a tokenizer count. It measures
only the projected surface; the model payload carries a larger OpenAI tool
wrapper, so do **not** expect these bytes to equal the request-log wire bytes.
To measure actual payload cost, `scripts/mock-llm-server.mjs` records the
serialized schema size of every offered tool in each model request
(`toolSchemaTotalChars/Bytes`, `toolSchemaTotalEstimatedTokens`,
`probeToolSchemas`); compare a run with the probe to a probe-less baseline
profile to get the added cost (the payload delta). No new runtime dependency is
introduced.

## Tests

`tests/plugin.test.ts` (17 tests) uses a fake DSH context (no real harness) to
verify the original observe-only contract: registrations, pass-through,
exception safety, config, tool schemas/report, local/remote mode resolution,
and token redaction.

`tests/followup.test.ts` (21 tests) covers the follow-up rows:

- P-02: note injected with the expected user-message shape and outcome
  observation; duplicate-free per agent id within one process;
  failure/hostile-payload isolation; note bound and
  `startup`/`resume`/`clear`/`compact` sources; default off.
- P-03: pointer after ingest, bounded size/preview, value not replaced;
  small/error/non-text/policy-overridden preservation with original decision
  identity; PTC nested value untouched; remote ingest + read-back verification;
  fail-open on ingest failure; idempotence; spill cooperation in both
  composition orders; tool allowlist.
- P-04: no execution tool; disabled-by-default record; `execToolEnabled: true`
  refused without registering or listening.
- P-05: DSH home state default, explicit overrides, blank/tilde `DSH_HOME`,
  and real write under the state path.
- P-06: apply/report schema cost fields and estimator consistency.
- P-07: PTC nested call through the remote bridge; auth failure typed
  `FORBIDDEN` with `errorCode` recorded and hooks intact; network failure
  typed `UNAVAILABLE` and replacement fails open.

`tests/schema-cost.test.ts` (4 tests) unit-tests the estimator, UTF-8 byte
measurement (including multibyte text), and totals.

`tests/review-fixes.test.ts` (8 tests) guards the review-fix behaviors:
`replaceToolNames` omitted vs `[]`/blank semantics; strictly bounded pointer
with oversized tool/call fields; multi-block char/byte consistency; empty-
`callId` dedupe non-collision; `remoteTimeoutMs` default/clamp/record and
client wiring (hanging ingest fails `UNAVAILABLE` after the configured budget);
read-back `get` failure recorded as `verification-failed` with typed
`recoveryError*`; read-back timeout bounded by `remoteTimeoutMs` with
fail-open.

`tests/package.test.ts` (2 tests) guards the manifest: `engines.dsh` is pinned
to `^0.3.0-rc.3` (current 0.3.0 line only; no 0.1/0.2/`<0.4.0-0` widening), the
package stays private and ESM, and it has no runtime dependencies (`core` and
`client` remain `workspace:*` devDependencies).

Total: **52 tests across 5 files**.

## Known limits / not verified

- **Live walks:** P-01…P-07 were live-walked on DSH 0.3.0-rc.4 from merged
  `main` `ddc2875` — W-P01…W-P07 all PASS
  ([`followup-rc4/`](../../docs/probe/evidence/followup-rc4/README.md)). The
  original baseline live evidence was collected on DSH 0.3.0-rc.3.
- **Hosted deployment (`OPS-01`):** not done; owner-only provider/credential
  decision. The only open Gate G0 item.
- Resume-note dedupe is per plugin instance/process only; cross-process
  duplicates are not prevented (each new `dsh` process injects once on its
  agent creation; W-P02 observed startup and resume each inject once). No
  persistence-backed dedupe exists in Phase 0.
- `remoteTimeoutMs` bounds each remote request, not a whole operation:
  worst-case stall is about 2× `remoteTimeoutMs` (ingest + search for the tool;
  ingest + read-back `get` for replacement). The default 5000 ms bounds those
  two-request paths to about 10 s; the client's 30 s default is not used.
  W-P07's unreachable run failed immediately (`Tessera service is unreachable
  ... fetch failed`; ~4 ms between `tool/execute` enter/exit, `UNAVAILABLE`,
  retryable), so the 5,000 ms timeout path was **not exercised live** (the
  whole `dsh` invocation wall time was ~5,034 ms, not the tool call). A
  black-holed (accept-but-never-respond) endpoint was not live-run;
  hanging-ingest/read-back timeout paths are unit-tested.
- PTC nested replacement was live-confirmed in W-P03: `isPtc:true`, pointer
  974, the durable `tool/ptc-dispatch` log copy and inspect output carry the
  pointer, and the outer `run_code` was not replaced by the probe. The
  program's canonical `value` preservation is source-confirmed only; the live
  walk does not independently read `value`. The local-mode PTC artifact is
  gone after process exit (Phase 0 in-memory store).
- No real LLM provider was called; live runs used the local mock server.
  Real-provider streaming/replay compatibility is unverified.
- Remote mode was live-confirmed only against the local Phase 0 service
  (`node packages/service/lib/cli.js`, in-memory backend, shared test token):
  rc.3 baseline plus W-P01 remote, W-P03 remote replacement, and W-P07
  PTC+remote, wrong-token (`FORBIDDEN`, non-retryable) and immediate
  unreachable (`fetch failed`; `UNAVAILABLE`, retryable, ~4 ms tool call) on
  rc.4. Network/TLS/production auth and any hosted deployment remain
  unverified.
- `clear` and `compact` are in DSH's `SessionStartSource` union, but no live
  creation path in the installed 0.3.0-rc.4 packages was found that emits them
  (the running paths emit `startup`/`resume`, both live-confirmed in W-P02).
  The listener handles all four and fake-context tests cover all four; live
  evidence for `clear`/`compact` is not obtainable from the headless profile
  and remains unproved.
- The probe cannot observe the post-spill `post-execute` or
  `ptc-dispatch-log` decision because spill policy runs outside it; it
  observes the final result via `tools/result`. Replacement returns a small
  pointer, so it is not re-bounded by spill (W-P03: the 995-char pointer
  reached the model with no spill notice).
- Execution/sandbox (`ctx_execute`) is intentionally not implemented; the
  evidence for that decision is source-read only (see findings P-04). No
  confined runner exists; partial Windows ACL enforcement, approval/deny and
  non-local execution hosts (`host: 'bound'` / explicit host) are unverified,
  and approval/deny pre-execute outcomes were not probed live.
- The Phase 0 in-memory core loses artifacts on process exit; local-mode
  post-exit recovery is not available (remote mode was used for recovery
  proof in W-P03).
- Schema token counts are `ceil(bytes/4)` estimates, not exact tokenizer
  counts (W-P06).
