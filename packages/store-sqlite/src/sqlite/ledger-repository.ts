import {
  TesseraError,
  type JsonValue,
  type LedgerAction,
  type LedgerEntry,
  type LedgerOutcome,
  type LedgerRepository,
} from '@agenticos/tessera-core';
import type { SqliteRuntime } from './runtime.js';
import {
  parseStoredJson,
  requireNonEmptyString,
  requireOptionalFiniteNumber,
  requireOptionalNonEmptyString,
  requireOptionalString,
} from './values.js';

interface LedgerRow {
  id: string;
  workspace_id: string;
  session_id: string | null;
  principal_id: string | null;
  action: string;
  outcome: string;
  at: string;
  tool: string | null;
  artifact_id: string | null;
  original_bytes: number | null;
  displayed_bytes: number | null;
  avoided_tokens_estimate: number | null;
  retrieval_tokens_estimate: number | null;
  duration_ms: number | null;
  detail: string | null;
}

const LEDGER_COLUMNS =
  'id, workspace_id, session_id, principal_id, action, outcome, at, tool, artifact_id, original_bytes, displayed_bytes, avoided_tokens_estimate, retrieval_tokens_estimate, duration_ms, detail';

const OUTCOMES: readonly LedgerOutcome[] = ['ok', 'fallback', 'error'];
const LEDGER_ACTIONS: readonly LedgerAction[] = [
  'captured',
  'deduplicated',
  'replaced',
  'skipped',
  'retrieved',
  'search',
  'checkpoint-saved',
  'analyzed',
  'fallback',
  'error',
  'purged',
  'usage',
];

function rowToEntry(row: LedgerRow): LedgerEntry {
  if (!OUTCOMES.includes(row.outcome as LedgerOutcome) || !(LEDGER_ACTIONS as readonly string[]).includes(row.action)) {
    throw new TesseraError('UNAVAILABLE', `ledger entry ${row.id} is corrupt (unknown action/outcome); run repair() or inspect the database`);
  }
  const detail = row.detail === null ? undefined : parseStoredJson<JsonValue>(row.detail, `ledger entry ${row.id} detail`);
  return {
    id: row.id,
    outcome: row.outcome as LedgerOutcome,
    at: row.at,
    workspaceId: row.workspace_id,
    action: row.action as LedgerAction,
    ...(row.session_id === null ? {} : { sessionId: row.session_id }),
    ...(row.principal_id === null ? {} : { principalId: row.principal_id }),
    ...(row.tool === null ? {} : { tool: row.tool }),
    ...(row.artifact_id === null ? {} : { artifactId: row.artifact_id }),
    ...(row.original_bytes === null ? {} : { originalBytes: Number(row.original_bytes) }),
    ...(row.displayed_bytes === null ? {} : { displayedBytes: Number(row.displayed_bytes) }),
    ...(row.avoided_tokens_estimate === null ? {} : { avoidedTokensEstimate: Number(row.avoided_tokens_estimate) }),
    ...(row.retrieval_tokens_estimate === null ? {} : { retrievalTokensEstimate: Number(row.retrieval_tokens_estimate) }),
    ...(row.duration_ms === null ? {} : { durationMs: Number(row.duration_ms) }),
    ...(detail === undefined ? {} : { detail }),
  };
}

/**
 * Append-only ledger. Ordering is insertion order (`seq`), stable across reads; `from`/`to`
 * compare `at` timestamps inclusively and `sessionId` filters exact matches. Numeric fields
 * and the JSON `detail` payload round-trip without lossy casts.
 */
export class SqliteLedgerRepository implements LedgerRepository {
  constructor(private readonly runtime: SqliteRuntime) {}

  async append(entry: LedgerEntry): Promise<void> {
    if (entry === null || typeof entry !== 'object') throw new TesseraError('INVALID_ARGUMENT', 'ledger entry must be an object');
    const id = requireNonEmptyString(entry.id, 'ledger.id');
    const workspaceId = requireNonEmptyString(entry.workspaceId, 'ledger.workspaceId');
    const action = requireNonEmptyString(entry.action, 'ledger.action');
    if (!(LEDGER_ACTIONS as readonly string[]).includes(action)) {
      throw new TesseraError('INVALID_ARGUMENT', `ledger.action must be one of ${LEDGER_ACTIONS.join(', ')}`);
    }
    if (!OUTCOMES.includes(entry.outcome)) throw new TesseraError('INVALID_ARGUMENT', `ledger.outcome must be one of ${OUTCOMES.join(', ')}`);
    const at = requireNonEmptyString(entry.at, 'ledger.at');
    const sessionId = requireOptionalNonEmptyString(entry.sessionId, 'ledger.sessionId');
    const principalId = requireOptionalNonEmptyString(entry.principalId, 'ledger.principalId');
    const tool = requireOptionalString(entry.tool, 'ledger.tool');
    const artifactId = requireOptionalNonEmptyString(entry.artifactId, 'ledger.artifactId');
    const originalBytes = requireOptionalFiniteNumber(entry.originalBytes, 'ledger.originalBytes', 0);
    const displayedBytes = requireOptionalFiniteNumber(entry.displayedBytes, 'ledger.displayedBytes', 0);
    const avoidedTokensEstimate = requireOptionalFiniteNumber(entry.avoidedTokensEstimate, 'ledger.avoidedTokensEstimate', 0);
    const retrievalTokensEstimate = requireOptionalFiniteNumber(entry.retrievalTokensEstimate, 'ledger.retrievalTokensEstimate', 0);
    const durationMs = requireOptionalFiniteNumber(entry.durationMs, 'ledger.durationMs', 0);
    let detail: string | null = null;
    if (entry.detail !== undefined) {
      try {
        detail = JSON.stringify(entry.detail);
      } catch (error) {
        throw new TesseraError('INVALID_ARGUMENT', 'ledger.detail must be JSON-serialisable', { cause: error });
      }
    }
    return this.runtime.write('ledger.append', () => {
      this.runtime.db
        .prepare(`INSERT INTO ledger_entries (${LEDGER_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          id,
          workspaceId,
          sessionId ?? null,
          principalId ?? null,
          action,
          entry.outcome,
          at,
          tool ?? null,
          artifactId ?? null,
          originalBytes ?? null,
          displayedBytes ?? null,
          avoidedTokensEstimate ?? null,
          retrievalTokensEstimate ?? null,
          durationMs ?? null,
          detail,
        );
    });
  }

  async list(
    workspaceId: string,
    options: { sessionId?: string; from?: string; to?: string } = {},
  ): Promise<LedgerEntry[]> {
    requireNonEmptyString(workspaceId, 'workspaceId');
    const sessionId = requireOptionalNonEmptyString(options?.sessionId, 'sessionId');
    const from = requireOptionalString(options?.from, 'from');
    const to = requireOptionalString(options?.to, 'to');
    return this.runtime.read('ledger.list', () => {
      const clauses = ['workspace_id = ?'];
      const params: Array<string | number | null> = [workspaceId];
      if (sessionId !== undefined) {
        clauses.push('session_id = ?');
        params.push(sessionId);
      }
      if (from !== undefined) {
        clauses.push('at >= ?');
        params.push(from);
      }
      if (to !== undefined) {
        clauses.push('at <= ?');
        params.push(to);
      }
      const rows = this.runtime.db
        .prepare(`SELECT ${LEDGER_COLUMNS} FROM ledger_entries WHERE ${clauses.join(' AND ')} ORDER BY seq ASC`)
        .all(...params) as unknown as LedgerRow[];
      return rows.map(rowToEntry);
    });
  }
}
