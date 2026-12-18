import {
  TesseraError,
  type AnalysisRequest,
  type AnalysisResult,
  type ArtifactContent,
  type ArtifactRef,
  type Checkpoint,
  type CheckpointInput,
  type ContentRange,
  type DoctorReport,
  type IngestInput,
  type IngestResult,
  type LedgerEntry,
  type LedgerEntryInput,
  type PurgeReport,
  type PurgeRequest,
  type SearchRequest,
  type SearchResult,
  type SessionScope,
  type StatsQuery,
  type StatsReport,
  type Tessera,
  type TesseraErrorCode,
} from '@agenticos/tessera-core';
import type { GetOperationInput, OperationName } from '@agenticos/tessera-service';

/**
 * Remote implementation of the Tessera operation contract.
 *
 * Runtime dependencies are limited to `@agenticos/tessera-core`; the wire
 * contract types are imported type-only from `@agenticos/tessera-service`.
 * Results and errors are plain DTOs/TesseraError, exactly like the in-process core.
 */

/** Minimal fetch signature accepted by the client (defaults to `globalThis.fetch`). */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface RemoteTesseraOptions {
  /** Absolute base URL of the Tessera service, e.g. `http://127.0.0.1:8787` (path prefixes are supported). */
  baseUrl: string;
  /** Bearer token sent as `Authorization: Bearer <token>`. */
  token: string;
  /** Optional fetch implementation; defaults to `globalThis.fetch`. */
  fetch?: FetchLike;
  /** Optional per-request timeout in milliseconds; defaults to 30000. */
  timeoutMs?: number;
  /** Optional caller abort signal applied to every request. */
  signal?: AbortSignal;
}

/** Default per-request timeout applied when `timeoutMs` is not supplied. */
export const DEFAULT_REMOTE_TIMEOUT_MS = 30_000;

interface ClientConfig {
  baseUrl: string;
  token: string;
  fetch: FetchLike;
  timeoutMs: number;
  signal: AbortSignal | undefined;
}

/** Error codes the client accepts from the wire; mirrors the core `TesseraErrorCode` union. */
const KNOWN_ERROR_CODES: readonly TesseraErrorCode[] = [
  'INVALID_ARGUMENT',
  'NOT_FOUND',
  'CONFLICT',
  'FORBIDDEN',
  'UNAVAILABLE',
  'RUNNER_UNAVAILABLE',
  'LIMIT_EXCEEDED',
  'INTERNAL',
];

