import {
  TesseraError,
  type Artifact,
  type ArtifactRepository,
  type ContentBlockKind,
  type Origin,
} from '@agenticos/tessera-core';
import type { SqliteRuntime } from './runtime.js';
import {
  parseStoredJson,
  requireBoolean,
  requireInteger,
  requireNonEmptyString,
  requireOptionalNonEmptyString,
} from './values.js';

export interface ArtifactRow {
  workspace_id: string;
  id: string;
  content_hash: string;
  byte_size: number;
  estimated_tokens: number;
  block_kinds: string;
  has_structured_data: number;
  has_binary: number;
  origin: string;
  searchable: number;
  created_at: string;
}

const ARTIFACT_COLUMNS =
  'workspace_id, id, content_hash, byte_size, estimated_tokens, block_kinds, has_structured_data, has_binary, origin, searchable, created_at';

const BLOCK_KINDS: readonly ContentBlockKind[] = ['text', 'data', 'binary'];
const SOURCE_KINDS: readonly Origin['source']['kind'][] = ['tool', 'file', 'web', 'analysis', 'checkpoint', 'import', 'other'];

export function rowToArtifact(row: ArtifactRow): Artifact {
  const label = `artifact ${String(row.workspace_id)}/${String(row.id)}`;
  const blockKinds = parseStoredJson<unknown>(row.block_kinds, `${label} blockKinds`);
  if (!Array.isArray(blockKinds) || !blockKinds.every((kind) => typeof kind === 'string' && (BLOCK_KINDS as readonly string[]).includes(kind))) {
    throw new TesseraError('UNAVAILABLE', `${label}: stored blockKinds are corrupt`);
  }
  const origin = parseStoredJson<Origin>(row.origin, `${label} origin`);
  if (
    origin === null ||
    typeof origin !== 'object' ||
    typeof origin.workspaceId !== 'string' ||
    typeof origin.principalId !== 'string' ||
    typeof origin.createdAt !== 'string' ||
    origin.source === null ||
    typeof origin.source !== 'object' ||
    typeof origin.source.kind !== 'string' ||
    typeof origin.source.name !== 'string' ||
    !(SOURCE_KINDS as readonly string[]).includes(origin.source.kind)
  ) {
    throw new TesseraError('UNAVAILABLE', `${label}: stored origin is corrupt`);
  }
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    contentHash: row.content_hash,
    byteSize: Number(row.byte_size),
    estimatedTokens: Number(row.estimated_tokens),
    blockKinds: blockKinds as ContentBlockKind[],
    hasStructuredData: Number(row.has_structured_data) === 1,
    hasBinary: Number(row.has_binary) === 1,
    origin,
    searchable: Number(row.searchable) === 1,
    createdAt: row.created_at,
  };
}

function validateArtifactForSave(artifact: Artifact): Artifact {
  if (artifact === null || typeof artifact !== 'object') {
    throw new TesseraError('INVALID_ARGUMENT', 'artifact must be an object');
  }
  const workspaceId = requireNonEmptyString(artifact.workspaceId, 'artifact.workspaceId');
  const id = requireNonEmptyString(artifact.id, 'artifact.id');
  const contentHash = requireNonEmptyString(artifact.contentHash, 'artifact.contentHash');
  const byteSize = requireInteger(artifact.byteSize, 'artifact.byteSize', 0);
  const estimatedTokens = requireInteger(artifact.estimatedTokens, 'artifact.estimatedTokens', 0);
  if (!Array.isArray(artifact.blockKinds) || !artifact.blockKinds.every((kind) => (BLOCK_KINDS as readonly string[]).includes(kind))) {
    throw new TesseraError('INVALID_ARGUMENT', `artifact.blockKinds must only contain ${BLOCK_KINDS.join(', ')}`);
  }
  const hasStructuredData = requireBoolean(artifact.hasStructuredData, 'artifact.hasStructuredData');
  const hasBinary = requireBoolean(artifact.hasBinary, 'artifact.hasBinary');
  const searchable = requireBoolean(artifact.searchable, 'artifact.searchable');
  const createdAt = requireNonEmptyString(artifact.createdAt, 'artifact.createdAt');
  const origin = artifact.origin;
  if (origin === null || typeof origin !== 'object') throw new TesseraError('INVALID_ARGUMENT', 'artifact.origin is required');
  const originWorkspaceId = requireNonEmptyString(origin.workspaceId, 'artifact.origin.workspaceId');
  if (originWorkspaceId !== workspaceId) {
    throw new TesseraError('INVALID_ARGUMENT', 'artifact.origin.workspaceId must match artifact.workspaceId');
  }
  const originSessionId = requireOptionalNonEmptyString(origin.sessionId, 'artifact.origin.sessionId');
  const principalId = requireNonEmptyString(origin.principalId, 'artifact.origin.principalId');
  requireNonEmptyString(origin.createdAt, 'artifact.origin.createdAt');
  if (origin.source === null || typeof origin.source !== 'object') {
    throw new TesseraError('INVALID_ARGUMENT', 'artifact.origin.source is required');
  }
  const sourceKind = requireNonEmptyString(origin.source.kind, 'artifact.origin.source.kind');
  if (!(SOURCE_KINDS as readonly string[]).includes(sourceKind)) {
    throw new TesseraError('INVALID_ARGUMENT', `artifact.origin.source.kind must be one of ${SOURCE_KINDS.join(', ')}`);
  }
  const sourceName = requireNonEmptyString(origin.source.name, 'artifact.origin.source.name');
  const callId = requireOptionalNonEmptyString(origin.source.callId, 'artifact.origin.source.callId');
  const uri = requireOptionalNonEmptyString(origin.source.uri, 'artifact.origin.source.uri');
  return {
    id,
    workspaceId,
    contentHash,
    byteSize,
    estimatedTokens,
    blockKinds: [...artifact.blockKinds],
    hasStructuredData,
    hasBinary,
    origin: {
      workspaceId: originWorkspaceId,
      ...(originSessionId === undefined ? {} : { sessionId: originSessionId }),
      principalId,
      source: {
        kind: sourceKind as Origin['source']['kind'],
        name: sourceName,
        ...(callId === undefined ? {} : { callId }),
        ...(uri === undefined ? {} : { uri }),
      },
      createdAt: origin.createdAt,
    },
    searchable,
    createdAt,
  };
}

