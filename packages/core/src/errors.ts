export type TesseraErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'FORBIDDEN'
  | 'UNAVAILABLE'
  | 'RUNNER_UNAVAILABLE'
  | 'LIMIT_EXCEEDED'
  | 'INTERNAL';

export interface TesseraErrorShape {
  name: 'TesseraError';
  code: TesseraErrorCode;
  message: string;
  retryable: boolean;
  details?: unknown;
}

export class TesseraError extends Error {
  readonly code: TesseraErrorCode;
  readonly retryable: boolean;
  readonly details?: unknown;

  constructor(code: TesseraErrorCode, message: string, options: { retryable?: boolean; details?: unknown; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'TesseraError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }

  toJSON(): TesseraErrorShape {
    return {
      name: 'TesseraError',
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}

export function isTesseraError(value: unknown): value is TesseraError {
  return value instanceof TesseraError;
}

export function errorShape(error: unknown): TesseraErrorShape {
  if (error instanceof TesseraError) return error.toJSON();
  if (error instanceof Error) {
    return {
      name: 'TesseraError',
      code: 'INTERNAL',
      message: error.message,
      retryable: false,
    };
  }
  return {
    name: 'TesseraError',
    code: 'INTERNAL',
    message: String(error),
    retryable: false,
  };
}
