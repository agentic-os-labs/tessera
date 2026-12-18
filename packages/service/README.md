# @agenticos/tessera-service

Minimal authenticated HTTP JSON service that exposes the `Tessera` operation contract from
`@agenticos/tessera-core`. **Phase 0 smoke only**: it uses the in-memory reference backend, a single
shared bearer token and no cloud provider. Not for deployment.

## Build and start

```sh
pnpm install
pnpm --filter @agenticos/tessera-core build        # once, if packages/core/lib is not built yet
pnpm --filter @agenticos/tessera-service build

# bash
TESSERA_TOKEN=dev-token pnpm --filter @agenticos/tessera-service start

# PowerShell
$env:TESSERA_TOKEN = 'dev-token'
pnpm --filter @agenticos/tessera-service start
```

| Environment variable | Default | Meaning |
|---|---|---|
| `TESSERA_TOKEN` | *(required)* | Bearer token required on `/v1/*`. The CLI refuses to start without it. |
| `TESSERA_PORT` (or `PORT`) | `8787` | Listen port; `0` picks an ephemeral port (actual URL is printed). |
| `TESSERA_HOST` | `127.0.0.1` | Bind address. Loopback by default; there is no TLS or reverse-proxy setup here. |

The CLI prints the bound URL, health URL and operation URL. `Ctrl+C` / `SIGTERM` closes the listener.
The backend is in-memory and has **no Runner**, so `analyze` returns `503 RUNNER_UNAVAILABLE`.

## Smoke usage

Health (unauthenticated):

```sh
curl -s http://127.0.0.1:8787/health
# {"ok":true,"service":"tessera","apiVersion":1}
```

> The `curl` examples below are for bash / Git Bash / WSL. On Windows PowerShell 5.1, native-argument
> quoting strips the inner quotes of `-d '{...}'`, so use the PowerShell `Invoke-RestMethod` examples
> in the next block (or pipe the JSON via `--data-binary '@-'`). PowerShell 7+ handles the `curl`
> examples as written.

Ingest (bash):

```sh
curl -s -X POST http://127.0.0.1:8787/v1/ops/ingest \
  -H "Authorization: Bearer dev-token" \
  -H "Content-Type: application/json" \
  -d '{"workspaceId":"ws_smoke","sessionId":"session_smoke","principalId":"user_smoke","source":{"kind":"tool","name":"smoke"},"content":[{"kind":"text","text":"hello tessera smoke: the invoice total is 420 CAD"}]}'
```

Search and fetch the artifact (replace `ARTIFACT_ID` with the id from the ingest response):

```sh
curl -s -X POST http://127.0.0.1:8787/v1/ops/search \
  -H "Authorization: Bearer dev-token" \
  -H "Content-Type: application/json" \
  -d '{"workspaceId":"ws_smoke","query":"invoice total"}'

curl -s -X POST http://127.0.0.1:8787/v1/ops/get \
  -H "Authorization: Bearer dev-token" \
  -H "Content-Type: application/json" \
  -d '{"ref":{"workspaceId":"ws_smoke","artifactId":"ARTIFACT_ID"}}'
```

PowerShell equivalents:

```powershell
$base = 'http://127.0.0.1:8787'
$headers = @{ Authorization = 'Bearer dev-token' }

Invoke-RestMethod "$base/health"

$ingestBody = @{
  workspaceId = 'ws_smoke'; sessionId = 'session_smoke'; principalId = 'user_smoke'
  source = @{ kind = 'tool'; name = 'smoke' }
  content = @(@{ kind = 'text'; text = 'hello tessera smoke: the invoice total is 420 CAD' })
} | ConvertTo-Json -Depth 8
$ingested = Invoke-RestMethod -Method Post -Uri "$base/v1/ops/ingest" -Headers $headers -ContentType 'application/json' -Body $ingestBody
$artifactId = $ingested.result.artifact.id

$searchBody = @{ workspaceId = 'ws_smoke'; query = 'invoice total' } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "$base/v1/ops/search" -Headers $headers -ContentType 'application/json' -Body $searchBody

$getBody = @{ ref = @{ workspaceId = 'ws_smoke'; artifactId = $artifactId } } | ConvertTo-Json -Depth 5
Invoke-RestMethod -Method Post -Uri "$base/v1/ops/get" -Headers $headers -ContentType 'application/json' -Body $getBody
```

The second operation style, `POST /v1/ops` with `{"op": "...", "input": {...}}`, is also accepted:

