# @agenticos/tessera-client

Remote implementation of the `Tessera` operation contract from `@agenticos/tessera-core`,
speaking the versioned HTTP JSON API exposed by `@agenticos/tessera-service`.

```ts
import { createRemoteTessera } from '@agenticos/tessera-client';

const tessera = createRemoteTessera({
  baseUrl: 'http://127.0.0.1:8787',
  token: process.env.TESSERA_TOKEN!,
});

const ingested = await tessera.ingest({
  workspaceId: 'ws_smoke',
  sessionId: 'session_smoke',
  principalId: 'user_smoke',
  source: { kind: 'tool', name: 'smoke' },
  content: [{ kind: 'text', text: 'hello tessera smoke' }],
});

const found = await tessera.search({ workspaceId: 'ws_smoke', query: 'tessera' });
const content = await tessera.get({ workspaceId: 'ws_smoke', artifactId: ingested.artifact.id });

try {
  await tessera.saveCheckpoint({
    workspaceId: 'ws_smoke',
    sessionId: 'session_smoke',
    principalId: 'user_smoke',
    expectedRevision: 1, // stale after a concurrent save
    items: [],
  });
} catch (error) {
  // error is a TesseraError reconstructed from the service error envelope
  if (isTesseraError(error) && error.code === 'CONFLICT') {
    const latest = await tessera.loadCheckpoint({ workspaceId: 'ws_smoke', sessionId: 'session_smoke' });
  }
}
```

The returned object implements the core `Tessera` interface with the same operations and return
shapes as `createInMemoryTessera().tessera`: `ingest`, `get`, `search`, `saveCheckpoint`,
`loadCheckpoint`, `record`, `stats`, `doctor`, `purge`, `analyze`.

## Options

`createRemoteTessera(options: RemoteTesseraOptions): Tessera`

| Option | Meaning |
|---|---|
| `baseUrl` | Absolute `http`/`https` service URL. A trailing slash and a path prefix (e.g. `https://host/api`) are supported; query/fragment are rejected. |
| `token` | Non-empty bearer token sent as `Authorization: Bearer <token>`. Trimmed; invalid options throw `TesseraError('INVALID_ARGUMENT')` at creation. |
| `fetch?` | Custom fetch implementation `(input, init) => Promise<Response>`; defaults to `globalThis.fetch`. |
| `timeoutMs?` | Per-request timeout in milliseconds (aborts the request); default `30000`. Must be a positive finite number. |
| `signal?` | Caller `AbortSignal` linked to every request. |

Each call is `POST {baseUrl}/v1/ops/{operation}` with `Content-Type: application/json`,
`Accept: application/json` and the bearer header. `get(ref, range?)` sends `{ref, range?}`; `doctor()`
sends `{}`. Inputs are the core DTOs exactly as passed; scope is never inferred client-side.

## Errors

Failures reject with `TesseraError` (`name: 'TesseraError'`, `code`, `message`, `retryable`,
`details?`, `toJSON()`), so `isTesseraError` and `instanceof TesseraError` work the same as with the
in-process core:

- **Service error envelope** (`{"ok":false,"error":{code,message,retryable,details?}}`) — reconstructed
  exactly; the envelope is authoritative whatever the HTTP status. This covers `INVALID_ARGUMENT`
  (400), `FORBIDDEN` (401/403), `NOT_FOUND` (404), `CONFLICT` (409), `LIMIT_EXCEEDED` (413),
  `UNAVAILABLE` / `RUNNER_UNAVAILABLE` (503) and `INTERNAL` (500).
- **Network failure** (`fetch` rejects) — `TesseraError('UNAVAILABLE')`, `retryable: true`,
  `details: {reason: 'network', operation}`.
- **Timeout** — `TesseraError('UNAVAILABLE')`, `retryable: true`,
  `details: {reason: 'timeout', operation, timeoutMs}`.
- **Caller abort** — `TesseraError('UNAVAILABLE')`, `retryable: true`,
  `details: {reason: 'aborted', operation}`.
- **Non-conforming error response** (non-JSON body, malformed envelope) — mapped from the HTTP
  status (400/405/415/422 → `INVALID_ARGUMENT`, 401/403 → `FORBIDDEN`, 404 → `NOT_FOUND`,
  409 → `CONFLICT`, 413 → `LIMIT_EXCEEDED`, 429/502/503/504 → `UNAVAILABLE` + retryable, otherwise
  `INTERNAL`), with `details: {reason: 'invalid_error_response', status, operation}`.
- **2xx without a valid success envelope** — `TesseraError('INTERNAL')`, `retryable: false`,
  `details: {reason: 'invalid_response', operation, status}`.
- Input that is not JSON-serialisable is rejected locally as `INVALID_ARGUMENT` before any request.

## Build and test

```sh
pnpm install
pnpm --filter @agenticos/tessera-core build     # once, if packages/core/lib is not built yet
pnpm --filter @agenticos/tessera-client build   # builds the service package first, then the client
pnpm --filter @agenticos/tessera-client typecheck
pnpm --filter @agenticos/tessera-client test    # builds the service, then runs vitest
```

`@agenticos/tessera-client` has **no runtime dependency on the service**: emitted JavaScript imports
only `@agenticos/tessera-core`. The service is a devDependency because the client imports the wire
contract types (`OperationName`, `GetOperationInput`) type-only and because the integration tests
run against the real service. Because of that, the client's `build`/`typecheck`/`test` scripts build
`@agenticos/tessera-service` first; workspace resolution of `@agenticos/tessera-core` also requires
its `lib/` build output.

## Tests and contract equivalence

`tests/remote.test.ts` starts real ephemeral services on `127.0.0.1:0`, drives them with Node's
`fetch`, and covers the full operation set (including `analyze` with the service's fake Runner),
checkpoint conflict → `CONFLICT`, unauthorized access (403), runner unavailable (503), transport
failures, timeout and `AbortSignal` handling, non-conforming responses, fallback mapping, option
validation and JSON-serialisation errors.

`tests/equivalence.test.ts` runs one identical operation sequence — ingest (multi-block/chunked +
dedupe), search (filters/session scope), get (full + range + missing), record, stats, checkpoints
(rev 1, rev 2, conflicts, load/private session), analyze, purge (dry run/real/tombstone) and doctor —
against the in-process core and the remote client. Outputs are normalised only by replacing ISO
timestamps and random `ckpt_*`/`ledger_*`/`change_*` IDs; deterministic `art_*` IDs, chunk IDs,
content hashes, ordering, counts and error codes must match exactly. No network beyond loopback is
used.

## Phase 0 limits

The client is transport-only: no retries, caching, offline queue or retry budgets beyond exposing
`retryable`. `analyze` only succeeds if the service process was configured with a Runner. See the
service README for the auth/scope stub limits.
