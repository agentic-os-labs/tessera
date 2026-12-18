import { createHash, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  TESSERA_API_VERSION,
  TesseraError,
  createInMemoryTessera,
  errorShape,
  type AnalysisRequest,
  type ArtifactRef,
  type CheckpointInput,
  type ContentRange,
  type IngestInput,
  type LedgerEntryInput,
  type PurgeRequest,
  type Runner,
  type SearchRequest,
  type SessionScope,
  type StatsQuery,
  type Tessera,
  type TesseraErrorCode,
} from '@agenticos/tessera-core';
import {
  DEFAULT_MAX_REQUEST_BYTES,
  HEALTH_PATH,
  OPS_PATH,
  SERVICE_NAME,
  isOperationName,
  isRecord,
  type HealthResponse,
  type OperationName,
  type WireEnvelope,
  type WireError,
} from './protocol.js';

/** HTTP status for each core error code. */
export function httpStatusForErrorCode(code: TesseraErrorCode): number {
  switch (code) {
    case 'INVALID_ARGUMENT':
      return 400;
    case 'FORBIDDEN':
      return 403;
    case 'NOT_FOUND':
      return 404;
    case 'CONFLICT':
      return 409;
    case 'LIMIT_EXCEEDED':
      return 413;
    case 'UNAVAILABLE':
    case 'RUNNER_UNAVAILABLE':
      return 503;
    case 'INTERNAL':
      return 500;
    default:
      return 500;
  }
}

/** Raised by the body reader; mapped to a 413 response. */
class RequestBodyTooLargeError extends TesseraError {
  constructor(limitBytes: number) {
    super('LIMIT_EXCEEDED', `request body exceeds ${limitBytes} bytes`, {
      retryable: false,
      details: { limitBytes },
    });
  }
}

interface HandlerContext {
  tessera: Tessera;
  token: string;
  maxBodyBytes: number;
}

export interface StartServiceOptions {
  /** Port to bind; defaults to 8787. Use 0 for an ephemeral port. */
  port?: number;
  /** Host/interface to bind; defaults to 127.0.0.1 (loopback only). */
  host?: string;
  /** Required bearer token; requests must send `Authorization: Bearer <token>`. */
  token: string;
  /** Inject a Tessera implementation for tests. Mutually exclusive with `runner`. */
  tessera?: Tessera;
  /** Convenience: build the default in-memory backend with this Runner for `analyze`. */
  runner?: Runner;
  /** Request body cap in bytes; defaults to 8 MiB. */
  maxBodyBytes?: number;
}

export interface RunningService {
  /** Actual bound port (resolved even when `port: 0` was requested). */
  port: number;
  host: string;
  /** Base URL, e.g. `http://127.0.0.1:43123`. */
  url: string;
  server: Server;
  /** Stop accepting requests, terminate open connections and close an owned backend. Idempotent. */
  close(): Promise<void>;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: WireEnvelope | HealthResponse,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.writableEnded || res.destroyed) return;
  let payload: string;
  try {
    payload = JSON.stringify(body);
  } catch {
    payload = JSON.stringify({
      ok: false,
      error: { code: 'INTERNAL', message: 'response was not JSON-serialisable', retryable: false },
    } satisfies WireFailureLike);
    status = 500;
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(payload);
}

type WireFailureLike = Extract<WireEnvelope, { ok: false }>;

/** Discard any unread request body so early error responses do not reset the connection. */
function drainRemainingBody(req: IncomingMessage): void {
  if (!req.complete) req.resume();
}

function sendMethodNotAllowed(req: IncomingMessage, res: ServerResponse, allow: string): void {
  drainRemainingBody(req);
  const error: WireError = {
    code: 'INVALID_ARGUMENT',
    message: `method not allowed; use ${allow}`,
    retryable: false,
    details: { allow },
  };
  sendJson(res, 405, { ok: false, error } satisfies WireEnvelope, { Allow: allow });
}

function wireErrorFromUnknown(error: unknown): { status: number; error: WireError } {
  const shape = errorShape(error);
  const errorPayload: WireError = {
    code: shape.code,
    message: shape.message,
    retryable: shape.retryable,
    ...(shape.details === undefined ? {} : { details: shape.details }),
  };
  const status = error instanceof TesseraError ? httpStatusForErrorCode(error.code) : 500;
  return { status, error: errorPayload };
}

