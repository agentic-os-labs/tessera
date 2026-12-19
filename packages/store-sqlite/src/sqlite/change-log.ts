import {
  TesseraError,
  type ChangeDraft,
  type ChangeLog,
  type ChangeRecord,
  type JsonValue,
} from '@agenticos/tessera-core';
import type { SqliteRuntime } from './runtime.js';
import {
  parseStoredJson,
  requireNonEmptyString,
  requireOptionalInteger,
  requireOptionalNonEmptyString,
  requireOptionalString,
} from './values.js';

interface ChangeRow {
  workspace_id: string;
  sequence: number;
  id: string;
  kind: string;
  entity_id: string | null;
  revision: number | null;
  at: string;
  data: string | null;
}

const CHANGE_COLUMNS = 'workspace_id, sequence, id, kind, entity_id, revision, at, data';

function rowToRecord(row: ChangeRow): ChangeRecord {
  const data = row.data === null ? undefined : parseStoredJson<JsonValue>(row.data, `change record ${row.workspace_id}/${row.sequence} data`);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    sequence: Number(row.sequence),
    kind: row.kind,
    ...(row.entity_id === null ? {} : { entityId: row.entity_id }),
    ...(row.revision === null ? {} : { revision: Number(row.revision) }),
    at: row.at,
    ...(data === undefined ? {} : { data }),
  };
}

/**
 * Ordered per-workspace change feed (audit, sync outbox, tombstones). `sequence` is assigned
 * as `MAX(sequence) + 1` inside the same write transaction, so concurrent writers (including
 * two store handles on one database) never collide; the `(workspace_id, sequence)` primary
 * key is the final guard. Sequences are per workspace, monotonic and unique.
 */
export class SqliteChangeLog implements ChangeLog {
  constructor(private readonly runtime: SqliteRuntime) {}

  async append(draft: ChangeDraft): Promise<ChangeRecord> {
    if (draft === null || typeof draft !== 'object') throw new TesseraError('INVALID_ARGUMENT', 'change draft must be an object');
    const workspaceId = requireNonEmptyString(draft.workspaceId, 'change.workspaceId');
    const kind = requireNonEmptyString(draft.kind, 'change.kind');
    const at = requireNonEmptyString(draft.at, 'change.at');
    const entityId = requireOptionalNonEmptyString(draft.entityId, 'change.entityId');
    const revision = requireOptionalInteger(draft.revision, 'change.revision', 0);
    let data: string | null = null;
    if (draft.data !== undefined) {
      try {
        data = JSON.stringify(draft.data);
      } catch (error) {
        throw new TesseraError('INVALID_ARGUMENT', 'change.data must be JSON-serialisable', { cause: error });
      }
    }
    return this.runtime.write('changes.append', () => {
      const db = this.runtime.db;
      const row = db.prepare('SELECT COALESCE(MAX(sequence), 0) AS max FROM changes WHERE workspace_id = ?').get(workspaceId) as { max: number };
      const sequence = Number(row.max) + 1;
      const id = this.runtime.ids.newId('change');
      db.prepare(`INSERT INTO changes (${CHANGE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        workspaceId,
        sequence,
        id,
        kind,
        entityId ?? null,
        revision ?? null,
        at,
        data,
      );
      return {
        id,
        workspaceId,
        sequence,
        kind,
        ...(entityId === undefined ? {} : { entityId }),
        ...(revision === undefined ? {} : { revision }),
        at,
        ...(draft.data === undefined ? {} : { data: draft.data }),
      };
    });
  }

  async list(workspaceId: string, afterSequence = 0): Promise<ChangeRecord[]> {
    requireNonEmptyString(workspaceId, 'workspaceId');
    if (typeof afterSequence !== 'number' || !Number.isFinite(afterSequence)) {
      throw new TesseraError('INVALID_ARGUMENT', 'afterSequence must be a finite number');
    }
    return this.runtime.read('changes.list', () => {
      const rows = this.runtime.db
        .prepare(`SELECT ${CHANGE_COLUMNS} FROM changes WHERE workspace_id = ? AND sequence > ? ORDER BY sequence ASC`)
        .all(workspaceId, afterSequence) as unknown as ChangeRow[];
      return rows.map(rowToRecord);
    });
  }
}