```sh
curl -s -X POST http://127.0.0.1:8787/v1/ops \
  -H "Authorization: Bearer dev-token" \
  -H "Content-Type: application/json" \
  -d '{"op":"doctor","input":{}}'
```

## HTTP contract

- `GET /health` — unauthenticated readiness probe:
  `{"ok":true,"service":"tessera","apiVersion":1}`.
- `POST /v1/ops/{operation}` — request body is the operation input (the `get` input is
  `{"ref": ArtifactRef, "range"?: ContentRange}`). Response: `{"ok":true,"result": <DTO>}`.
- `POST /v1/ops` — request body `{"op": OperationName, "input"?: <DTO>}`; same response envelope.
- `Authorization: Bearer <token>` is required on every `/v1/*` request, including both operation
  forms. Missing/malformed credentials return `401`; a non-matching token returns `403`.
  `/health` is open.
- Request bodies are capped at **8 MiB** (`DEFAULT_MAX_REQUEST_BYTES`); larger bodies return `413`
  with `LIMIT_EXCEEDED` and `details.limitBytes`. Oversized/unread bodies are drained and discarded
  while the error is returned (no `Connection: close` mid-upload), so clients receive the JSON 413
  rather than a socket reset, and the connection stays reusable. The cap is enforced for both
  `Content-Length` bodies and chunked streams.
- Operations: `ingest`, `get`, `search`, `saveCheckpoint`, `loadCheckpoint`, `record`, `stats`,
  `doctor`, `purge`, `analyze`. All inputs are the core DTOs; workspace/session/principal scope is
  always taken explicitly from the input — the service never infers scope from the token or ambient
  state. `record` is the ledger-append operation.
- The backend validates arguments: malformed/invalid input yields `INVALID_ARGUMENT` (400), not a
  server crash. Unknown operations/routes yield `NOT_FOUND` (404); wrong methods yield `405`.

Error envelope:

```json
{"ok":false,"error":{"code":"CONFLICT","message":"expected checkpoint revision 1, latest is 2","retryable":false}}
```

`details` is included when the core error carries it. Mapping from `TesseraErrorCode` to HTTP status:

| Code | HTTP status |
|---|---|
| `INVALID_ARGUMENT` | 400 |
| `FORBIDDEN` | 403 (also auth failures) |
| `NOT_FOUND` | 404 |
| `CONFLICT` | 409 |
| `LIMIT_EXCEEDED` | 413 |
| `UNAVAILABLE`, `RUNNER_UNAVAILABLE` | 503 |
| `INTERNAL` (or unexpected backend throw) | 500 |

Auth failures use the `FORBIDDEN` code with `details.reason` of `missing_token`,
`malformed_authorization` or `invalid_token`. Routing errors use `NOT_FOUND` (404) for unknown
operations/routes and `INVALID_ARGUMENT` (405, with `Allow` header and `details.allow`) for wrong
methods.

## Programmatic use (tests and embedding)

```ts
import { startService } from '@agenticos/tessera-service';

const service = await startService({
  port: 0,                 // ephemeral; service.port / service.url report the actual binding
  token: 'test-token',
  // runner: myRunner,     // optional: enables analyze on the default in-memory backend
  // tessera: myTessera,   // optional: inject any Tessera implementation (for tests)
  // maxBodyBytes: 1024,   // optional override of the 8 MiB default
});
// service.url === `http://127.0.0.1:${service.port}`
await service.close();     // idempotent; stops accepting and terminates open connections
```

`startService({ port, token, tessera? })` creates `createInMemoryTessera()` when no `tessera` is
injected. With `runner` supplied, the default backend gets the Runner port so `analyze` works; the
CLI does not configure a Runner. `startService` validates its own options (non-empty token, valid
port/host, positive body cap; `tessera` and `runner` are mutually exclusive).

## Tests

```sh
pnpm --filter @agenticos/tessera-service test
```

The suite starts real services on `127.0.0.1:0` and uses Node's `fetch`; it covers health, bearer
auth (401/403), every operation, the `{op, input}` form, route/method errors, scope isolation,
checkpoint conflicts, request-size enforcement, runner unavailability, injected-backend error
mapping (403/500/503) and option validation. No external network is used.

## Phase 0 limits

- One shared bearer token; no accounts, workspace membership/roles, per-workspace authorization or
  quotas. Workspace scoping is enforced only by the core operations using explicit input IDs.
- In-memory store: all data is lost when the process exits.
- Plain HTTP for loopback smoke use; no TLS, CORS, rate limiting or audit trail.
- `analyze` requires a Runner supplied by the embedding process; never spawns processes on its own.
