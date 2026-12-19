/**
 * Typed adapter errors and error-description helpers.
 *
 * Tool failures and hook fallbacks are described with the same code taxonomy
 * the core uses (`TesseraErrorCode`), so ledger `error`/`fallback` entries and
 * `ctx_doctor` diagnostics stay comparable across local and remote modes.
 */
import { TesseraError, type TesseraErrorCode } from '@agenticos/tessera-core';

export type AdapterErrorCode = TesseraErrorCode;

/** Typed failure raised by the adapter itself (config/argument/scope/closing errors). */
export class AdapterError extends Error {
  readonly code: AdapterErrorCode;
  readonly retryable: boolean;

  constructor(code: AdapterErrorCode, message: string, options: { retryable?: boolean; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'AdapterError';
    this.code = code;
    this.retryable = options.retryable ?? false;
  }
}

export interface ErrorFields {
  errorName: string;
  errorCode?: string;
  retryable?: boolean;
  /** Machine-readable sub-reason carried by the error details (`timeout`, `network`, …), when present. */
  reason?: string;
}

/** Describe a thrown value for measured diagnostics and ledger detail; never throws. */
export function errorFields(error: unknown): ErrorFields {
  try {
    if (error instanceof TesseraError) {
      const details = error.details;
      const reason = typeof details === 'object' && details !== null && typeof (details as { reason?: unknown }).reason === 'string'
        ? (details as { reason: string }).reason
        : undefined;
      return {
        errorName: error.name,
        errorCode: error.code,
        retryable: error.retryable,
        ...(reason === undefined ? {} : { reason }),
      };
    }
    if (error instanceof AdapterError) {
      return { errorName: error.name, errorCode: error.code, retryable: error.retryable };
    }
    if (error instanceof Error && typeof error.name === 'string' && error.name.length > 0) {
      return { errorName: error.name };
    }
  } catch {
    // Describing an error must never throw.
  }
  return { errorName: 'Error' };
}

/** Human-readable message for a thrown value; never throws. */
export function errorMessage(error: unknown): string {
  try {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    return String(error);
  } catch {
    return '[unprintable error]';
  }
}

/** Ledger error code for a thrown value: typed code when known, else `INTERNAL`. */
export function ledgerErrorCode(error: unknown): string {
  return errorFields(error).errorCode ?? 'INTERNAL';
}
