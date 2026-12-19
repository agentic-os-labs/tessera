# Tessera Local — production DSH adapter (TL-03)

**Date:** 18 December 2026  
**Status:** implemented and fake-context/real-SQLite/fetch-stub/built-bundle verified in lane `dsh-adapter` (base `2c0427a`); coordinator live walks W-TL-02…W-TL-05 and profile install are pending.  
**Package:** `packages/dsh` — `@agenticos/tessera-dsh` (Cordis row `tessera-dsh`, DSH 0.3.0 line; design verified against 0.3.0-rc.4).  
**Design inputs:** [`dsh-recon.md`](../../docs/progress/tessera-local/dsh-recon.md) (accepted; Agentic OS workspace docs), coordinator decisions D1–D15, merged `@agenticos/tessera-store-sqlite` (`packages/store-sqlite/README.md`), v3 build plan §6/§9/§11 Phase 2/§12.  
**Usage/config tables:** [`packages/dsh/README.md`](../packages/dsh/README.md) is the user-facing reference; this note is the contract, decision and verification record.

## 1. What was built

The Phase 0 probe surface (`tessera_probe`, `tessera_probe_report`, JSONL observation files, prepended observers, PTC dispatch-log observer, in-memory core default) is replaced by the production Tessera Local adapter:

- **Default tools:** `ctx_search`, `ctx_get`, `ctx_resume` (registered with plain JSON schemas in DSH's enforced subset, `output: { schema, render }`, `host: 'independent'`, own argument validation, automatic PTC bindings).
- **Opt-in admin tools:** `ctx_stats`, `ctx_doctor`, `ctx_purge` — gated by one `adminTools: false` switch; `ctx_purge` dry-run-by-default and real deletion only with `dryRun: false` **and** `confirm: true`; workspace-scoped.
- **No `ctx_execute`:** `execToolEnabled` default `false`; `true` refused at activation before any store open or registration (P-04/D10).
- **Automatic capture + pointer replacement** in the default `tools/post-execute` listener (raw pre-spill result): large (> `captureMinChars`, default 4000) successful text-only results are ingested, read back and verified, then replaced by a strictly bounded pointer; any failure returns the original decision; `value` is never touched; own `ctx_*` and `run_code` are hard-excluded; nested PTC passes through by default; `captureEnabled`/`replaceLargeResults` and opt-in `capturePtcNested`/`replacePtcNested` are supported.
- **Resume notes** on `agent/created`: checkpoint-derived bounded note injected via `agent.inject` as a frozen `tessera-dsh` notice; timeout-bounded; process-local dedupe; failure never fails creation; no compaction re-inject (D9).
- **Scope/workspace mapping** per recon §1.3: session id = `agent.id`; cwd from `workingDirectory.host/get` or `header.cwd` (never `process.cwd()`); deterministic `ws_dsh_<sha256(domain+key).slice(0,24)>`; `workspaceId` override; `principalId: 'dsh'`; explicit scope on every core call.
- **Store/modes:** local default `createSqliteTessera({dataDir})` under `<DSH_HOME>/data/tessera-dsh` (D4); remote mode preserved via `createRemoteTessera` (both `remoteUrl` and `remoteToken` required; config > env; token never logged/recorded); local store-open failure degrades activation; remote invalid config/URL fails activation; remote unreachability is per call (retrieval fails visibly, capture/resume fail open).
- **Ledger facts:** adapter writes `replaced`, `retrieved`, `search`, `fallback`, `error`, `usage` without duplicating core `captured`/`deduplicated`/`checkpoint-saved`/`purged`; estimates and actual usage kept separate; `ledgerRetrieval`/`ledgerUsage` respected.
- **Lifecycle:** `inject = ['tools']`; optional `workingDirectory` via `ctx.get`; registrations/listeners in `ctx.effect`; close effect registered first so it runs last; closing flag + in-flight tracking; bounded idempotent close that never rejects; warnings/errors logged without secrets.
- **Self-contained bundle:** `lib/index.js` (278,338 bytes) inlines Tessera Core, store-sqlite and client; `node:sqlite` stays a host builtin; no `@agenticos/tessera-*` or `@deepseek-ai/*` runtime import; no runtime dependencies; `engines.dsh: ^0.3.0-rc.3`.

## 2. Module map

| Module | Responsibility |
|---|---|
| `src/index.ts` | `name = 'tessera-dsh'`, `inject = ['tools']`, `apply`; config → exec refusal → bridge → close effect → tools → hooks → logs; `tools/result` spill observer; default/admin tool lists. |
| `src/config.ts` | Flat keys, strict type/range validation naming the key, defaults, env fallbacks (`TESSERA_DSH_DATA_DIR/URL/TOKEN`, `DSH_HOME`), remote URL normalization/redaction, unknown-key collection. |
| `src/workspace.ts` | Session id, workingDirectory/header/host cwd resolution, platform-correct cwd normalization (posix/win32 path flavor, realpath, case folding), versioned workspace hash, explicit scope. |
| `src/core-bridge.ts` | Local SQLite or remote client; guarded `Tessera` facade (closing/degraded/in-flight); `doctorReport`, `storeDiagnostics`, `flush`, bounded idempotent `close`; sanitized remote URL. |
| `src/capture.ts` | Eligibility, capture + read-back verification (1000-block ranges), bounded pointer builder, replacement, dedupe, fail-open, fallback/replaced ledger, diagnostics; `POINTER_MARKER`, overhead bound. |
| `src/resume-note.ts` | Checkpoint note builder (section priority, item/whole bounds, truncation/omission facts), frozen notice message, summary bound. |
| `src/resume.ts` | `agent/created` handler: timeout load, note injection, process-local dedupe, fail-open, retrieved/fallback ledger, diagnostics. |
| `src/usage.ts` | Event extraction for `assistant/message` (`usage` or last stream usage), `assistant/attempt` (last stream usage), `compaction/summary`; seq dedupe; zero/missing filtering; background ledger writes. |
| `src/tools.ts` | 3 default + 3 admin tools: schemas (subset), validators, executors, renderers, error/ledger plumbing. |
| `src/diagnostics.ts` | Content-free bounded ring + monotonic counters for `ctx_doctor`. |
| `src/ledger.ts`, `src/errors.ts`, `src/text.ts`, `src/runtime.ts`, `src/types.ts`, `src/content.ts`, `src/schema-cost.ts` | Safe ledger helpers/estimates, `AdapterError` + `errorFields`, bounded text/code-point helpers, runtime wiring, structural DSH types, spill-notice parsing, schema cost. |
| `scripts/build.mjs`, `scripts/ensure-deps.mjs`, `cordis.patch.yml` | Self-contained build + checks; scoped-gate dependency bootstrap; production row `tessera-dsh` with defaults. |

Removed probe-only modules: `src/observe.ts` (JSONL observation log) and `src/replace.ts` (probe allowlist pointer with workspace/URL/mode); probe tests (`plugin.test.ts`, `followup.test.ts`, `review-fixes.test.ts`) were replaced by the production suite (`tests/*.test.ts`, 130 tests) with a shared fake-context harness (`tests/harness.ts`).

## 3. Contract details and decisions

### 3.1 Workspace mapping (D11, recon §1.3)

```text
workspaceId override (non-empty)  -> verbatim, source=override
host(session) = {id, cwd}         -> key "host:<id>:<cwd/" forward slashes, trailing / stripped>" (no local realpath/case fold), source=cwd
service.get(session)              -> authoritative projection; source=cwd when header.cwd exists, else service-default
header.cwd                        -> fallback when service absent/empty; source=cwd
no override + no cwd              -> null: tools throw UNAVAILABLE, hooks skip (no ambient cwd)
absolute local cwd                -> resolve + realpathSync.native (best effort) -> "/" separators, strip trailing "/", lowercase on win32
relative local cwd                -> opaque key (never resolved against process.cwd)
workspaceId = "ws_dsh_" + sha256("tessera:dsh:workspace:v1:" + key).slice(0,24)
```

- `normalizeWorkspacePath` selects the posix or win32 path flavor from the target platform, so Windows/POSIX semantics are deterministic in tests; production uses `process.platform`.
- A bare drive root is preserved (`c:/`). Mixed separators, trailing separators, drive-letter case, `..` segments, 8.3/symlink aliases (via realpath) collapse to one id.
- Host keys preserve host path case (remote filesystem semantics unknown) and include the host id so two hosts mounting the same path are distinct workspaces.
- `workspaceSource` (`override`/`cwd`/`service-default`) is surfaced in diagnostics, doctor, replaced/fallback detail and resume-note ledger detail.
- Sessions/subagents in the same cwd share the workspace; checkpoints are keyed by `{workspaceId, sessionId}` and stay session-private by construction. Model arguments never carry workspace/session ids; unknown `workspaceId`/`sessionId` args are rejected by tool validation.

### 3.2 Tool input/output boundaries

- Raw schema subset: `type`, `oneOf` (unused), `properties`, `required`, `additionalProperties`, `items`, scalar `enum`/`const`, annotations (`description`, `default`). No unsupported keywords. `tests/harness.ts` mirrors `dsh-tools/src/json-schema.ts` and `assertToolDefinition`; all registered tools are checked for subset + PTC binding compatibility (`toolSurfaceViolations`), and every tool output value is validated against its output schema in tests (`callTool`).
- Argument validation: unknown keys, wrong types, invalid enums, missing required fields, negative/non-integer indices, item/total bounds → `AdapterError('INVALID_ARGUMENT', …)` naming the field. Numeric bounds documented as clamped: `ctx_search.limit` 1–20, `ctx_search.maxSnippetChars` 80–1200, `ctx_get.maxChars` 500–16000, `ctx_resume.maxChars` 500–16000. `ctx_get` `blockIndex`/`offset` and `ctx_resume.expectedRevision` are strictly non-negative integers.
- `ctx_search` (D13): no `tool` filter; `scope` only (`workspace` default, `session` adds the caller's sessionId). Core `limit`/`maxSnippetChars` clamping is aligned with tool bounds. Hits preserve core order (backend-local); render drops trailing hits to stay ≤6000 chars, sets `truncated`, and recomputes `estimatedTokens` over kept snippets. Footer points to `ctx_get` with the first artifact id. Empty/punctuation/operator queries are safe (FTS5 literal tokens).
- `ctx_get` (D12): offsets and `maxChars` are Unicode code points (`Array.from`), never split surrogate pairs; `nextOffset = endOffset` only when `truncated`. `offset >= totalChars` returns empty text, clamped `offset = endOffset = totalChars`, `truncated: false`, no `nextOffset`, and a clear render note. Reads one block at a time (`get` range `blockIndex..blockIndex+1`); an out-of-range `blockIndex` triggers a `0..1` probe to report `totalBlocks` and the valid range. Text: raw text; data: `JSON.stringify(value, null, 2)`; binary: `text: ''`, `totalChars: 0`, `mediaType`/`byteSize`/`name`, render note "stored by reference only". Provenance (`tool`, `callId`, origin `sessionId`, `createdAt`) is included. Render text = header + text + optional `More: call ctx_get({... offset: nextOffset})`; the text portion never exceeds `maxChars` code points.
- `ctx_resume` (D8): always `{workspaceId, sessionId: agent.id}`. `save`: 1–100 items, kinds goal/decision/fact/next-step/open-question, each text non-empty ≤2000 (reject, never silently truncate), total ≤16000 (reject), title ≤200 (reject), ids default `item-1…` and must be unique, evidence ≤8/item with `artifactId` required and `end >= start`; `expectedRevision` omitted → load latest first and pass it (concurrent writer still yields core CONFLICT); explicit stale/out-of-range → core CONFLICT surfaced with `latestRevision` loaded in the message and ledger detail; core writes `checkpoint-saved`, adapter adds nothing. `load`: latest checkpoint; text budget `maxChars` (default 6000); items included in order until the budget; boundary item truncated with `…`; `truncated`/`omittedItems`; `includeEvidence` default true with 8 refs/item and 32 refs/call caps (`evidenceOmitted`); `totalChars` = full checkpoint text length. `list`: latest checkpoint only; per-item preview ≤160 chars + `charCount`; same text budget, `truncated`/`omittedItems`; no evidence. No delete/clear action; `clear`/`delete` actions rejected by enum. `title`/`items`/`expectedRevision` with load/list → INVALID_ARGUMENT.
- `ctx_stats`: returns the core `StatsReport` (estimates vs actual usage kept separate); `since`/`until` ISO-8601 with time+zone, `since <= until`; `scope` default workspace; no ledger writes. Core `counts.artifacts` reflects the workspace/session artifact set regardless of the time window; ledger-derived counts respect `since`/`until`.
- `ctx_doctor`: no required args, optional `verbose`; always resolves to a report (store/remote unavailability → `ok:false`); invalid args still throw. Adapter checks (`adapter`, `config`, `tools`, `capture`, `resume-note`, `execution`, `workspace`, `ledger`), core checks prefixed `core:`, local store checks prefixed `store:` (backend + `await store.diagnostics()` checks + counts) or a `remote` check, plus counters and recent event summaries (10 / up to 50 verbose, ≤240 chars each, content-free).
- `ctx_purge`: selectors `artifactIds` (1–100, unique) or `before` or `everything: true` **alone**; `dryRun` default true; real purge iff `dryRun === false && confirm === true`; otherwise forced dry run with `forcedDryRun: true` and reason. Render says DRY RUN/REAL PURGE and explicitly notes checkpoints/session logs are not touched and ledger/change history is append-only. Core writes `purged`; adapter adds none.
- `ctx_execute`: never registered; `execToolEnabled: true` refused at activation before store open (tested: no directory created, no effects/tools/listeners).

### 3.3 Capture/replacement state machine

Order of checks (all pass-through paths return the exact `decision` object unchanged):

1. `decision.kind !== 'accept'` → skip `non-accept-decision`
2. `Object.hasOwn(decision,'content')` → `decision-already-replaced`
3. `Object.hasOwn(decision,'value')` → `decision-replaces-value`
4. `result.isError === true` → `error-result`
5. tool empty → `missing-tool-name`; `run_code` → `run-code`; `ctx_*` → `own-tool`; `excludeTools` exact match → `excluded-tool`
6. nested PTC (`exec.parent !== undefined`) and `!capturePtcNested` → `ptc-nested`
7. `!captureEnabled` → `capture-disabled`
8. non-text content → `non-text-content`; empty → `empty-content`
9. `totalChars < captureMinChars` → `below-threshold`
10. joined text starts with `[Tessera artifact]` → `already-pointer`
11. any block contains a DSH spill notice → `spill-notice-detected`
12. no session → `no-session`; no workspace → `no-workspace`
13. dedupe key (`sessionId + callId + tool`, non-empty callId) already processed/in-flight → `duplicate-call`
14. bridge degraded/closing → `unavailable`

Then ingest → `searchable` check → read-back (`get` in 1000-block ranges; `totalBlocks === blockCount` and exact text per block) → remember call → capture-only (`replaceLargeResults: false` or nested without `replacePtcNested`) or replace.

- Fail-open reasons: `ingest-failed` (typed error code/retryable preserved), `timeout` (client `details.reason === 'timeout'`), `not-searchable` (artifactId recorded in detail), `verification-failed` (read-back error/mismatch; `verificationError`), `internal` (unexpected exception). Each records a `fallback` ledger entry (when `ledgerRetrieval` and scope known) and diagnostics; never a pointer.
- `replaced` ledger: `avoidedTokensEstimate = ceil((originalBytes − pointerBytes)/4)`, `retrievalTokensEstimate: 0`, `dshSpillBaseline: null`; detail includes `readBackVerified: true`, `recovered: true`, `captureMode: 'replace'`, `isPtc`, counts, `mode`, `workspaceSource`.
- Pointer: bounded fields (tool 80, callId 160, artifactId 96, workspaceId 96); whole text ≤ `previewChars + 1024`; preview shrinks to preserve the recovery instruction; preview is a UTF-16 hint (ellipsis counts inside), `ctx_get` offsets are code points. No URL/token/mode in the pointer; workspace is included (brief requirement; `ctx_get` resolves workspace from the session anyway).
- `tools/result` observer: emits no changes; records `toolResultObserved`; records a `tool-result` diagnostic event when a spill notice is seen or when a non-pointer, non-error result is ≥ `captureMinChars`; parses `omittedBytes`. This is the honest DSH spill baseline for non-replaced calls; replaced calls have `dshSpillBaseline: null`.
- PTC: nested calls pass through untouched by default (`value` never changed). With `capturePtcNested: true`, nested text results are captured (capture-only unless `replacePtcNested: true`); replacement changes only `decision.content`, never includes `value`, and `result.value` object identity is preserved. `run_code` is always excluded.
- Ledger write failures during capture are backgrounded and swallowed (`ledgerWriteErrors` counter); a verified pointer is still returned.

### 3.4 Resume note contract (D9)

- Hook: `agent/created` only; listener is serial/awaited and always resolves `undefined`.
- Skip conditions: disabled; no session id; already injected in this plugin process; no resolvable workspace; bridge degraded/closing; missing injector.
- Load: `loadCheckpoint({workspaceId, sessionId: agent.id})` raced against `resumeNoteTimeoutMs` (50–5000, default 1000); timer cleared; load promise rejection handled. Missing checkpoint → no note, no ledger; `resumeNoCheckpoint` counter.
- Note: preamble (built-in default or config ≤200) + `checkpoint <id> rev <n>, updated <iso>[, title: …]` + sections Goal → Next steps → Decisions → Verified facts → Open questions (checkpoint order within a kind); items bounded 240 chars; whole text ≤ `resumeNoteMaxChars` (200–4000, default 2000); evidence omitted; boundary item cut with `…`; `(truncated; call ctx_resume load for the full checkpoint)` when content was cut/omitted; empty checkpoint → `(checkpoint has no items)` and not truncated; a compact footer is used if the full footer does not fit without content truncation.
- Message: frozen `{id: uuid, role: 'user', content: [{type:'text', text}], source: {kind:'tessera-dsh', form:'notice', summary: ≤120}}`; `source.kind === 'tessera-dsh'`.
- Inject: sync throw and thenable rejection contained; success marks agent id (bounded 10k, process-local); failed inject not remembered (a retry can inject); duplicate `agent/created` for the same id injects once per process; each new process injects once for its own creation.
- Sources: `startup`/`resume` live; `clear`/`compact` fake-only (no installed emitter in rc.4); unknown source recorded verbatim.
- Ledger: one `retrieved` entry per injection (`found: true`, `injected: true`, note bytes/tokens, revision, truncated/omitted, source, mode, workspaceSource) or fallback (`failure: timeout | load-failed | inject-failed`, error code/retryable, no displayed bytes); no entry when no checkpoint was found or the note was disabled/duplicate/no-workspace/unavailable. `ledgerRetrieval: false` skips these.
- No compaction re-inject; `resumeNoteOnCompaction: true` is refused at activation (D9).

### 3.5 Usage ledger contract

- `session/event` is post-commit emit; the handler is synchronous and never awaits network/store work. It resolves the session's workspace, dedupes by `sessionId + event.seq` (bounded 10k), and schedules a background `usage` ledger write via the bridge (tracked for close).
- Sources: `assistant/message` (`data.usage`, else last raw `usage` stream chunk), `assistant/attempt` (last raw `usage` stream chunk), `compaction/summary` (`data.usage`). Raw stream records are `{type:'chunk', chunk:{type:'usage', usage}}` (verified against installed rc.4); `data.usage` wins over stream usage.
- Detail carries `inputTokens`, `outputTokens`, optional `cacheReadTokens`/`cacheWriteTokens`/`reasoningTokens`/`totalTokens`, `turn`, `step`, `provider`, `model`, `compactionId`, `shadowedTokenCount`, `llmStreamCall`, `sessionSeq`, `source`, `eventType`, `mode`. Core `stats` sums the four UsageSummary fields; reasoning/total are preserved but not summed.
- Zero-token samples (all reported fields zero and no positive total) are skipped (`usageZero`); missing usage is skipped (`usageMissing`); malformed `TokenUsage` is rejected; `turn/end` and `compaction/end` are diagnostics counters only — no invented actions. Unknown session/workspace → skip. `ledgerUsage: false` → skip. No history backfill.
- No exact per-tool token attribution or per-tool counterfactual savings: provider usage is per model call; ledger `avoidedTokensEstimate` is a documented estimate and is never labelled actual usage. Exact DSH spill baseline for a replaced call is not observable; `dshSpillBaseline: null`.

### 3.6 Store, modes, degraded activation

- Local: `createSqliteTessera({ dataDir })`; default `<DSH_HOME>/data/tessera-dsh` mirroring `dsh-home-paths` data category (explicit `DSH_HOME` > `~/.dsh`; `~` expanded; empty/whitespace unset); config > env > default; absolute; `~` expanded. `dataDirSource` recorded. `store.doctor()` via `tessera.doctor()`; `await store.diagnostics()` for store checks; `await store.close()` drains. `repair()` is not exposed as a tool (deferred; offline maintenance via the store package).
- Remote: both URL and token required; config wins per field over env; URL normalized (http/https, no credentials/query/fragment; credentials never echoed in validation errors); token single non-empty ≤8192 token; half config → warn + local. `createRemoteTessera({baseUrl, token, timeoutMs})`; the local data dir is ignored and never created.
- Local store open failure → degraded activation (warning log, `degradedActivations`, `plugin/apply` `degraded*` fields, tools `UNAVAILABLE` with reason, hooks no-op, `ctx_doctor` `ok:false` + failing `store` check). Invalid config / remote construction failure / `execToolEnabled:true` → activation error before store open/registration.
- Close: close effect registered first; reverse-order disposal unregisters hooks/tools first, then closes. `close()` sets closing → new operations reject retryable `UNAVAILABLE`; drains tracked in-flight work (2 s bound); closes store via bounded race (3 s); idempotent; never rejects; `closeError` logged/recorded.
- Known engine notes: `node:sqlite` + FTS5 verified in Node 24.19 (store lane) and DSH Electron Node 24.22.3 / SQLite 3.54.1 (recon live probe); Node 22.x/23.x not verified. Search rank order/top-N and `İ` folding are backend-local.

### 3.7 Ledger/accounting map

See `packages/dsh/README.md` §Ledger for the full entry table (adapter `replaced`, `fallback`, `search`, `retrieved`, `error`, `usage`; core `captured`/`deduplicated`/`checkpoint-saved`/`purged` untouched). No duplicate entries; admin tools write no ledger entries; `ctx_resume save` writes none (core covers); resume-note writes at most one `retrieved`; the `tools/result` spill baseline is diagnostics-only.

## 4. Decisions recorded in this lane

Decisions D1–D15 are accepted in `docs/progress/tessera-local/coordinator.md`. Lane-level implementation choices that fill gaps or defer optional items:

| # | Choice | Alternatives considered | Why |
|---|---|---|---|
| L1 | Implemented opt-in `capturePtcNested` (capture-only) and `replacePtcNested` (content-only) with default `false/false` (D3). | Omit both keys. | Coordinator D3 says opt-in configs exist; implementation is small and covered by tests; default remains pass-through and `value` is never touched. |
| L2 | Implemented `resumeNotePreamble` (≤200) and `diagnosticsMax` (100–1000, default 200). | Omit both. | Trivial and useful (`ctx_doctor` ring bound; custom note header); both default to the documented built-in behavior. |
| L3 | `resumeNoteOnCompaction` is a recognized key: `false` accepted, `true` refused at activation. | Silently ignore `true`, or implement best-effort `session/event` compaction re-inject. | D9 says no post-compaction re-inject; explicit refusal is honest and avoids pretending a live path exists. Unknown-key warning alone would silently ignore an explicit `true`. |
| L4 | Omitted `dshSpillMaxInlineTokens` (unknown-key warning; `dshSpillBaseline: null` on replaced calls). | User-declared spill budget for a `wouldSpill` estimate. | Not needed for G2; the real baseline is recorded for non-replaced calls; fabricated estimates are worse than `null`. |
| L5 | No `ctx_repair` tool in v1. | Expose store `repair()` via admin tool. | Not in the accepted tool surface; `repair()` is offline single-writer maintenance and blocks the JS thread. Documented as a known limit; store README covers offline repair. |
| L6 | Degraded activation for any local store-open failure (including fs/mkdir errors), not only typed `TesseraError`. | Fail activation on non-store errors. | One broken storage path must not break the DSH session; `ctx_doctor` reports the mapped `UNAVAILABLE` reason. Invalid config/remote-construction errors still fail activation. |
| L7 | Pointer includes the workspace id and omits remote URL/mode/token. | Omit workspace too (recon §3.2 sketch). | Brief requires artifact id, workspace, original size, preview and retrieval instruction; `ctx_get` still scopes by session workspace. URL/mode/token stay out (no secrets/useless data for the model). |
| L8 | `ctx_search` render cap drops trailing hits and recomputes `estimatedTokens` over kept snippets; core `estimatedTokens` is trusted when nothing is dropped. | Return all hits with truncated render; keep core estimate. | Render stays ≤6000 chars and the value stays internally consistent (`hitCount`, `truncated`, `estimatedTokens` match what is returned). |
| L9 | `ctx_get` reads one block via `get(range blockIndex..blockIndex+1)`; out-of-range probes `0..1` for `totalBlocks` before reporting the error. | Fetch all blocks and risk core's 1000-block range limit. | Works for artifacts with >1000 blocks; one extra read only on invalid input; clear error message with valid range. |
| L10 | Tool `error` ledger entries are awaited (so tests/doctor see them before the tool returns); capture/resume/usage ledger writes are backgrounded. | Await everything; or background tool errors. | Awaited tool errors keep local behaviour deterministic and cost at most one extra request in remote mode; remote capture stays within the documented ~2× timeout bound and agent creation is not delayed by a remote ledger write. |
| L11 | `ctx_doctor` counters snapshot excludes the doctor call itself (incremented after the body) and includes prior calls. | Increment before snapshot. | Avoids self-referential counter inflation; tests assert prior tool calls and verbose counts. |
| L12 | `ctx_resume load/list` records `retrieved` even when `found:false` (except resume-note no-checkpoint, which records none). | Record only found checkpoints. | A load/list is an explicit retrieval attempt; `found:false` with zero bytes/tokens is honest and visible in stats. |
| L13 | Usage dedupe key is `sessionId + seq` (fallback composite when seq absent); usage entries are not backfilled. | Dedupe by content hash or backfill session log. | Live feed only; no double counting; avoids reading huge history on creation. |
| L14 | Tests seed/read through a second in-process store handle opened via `createSqliteTessera` and share the store's per-path queue; they never open a new synchronous SQLite handle while another handle may be mid-transaction. | Open standalone handles per seed. | `DatabaseSync` busy-waits on the JS thread; a synchronous open racing another handle's async transaction can deadlock in-process (observed as `database is locked`). The harness documents and avoids it. |
| L15 | `ctx_stats` test expectation: core `counts.artifacts` is not filtered by `since`/`until`, only ledger-derived counts are. | Change core stats. | Core contract (untouched): artifacts are counted from the repository; windowing applies to ledger entries. Documented in the tool description ("ledger entry time"). |

## 5. Verification evidence (lane, base `2c0427a`)

Scoped gates run in `.dsh/worktrees/tessera-dsh-adapter` on the committed lane revision:

| Gate | Command | Result |
|---|---|---|
| Typecheck | `pnpm --filter @agenticos/tessera-dsh typecheck` | exit 0 (sources + tests; `ensure-deps` builds core/store/client only if libs missing). |
| Tests | `pnpm --filter @agenticos/tessera-dsh test` | **130 passed / 11 files** — workspace 15, config 9, tools 27, admin 12, capture 22, resume 15, usage 9, lifecycle 7, build 4, package 6, schema-cost 4. |
| Build | `pnpm --filter @agenticos/tessera-dsh build` | exit 0; `packages/dsh/lib/index.js` **278,338 bytes**; core 12 modules + store-sqlite 12 modules + client 2 modules inlined; `node:sqlite` builtin preserved; `@agenticos` runtime imports: none; `@deepseek-ai` runtime imports: none. |
| Boundary | `node scripts/check-boundary.mjs` | `Tessera boundary check OK`. Core/store untouched. |
| Store/core suites | not run (no changes under `packages/core/**` or `packages/store-sqlite/**`; coordinator runs full gate). | n/a |

**Test matrix (what is proven, fake-context + real SQLite + fetch stub + built bundle):**

- `workspace.test.ts`: hash domain/format, Windows case/trailing/mixed/`..`/root normalization, POSIX case-sensitive, realpath alias canonicalization, relative paths never ambient, header vs service vs service-default vs host keys, override (incl. no cwd), null when unresolvable, session id fallbacks, explicit scope, shared workspace/subagent session isolation.
- `config.test.ts`: every default, `DSH_HOME`/`<DSH_HOME>/data/tessera-dsh`, `~`, config > env > default, remote both/one-half/config-vs-env, URL validation without echoing credentials, strict type/range errors naming keys, PTC option coupling, `resumeNoteOnCompaction` true refusal/false accepted, unknown keys (including removed probe keys) non-fatal.
- `tools.test.ts`: default registration surface + hooks + effect order + disposal; schema-subset + PTC-binding checks; no `tool` filter/D13; search scope/limits/snippet caps/render cap/empty/punctuation/operators/invalid args/ledger/`ledgerRetrieval:false`/no-scope errors; get code-point paging with emoji, no surrogate splits, offset-at/past-end, clamp bounds, data pretty JSON, binary metadata, provenance, retrieved ledger, NOT_FOUND/out-of-range/invalid args + error ledger; resume save/revision/CONFLICT/latestRevision, all item/title/evidence/total bounds, load found/not-found/bounds/truncation/evidence/`includeEvidence:false`, list latest/previews/paging, session privacy, save-only/load-only arg rules, external evidence caps (8/item, 32 total, `evidenceOmitted`), ledger off; workspace override scope.
- `admin.test.ts`: exec refusal before store/registration + no dataDir; no `ctx_execute`; admin gate on/off; stats counts/bytes/tokens/usage equality against ledger (estimates vs actual), session/workspace scope, time window, invalid args, no ledger writes; doctor local checks/counters/events/verbose/arg errors; degraded doctor; purge dry-run default, forced dry-run without confirm, explicit dry-run, real purge (`dryRun:false`+`confirm:true`) workspace-scope/checkpoint-other-workspace survival/core `purged` entry, `everything`, `before`, selector/arg validation, no adapter ledger entries; remote doctor reachable/unreachable, token redaction, data dir ignored.
- `capture.test.ts`: full capture→verify→pointer→`ctx_get` recovery, ledger equality, preview boundaries; threshold inclusive 4000 / 3999 pass, multi-block preservation; custom threshold/preview; 20 pass-through cases (small/error/image/empty/value-only/own/run_code/excluded/already-pointer/spill-notice/block/decision-content/decision-value); native result carrying `value` (value untouched, never emitted); hard exclusion + `excludeTools`; capture-only; capture disabled; dedupe by agent+callId+tool, content dedupe with new call, empty callId; PTC nested default pass-through + `run_code`; opt-in PTC capture-only and replace (`isPtc`, `value` untouched); outer spill composition (pointer not re-bounded) and pre-spilled result not captured + `tools/result` spill baseline/parsed `omittedBytes`; `next()` rejection rethrown + hostile getter fail-open + diagnostics; degraded store no-op; pointer bounds at 80/480/4000; remote capture success+ledger, ingest failure/not-searchable/read-back mismatch+error/timeout/unreachable fail-open, record failure still returns pointer + `ledgerWriteErrors`.
- `resume.test.ts`: startup + resume injection, frozen message shape/source/summary/section order/content, evidence exclusion, process-local dedupe, per-agent note, ledger entry; no checkpoint → no note/no ledger; fake `clear`/`compact`; disabled; preamble + 200-char bound/truncation/omission; `ledgerRetrieval:false`; workingDirectory service mapping (`service-default`); no-workspace skip; missing injector, sync inject throw + fallback ledger + retry, thenable rejection, missing agent id; timeout (50 ms budget, 250 ms client) + fallback ledger + counters; load error fallback; builder unit tests (priority, within-kind order, 240-char item bound, boundary cut, 200-char floor, empty checkpoint, full vs compact footer, frozen message).
- `usage.test.ts`: pure sanitize/stream/extract; assistant/message usage, stream fallback, usage preference; attempt stream (last usage); compaction summary; seq dedupe across same/other sessions; stats usage sums only the four fields; turn/end + compaction/end counters/no invented actions; missing/zero samples; unknown session/workspace skips; `ledgerUsage:false`; hostile getter contained; background write (emit returns <50 ms) + remote record failure counted, no token in diagnostics/ledger.
- `lifecycle.test.ts`: degraded activation (file blocking dataDir) + all tools UNAVAILABLE + hooks no-op + doctor DEGRADED + close idempotent; invalid config/remote URL/PTC/compaction refusals before store/registration; unknown keys warn + doctor unknownKeys + apply log; close drains in-flight background usage write, reverse disposer order, idempotent close; remote full tool surface + explicit request bodies + remote ledger bodies + remote resume note + local dataDir never created + token redaction + bearer header; remote unreachable retrieval visible errors + error ledger + capture/resume fail open; remote CONFLICT latestRevision.
- `build.test.ts`: build exits 0; >150 KB; no workspace/`@deepseek-ai` runtime imports; `node:sqlite` builtin preserved; no native sqlite; store/client/core markers; no probe tools/observation code; exported contract; built bundle E2E (registers tools, capture via `node:sqlite`, `ctx_get` recovery, search, checkpoint save, clean dispose); no monorepo runtime paths.
- `package.test.ts`: engines.dsh pinned to `^0.3.0-rc.3` only; private ESM bundle, no runtime deps, no `@deepseek-ai`, devDeps core/store/client workspace; production patch row id/name, no probe row/keys, explicit defaults, every key documented, env token indirection, no literal token, `ctx_execute` absent statement.
- `schema-cost.test.ts`: unchanged probe-era schema cost utility (still used for the `plugin/apply` schema measurement).

**Parent-failing proof (base `2c0427a`):** a temporary detached worktree at `2c0427a` with the new `packages/dsh/tests/**` copied in (node_modules junctioned to the lane install) was run with the same vitest:

- `tests/package.test.ts`: 5 of 6 fail on the parent — description still "adapter probe", `@agenticos/tessera-store-sqlite` devDependency missing, patch is the probe row (`tessera-dsh-probe`/`tessera_probe`, no `captureEnabled: true`, missing config keys).
- All other new suites fail to load on the parent because the production modules do not exist there (`../src/config.js`, `../src/workspace.js`, `../src/capture.js`, `../src/resume-note.js`, `../src/usage.js`, …; the parent registers `tessera_probe`/`tessera_probe_report` only): 8 suites failed collection + package suite 5/6 failed = 13 failed tests/suites, no test passed except the unchanged engines guard. This is the expected parent-failing evidence for a production-surface replacement; the parent had no production tools to exercise.

The temporary worktree was removed; the lane worktree and main are unchanged.

## 6. Coordinator walk recipes (W-TL-02…W-TL-05)

The lane does not run live DSH, mocks, servers or profile installs. Suggested recipes for the coordinator on an isolated `%TEMP%` `DSH_HOME` with the mock LLM (static plan args only; D14: use a real `powerShell`/`pwsh` tool producing a distinctive large output and `ctx_*` calls with literal ids copied from evidence):

- **W-TL-02 capture + pointer + recovery + fail-open.**
  1. Native profile with the bundle; mock plan: tool call producing a large text result (e.g. `pwsh` `"1..80 | % { \"marker-$_ lorem ipsum dolor sit amet \" * 4 }"` ≈ 20–60k chars), then final text; run with `--json`.
  2. Evidence: mock request 2 `tools` contains `ctx_search,ctx_get,ctx_resume` (not probe/admin/exec); session `tool/result` (durable) and mock `lastToolChars` show a `[Tessera artifact]` pointer with `artifact: art_…`, `size:`, `preview`, `ctx_get({ artifactId: "…" })`; store has one artifact (e.g. `ctx_doctor` admin overlay or a direct sqlite read-only query); ledger `captured` + `replaced` (one each, no duplicates).
  3. Pointer recovery: run a second session in the same cwd with a mock plan calling `ctx_get({ artifactId: "<literal id from pointer>" })` (and optionally paged `offset`/`maxChars` chunks) → tool output contains the complete original text; `ctx_search` with a phrase from the output finds the artifact id.
  4. Pass-through cases: a small tool result (<4000), an error tool call, a non-text/image result if available, and (PTC overlay) a nested PTC call: `tools/result`/mock request show unchanged content; no artifact/replaced ledger for them.
  5. Capture-only overlay (`replaceLargeResults: false`): large result remains in `tools/result` bounded by DSH spill (spill notice) and is searchable; `tools/result` observer records spill baseline in `ctx_doctor` counters/events (`spillObserved`, `tool-result` with `omittedBytes`).
  6. Fail-open: remote mode with an unreachable URL or a read-only/corrupt local `dataDir`; the large result stays visible in `tools/result`/mock request; fallback ledger/diagnostics (or degraded `ctx_doctor ok:false` + no-op hooks). Confirm no pointer and no session failure.
- **W-TL-03 cross-session search + workspace isolation.**
  1. Session A (cwd `C:\work\proj-a`) captures a distinctive phrase; exit.
  2. Session B (same cwd/profile) plan calls `ctx_search({ query: "<phrase>" })` → hit includes A's artifact id; bounded snippet; ledger `search`.
  3. Session C from a different cwd (`C:\work\proj-b`) with the same profile: `ctx_search` → 0 hits; its ledger `search` is in a different workspace; A's artifact not retrievable by literal id from C (`ctx_get` → NOT_FOUND) — this also proves workspace scoping for `ctx_get`.
- **W-TL-04 resume save/load + model-visible note.**
  1. Run 1: plan calls `ctx_resume({ action: "save", title: "...", items: [{ kind: "goal", text: "Resume marker phrase …" }, …] })`, then final text; capture session id from `--json`.
  2. Run 2: `--session-id <id>` → `agent/created` source `"resume"`; mock request 1 `userMessageTexts` contains the resume note (`Tessera resume note for this session.`, checkpoint id/rev/title, `Goal:` + marker phrase, footer) — model-visible proof; plan calls `ctx_resume load` (items returned) and `list` (previews); ledger `retrieved` entries for resume-note and checkpoint-load.
  3. A brand-new session in the same cwd: `ctx_resume load` → `found:false`; no resume note injected on creation (no checkpoint); a second session's checkpoint is invisible.
  4. Fail-open: resume with remote unreachable/corrupt store → creation succeeds, no note, no error; first run startup with no checkpoint → no note.
- **W-TL-05 surface + admin + exec refusal + metadata/install.**
  1. Default tool list (native)= baseline + 3; no `ctx_execute`, no admin tools; `cordis_inspect Config` row status `absent` (raw config, D7); `Tool.listTools` new-session check.
  2. `execToolEnabled: true` negative run → warning + refusal in stderr, no `plugin/apply`, baseline tools only, exit 0; `plugin/apply` log has `executionDecision: disabled-by-default`.
  3. Admin overlay (`adminTools: true`) → 6 tools; `ctx_doctor` `ok:true` with `store:*` checks and counters; `ctx_stats` estimates vs actual usage; `ctx_purge` default dry run + confirm safety.
  4. PTC overlay: only `run_code` direct; `ctx_*` bindings in program SDK; nested call pass-through; `value` canonical for the program; `run_code` outer result not captured.
  5. Isolated-profile install + metadata checks (TL-04): locale/icon/detail; then regular-profile install (`plugin_manager install_bundle` from a packed `.tgz`, or documented fallback per recon §7.4) and a new-session verification. Record rendered GUI display only if actually seen.

Evidence to record: mock request logs (`tools`, `lastToolChars`, `userMessageTexts`, `toolSchemaTotalBytes`, usage), `--json` stream (`tool_call`, `tool_result`, `status step_end usage`), `cordis_inspect` outputs, admin `ctx_doctor`/`ctx_stats` output or read-only sqlite/ledger extract, durable session-event extract (`assistant/message` usage, `agent/inbox/spliced`), install `ChangeResult` JSON, profile diff.

## 7. Residual risks and unverified items

1. **Live behavior unverified in this lane** (fake-context/real-SQLite/stub/built-bundle only): actual DSH composition order, `host: 'independent'` acceptance in native/PTC roots, `agent.inject` model visibility, `tools/result` event shape in the real pipeline, remote client against the real service, install/HMR/new-session tool visibility, rendered Plugin Manager UI. Coordinator walks cover these after merge.
2. **`ctx_doctor` store diagnostics cost**: `await store.diagnostics()` hashes content synchronously and is queued behind writes; calling `ctx_doctor` on a large store blocks the JS thread. Documented; doctor is opt-in admin tool and not a hot path. `diagnostics()` is also why `ctx_doctor` may take time on big stores (`ctx_get`/`ctx_search` are unaffected).
3. **Doctor snapshot excludes its own call** (L11) and `ctx_stats` artifact counts ignore `since`/`until` (L15) — documented behavior of the current core, not changed.
4. **`tools/result` spill baseline** is heuristic text parsing of the DSH spill notice (`Omitted N bytes.`); the authoritative `tools/result` snapshot is seen in diagnostics only, not ledger; no per-call baseline for replaced calls (`null`).
5. **Remote latency**: capture worst-case ≈ 2× `remoteTimeoutMs` (ingest + read-back; background ledger write), tool retrieval ≈ 2× (retrieve + awaited ledger record), resume note ≈ 1× (background ledger); a hanging service is still bounded by `remoteTimeoutMs` per request, but a verification read-back can double the stall vs a local store. `remoteTimeoutMs` defaults to 5000.
6. **Store maintenance not exposed**: no `ctx_repair`; corrupt/missing content is reported by `ctx_doctor` (store checks) and `ctx_get` fails visibly; offline repair is the store package's documented procedure. `repair()` must not run concurrently with writers.
7. **`ctx_resume` evidence caps** are policy caps for tool output (8/item, 32/call, 500-char note), not store limits; external checkpoints with heavier evidence lose the extras from tool output (`evidenceOmitted`) while stored data is unchanged.
8. **Session-start sources `clear`/`compact`** have no emitter in rc.4; no compaction re-inject (D9). Compaction `session/event` usage (`compaction/summary`) is ledgered when such events occur (e.g. in profiles with compaction enabled), but no live path was exercised in this lane.
9. **Search `tool` filter** absent (D13); cross-session `ctx_search` returns bounded snippets only; ranking order is backend-local; `ctx_get` requires the literal artifact id (as the pointer or a hit provides).
10. **Principal/identity**: `principalId: 'dsh'` is provenance only; no DSH account identity is available; remote auth is the service's bearer token; per-workspace RLS/permissions remain service/cloud scope (G3).
11. **`node:sqlite`** is still experimental in Node typings; verified on Node 24.19/SQLite 3.53.3 (lane) and Electron Node 24.22.3/SQLite 3.54.1 (recon). Node 22.x/23.x unverified.
12. **Data at rest**: local store is unencrypted; no retention/VACUUM automation; ledger/change log are append-only and survive purge; the DSH data directory is not a backup. Store README's durability caveats apply.
13. **Config validation strictness**: out-of-range numeric config values throw (rather than silently clamping) by design (D7/README); users upgrading from probe configs will see unknown-key warnings for removed probe keys (`observationDir`, `replaceToolNames`, `replaceMinChars`, `injectResumeNote`, …) but activation proceeds; `resumeNoteOnCompaction: true` is refused explicitly.
14. **Probe-era docs** (`docs/phase0-report.md`, `docs/probe/*`, walk docs) remain historical and describe the probe surface; they were intentionally not rewritten (brief). `packages/dsh/README.md` and this note are the production reference.
15. **Packaging metadata** (locale/icon/detail/version/tarball) is TL-04; `package.json` stays version `0.0.1` here and `files` lists only `lib`, `cordis.patch.yml`, `README.md` until TL-04 extends it.

## 8. Resume instructions

- **State:** lane work complete and committed on `lane/dsh-adapter` (worktree `.dsh/worktrees/tessera-dsh-adapter`, base `2c0427a`); working tree clean; no push/merge. Coordinator ledger owns merge/walks.
- **Next reader:** review the diff from `2c0427a` (`git log --oneline 2c0427a..lane/dsh-adapter`); run the scoped gates from the worktree:
  ```sh
  pnpm --filter @agenticos/tessera-dsh typecheck
  pnpm --filter @agenticos/tessera-dsh test
  pnpm --filter @agenticos/tessera-dsh build
  node scripts/check-boundary.mjs
  ```
  Then coordinator: merge after review, full gate (`pnpm build && pnpm typecheck && pnpm test`), run the W-TL-02…W-TL-05 recipes above (isolated `DSH_HOME`), then TL-04 packaging and regular-profile install.
- **If a review finding touches behavior:** edit `packages/dsh/src/**`, add/adjust tests in `packages/dsh/tests/**`, rerun the four scoped gates; update this note/ledger and commit on `lane/dsh-adapter`. Do not modify `packages/store-sqlite` or `packages/core` without a proven blocker and coordinator approval.
