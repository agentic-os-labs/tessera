import { createHash } from 'node:crypto';
import { TesseraError, canonicalContent, type ContentBlock } from '@agenticos/tessera-core';

export function sha256HexSync(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Stable file name for a content key: `<sha256(key)>.json`. */
export function contentFileNameFor(key: string): string {
  return `${sha256HexSync(key)}.json`;
}

/** SHA-256 of the canonical content representation (same bytes the core hashes). */
export function hashBlocks(blocks: ContentBlock[]): string {
  return sha256HexSync(canonicalContent(blocks));
}

export function parseStoredJson<T>(raw: unknown, label: string): T {
  if (typeof raw !== 'string') {
    throw new TesseraError('UNAVAILABLE', `${label}: stored JSON value is not text; the database row is corrupt`);
  }
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new TesseraError('UNAVAILABLE', `${label}: stored JSON value is corrupt`, { cause: error });
  }
}

export function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TesseraError('INVALID_ARGUMENT', `${field} must be a non-empty string`);
  }
  return value;
}

export function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new TesseraError('INVALID_ARGUMENT', `${field} must be a string`);
  }
  return value;
}

export function requireOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, field);
}

export function requireOptionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requireNonEmptyString(value, field);
}

export function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new TesseraError('INVALID_ARGUMENT', `${field} must be a boolean`);
  }
  return value;
}

export function requireFiniteNumber(value: unknown, field: string, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum) {
    throw new TesseraError('INVALID_ARGUMENT', `${field} must be a finite number >= ${minimum}`);
  }
  return value;
}

export function requireOptionalFiniteNumber(value: unknown, field: string, minimum = 0): number | undefined {
  if (value === undefined) return undefined;
  return requireFiniteNumber(value, field, minimum);
}

export function requireInteger(value: unknown, field: string, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
    throw new TesseraError('INVALID_ARGUMENT', `${field} must be an integer >= ${minimum}`);
  }
  return value;
}

export function requireOptionalInteger(value: unknown, field: string, minimum = 0): number | undefined {
  if (value === undefined) return undefined;
  return requireInteger(value, field, minimum);
}

/** Validates the block shapes accepted by the core content model; returns the same array. */
export function assertContentBlocks(value: unknown, field: string): ContentBlock[] {
  if (!Array.isArray(value)) throw new TesseraError('INVALID_ARGUMENT', `${field} must be an array of content blocks`);
  for (const [index, block] of value.entries()) {
    if (block === null || typeof block !== 'object') {
      throw new TesseraError('INVALID_ARGUMENT', `${field}[${index}] must be an object`);
    }
    const candidate = block as { kind?: unknown; text?: unknown; value?: unknown; mediaType?: unknown; byteSize?: unknown };
    if (candidate.kind === 'text') {
      if (typeof candidate.text !== 'string') throw new TesseraError('INVALID_ARGUMENT', `${field}[${index}].text must be a string`);
    } else if (candidate.kind === 'data') {
      if (!('value' in candidate)) throw new TesseraError('INVALID_ARGUMENT', `${field}[${index}].value is required`);
    } else if (candidate.kind === 'binary') {
      if (typeof candidate.mediaType !== 'string' || candidate.mediaType.trim().length === 0) {
        throw new TesseraError('INVALID_ARGUMENT', `${field}[${index}].mediaType must be a non-empty string`);
      }
      if (typeof candidate.byteSize !== 'number' || !Number.isSafeInteger(candidate.byteSize) || candidate.byteSize < 0) {
        throw new TesseraError('INVALID_ARGUMENT', `${field}[${index}].byteSize must be a non-negative integer`);
      }
    } else {
      throw new TesseraError('INVALID_ARGUMENT', `${field}[${index}].kind is unsupported`);
    }
  }
  return value as ContentBlock[];
}