function constantTimeTokenEquals(presented: string, expected: string): boolean {
  // Hash both sides so differing lengths do not leak through timingSafeEqual.
  const left = createHash('sha256').update(presented, 'utf8').digest();
  const right = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(left, right);
}

type AuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 403; error: WireError; headers: Record<string, string> };

function authenticate(req: IncomingMessage, token: string): AuthResult {
  const header = req.headers.authorization;
  if (header === undefined || header.trim().length === 0) {
    return {
      ok: false,
      status: 401,
      error: {
        code: 'FORBIDDEN',
        message: 'missing bearer token',
        retryable: false,
        details: { reason: 'missing_token' },
      },
      headers: { 'WWW-Authenticate': 'Bearer' },
    };
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const presented = match?.[1]?.trim();
  if (presented === undefined || presented.length === 0) {
    return {
      ok: false,
      status: 401,
      error: {
        code: 'FORBIDDEN',
        message: 'malformed Authorization header; expected "Bearer <token>"',
        retryable: false,
        details: { reason: 'malformed_authorization' },
      },
      headers: { 'WWW-Authenticate': 'Bearer' },
    };
  }
  if (!constantTimeTokenEquals(presented, token)) {
    return {
      ok: false,
      status: 403,
      error: {
        code: 'FORBIDDEN',
        message: 'invalid bearer token',
        retryable: false,
        details: { reason: 'invalid_token' },
      },
      headers: {},
    };
  }
  return { ok: true };
}

function readRequestBody(req: IncomingMessage, limitBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const declaredHeader = req.headers['content-length'];
    if (typeof declaredHeader === 'string') {
      const declared = Number(declaredHeader);
      if (Number.isFinite(declared) && declared > limitBytes) {
        reject(new RequestBodyTooLargeError(limitBytes));
        return;
      }
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buffer.length;
      if (total > limitBytes) {
        fail(new RequestBodyTooLargeError(limitBytes));
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (error) => fail(error));
    req.on('aborted', () => fail(new Error('request aborted by client')));
  });
}

function parseJsonBody(buffer: Buffer): unknown {
  const text = buffer.toString('utf8');
  if (text.trim().length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new TesseraError('INVALID_ARGUMENT', 'request body must be valid JSON', {
      details: { reason: 'malformed_json' },
    });
  }
}

