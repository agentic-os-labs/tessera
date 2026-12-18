import type { ArtifactRef, ContentRange, TesseraErrorCode } from '@agenticos/tessera-core';

/**
 * Versioned HTTP JSON transport contract for Tessera.
 *
 * The service owns this contract; the client imports the types from here.
 * Runtime payloads are the transport-neutral DTOs from `@agenticos/tessera-core`,
 * so both the in-process core and the remote client speak the same shapes.
 */

/** Health check path (unauthenticated). */
export const HEALTH_PATH = '/health';

/** Operation collection path (`POST /v1/ops` with `{ op, input }`). */
export const OPS_PATH = '/v1/ops';

/** Default request body cap: 8 MiB. */
export const DEFAULT_MAX_REQUEST_BYTES = 8 * 1024 * 1024;

export const SERVICE_NAME = 'tessera' as const;

/** Operations exposed by the service; mirrors the `Tessera` interface. */
export const OPERATION_NAMES = [
  'ingest',
  'get',
  'search',
  'saveCheckpoint',
  'loadCheckpoint',
  'record',
  'stats',
  'doctor',
  'purge',
  'analyze',
] as const;

export type OperationName = (typeof OPERATION_NAMES)[number];

export function isOperationName(value: unknown): value is OperationName {
  return typeof value === 'string' && (OPERATION_NAMES as readonly string[]).includes(value);
}

/** Error codes from the core taxonomy; validated at the wire boundary. */
export const TESSERA_ERROR_CODES = [
  'INVALID_ARGUMENT',
  'NOT_FOUND',
  'CONFLICT',
  'FORBIDDEN',
  'UNAVAILABLE',
  'RUNNER_UNAVAILABLE',
  'LIMIT_EXCEEDED',
  'INTERNAL',
] as const satisfies readonly TesseraErrorCode[];

const ERROR_CODE_SET: ReadonlySet<string> = new Set(TESSERA_ERROR_CODES);

export function isTesseraErrorCode(value: unknown): value is TesseraErrorCode {
  return typeof value === 'string' && ERROR_CODE_SET.has(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Body of `POST /v1/ops/get` (and the `input` field when using `POST /v1/ops`).
 * `get` is the only core operation with two positional arguments.
 */
export interface GetOperationInput {
  ref: ArtifactRef;
  range?: ContentRange;
}

/** Body of `POST /v1/ops`. */
export interface OpsRequest {
  op: OperationName;
  input?: unknown;
}

/** Wire representation of a `TesseraError`; mirrors the core error shape without the JS class name. */
export interface WireError {
  code: TesseraErrorCode;
  message: string;
  retryable: boolean;
  details?: unknown;
}

export interface WireSuccess<T = unknown> {
  ok: true;
  result: T;
}

export interface WireFailure {
  ok: false;
  error: WireError;
}

export type WireEnvelope<T = unknown> = WireSuccess<T> | WireFailure;

/** Body of `GET /health`. */
export interface HealthResponse {
  ok: true;
  service: typeof SERVICE_NAME;
  apiVersion: number;
}

export function isWireError(value: unknown): value is WireError {
  if (!isRecord(value)) return false;
  return (
    isTesseraErrorCode(value['code']) &&
    typeof value['message'] === 'string' &&
    typeof value['retryable'] === 'boolean'
  );
}

export function isWireFailure(value: unknown): value is WireFailure {
  return isRecord(value) && value['ok'] === false && isWireError(value['error']);
}

export function isWireSuccess<T = unknown>(value: unknown): value is WireSuccess<T> {
  return isRecord(value) && value['ok'] === true && 'result' in value;
}

export function isWireEnvelope<T = unknown>(value: unknown): value is WireEnvelope<T> {
  return isWireSuccess<T>(value) || isWireFailure(value);
}
