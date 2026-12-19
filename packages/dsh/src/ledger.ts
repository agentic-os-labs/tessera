/**
 * Safe ledger writes and estimate helpers.
 *
 * Every adapter ledger write is wrapped: a failed write is counted and
 * recorded in diagnostics but never affects a tool result, a capture decision
 * or agent creation. Core writes `captured`/`deduplicated`/`checkpoint-saved`/
 * `purged` itself; the adapter adds only `replaced`, `retrieved`, `search`,
 * `fallback`, `error` and `usage` (no duplicates).
 */
import type { LedgerEntryInput, Tessera } from '@agenticos/tessera-core';
import type { Diagnostics } from './diagnostics.js';
import { errorFields } from './errors.js';
import { estimateTokensFromBytes, utf8Bytes } from './text.js';

/** Conservative retrieval-token estimate for returned text (`ceil(utf8Bytes / 4)`). */
export function retrievalTokenEstimate(text: string): number {
  return estimateTokensFromBytes(utf8Bytes(text));
}

/** Await one ledger write; failures are counted and swallowed. Never throws. */
export async function safeRecord(tessera: Tessera, entry: LedgerEntryInput, diagnostics: Diagnostics): Promise<boolean> {
  try {
    await tessera.record(entry);
    return true;
  } catch (error) {
    diagnostics.inc('ledgerWriteErrors');
    diagnostics.record('ledger-write-error', { action: entry.action, ...errorFields(error) });
    return false;
  }
}

/**
 * Enqueue one ledger write without blocking the host path (capture, resume-note
 * and usage paths). The core bridge tracks the in-flight operation so shutdown
 * drains it. Failures are counted and swallowed. Never throws.
 */
export function recordInBackground(tessera: Tessera, entry: LedgerEntryInput, diagnostics: Diagnostics): void {
  try {
    void safeRecord(tessera, entry, diagnostics);
  } catch (error) {
    diagnostics.inc('ledgerWriteErrors');
    diagnostics.record('ledger-write-error', { action: entry.action, ...errorFields(error) });
  }
}

/** Typed error code + retryable flag for a ledger `error`/`fallback` detail. */
export function ledgerErrorDetail(error: unknown): { errorCode: string; retryable: boolean; errorName: string } {
  const fields = errorFields(error);
  return {
    errorCode: fields.errorCode ?? 'INTERNAL',
    retryable: fields.retryable === true,
    errorName: fields.errorName,
  };
}
