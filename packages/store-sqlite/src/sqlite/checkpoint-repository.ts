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
const ITEM_KINDS: readonly CheckpointItem['kind'][] = ['goal', 'decision', 'fact', 'next-step', 'open-question'];

/** Validates stored checkpoint items (evidence included) so JSON read casts cannot smuggle bad shapes. */
function validateItems(value: unknown, label: string, code: 'INVALID_ARGUMENT' | 'UNAVAILABLE'): CheckpointItem[] {
  if (!Array.isArray(value)) throw new TesseraError(code, `${label} must be an array`);
  for (const [index, item] of value.entries()) {
    if (item === null || typeof item !== 'object') throw new TesseraError(code, `${label}[${index}] must be an object`);
    const candidate = item as { id?: unknown; kind?: unknown; text?: unknown; evidence?: unknown };
    if (typeof candidate.id !== 'string' || candidate.id.trim().length === 0) {
      throw new TesseraError(code, `${label}[${index}].id must be a non-empty string`);
    }
    if (typeof candidate.kind !== 'string' || !(ITEM_KINDS as readonly string[]).includes(candidate.kind)) {
      throw new TesseraError(code, `${label}[${index}].kind must be one of ${ITEM_KINDS.join(', ')}`);
    }
    if (typeof candidate.text !== 'string' || candidate.text.trim().length === 0) {
      throw new TesseraError(code, `${label}[${index}].text must be a non-empty string`);
    }
    if (candidate.evidence !== undefined) {
      if (!Array.isArray(candidate.evidence)) throw new TesseraError(code, `${label}[${index}].evidence must be an array`);
      for (const [evidenceIndex, reference] of candidate.evidence.entries()) {
        const field = `${label}[${index}].evidence[${evidenceIndex}]`;
        if (reference === null || typeof reference !== 'object') throw new TesseraError(code, `${field} must be an object`);
        const evidence = reference as {
          artifactId?: unknown;
          blockIndex?: unknown;
          start?: unknown;
          end?: unknown;
          chunkId?: unknown;
          note?: unknown;
          path?: unknown;
        };
        if (typeof evidence.artifactId !== 'string' || evidence.artifactId.trim().length === 0) {
          throw new TesseraError(code, `${field}.artifactId must be a non-empty string`);
        }
        if (evidence.blockIndex !== undefined && (typeof evidence.blockIndex !== 'number' || !Number.isSafeInteger(evidence.blockIndex) || evidence.blockIndex < 0)) {
          throw new TesseraError(code, `${field}.blockIndex must be a non-negative integer`);
        }
        for (const bound of ['start', 'end'] as const) {
          if (evidence[bound] !== undefined && (typeof evidence[bound] !== 'number' || !Number.isSafeInteger(evidence[bound]) || (evidence[bound] as number) < 0)) {
            throw new TesseraError(code, `${field}.${bound} must be a non-negative integer`);
          }
        }
        if (typeof evidence.start === 'number' && typeof evidence.end === 'number' && evidence.end < evidence.start) {
          throw new TesseraError(code, `${field} has an invalid span (end < start)`);
        }
      }
    }
  }
  return value as CheckpointItem[];
}

function rowToCheckpoint(row: CheckpointRow): Checkpoint {
  const label = `checkpoint ${row.workspace_id}/${row.id}`;
  const items = parseStoredJson<unknown>(row.items, `${label} items`);
  const revision = Number(row.revision);
  if (!Number.isSafeInteger(revision) || revision < 1) throw new TesseraError('UNAVAILABLE', `${label}: stored revision is corrupt`);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    revision,
    ...(row.previous_checkpoint_id === null ? {} : { previousCheckpointId: row.previous_checkpoint_id }),
    ...(row.title === null ? {} : { title: row.title }),
    items: validateItems(items, `${label} items`, 'UNAVAILABLE'),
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
    items: validateItems(checkpoint.items, 'checkpoint.items', 'INVALID_ARGUMENT'),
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