function isKnownErrorCode(value: unknown): value is TesseraErrorCode {
  return typeof value === 'string' && (KNOWN_ERROR_CODES as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeBaseUrl(baseUrl: string): string {
  if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) {
    throw new TesseraError('INVALID_ARGUMENT', 'baseUrl must be a non-empty absolute URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch (error) {
    throw new TesseraError('INVALID_ARGUMENT', `baseUrl is not a valid absolute URL: ${baseUrl}`, { cause: error });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TesseraError('INVALID_ARGUMENT', `baseUrl must use http or https (got ${parsed.protocol})`);
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new TesseraError('INVALID_ARGUMENT', 'baseUrl must not contain a query string or fragment');
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${path}`;
}

interface FailureEnvelope {
  ok: false;
  error: {
    code: TesseraErrorCode;
    message: string;
    retryable: boolean;
    details?: unknown;
  };
}

function parseFailureEnvelope(value: unknown): FailureEnvelope | undefined {
  if (!isRecord(value) || value['ok'] !== false) return undefined;
  const error = value['error'];
  if (!isRecord(error)) return undefined;
  const code = error['code'];
  const message = error['message'];
  const retryable = error['retryable'];
  if (!isKnownErrorCode(code) || typeof message !== 'string' || typeof retryable !== 'boolean') return undefined;
  const details = error['details'];
  return {
    ok: false,
    error: {
      code,
      message,
      retryable,
      ...(details === undefined ? {} : { details }),
    },
  };
}

function isSuccessEnvelope(value: unknown): value is { ok: true; result: unknown } {
  return isRecord(value) && value['ok'] === true && 'result' in value;
}

/** Best-effort mapping when the service (or an intermediary) returns a non-conforming error response. */
function fallbackErrorForStatus(status: number, operation: OperationName): TesseraError {
  const details = { reason: 'invalid_error_response', status, operation };
  const message = `Tessera service returned HTTP ${status} without a valid Tessera error envelope`;
  if (status === 400 || status === 405 || status === 415 || status === 422) {
    return new TesseraError('INVALID_ARGUMENT', message, { details });
  }
  if (status === 401 || status === 403) return new TesseraError('FORBIDDEN', message, { details });
  if (status === 404) return new TesseraError('NOT_FOUND', message, { details });
  if (status === 409) return new TesseraError('CONFLICT', message, { details });
  if (status === 413) return new TesseraError('LIMIT_EXCEEDED', message, { details });
  if (status === 429 || status === 502 || status === 503 || status === 504) {
    return new TesseraError('UNAVAILABLE', message, { retryable: true, details });
  }
  if (status === 500) return new TesseraError('INTERNAL', message, { details });
  return new TesseraError('INTERNAL', message, { details });
}

function abortedRequestError(
  operation: OperationName,
  timeoutMs: number,
  timedOut: boolean,
  cause: unknown,
): TesseraError {
  if (timedOut) {
    return new TesseraError('UNAVAILABLE', `Tessera request "${operation}" timed out after ${timeoutMs} ms`, {
      retryable: true,
      cause,
      details: { reason: 'timeout', operation, timeoutMs },
    });
  }
  return new TesseraError('UNAVAILABLE', `Tessera request "${operation}" was aborted`, {
    retryable: true,
    cause,
    details: { reason: 'aborted', operation },
  });
}

async function postOperation<T>(config: ClientConfig, operation: OperationName, input: unknown): Promise<T> {
  const payload = input === undefined ? {} : input;
  let body: string | undefined;
  try {
    body = JSON.stringify(payload);
  } catch (error) {
    throw new TesseraError('INVALID_ARGUMENT', `operation input for "${operation}" is not JSON-serialisable`, {
      cause: error,
      details: { operation },
    });
  }
  if (body === undefined) {
    throw new TesseraError('INVALID_ARGUMENT', `operation input for "${operation}" is not JSON-serialisable`, {
      details: { operation },
    });
  }

  const url = `${config.baseUrl}/v1/ops/${operation}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const externalSignal = config.signal;
  const onExternalAbort = (): void => controller.abort();
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, config.timeoutMs);

  let response: Response;
  let text: string;
  try {
    response = await config.fetch(url, { method: 'POST', headers, body, signal: controller.signal });
    text = await response.text();
  } catch (error) {
    if (controller.signal.aborted || isAbortError(error)) {
      throw abortedRequestError(operation, config.timeoutMs, timedOut, error);
    }
    throw new TesseraError('UNAVAILABLE', `Tessera service is unreachable while calling "${operation}": ${errorMessage(error)}`, {
      retryable: true,
      cause: error,
      details: { reason: 'network', operation },
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }

  let envelope: unknown;
  if (text.trim().length > 0) {
    try {
      envelope = JSON.parse(text) as unknown;
    } catch {
      envelope = undefined;
    }
  }

  // A conforming error envelope is authoritative, whatever the HTTP status.
  const failure = parseFailureEnvelope(envelope);
  if (failure !== undefined) {
    throw new TesseraError(failure.error.code, failure.error.message, {
      retryable: failure.error.retryable,
      ...(failure.error.details === undefined ? {} : { details: failure.error.details }),
    });
  }

  if (response.ok) {
    if (isSuccessEnvelope(envelope)) return envelope.result as T;
    throw new TesseraError('INTERNAL', `Tessera service returned an invalid success envelope for "${operation}"`, {
      details: { reason: 'invalid_response', operation, status: response.status },
    });
  }

  throw fallbackErrorForStatus(response.status, operation);
}

/**
 * Create a remote `Tessera` implementation backed by the versioned HTTP JSON API.
 *
 * Failures are thrown as `TesseraError`: reconstructed from the service error
 * envelope when present, or mapped from transport/HTTP failures otherwise
 * (`UNAVAILABLE` + `retryable: true` for network/timeout/abort; `INTERNAL` for
 * protocol violations; status-based fallback for non-conforming responses).
 */
export function createRemoteTessera(options: RemoteTesseraOptions): Tessera {
  if (options === null || typeof options !== 'object') {
    throw new TesseraError('INVALID_ARGUMENT', 'createRemoteTessera requires an options object');
  }
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  if (typeof options.token !== 'string' || options.token.trim().length === 0) {
    throw new TesseraError('INVALID_ARGUMENT', 'token must be a non-empty string');
  }
  const token = options.token.trim();
  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TesseraError('INVALID_ARGUMENT', 'timeoutMs must be a positive finite number');
  }
  const signal = options.signal;
  if (
    signal !== undefined &&
    (signal === null || typeof signal !== 'object' || typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function')
  ) {
    throw new TesseraError('INVALID_ARGUMENT', 'signal must be an AbortSignal');
  }
  let fetchImpl: FetchLike;
  if (options.fetch !== undefined) {
    if (typeof options.fetch !== 'function') {
      throw new TesseraError('INVALID_ARGUMENT', 'fetch must be a function');
    }
    fetchImpl = options.fetch;
  } else {
    const globalFetch = globalThis.fetch;
    if (typeof globalFetch !== 'function') {
      throw new TesseraError('INVALID_ARGUMENT', 'no global fetch is available; pass a fetch implementation');
    }
    fetchImpl = (input, init) => globalFetch(input, init);
  }

  const config: ClientConfig = { baseUrl, token, fetch: fetchImpl, timeoutMs, signal };

  const tessera: Tessera = {
    ingest: (input: IngestInput): Promise<IngestResult> => postOperation<IngestResult>(config, 'ingest', input),
    get: (ref: ArtifactRef, range?: ContentRange): Promise<ArtifactContent> =>
      postOperation<ArtifactContent>(
        config,
        'get',
        (range === undefined ? { ref } : { ref, range }) satisfies GetOperationInput,
      ),
    search: (request: SearchRequest): Promise<SearchResult> => postOperation<SearchResult>(config, 'search', request),
    saveCheckpoint: (input: CheckpointInput): Promise<Checkpoint> =>
      postOperation<Checkpoint>(config, 'saveCheckpoint', input),
    loadCheckpoint: (scope: SessionScope): Promise<Checkpoint | null> =>
      postOperation<Checkpoint | null>(config, 'loadCheckpoint', scope),
    record: (entry: LedgerEntryInput): Promise<LedgerEntry> => postOperation<LedgerEntry>(config, 'record', entry),
    stats: (query: StatsQuery): Promise<StatsReport> => postOperation<StatsReport>(config, 'stats', query),
    doctor: (): Promise<DoctorReport> => postOperation<DoctorReport>(config, 'doctor', {}),
    purge: (request: PurgeRequest): Promise<PurgeReport> => postOperation<PurgeReport>(config, 'purge', request),
    analyze: (request: AnalysisRequest): Promise<AnalysisResult> => postOperation<AnalysisResult>(config, 'analyze', request),
  };
  return tessera;
}
