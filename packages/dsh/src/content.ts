/**
 * DSH spill-notice helpers.
 *
 * Spill detection mirrors the notice convention produced by
 * `@deepseek-ai/dsh-spill-policy/src/notice.ts`:
 *   "(Omitted N bytes. [Omitted M images.] Full formatted result stored at: <locator>. <hint>)"
 * It is a text-convention heuristic, not an authenticated origin check. The
 * adapter uses it to (a) refuse capturing a result that is already incomplete
 * because spill ran before the capture hook, and (b) record the real DSH spill
 * baseline for non-replaced calls in diagnostics.
 */

const SPILL_NOTICE_PATTERN = /\((?:Omitted \d+ bytes\.|More bytes were omitted\.)(?: Omitted \d+ images\.)? Full formatted result stored at: [^)\n]+\)/;
const OMITTED_BYTES_PATTERN = /\(Omitted (\d+) bytes\./;

/** Whether text contains a complete DSH spill-policy notice (heuristic). */
export function hasSpillNotice(text: string): boolean {
  try {
    return SPILL_NOTICE_PATTERN.test(text);
  } catch {
    return false;
  }
}

/**
 * Parse the omitted-byte count from a DSH spill notice, when present. The
 * notice is plain text emitted by the host spill policy; this is best-effort
 * diagnostic data only (the `tools/result` snapshot is authoritative).
 */
export function spillOmittedBytes(text: string): number | undefined {
  try {
    const match = OMITTED_BYTES_PATTERN.exec(text);
    if (match === null) return undefined;
    const value = Number.parseInt(match[1] ?? '', 10);
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  } catch {
    return undefined;
  }
}
