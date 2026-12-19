import {
  TesseraError,
  type Checkpoint,
  type CheckpointItem,
  type CheckpointRepository,
  type SessionScope,
} from '@agenticos/tessera-core';
import type { SqliteRuntime } from './runtime.js';
import {
  parseStoredJson,
  requireInteger,
  requireNonEmptyString,
  requireOptionalNonEmptyString,
  requireOptionalString,
} from './values.js';

interface CheckpointRow {
  workspace_id: string;
  session_id: string;
  id: string;
  revision: number;
  previous_checkpoint_id: string | null;
  title: string | null;
  items: string;
  created_by: string;
  created_at: string;
  updated_at: string;
}

const CHECKPOINT_COLUMNS =
  'workspace_id, session_id, id, revision, previous_checkpoint_id, title, items, created_by, created_at, updated_at';

function rowToCheckpoint(row: CheckpointRow): Checkpoint {
  const label = `checkpoint ${row.workspace_id}/${row.id}`;
  const items = parseStoredJson<unknown>(row.items, `${label} items`);
  if (!Array.isArray(items)) throw new TesseraError('UNAVAILABLE', `${label}: stored items are corrupt`);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    revision: Number(row.revision),
    ...(row.previous_checkpoint_id === null ? {} : { previousCheckpointId: row.previous_checkpoint_id }),
    ...(row.title === null ? {} : { title: row.title }),
    items: items as CheckpointItem[],
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateCheckpointForSave(checkpoint: Checkpoint, expectedRevision: number): Checkpoint {
  if (checkpoint === null || typeof checkpoint !== 'object') throw new TesseraError('INVALID_ARGUMENT', 'checkpoint must be an object');
  const workspaceId = requireNonEmptyString(checkpoint.workspaceId, 'checkpoint.workspaceId');
  const sessionId = requireNonEmptyString(checkpoint.sessionId, 'checkpoint.sessionId');
  const id = requireNonEmptyString(checkpoint.id, 'checkpoint.id');
  const revision = requireInteger(checkpoint.revision, 'checkpoint.revision', 1);
  requireInteger(expectedRevision, 'expectedRevision', 0);
  if (!Array.isArray(checkpoint.items)) throw new TesseraError('INVALID_ARGUMENT', 'checkpoint.items must be an array');
  const previousCheckpointId = requireOptionalNonEmptyString(checkpoint.previousCheckpointId, 'checkpoint.previousCheckpointId');
  const title = requireOptionalString(checkpoint.title, 'checkpoint.title');
  const createdBy = requireNonEmptyString(checkpoint.createdBy, 'checkpoint.createdBy');
  const createdAt = requireNonEmptyString(checkpoint.createdAt, 'checkpoint.createdAt');
  const updatedAt = requireNonEmptyString(checkpoint.updatedAt, 'checkpoint.updatedAt');
  return {
    id,
    workspaceId,
    sessionId,
    revision,
    ...(previousCheckpointId === undefined ? {} : { previousCheckpointId }),
    ...(title === undefined ? {} : { title }),
    items: checkpoint.items,
    createdBy,
    createdAt,
    updatedAt,
  };
}

/** Versioned, session-scoped checkpoints. `save()` checks the latest revision inside its transaction. */
export class SqliteCheckpointRepository implements CheckpointRepository {
  constructor(private readonly runtime: SqliteRuntime) {}

  async latest(scope: SessionScope): Promise<Checkpoint | undefined> {
    requireNonEmptyString(scope?.workspaceId, 'workspaceId');
    requireNonEmptyString(scope?.sessionId, 'sessionId');
    return this.runtime.read('checkpoints.latest', () => {
      const row = this.runtime.db
        .prepare(`SELECT ${CHECKPOINT_COLUMNS} FROM checkpoints WHERE workspace_id = ? AND session_id = ? ORDER BY revision DESC LIMIT 1`)
        .get(scope.workspaceId, scope.sessionId) as CheckpointRow | undefined;
      return row === undefined ? undefined : rowToCheckpoint(row);
    });
  }

  async get(workspaceId: string, checkpointId: string): Promise<Checkpoint | undefined> {
    requireNonEmptyString(workspaceId, 'workspaceId');
    requireNonEmptyString(checkpointId, 'checkpointId');
    return this.runtime.read('checkpoints.get', () => {
      const row = this.runtime.db
        .prepare(`SELECT ${CHECKPOINT_COLUMNS} FROM checkpoints WHERE workspace_id = ? AND id = ?`)
        .get(workspaceId, checkpointId) as CheckpointRow | undefined;
      return row === undefined ? undefined : rowToCheckpoint(row);
    });
  }

  async listVersions(scope: SessionScope): Promise<Checkpoint[]> {
    requireNonEmptyString(scope?.workspaceId, 'workspaceId');
    requireNonEmptyString(scope?.sessionId, 'sessionId');
    return this.runtime.read('checkpoints.listVersions', () => {
      const rows = this.runtime.db
        .prepare(`SELECT ${CHECKPOINT_COLUMNS} FROM checkpoints WHERE workspace_id = ? AND session_id = ? ORDER BY revision ASC`)
        .all(scope.workspaceId, scope.sessionId) as unknown as CheckpointRow[];
      return rows.map(rowToCheckpoint);
    });
  }

  async save(checkpoint: Checkpoint, expectedRevision: number): Promise<void> {
    const normalized = validateCheckpointForSave(checkpoint, expectedRevision);
    return this.runtime.write('checkpoints.save', () => {
      const db = this.runtime.db;
      const currentRow = db
        .prepare('SELECT revision FROM checkpoints WHERE workspace_id = ? AND session_id = ? ORDER BY revision DESC LIMIT 1')
        .get(normalized.workspaceId, normalized.sessionId) as { revision: number } | undefined;
      const current = currentRow === undefined ? 0 : Number(currentRow.revision);
      if (current !== expectedRevision) {
        throw new TesseraError('CONFLICT', `checkpoint revision changed: expected ${expectedRevision}, current ${current}`);
      }
      db.prepare(
        `INSERT INTO checkpoints (${CHECKPOINT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        normalized.workspaceId,
        normalized.sessionId,
        normalized.id,
        normalized.revision,
        normalized.previousCheckpointId ?? null,
        normalized.title ?? null,
        JSON.stringify(normalized.items),
        normalized.createdBy,
        normalized.createdAt,
        normalized.updatedAt,
      );
    });
  }

  async deleteSession(scope: SessionScope): Promise<number> {
    requireNonEmptyString(scope?.workspaceId, 'workspaceId');
    requireNonEmptyString(scope?.sessionId, 'sessionId');
    return this.runtime.write('checkpoints.deleteSession', () => {
      const result = this.runtime.db
        .prepare('DELETE FROM checkpoints WHERE workspace_id = ? AND session_id = ?')
        .run(scope.workspaceId, scope.sessionId);
      return Number(result.changes);
    });
  }
}

export { CHECKPOINT_COLUMNS, rowToCheckpoint };
