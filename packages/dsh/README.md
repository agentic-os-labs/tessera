# @agenticos/tessera-dsh — Tessera Local DSH adapter

Production DeepSeek Harness adapter for **Tessera Local** (Phase 2 / TL-03; release metadata TL-04): it
captures large successful tool results into a durable, searchable workspace
store, replaces oversized results with a strictly bounded pointer after
verified storage, restores session checkpoints as a bounded resume note, and
records honest usage and retrieval facts.

**Release `0.1.0`** — first usable local edition (`private: true`, not
npm-published; MIT). Plugin Manager shows the bundle as **Tessera** with the
`locale/en.json` description, the one-image detail document `docs/DETAIL.md` +
`docs/preview.svg`, and the original `icon.svg` mark. Install from a packed
`.tgz` (recommended) or the package directory; see
[Install and release metadata](#install-and-release-metadata).

- **Host:** DSH 0.3.0 line only (`engines.dsh: ^0.3.0-rc.3`; design verified
  against DSH 0.3.0-rc.4). No 0.1/0.2 support.
- **Package / row name:** `@agenticos/tessera-dsh`, Cordis row id `tessera-dsh`.
- **Bundle:** one self-contained host-only ESM entry (`lib/index.js`) with
  Tessera Core, `@agenticos/tessera-store-sqlite` and
  `@agenticos/tessera-client` inlined. No `@agenticos/*` or `@deepseek-ai/*`
  runtime import remains; `node:sqlite` stays a host builtin. No runtime
  dependencies, no install scripts, no native modules.
- **Release metadata / assets:** `locale/en.json` (`meta.title` `Tessera`,
  `meta.description`, `meta.detail` `docs/DETAIL.md`), `docs/DETAIL.md` +
  `docs/preview.svg` (640×300, text-free), `icon.svg` (36×36 original
  mosaic-T mark), `LICENSE` (MIT).
- **Default data location:** `<DSH_HOME>/data/tessera-dsh` (DSH `data`
  category; local, durable, no telemetry).
- **Contract/decisions record:** [`docs/dsh-adapter.md`](../../docs/dsh-adapter.md).

> **Probe history.** This package started as the Phase 0 DSH probe
> (`tessera_probe`, `tessera_probe_report`, JSONL observation files under
> `state/tessera-dsh-probe`). Phase 0 evidence lives in
> [`docs/probe/`](../../docs/probe/) and the Agentic OS walk docs; it remains
> historical. The probe tools, observation config, prepended observers and
> PTC dispatch-log observer are **removed from the production surface** (D15,
> D2, D3). `tessera_probe`/`tessera_probe_report` are never registered.

## Tools

Registered by default (3 tools; no admin tool schema cost when off):

| Tool | Purpose | Parameters (bounds) | Output |
|---|---|---|---|
| `ctx_search` | Bounded workspace/session search over captured results. | `query` (required, 1–2000 chars), `limit` (1–20, default 8), `maxSnippetChars` (80–1200, default 400), `scope` (`workspace` default / `session`). No `tool` filter in v1 (D13). | `{ok, workspaceId, query, scope, hitCount, truncated, estimatedTokens, hits[]}` where a hit has `artifactId`, `snippet`, `location` (`blocks[n]`), code-point `start`/`end`, `tool`, `callId`, `sessionId`, `createdAt`, `score`. Rendered text is capped at 6,000 chars by dropping trailing hits and setting `truncated: true`; snippets are never full content. |
| `ctx_get` | Recover a captured artifact (pointer recovery + evidence paging). | `artifactId` (required), `blockIndex` (≥0, default 0), `offset` (≥0, default 0), `maxChars` (500–16000, default 4000). **Offsets and `maxChars` are Unicode code points** (D12). | `{ok, artifactId, workspaceId, tool, callId, sessionId, createdAt, blockIndex, blockType: text|data|binary, offset, endOffset, totalChars, totalBlocks, text, truncated, nextOffset?, mediaType?, byteSize?, name?}`. Data blocks return pretty-printed JSON; binary blocks return reference metadata only (no bytes); `nextOffset` is present only when more content exists. |
| `ctx_resume` | Save / load / list **this session's** checkpoint. | `action: save|load|list` (**required** — a missing action is an `INVALID_ARGUMENT`, never a silent default); `save` accepts `title` (≤200), `items` (1–100 items, `kind` ∈ goal/decision/fact/next-step/open-question, `text` ≤2000, optional `id` ≤64, optional `evidence` ≤8 refs each with `artifactId`, `blockIndex`, `start`, `end`, `note` ≤500), `expectedRevision` (≥0) and **rejects** `maxChars`/`includeEvidence`; `load`/`list` accept `maxChars` (500–16000, default 6000) and `includeEvidence` (bool, default true; validated, unused for list) and **reject** `title`/`items`/`expectedRevision`. | Single object schema: save returns `{ok, action:'save', checkpointId, revision, title?, itemCount, totalChars, updatedAt}`; load returns `{ok, action:'load', found, checkpointId?, revision?, title?, itemCount?, totalChars?, updatedAt?, items?, truncated?, omittedItems?, evidenceOmitted?}`; list returns item previews (≤160 chars) + `charCount` for the **latest** checkpoint (D8; no history). |

Model arguments can **never** choose another workspace or session: `ctx_search`
`scope: 'session'` resolves to the caller's own session; `ctx_resume` always
uses `{workspaceId, sessionId: agent.id}`; unknown `sessionId`/`workspaceId`
properties are rejected. `ctx_resume` has **no delete/clear** action (core has
no checkpoint delete).

Opt-in admin tools — registered only with `adminTools: true` (D6):

| Tool | Purpose | Safety |
|---|---|---|
| `ctx_stats` | Workspace or session counts, bytes, **estimated** avoided/retrieval tokens, and actual provider-reported usage (`stats` aggregates `inputTokens/outputTokens/cacheReadTokens/cacheWriteTokens`). Optional `since`/`until` ISO-8601 timestamps filter ledger-derived counts. | Read-only; never writes ledger entries. Estimates are labelled as estimates; only `usage` is actual. |
| `ctx_doctor` | Adapter config, registered tools, capture/resume settings, workspace resolution, core doctor checks, local store diagnostics (or remote health), bounded diagnostics counters and recent events (10 by default, up to 50 with `verbose: true`). | Never throws for store/remote unavailability: returns `ok: false` with reasons. No content/secrets in events. |
| `ctx_purge` | Purge artifacts by `artifactIds` (1–100), `before` (ISO timestamp), or `everything: true` (alone). | **Dry run by default.** A real purge requires **both** `dryRun: false` and `confirm: true`; otherwise the call is forced to a dry run and says why. Workspace-scoped; checkpoints and DSH session logs are never touched. Core writes `purged` ledger entries; the adapter adds none. |

**No `ctx_execute`.** `execToolEnabled` defaults `false`; `true` is refused at
activation before anything is opened or registered (`P-04`, D10). No unconfined
execution path exists; a future `ctx_execute` must resolve the DSH session
sandbox policy and run only through `ctx.sandbox.confine` (or the confined PTC
runtime).

All tools declare `host: 'independent'` (they touch no execution host), use
plain JSON schemas inside DSH's enforced subset, and validate their own
arguments (DSH does not argument-validate raw definitions). Wrong types,
unknown keys, invalid enums/indices and item/total bounds fail with a typed
`INVALID_ARGUMENT` error naming the field; only the documented numeric bounds
(`limit`, `maxSnippetChars`, `maxChars`) are clamped. Every tool has
`output: { schema, render }`: `render` is the bounded model-facing text; `value`
is the canonical structured value PTC programs consume. Tools are automatically
PTC bindings.

## Configuration

Flat keys in the `cordis.patch.yml` row (defaults shown). Config is validated
raw in `apply` (no native Schemastery `Config`; D7): an explicitly invalid value
fails activation with a message naming the key, while `null`/`undefined` means
"unset → default". **Unknown keys** (including removed probe keys) are warned
about and shown by `ctx_doctor` (`unknownKeys=…`) but never fail activation.

| Key | Default | Bounds / semantics |
|---|---|---|
| `workspaceId` | `null` | Optional fixed workspace override (non-empty, ≤96 chars) for every session; bypasses cwd mapping. No env fallback (D11). |
| `principalId` | `'dsh'` | Provenance only (non-empty, ≤64), not a DSH account identity. |
| `dataDir` | `<DSH_HOME>/data/tessera-dsh` | Local store directory (config > `TESSERA_DSH_DATA_DIR` > default). `~` expanded; resolved absolute. Ignored in remote mode. Mirrors DSH's data category (D4). |
| `remoteUrl` / `remoteToken` | `null` / `null` | Remote mode only when **both** are present (config wins per field over `TESSERA_DSH_URL` / `TESSERA_DSH_TOKEN`). URL must be absolute `http(s)`, without credentials/query/fragment. Token must be a single non-empty token (≤8192) and is **never** logged, recorded or returned. Half configuration warns and keeps local mode. |
| `remoteTimeoutMs` | `5000` | **Per remote request**, 250–60000. It is **not** a whole-operation deadline: one call can issue several requests (see [Remote request counts and latency](#remote-request-counts-and-latency)). Total worst case ranges from 1 request (admin tools, resume note load) to 4 requests (~20 s at the default) for `ctx_resume save` conflicting without `expectedRevision`. |
| `captureEnabled` | `true` | Ingest eligible large successful text results (D1). `false` = fully off (no ingest, no replace, no ledger). |
| `replaceLargeResults` | `true` | Return a verified bounded pointer; requires `captureEnabled`. `false` = capture-only/observe mode (DSH spill still bounds the visible result). |
| `captureMinChars` | `4000` | 500–1,000,000; applies to capture and replacement eligibility (`totalChars >= captureMinChars`). |
| `replacePreviewChars` | `480` | 80–4000; pointer preview bound. Whole pointer is capped at `previewChars + 1024` chars. |
| `excludeTools` | `[]` | Additional exact-name exclusions (≤64 names, each ≤128 chars). Own `ctx_*` tools and `run_code` are **always** excluded regardless of config (D2). No allowlist mode in v1. |
| `capturePtcNested` | `false` | Opt-in capture of nested PTC results (D3). Default: nested PTC results pass through untouched. |
| `replacePtcNested` | `false` | Opt-in replacement of nested PTC `content` (requires `capturePtcNested: true`); never touches `value`. Default: pass through. |
| `resumeNoteEnabled` | `true` | Inject a bounded checkpoint-derived note on `agent/created` (D1/D9). |
| `resumeNoteMaxChars` | `2000` | 200–4000; whole note bound (UTF-16 code units). |
| `resumeNoteTimeoutMs` | `1000` | 50–5000; bounds the checkpoint load inside the serial `agent/created` hook. |
| `resumeNotePreamble` | built-in (`Tessera resume note for this session.`) | Optional first-line override (≤200 chars). |
| `resumeNoteOnCompaction` | `false` | **Not implemented in v1 (D9).** `false` is accepted; `true` is refused at activation with a clear message (no dedicated post-compaction injection path in shipped DSH). |
| `adminTools` | `false` | `true` registers `ctx_stats`, `ctx_doctor`, `ctx_purge`; off adds no schema cost. |
| `execToolEnabled` | `false` | `true` is refused at activation (P-04/D10); `ctx_execute` is never registered. |
| `ledgerUsage` | `true` | Write `usage` ledger entries from provider-reported session events. |
| `ledgerRetrieval` | `true` | Write adapter retrieval/capture ledger entries (`search`, `retrieved`, `replaced`, `fallback`, `error`). Core entries (`captured`, `deduplicated`, `checkpoint-saved`, `purged`) are always written by the core. |
| `diagnosticsMax` | `200` | 100–1000; in-memory diagnostics ring capacity for `ctx_doctor` (content-free). |

Deferred/omitted in v1 (recorded in the ledger): `dshSpillMaxInlineTokens`
(unknown-key warning; replaced calls record `dshSpillBaseline: null`),
`resumeNoteOnCompaction: true` (refused), and a `ctx_repair` tool (store
`repair()` is available from `@agenticos/tessera-store-sqlite` for offline
maintenance and is not exposed as a model tool).

Environment fallbacks: `TESSERA_DSH_DATA_DIR`, `TESSERA_DSH_URL`,
`TESSERA_DSH_TOKEN`. `DSH_HOME` (explicit path, `~` expanded, empty/whitespace
= unset, else `~/.dsh`) determines the default data directory. No environment
variable is read for workspace identity.

### Remote request counts and latency

`remoteTimeoutMs` bounds **each** HTTP request, not the whole tool call. Ledger
`record` calls on the tool paths are awaited (so failures are counted before
the call returns); capture, resume-note and usage ledger writes are backgrounded.
At the default `remoteTimeoutMs: 5000`, the blocking worst case per operation is:

| Operation | Blocking remote requests (worst case) | Blocking bound at default |
|---|---|---|
| `ctx_search` (success or failure) | search + awaited ledger `record` = 2 | 10 s |
| `ctx_get` success / not-found / get error | get + awaited `record` = 2 | 10 s |
| `ctx_get` out-of-range `blockIndex` | failed get + `0..1` block-count read + awaited error `record` = 3 | 15 s |
| `ctx_resume load` / `list` | load + awaited `record` = 2 | 10 s |
| `ctx_resume save` with `expectedRevision` (success) | save = 1 | 5 s |
| `ctx_resume save` without `expectedRevision` (success) | pre-load (latest revision) + save = 2 | 10 s |
| `ctx_resume save` CONFLICT with `expectedRevision` | save + conflict re-load + awaited error `record` = 3 | 15 s |
| `ctx_resume save` CONFLICT without `expectedRevision` | pre-load + save + conflict re-load + awaited error `record` = 4 | 20 s |
| `ctx_stats` / `ctx_purge` / `ctx_doctor` (remote) | one request = 1 | 5 s |
| Capture (`tools/post-execute`) | ingest + read-back get = 2 blocking (ledger `record` runs in the background and may add 1 more after the hook returns) | 10 s blocking (+5 s background) |
| Resume note (`agent/created`) | load = 1 blocking, also capped by `resumeNoteTimeoutMs` (default 1000 ms) for the hook; ledger `record` in the background | ≤1 s for the hook (+5 s background) |
| Usage (`session/event`) | 0 blocking; ledger `record` in the background = 1 | 0 blocking (+5 s background) |

The request counts above are pinned by tests (`lifecycle.test.ts`: save
conflict without `expectedRevision` = 4 requests, out-of-range `ctx_get` = 3
requests, save conflict with `expectedRevision` = 3 requests). A hanging service
is therefore bounded per request but a multi-request path can stall for several
× `remoteTimeoutMs`; lower `remoteTimeoutMs` if a tighter total bound matters.

## What gets captured and replaced

Automatic capture runs in the **default** `tools/post-execute` listener, after
`decision = await next()`, which sees the raw pre-spill result in DSH 0.3.0.
DSH's spill policy is composed outside the plugin and bounds
`decision.content ?? result.content` after `next()` returns; a returned pointer
is far under any spill budget and passes through unchanged. If spill instead ran
before the adapter (composed profile order), the result already carries a spill
notice; the adapter detects it and **refuses to capture** the incomplete text.

Skip (original decision returned unchanged) when any of:

1. `decision.kind !== 'accept'` (block/other policy wins);
2. the decision already has its own `content` or `value` (another policy replaced it);
3. `result.isError === true`;
4. the tool is `run_code`, an own `ctx_*` tool (hard-excluded; D2), or listed in `excludeTools`;
5. the call is a nested PTC program call (`exec.parent !== undefined`) unless `capturePtcNested: true` (D3);
6. `captureEnabled` is `false`;
7. content is not text-only (images/files/structured-only/empty), or total chars < `captureMinChars`;
8. the text is already a `[Tessera artifact]` pointer;
9. a DSH spill notice is present (evidence that the visible result is already bounded/incomplete);
10. the call was already processed in this plugin instance (agent + callId + tool; a non-empty callId is required to identify a call).

Capture + verify:

- Ingest the complete text blocks, preserving block boundaries (`{kind:'text', text}` per block), scoped to the caller's `{workspaceId, sessionId: agent.id, principalId}` with source `{kind:'tool', name, callId?}`.
- If `ingest.searchable !== true`, fail open.
- Read the artifact back with `get` (in 1000-block ranges) and require `totalBlocks === blockCount` and exact block-for-block text equality. Only then is the artifact "verified recoverable".
- **Replace only if** `replaceLargeResults` is true and (for a nested PTC call) `replacePtcNested` is true. Replacement sets `decision.content` to the bounded pointer and **never** sets, copies or mutates `value`; the caller's `result.value` object is untouched. In capture-only mode (or nested capture without `replacePtcNested`), the artifact is stored and the original decision is returned unchanged.
- Any failure — ingest error, remote timeout/unreachable, not searchable, read-back error/mismatch, internal exception — returns the **original decision object unchanged** and records a `fallback` ledger entry (when `ledgerRetrieval` is on and a scope is known) plus diagnostics. A pointer is never returned for unverified storage. Ledger write failures are counted and swallowed; they never change the returned result.

Pointer format (model-facing, one text block):

```text
[Tessera artifact] The complete result of tool "<tool>" (call <callId>) was stored by Tessera.
artifact: <artifactId>
workspace: <workspaceId>
size: <chars> chars, <bytes> UTF-8 bytes, <blocks> text block(s); searchable=true; read-back verified=true
preview (up to <previewChars> chars):
<preview>
Recover the full result with ctx_get({ artifactId: "<artifactId>" }) or find related captures with ctx_search({ query: "..." }).
```

Every interpolated field is bounded (tool 80, callId 160, artifactId 96,
workspaceId 96 chars); the whole pointer is capped at `previewChars + 1024`
chars and never exceeds it, even for pathological field sizes. The preview is a
UTF-16 hint (ellipsis counts inside `previewChars`); `ctx_get` offsets are code
points. The pointer contains no remote URL, token or mode; workspace is shown so
the model knows the scope. The recovery instruction is preserved because the
preview shrinks to fit rather than truncating the tail.

Per-call dedupe: a non-empty `callId` keyed with `agent.id` + tool name prevents
a duplicate post-execute path from capturing/replacing twice; the stored
checkpoint/artifact itself is still content-hash deduped by the core (a new call
with identical content reuses the artifact and still gets its own pointer).

`tools/result` is observed (emit, fail-open) only to record a bounded **DSH
spill baseline** in diagnostics for non-replaced results (`finalChars`,
`finalBytes`, `spillNoticeSeen`, parsed `omittedBytes`) — e.g. the capture-only
mode or a result that was already spilled. No prepended observers and no PTC
dispatch-log listener are registered; PTC values are never touched.

## Resume notes

On `agent/created` (serial and awaited, never throws, returns `undefined`):

1. Resolve the workspace and session id (`agent.id`, falling back to
   `agent.session.id` / header id). If `resumeNoteEnabled` is false, the session
   has no resolvable workspace, the store is degraded, the agent id was already
   injected in this plugin process, or the agent has no `inject` function → skip
   safely (no note, no failure).
2. Load that session's latest checkpoint (`{workspaceId, sessionId: agent.id}`)
   behind `resumeNoteTimeoutMs` (default 1000 ms). A timeout or load error is
   contained (fallback ledger + diagnostics); a missing checkpoint produces no
   note and no ledger entry.
3. Build a bounded note (≤ `resumeNoteMaxChars`, default 2000): preamble +
   checkpoint line (`id`, revision, updated, optional title) + sections in
   priority order **Goal → Next steps → Decisions → Verified facts → Open
   questions** (checkpoint order preserved within a kind), each item bounded to
   240 chars, evidence omitted (available via `ctx_resume load`). If content is
   cut or items are omitted, the note ends with
   `(truncated; call ctx_resume load for the full checkpoint)`. An empty
   checkpoint renders `(checkpoint has no items)` and is not marked truncated.
4. Call `agent.inject(message)` with a frozen `UserMessage`-shaped notice:
   `{id: <uuid>, role: 'user', content: [{type: 'text', text: note}], source: {kind: 'tessera-dsh', form: 'notice', summary: ≤120 chars}}`.
   A throwing injector or rejecting returned thenable is contained; a later
   successful inject for the same agent id is still possible (only a successful
   inject is remembered).
5. Mark the agent id injected (dedupe per plugin instance/process, bounded 10k)
   and record one `retrieved` ledger entry (`detail.kind = 'resume-note'`) when
   a checkpoint was found or a load was attempted and found/fallback facts are
   known. Each new DSH process injects once for its own agent creation; the
   session inbox (`agent/inbox/spliced`) accumulates bounded notes across
   resumes by design.

`startup` and `resume` are the live paths; `clear` and `compact` are type-union
values with **no installed emitter in DSH 0.3.0-rc.4** (covered by fake-context
tests only). There is **no post-compaction re-inject** in v1 (D9); the note is
only injected at `agent/created`. No host session events are appended or
invented; the note rides the supported `Agent.inject` / inbox path.

## Scope, workspace mapping and storage

Explicit scope on every core call: `workspaceId`, `sessionId`, `principalId`.
Session id = `agent.id` (= `agent.session.id`; header id fallback).

Working directory: the optional `workingDirectory` service (`host(session)` for
non-local exec hosts first, then `get(session)`), falling back to
`session.header.cwd`. `process.cwd()` is **never** used. If neither an override
nor a resolvable cwd exists, `ctx_*` tools fail with typed `UNAVAILABLE` and
hooks skip (no ambient fallback).

**Host-without-cwd rule (L19):** when `workingDirectory.host(session)` reports
a non-local execution host, that host is authoritative; if its `cwd` is
missing or blank the session is **unresolved** — `ctx_*` tools fail with typed
`UNAVAILABLE` and hooks skip. It never falls back to the local
`workingDirectory.get(session)` default or `session.header.cwd`, because that
could map a remote session onto a local workspace. An explicit `workspaceId`
override still applies and keeps the host id in provenance. A returned host
object is always authoritative for the cwd; only an absent `host(session)`
result selects local service/header cwd mapping.

```text
workspaceKey(cwd or host):
  workspaceId override set            -> workspaceId verbatim (source = override)
  host(session) = {id, cwd}           -> "host:<id>:<cwd/" forward slashes, trailing / stripped>" (not case-folded; source = cwd)
  host(session) cwd missing/blank     -> unresolved (null); never the local service/header cwd
  else cwd = service.get ?? header.cwd
    absolute cwd -> resolve, realpath.native if possible, "/" separators, strip trailing "/", lowercase on win32
    relative cwd -> opaque key (never resolved against process.cwd)
  workspaceId = "ws_dsh_" + sha256("tessera:dsh:workspace:v1:" + key).slice(0,24)
```

`workspaceSource` (`override` / `cwd` / `service-default`) is recorded in
diagnostics, `ctx_doctor`, ledger detail and the resume-note ledger entry.
Sessions/subagents in the same cwd share a workspace (workspace artifacts are
shared; checkpoints are keyed by session id and stay private). Different cwd or
different exec host → different workspace. The `workspaceId` override applies
to every session.

Local mode (default): `createSqliteTessera({ dataDir })` from
`@agenticos/tessera-store-sqlite` — SQLite + FTS5 + immutable content files
under `dataDir`; `tessera.doctor()` and async `store.diagnostics()` feed
`ctx_doctor`; `store.close()` drains in-flight operations. The data directory is
created on first open. The store is single-user local; `principalId` is
provenance only. **Search rank order/top-N is backend-local** (SQLite BM25);
the adapter never depends on ordering for correctness and never re-ranks.

Remote mode: `createRemoteTessera({ baseUrl, token, timeoutMs })` from
`@agenticos/tessera-client`; the same tools/capture/resume call the service.
Remote construction errors (invalid URL/token) fail activation; unreachability
is handled per call: explicit retrieval (`ctx_search`/`ctx_get`/`ctx_resume`)
fails visibly with the client's typed error, capture and resume-note fail open.
The local data directory is ignored in remote mode. The token is sent only as
an `Authorization: Bearer` header and never appears in pointers, tool output,
ledger, diagnostics, logs or errors; recorded remote URLs are sanitized to
origin + path.

## Failure policy and lifecycle

| Situation | Behavior |
|---|---|
| Invalid config (type/range/enum/unknown combination) | Activation throws `ConfigError` naming the key; nothing is opened or registered. |
| `execToolEnabled: true` | Activation throws before store creation/registration; no `ctx_execute` exists. |
| Remote client construction failure | Activation throws a clear error (no token in the message). |
| Local store open failure (unwritable dir, corrupt DB, missing FTS5) | **Degraded activation**: plugin activates, tools return typed `UNAVAILABLE` with the stored reason, hooks no-op, `ctx_doctor` reports `ok: false`; the host session is unaffected. A warning is logged; `degradedActivations` counter increments. |
| Capture (`ingest`/read-back) failure or timeout | Original decision returned unchanged; `fallback` ledger entry (`reason`: `ingest-failed` / `timeout` / `not-searchable` / `verification-failed` / `internal`) + diagnostics; never a pointer. |
| `next()` in post-execute rejects | Rethrown unchanged (host policy behavior preserved); counted in diagnostics. |
| Ledger write failure | Counted (`ledgerWriteErrors`), recorded in diagnostics, swallowed; tool/capture/note result is unaffected. |
| Resume-note timeout/load/inject failure | Contained; no note; diagnostics + optional fallback `retrieved` ledger entry; agent creation succeeds. |
| `session/event` handler failure | Contained; listener returns `undefined`; `usageErrors` counter. The emit feed is never blocked (usage/note/capture ledger writes are backgrounded; bridge tracks them). |
| Unload | `ctx.effect` disposers run in reverse: listeners and tools unregister first, then the store closes last. `close()` sets a closing flag (new operations reject with retryable `UNAVAILABLE`), drains tracked in-flight work with a bound (2 s), then closes the local store (3 s bound). It is idempotent and never rejects; a close failure is logged and recorded. |

`inject = ['tools']` is the only hard dependency. `workingDirectory` is read
via `ctx.get` when present (never a hard inject). The plugin registers no
services and edits no profile files.

## Ledger and accounting honesty

The core writes `captured`/`deduplicated` (ingest), `checkpoint-saved` (save),
`purged` (real purge). The adapter adds (no duplicates), all gated by
`ledgerRetrieval` except `usage` (`ledgerUsage`):

| When | action / outcome | Key fields | detail |
|---|---|---|---|
| Pointer returned after verified storage | `replaced` / `ok` | workspace, session, principal, `tool`, `artifactId`, `originalBytes`, `displayedBytes`, `avoidedTokensEstimate = ceil((originalBytes − displayedBytes)/4)`, `retrievalTokensEstimate: 0`, `durationMs` | `isPtc`, `originalChars`, `pointerChars`, `blockCount`, `previewChars`, `mode`, `recovered: true`, `readBackVerified: true`, `dshSpillBaseline: null`, `captureMode: 'replace'`, `created`, `deduplicated`, `workspaceSource` |
| Capture/replace failed open | `fallback` / `fallback` | workspace, session, principal, `tool`, `originalBytes?`, `durationMs` | `reason`, `mode`, `isPtc`, `workspaceSource`, `errorCode?`, `retryable?`, `errorName?`, `artifactId?`, `originalChars?`, `verificationError?` |
| `ctx_search` success | `search` / `ok` | workspace, session, principal, `retrievalTokensEstimate` (= returned estimate), `durationMs` | `query`, `scope`, `hitCount`, `truncated` |
| `ctx_get` success | `retrieved` / `ok` | workspace, session, principal, `artifactId`, `displayedBytes` (returned text UTF-8 bytes), `retrievalTokensEstimate`, `durationMs` | `blockIndex`, `blockType`, `chars` (code points), `returnedBytes`, `offset`, `endOffset`, `totalChars`, `totalBlocks`, `truncated`, `nextOffset?` |
| `ctx_resume` load/list success (incl. `found: false`) | `retrieved` / `ok` | workspace, session, principal, `displayedBytes`, `retrievalTokensEstimate`, `durationMs` | `kind: checkpoint-load|checkpoint-list`, `found`, `revision?`, `truncated`, `itemCount`, `omittedItems`, `includeEvidence` (load), `evidenceOmitted?` |
| Resume note injected / attempted | `retrieved` / `ok` (injected) or `fallback` (load failed, timeout, inject failed) | workspace, session, principal, `displayedBytes` + `retrievalTokensEstimate` when injected, `durationMs` | `kind: 'resume-note'`, `source` (`startup|resume|clear|compact`), `injected`, `found`, `revision?`, `noteChars?`, `truncated?`, `omittedItems?`, `failure?`, `errorCode?`, `mode`, `workspaceSource` |
| Default tool failure after scope resolution | `error` / `error` | workspace, session, principal, `tool`, `artifactId?` (ctx_get), `durationMs` | `errorCode`, `retryable`, `errorName?`, plus tool-specific detail (`latestRevision` on resume CONFLICT) |
| Provider usage (`assistant/message`, `assistant/attempt` stream usage, `compaction/summary`) | `usage` / `ok` | workspace, session, principal | `source` (`assistant-message|assistant-attempt|compaction-summary`), `inputTokens`, `outputTokens`, optional `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, `totalTokens`, `turn`, `step`, `provider?`, `model?`, `compactionId?`, `shadowedTokenCount?`, `llmStreamCall?`, `sessionSeq` |

`ctx_resume save` writes no adapter ledger entry (core `checkpoint-saved`
covers it); `ctx_stats`/`ctx_doctor`/`ctx_purge` write none (core writes
`purged` on a real purge). Admin tool failures are diagnostics only.

**Estimates vs actual usage.** `avoidedTokensEstimate` is an estimate against
the recorded pre-replacement size (`originalBytes − displayedBytes`, `/4`); it
is never actual usage. `retrievalTokensEstimate` is the estimated cost of
content returned by retrieval (`ctx_search` estimate, returned text bytes/4 for
`ctx_get`/`ctx_resume`/resume-note). Actual provider usage lives only in `usage`
entries and is summed by core `stats` into `usage` (`inputTokens`,
`outputTokens`, `cacheReadTokens`, `cacheWriteTokens`; `reasoningTokens` and
`totalTokens` are preserved in `detail`, not summed). Net avoided = gross
estimate − retrieval estimate.

**Not obtainable without new host events (stated honestly):** exact per-tool
token attribution/counterfactual savings (DSH reports provider usage per model
call, not per tool result); the DSH spill baseline for a *replaced* call (spill
is bypassed, so `dshSpillBaseline: null`); a guaranteed post-compaction note
delivery; session-final totals. For non-replaced calls, the `tools/result`
observer records the actual final size and spill notice/omitted bytes in
diagnostics (`spillObserved`, `tool-result` events). Usage events are deduped by
`sessionId + event.seq`; no history is backfilled on resume (the feed is
live-only, so old events are never double-counted).

## Build, typecheck, test

```sh
pnpm --filter @agenticos/tessera-dsh typecheck   # ensures core/store/client libs, then tsc --noEmit
pnpm --filter @agenticos/tessera-dsh test        # 149 tests across 12 files
pnpm --filter @agenticos/tessera-dsh build       # self-contained lib/index.js
node scripts/check-boundary.mjs                  # core boundary (store/core untouched)
```

`scripts/ensure-deps.mjs` builds core/store-sqlite/client only when their
`lib/` outputs are missing (fresh worktree); when the root `pnpm build` already
ran it is a no-op. `scripts/build.mjs` bundles `src/index.ts` with esbuild
(ESM, node22, sourcemap) and **fails the build** if core/store-sqlite/client
modules are not inlined, if any `@agenticos/tessera-*` or `@deepseek-ai/*`
runtime import remains in static `from`/`import(...)`/`require(...)` form, if
`node:sqlite` is not kept as a builtin, or if the plugin contract exports
(`name`, `inject`, `apply`, tool lists) are missing.

Latest lane evidence (worktree base `17cd308`; packaging lane TL-04):

- `pnpm --filter @agenticos/tessera-dsh typecheck` → exit 0.
- `pnpm --filter @agenticos/tessera-dsh test` → **149 passed / 12 files**
  (workspace 16, config 9, tools 27, admin 12, capture 22, resume 15, usage 9,
  lifecycle 8, build 4, schema-cost 4, package 10, packaging 13).
- `pnpm --filter @agenticos/tessera-dsh build` → exit 0,
  **278,900-byte** `lib/index.js`; core (12 modules), store-sqlite (12 modules)
  and client (2 modules) inlined; `node:sqlite` builtin preserved; no
  `@agenticos`/`@deepseek-ai` runtime import in `from`/`import()`/`require()`.
- `pnpm pack --dry-run --json` (from `packages/dsh`) → `agenticos-tessera-dsh-0.1.0.tgz`
  with exactly 10 files: `cordis.patch.yml`, `docs/DETAIL.md`,
  `docs/preview.svg`, `icon.svg`, `lib/index.js`, `lib/index.js.map`,
  `LICENSE`, `locale/en.json`, `package.json`, `README.md`. `--dry-run` writes
  no tarball, and no tarball is committed.
- `node scripts/check-boundary.mjs` → OK. Store/core untouched
  (`pnpm --filter @agenticos/tessera-store-sqlite test` not re-run in this lane;
  coordinator runs the full gate).
- Packaging-lane parent-failing proof (base `17cd308` snapshot + the new tests):
  `tests/packaging.test.ts` fails at load because `locale/en.json`,
  `docs/DETAIL.md`, `docs/preview.svg` and `icon.svg` do not exist on the
  parent; `tests/package.test.ts` fails the version (`0.0.1` ≠ `0.1.0` and
  `PLUGIN_VERSION = '0.0.1'`), exports, files and scripts guards. All pass on
  the lane.
- Adapter lane evidence (base `2c0427a`, merged at `17cd308`): typecheck exit 0;
  **132 passed / 11 files** (workspace 16, config 9, tools 27, admin 12,
  capture 22, resume 15, usage 9, lifecycle 8, build 4, package 6,
  schema-cost 4); build 278,900 bytes; boundary OK; parent-failing proof on
  `2c0427a`: 9 new suites fail collection + `package.test.ts` 5/6 = 14 failed
  items, 5 pass. Full matrix and delta evidence are in
  [`docs/dsh-adapter.md`](../../docs/dsh-adapter.md) §5 and
  [`docs/progress/tessera-local/dsh-adapter.md`](../../docs/progress/tessera-local/dsh-adapter.md).

Tests are fake-context + real SQLite store (a second in-process handle shares
the store's per-path operation queue) and remote-mode `fetch` stubs; no live
DSH, mock LLM, service or profile install is run by this lane. Coverage maps to
the recon §8.3 list: workspace mapping/normalization/host/override; tool
surface/schema-subset/PTC-binding checks; `ctx_search`/`ctx_get`/`ctx_resume`
semantics, bounds, errors, session privacy, evidence caps, ledger facts;
capture/replace eligibility, threshold, pointer bound, read-back, fail-open,
no-value, exclusions, dedupe, capture-only, PTC nested opt-in, spill
composition and `tools/result` spill baseline; resume-note injection/sources/
dedupe/timeout/failure/clear/compact; usage sources/dedupe/zero/missing/error
containment; admin tools and safety; exec refusal; degraded/remote/lifecycle/
build self-containment; manifest and `cordis.patch.yml` guards.
`packaging.test.ts` adds the release-metadata guards: locale title/description
coverage and honesty (tools, data/privacy, schema surface, limits, disabling),
detail target and the one-image `DETAIL.md` rule, icon/preview self-containment
plus size/dimension/padding limits and WCAG ≥3:1 icon contrast against white
and the panel backdrop, and LICENSE/release-doc checks;
`package.test.ts` additionally pins version `0.1.0`/`PLUGIN_VERSION`
alignment, exports, the packed `files` set and the absence of install scripts.

## Install and release metadata

**Release:** `@agenticos/tessera-dsh@0.1.0` — first usable local edition.
`private: true` (local install; not npm-published), MIT (`LICENSE` copied from
the repository root), `engines.dsh: ^0.3.0-rc.3` (DSH 0.3.0 line only; design
verified against 0.3.0-rc.4). The runtime-reported version (`PLUGIN_VERSION`,
used by `ctx_doctor` and the `plugin/apply` log) is pinned equal to the package
version by a manifest guard test.

### What ships and what Plugin Manager displays

| Resource | Path | Notes |
|---|---|---|
| Runtime bundle | `lib/index.js` | Built by `pnpm build` / `prepack`; self-contained ESM with Core, store-sqlite and client inlined; `node:sqlite` stays a host builtin; no `@agenticos/*` or `@deepseek-ai/*` runtime import; 278,900 bytes at `0.1.0` (plus `lib/index.js.map`). |
| Bundle patch | `cordis.patch.yml` | Inserts row `id: tessera-dsh`, `name: '@agenticos/tessera-dsh'` with the production defaults. |
| Display metadata | `locale/en.json` | `meta.title`: `Tessera`; `meta.description`: capability, exact tools/usage, data location/privacy, added tool-schema surface, honest limits and what disabling changes; `meta.detail`: `docs/DETAIL.md`. |
| Detail document | `docs/DETAIL.md` | Exactly one image line with meaningful alt text (no headings or usage/installation prose). |
| Feature image | `docs/preview.svg` | 640×300, self-contained and text-free, opaque backdrop readable in light and dark; one example: a large tool result becomes a compact verified pointer that links to the full content in the searchable workspace store. 3,203 bytes (Host limit 5 MiB; recommended ≤ 1 MiB across variants). |
| Icon | `icon.svg` | Original 36×36 mosaic-T mark (five rounded tiles in the Tessera palette), transparent background/no tile, no `<text>`/`<style>`/`<image>`/`<script>`/`foreignObject`; 472 bytes (limit 256 KiB), read from `./icon`. |
| Docs / license | `README.md`, `LICENSE` | This reference; MIT license. |

```text
pnpm pack --dry-run --json (0.1.0) -> agenticos-tessera-dsh-0.1.0.tgz:
  cordis.patch.yml   docs/DETAIL.md   docs/preview.svg   icon.svg
  lib/index.js       lib/index.js.map LICENSE            locale/en.json
  package.json       README.md
```

Ten packed files; `src`, `tests`, `scripts` and `tsconfig.json` are not packed.

### Exports, packed files and scripts

| Export | Target | Consumer |
|---|---|---|
| `.` | `./lib/index.js` | Cordis/Loader plugin entry (`name`/`inject`/`apply`) |
| `./locale/*.json` | `./locale/*.json` | Plugin Manager / Settings display metadata (`locale/en.json`) |
| `./icon` | `./icon.svg` | Plugin Manager bundle icon |
| `./package.json` | `./package.json` | Manifest fallback for title/description/version |

- `files`: `lib`, `cordis.patch.yml`, `locale/*.json`, `docs`, `icon.svg`, `README.md`, `LICENSE` — every runtime and display resource.
- `prepack`: `node scripts/ensure-deps.mjs && node scripts/build.mjs`. `pnpm pack` builds `lib/index.js` (and missing workspace prerequisites) before packing, so a clean checkout after `pnpm install` produces a complete tarball. `prepack` is a pack-time script, not an install script: there are no `preinstall`/`install`/`postinstall`/`prepare` hooks, no runtime dependencies and no native modules, so no `pendingBuilds`/`approvedBuilds` are expected.
- `private: true` is accepted by pnpm for local directory/tarball installs; nothing is published to npm.

### Installing in DSH

1. **Packed tarball (recommended for the regular profile, D5).** From `packages/dsh`:

   ```sh
   pnpm pack
   # prepack builds lib/index.js; writes agenticos-tessera-dsh-0.1.0.tgz
   ```

   Install the **absolute** `.tgz` path with Plugin Manager or
   `plugin_manager install_bundle` (when the session exposes the tool), or with
   the CLI fallback:

   ```sh
   dsh plugin --profile <profile> add <absolute path>/agenticos-tessera-dsh-0.1.0.tgz
   ```

   pnpm copies the tarball into the profile, so the install is not tied to this
   checkout. Verify the packed list with `pnpm pack --dry-run --json`.
2. **Local directory (developer loop / isolated profiles).** Install the
   absolute path to `packages/dsh` (Plugin Manager or `install_bundle`). pnpm
   records a `link:` dependency pointing at this checkout; the bundle reloads
   on profile recomposition (for HMR, call `set_plugin` on the row with
   `enabled: true` after changing files). Moving or deleting the checkout breaks
   the install, so do not use a directory install for the durable regular
   profile.
3. **CLI fallback and Desktop.** `dsh plugin --profile <p> add <absolute dir or .tgz>`
   runs pnpm and reconciles bundles for non-desktop profiles. For
   `--profile desktop`, quit Desktop fully first, run the add, relaunch, then
   verify in a **new** session. `plugin_manager` tool availability depends on
   the session (`include:tool-plugin-manager` is inactive in the current
   desktop profile while the Plugin Manager service and Plugins page are live —
   see the recon note, §7.4); use the GUI Plugins page or the CLI fallback if
   the tool is absent. Do not hand-edit the profile's `package.json` or
   `cordis.patch.yml` to install, select or enable/disable bundles — Plugin
   Manager / `install_bundle` (or the CLI fallback) owns installation and
   selection; config overrides for an installed row are separate (see
   [Changing the row configuration after install](#changing-the-row-configuration-after-install)).
4. **After install.** Enable the Tessera bundle if it is not enabled
   automatically; it is listed as **Tessera** on the Plugins page (Plugin
   Manager) with the description, icon and detail page. Open a new session: native-root
   `Tool.listTools` should include `ctx_search`, `ctx_get`, `ctx_resume` and no
   `ctx_execute` or admin tools (admin tools only with `adminTools: true`). All
   options live in the `tessera-dsh` row config; the defaults need no
   configuration.

### Changing the row configuration after install

The bundle layer supplies the `tessera-dsh` row defaults from
`packages/dsh/cordis.patch.yml` (packed into the tarball as
`cordis.patch.yml`). Two supported ways to change them:

- **Tarball / regular install — override the row in the profile's `cordis.patch.yml`.**
  Add an id-targeted entry for `tessera-dsh` to the profile's own patch layer
  (the profile `cordis.patch.yml` is applied after every bundle layer). A
  patch entry with an `id` and no `insert` targets the existing row and
  replaces its fields; **`config` is replaced wholesale, never deep-merged**,
  so restate every field the row needs. The simplest safe form is to copy the
  full `config` block below and edit what you need. Keys omitted from the
  override fall back to the adapter's built-in defaults, not to the bundle
  row's values, so restate every key you rely on — including **both**
  `remoteUrl` and `remoteToken` for remote mode and any `!!js` environment
  expressions.

  ```yaml
  - id: tessera-dsh
    name: '@agenticos/tessera-dsh'
    config:
      captureEnabled: true
      replaceLargeResults: true
      captureMinChars: 4000
      replacePreviewChars: 480
      excludeTools: []
      capturePtcNested: false
      replacePtcNested: false
      resumeNoteEnabled: true
      resumeNoteMaxChars: 2000
      resumeNoteTimeoutMs: 1000
      adminTools: false
      execToolEnabled: false
      ledgerUsage: true
      ledgerRetrieval: true
      diagnosticsMax: 200
      principalId: dsh
      # Optional keys — uncomment what you need (full table above):
      # dataDir: !!js process.env.TESSERA_DSH_DATA_DIR || null
      # workspaceId: ws_example
      # remoteUrl: http://127.0.0.1:8797
      # remoteToken: !!js process.env.TESSERA_DSH_TOKEN || null
      # remoteTimeoutMs: 5000
      # resumeNotePreamble: 'Tessera resume note for this session.'
      # resumeNoteOnCompaction: false   # true is refused at activation
  ```

  The `name` line asserts the existing plugin name (it does not rename the
  row) and is optional. Keep tokens out of the patch: omit `remoteToken` so
  the `TESSERA_DSH_TOKEN` fallback applies, or use the `!!js` expression
  shown. Restart DSH so the new patch layer is composed. If both the profile
  patch and the bundle layer set `tessera-dsh`, the profile patch wins.
- **Linked directory install — edit the bundle row.** Edit
  `packages/dsh/cordis.patch.yml` in the linked checkout, then recompose the
  profile (call `set_plugin` on the `tessera-dsh` row with `enabled: true`;
  no restart is needed while HMR is active). If the profile patch also
  overrides `tessera-dsh`, that higher-priority layer wins.

The "do not hand-edit" rule above concerns **installation, selection and
enable/disable state** (the profile manifest and bundle selection), which
Plugin Manager / `install_bundle` owns. A `tessera-dsh` config override in the
profile patch is the supported way to change settings for an installed
(tarball) row without touching the installed package files; do not edit the
tarball's installed copy under the profile's `node_modules`.

**Verified here vs coordinator-owned.** The metadata/locale/detail/icon/preview
constraints, exports/files, packed file list, MIT LICENSE, build
self-containment and version alignment are verified statically and in tests.
Actual installation (`install_bundle`/CLI), HMR/live reload, new-session tool
visibility and the rendered Plugins page (icon/detail/themes/390 px) are **not**
verified in this environment: they belong to the coordinator's W-TL-02…W-TL-05
walks and the owner-visible regular-profile install. The tarball install path
itself was exercised only with `pnpm pack --dry-run`, not installed. Walk
recipes (capture + pointer recovery via a second session or literal artifact
id, cross-session search, workspace isolation, resume save/load, model-visible
resume note, `ctx_execute` absence, admin overlay, `exec` refusal) are listed in
[`docs/dsh-adapter.md`](../../docs/dsh-adapter.md).

## Known limits / unverified in this lane

- **Not live-walked yet**: production capture/replacement, `ctx_*` tools,
  resume-note model visibility, degraded remote behavior, profile install and
  rendered Plugin Manager UI are pending the coordinator's W-TL walks; runtime
  evidence in this README is fake-context + real SQLite + fetch-stub +
  built-bundle E2E only.
- DSH 0.3.0-rc.4 `clear`/`compact` `agent/created` sources have no installed
  emitter; compaction re-inject is not implemented (D9).
- `ctx_execute` is absent; no confined execution path is proven (P-04/D10).
- DSH spill baseline for replaced calls is unknowable (`dshSpillBaseline:
  null`); `dshSpillMaxInlineTokens` is not implemented.
- Per-call usage/token attribution for individual tools is not available from
  DSH; saved-token figures are estimates. Exact `ctx_search` ranking order is
  backend-local (SQLite BM25) and `ctx_search` has no `tool` filter in v1 (D13).
- `ctx_resume list` shows the latest checkpoint only (no version history; D8);
  checkpoint delete/clear does not exist. `ctx_purge` never removes checkpoints,
  session logs, ledger history or tombstones.
- Store `repair()`/diagnostics maintenance is not exposed as a model tool;
  run store maintenance offline. `node:sqlite` is verified on Node 24.19 /
  SQLite 3.53.3 (store lane) and DSH's Electron runtime Node 24.22.3 / SQLite
  3.54.1 + FTS5 (design recon, live probe); older Node 22.x builds are not
  verified.
- Remote mode: `remoteTimeoutMs` bounds each request, not a whole tool call;
  the blocking worst case is 1–4 requests (5–20 s at the default) as listed in
  [Remote request counts and latency](#remote-request-counts-and-latency).
  Remote failures in capture/resume fail open; retrieval fails visibly.
  TLS/production auth and hosted deployment (`OPS-01`) are out of scope;
  mock/service tests only in this lane.
- Local data is unencrypted on disk (store limit); no retention job; a real
  purge removes artifacts/chunks/content files but keeps append-only ledger
  and change-log history.
- Release metadata/assets are complete as of `0.1.0` (TL-04), but no profile
  install, HMR reload, new-session tool check or rendered Plugin Manager page
  (icon/detail/themes/390 px) is verified by this lane; the tarball was checked
  with `pnpm pack --dry-run` only. See
  [Install and release metadata](#install-and-release-metadata).

## Source map

| File | Responsibility |
|---|---|
| `src/index.ts` | `name`/`inject`/`apply`; config validation, exec refusal, degraded handling, tool/listener registration, close effect, apply log, `tools/result` spill observer. |
| `src/config.ts` | Raw config validation, defaults, env fallbacks, remote URL validation, `DSH_HOME`/data-dir resolution. |
| `src/workspace.ts` | Session id, working-directory resolution, cwd/host normalization, deterministic workspace id, explicit scope resolution. |
| `src/core-bridge.ts` | Local SQLite store or remote client, guarded `Tessera` facade, degraded state, doctor/diagnostics, close/drain. |
| `src/capture.ts` | Post-execute eligibility, capture + read-back verification, pointer builder/replacement, dedupe, fail-open + ledger/diagnostics. |
| `src/resume-note.ts` | Bounded checkpoint note builder and frozen `agent.inject` notice message. |
| `src/resume.ts` | `agent/created` handler: timeout load, note injection, dedupe, fail-open, ledger/diagnostics. |
| `src/usage.ts` | Event-usage extraction (`assistant/message`, `assistant/attempt`, `compaction/summary`) and background `usage` ledger writes. |
| `src/tools.ts` | `ctx_search`/`ctx_get`/`ctx_resume` + admin tools: schemas, argument validation, execution, renderers. |
| `src/diagnostics.ts` | Bounded content-free ring + counters for `ctx_doctor`. |
| `src/ledger.ts`, `src/errors.ts`, `src/text.ts`, `src/runtime.ts`, `src/types.ts`, `src/content.ts`, `src/schema-cost.ts` | Safe ledger writes/estimates, typed errors, bounded text/code-point helpers, runtime wiring, structural DSH types, spill-notice helpers, schema-cost measurement. |
| `scripts/build.mjs`, `scripts/ensure-deps.mjs` | Self-contained bundle build + self-containment checks; scoped-gate dependency bootstrap and `prepack` build. |
| `cordis.patch.yml` | Production row (`id: tessera-dsh`, `name: '@agenticos/tessera-dsh'`) with defaults and documented env/remote options. |
| `locale/en.json` | Plugin Manager display metadata: `meta.title` `Tessera`, honest `meta.description` (capability, tools, data/privacy, schema surface, limits, disabling), `meta.detail` `docs/DETAIL.md`. |
| `docs/DETAIL.md`, `docs/preview.svg` | One-image detail document and its 640×300 text-free, self-contained feature illustration (own backdrop; content inside ~32-unit padding). |
| `icon.svg` | Original 36×36 mosaic-T plugin mark: five rounded tiles, Tessera palette, no tile/background, no text/style/image/script/foreignObject. |
| `LICENSE` | MIT license copied from the repository root. |