async function dispatchOperation(tessera: Tessera, op: OperationName, input: unknown): Promise<unknown> {
  switch (op) {
    case 'ingest':
      return tessera.ingest(input as IngestInput);
    case 'get': {
      const record = isRecord(input) ? input : {};
      const ref = record['ref'] as ArtifactRef;
      const range = record['range'] as ContentRange | undefined;
      return tessera.get(ref, range);
    }
    case 'search':
      return tessera.search(input as SearchRequest);
    case 'saveCheckpoint':
      return tessera.saveCheckpoint(input as CheckpointInput);
    case 'loadCheckpoint':
      return tessera.loadCheckpoint(input as SessionScope);
    case 'record':
      return tessera.record(input as LedgerEntryInput);
    case 'stats':
      return tessera.stats(input as StatsQuery);
    case 'doctor':
      return tessera.doctor();
    case 'purge':
      return tessera.purge(input as PurgeRequest);
    case 'analyze':
      return tessera.analyze(input as AnalysisRequest);
    default: {
      const exhaustive: never = op;
      throw new TesseraError('INTERNAL', `unsupported operation: ${String(exhaustive)}`);
    }
  }
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, context: HandlerContext): Promise<void> {
  const { tessera, token, maxBodyBytes } = context;
  const method = req.method ?? 'GET';
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    let pathname = url.pathname;
    if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '');

    // Readiness probe: intentionally unauthenticated and side-effect free.
    if (pathname === HEALTH_PATH) {
      if (method !== 'GET') {
        sendMethodNotAllowed(req, res, 'GET');
        return;
      }
      const health: HealthResponse = {
        ok: true,
        service: SERVICE_NAME,
        apiVersion: TESSERA_API_VERSION,
      };
      sendJson(res, 200, health);
      return;
    }

    // Every versioned operation requires a valid bearer token.
    if (pathname === '/v1' || pathname.startsWith('/v1/')) {
      const auth = authenticate(req, token);
      if (!auth.ok) {
        drainRemainingBody(req);
        sendJson(res, auth.status, { ok: false, error: auth.error } satisfies WireEnvelope, auth.headers);
        return;
      }
    }

    if (pathname === OPS_PATH) {
      if (method !== 'POST') {
        sendMethodNotAllowed(req, res, 'POST');
        return;
      }
      const raw = await readRequestBody(req, maxBodyBytes);
      const body = parseJsonBody(raw);
      if (!isRecord(body)) {
        throw new TesseraError('INVALID_ARGUMENT', 'request body must be a JSON object with "op" and optional "input"', {
          details: { reason: 'invalid_ops_envelope' },
        });
      }
      const op = body['op'];
      if (typeof op !== 'string' || op.trim().length === 0) {
        throw new TesseraError('INVALID_ARGUMENT', 'op must be a non-empty string');
      }
      if (!isOperationName(op)) {
        throw new TesseraError('NOT_FOUND', `unknown operation: ${op}`, { details: { operation: op } });
      }
      const result = await dispatchOperation(tessera, op, body['input']);
      sendJson(res, 200, { ok: true, result } satisfies WireEnvelope);
      return;
    }

    if (pathname.startsWith(`${OPS_PATH}/`)) {
      const op = pathname.slice(OPS_PATH.length + 1);
      if (!isOperationName(op)) {
        throw new TesseraError('NOT_FOUND', `unknown operation: ${op}`, { details: { operation: op } });
      }
      if (method !== 'POST') {
        sendMethodNotAllowed(req, res, 'POST');
        return;
      }
      const raw = await readRequestBody(req, maxBodyBytes);
      const input = parseJsonBody(raw);
      const result = await dispatchOperation(tessera, op, input);
      sendJson(res, 200, { ok: true, result } satisfies WireEnvelope);
      return;
    }

    throw new TesseraError('NOT_FOUND', `route not found: ${method} ${pathname}`);
  } catch (error) {
    if (res.writableEnded || res.destroyed) return;
    const tooLarge = error instanceof RequestBodyTooLargeError;
    const { status, error: wireError } = wireErrorFromUnknown(error);
    // Drain the unread body instead of closing mid-upload: clients (including undici)
    // then receive the 413/error envelope instead of an ECONNRESET. The connection can
    // be reused once the discarded body has been consumed.
    drainRemainingBody(req);
    sendJson(res, tooLarge ? 413 : status, { ok: false, error: wireError } satisfies WireEnvelope);
  }
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

/**
 * Start the Tessera HTTP JSON service.
 *
 * Phase 0 defaults to the in-memory core backend (`createInMemoryTessera()`), so all
 * state is process-local and is lost on `close()`. Inject a `tessera` for tests or a
 * `runner` to enable `analyze`. A single shared bearer token guards `/v1/*`.
 */
export async function startService(options: StartServiceOptions): Promise<RunningService> {
  if (options === null || typeof options !== 'object') {
    throw new Error('startService requires an options object');
  }
  const token = typeof options.token === 'string' ? options.token.trim() : '';
  if (token.length === 0) {
    throw new Error('startService requires a non-empty bearer token');
  }
  const port = options.port ?? 8787;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid port: ${String(options.port)} (expected an integer between 0 and 65535)`);
  }
  const host = options.host ?? '127.0.0.1';
  if (typeof host !== 'string' || host.trim().length === 0) {
    throw new Error('host must be a non-empty string');
  }
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_REQUEST_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new Error('maxBodyBytes must be a positive integer');
  }
  if (options.tessera !== undefined && options.runner !== undefined) {
    throw new Error('provide either tessera or runner, not both');
  }

  const ownsBackend = options.tessera === undefined;
  const backend = options.tessera === undefined
    ? createInMemoryTessera(options.runner === undefined ? {} : { runner: options.runner })
    : undefined;
  const tessera = options.tessera ?? backend!.tessera;
  const context: HandlerContext = { tessera, token, maxBodyBytes };

  const server = createServer((req, res) => {
    void handleRequest(req, res, context);
  });

  try {
    await listen(server, port, host);
  } catch (error) {
    if (backend !== undefined) await backend.close().catch(() => undefined);
    throw error;
  }

  const address = server.address();
  const boundPort = typeof address === 'object' && address !== null ? (address as AddressInfo).port : port;
  const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const url = `http://${urlHost}:${boundPort}`;

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closing !== undefined) return closing;
    closing = (async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Undici keeps connections alive; terminate them so close() resolves promptly.
        server.closeAllConnections();
      });
      if (backend !== undefined) await backend.close();
    })();
    return closing;
  };

  return { port: boundPort, host, url, server, close };
}