/**
 * Artifact metadata rows. `origin`, `blockKinds` and timestamps are stored as JSON/text and
 * reconstructed without lossy casts. `(workspace_id, content_hash)` is unique, so two
 * artifacts in one workspace can never claim the same content.
 */
export class SqliteArtifactRepository implements ArtifactRepository {
  constructor(private readonly runtime: SqliteRuntime) {}

  async get(workspaceId: string, artifactId: string): Promise<Artifact | undefined> {
    requireNonEmptyString(workspaceId, 'workspaceId');
    requireNonEmptyString(artifactId, 'artifactId');
    return this.runtime.read('artifacts.get', () => {
      const row = this.runtime.db
        .prepare(`SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE workspace_id = ? AND id = ?`)
        .get(workspaceId, artifactId) as ArtifactRow | undefined;
      return row === undefined ? undefined : rowToArtifact(row);
    });
  }

  async findByHash(workspaceId: string, contentHash: string): Promise<Artifact | undefined> {
    requireNonEmptyString(workspaceId, 'workspaceId');
    requireNonEmptyString(contentHash, 'contentHash');
    return this.runtime.read('artifacts.findByHash', () => {
      const row = this.runtime.db
        .prepare(`SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE workspace_id = ? AND content_hash = ? LIMIT 1`)
        .get(workspaceId, contentHash) as ArtifactRow | undefined;
      return row === undefined ? undefined : rowToArtifact(row);
    });
  }

  async save(artifact: Artifact): Promise<void> {
    const normalized = validateArtifactForSave(artifact);
    return this.runtime.write('artifacts.save', () => {
      this.runtime.db
        .prepare(
          `INSERT INTO artifacts (${ARTIFACT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (workspace_id, id) DO UPDATE SET
             content_hash = excluded.content_hash,
             byte_size = excluded.byte_size,
             estimated_tokens = excluded.estimated_tokens,
             block_kinds = excluded.block_kinds,
             has_structured_data = excluded.has_structured_data,
             has_binary = excluded.has_binary,
             origin = excluded.origin,
             searchable = excluded.searchable,
             created_at = excluded.created_at`,
        )
        .run(
          normalized.workspaceId,
          normalized.id,
          normalized.contentHash,
          normalized.byteSize,
          normalized.estimatedTokens,
          JSON.stringify(normalized.blockKinds),
          normalized.hasStructuredData ? 1 : 0,
          normalized.hasBinary ? 1 : 0,
          JSON.stringify(normalized.origin),
          normalized.searchable ? 1 : 0,
          normalized.createdAt,
        );
    });
  }

  async delete(workspaceId: string, artifactId: string): Promise<boolean> {
    requireNonEmptyString(workspaceId, 'workspaceId');
    requireNonEmptyString(artifactId, 'artifactId');
    return this.runtime.write('artifacts.delete', () => {
      const result = this.runtime.db.prepare('DELETE FROM artifacts WHERE workspace_id = ? AND id = ?').run(workspaceId, artifactId);
      return Number(result.changes) > 0;
    });
  }

  async listByWorkspace(workspaceId: string): Promise<Artifact[]> {
    requireNonEmptyString(workspaceId, 'workspaceId');
    return this.runtime.read('artifacts.listByWorkspace', () => {
      const rows = this.runtime.db
        .prepare(`SELECT ${ARTIFACT_COLUMNS} FROM artifacts WHERE workspace_id = ? ORDER BY created_at ASC, id ASC`)
        .all(workspaceId) as unknown as ArtifactRow[];
      return rows.map(rowToArtifact);
    });
  }
}

export { ARTIFACT_COLUMNS };
