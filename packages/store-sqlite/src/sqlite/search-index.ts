import {
  TesseraError,
  buildSnippet,
  tokenizeSearchTerms,
  type ChunkRecord,
  type SearchHit,
  type SearchIndex,
  type SearchRequest,
  type SourceRef,
} from '@agenticos/tessera-core';
import type { SqliteRuntime } from './runtime.js';
import {
  parseStoredJson,
  requireInteger,
  requireNonEmptyString,
  requireOptionalInteger,
  requireOptionalNonEmptyString,
  requireString,
} from './values.js';

interface ChunkRow {
  id: string;
  artifact_id: string;
  session_id: string | null;
  ordinal: number;
  text: string;
  source_path: string;
  start_offset: number | null;
  end_offset: number | null;
  source: string;
  created_at: string;
  rank: number;
}

const DEFAULT_SEARCH_LIMIT = 8;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_SNIPPET_CHARS = 400;
const MAX_SNIPPET_CHARS = 4_000;

/** Normalises limits the same way the core does for requests that reach the port directly. */
function normaliseLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_SEARCH_LIMIT;
  return Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(value)));
}

function normaliseSnippetChars(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_SNIPPET_CHARS;
  return Math.max(1, Math.min(MAX_SNIPPET_CHARS, Math.floor(value)));
}

function validateChunk(chunk: ChunkRecord, index: number): ChunkRecord {
  if (chunk === null || typeof chunk !== 'object') throw new TesseraError('INVALID_ARGUMENT', `chunks[${index}] must be an object`);
  const id = requireNonEmptyString(chunk.id, `chunks[${index}].id`);
  const workspaceId = requireNonEmptyString(chunk.workspaceId, `chunks[${index}].workspaceId`);
  const artifactId = requireNonEmptyString(chunk.artifactId, `chunks[${index}].artifactId`);
  const ordinal = requireInteger(chunk.ordinal, `chunks[${index}].ordinal`, 0);
  const text = requireString(chunk.text, `chunks[${index}].text`);
  if (!Array.isArray(chunk.sourcePath)) throw new TesseraError('INVALID_ARGUMENT', `chunks[${index}].sourcePath must be an array`);
  for (const [pathIndex, part] of chunk.sourcePath.entries()) {
    if (typeof part !== 'string' && !(typeof part === 'number' && Number.isSafeInteger(part) && part >= 0)) {
      throw new TesseraError('INVALID_ARGUMENT', `chunks[${index}].sourcePath[${pathIndex}] must be a string or non-negative integer`);
    }
  }
  const sessionId = requireOptionalNonEmptyString(chunk.sessionId, `chunks[${index}].sessionId`);
  const start = requireOptionalInteger(chunk.start, `chunks[${index}].start`, 0);
  const end = requireOptionalInteger(chunk.end, `chunks[${index}].end`, 0);
  if (start !== undefined && end !== undefined && end < start) {
    throw new TesseraError('INVALID_ARGUMENT', `chunks[${index}] has end < start`);
  }
  const createdAt = requireNonEmptyString(chunk.createdAt, `chunks[${index}].createdAt`);
  if (chunk.source === null || typeof chunk.source !== 'object') throw new TesseraError('INVALID_ARGUMENT', `chunks[${index}].source is required`);
  requireNonEmptyString(chunk.source.kind, `chunks[${index}].source.kind`);
  requireNonEmptyString(chunk.source.name, `chunks[${index}].source.name`);
  requireOptionalNonEmptyString(chunk.source.callId, `chunks[${index}].source.callId`);
  requireOptionalNonEmptyString(chunk.source.uri, `chunks[${index}].source.uri`);
  return { ...chunk, id, workspaceId, artifactId, ordinal, text, sessionId, start, end, createdAt };
}

function validateSearchRequest(request: SearchRequest): void {
  if (request === null || typeof request !== 'object') throw new TesseraError('INVALID_ARGUMENT', 'search request must be an object');
  requireNonEmptyString(request.workspaceId, 'workspaceId');
  requireString(request.query, 'query');
  requireOptionalNonEmptyString(request.sessionId, 'sessionId');
  if (request.artifactIds !== undefined) {
    if (!Array.isArray(request.artifactIds)) throw new TesseraError('INVALID_ARGUMENT', 'artifactIds must be an array of artifact ids');
    for (const [index, artifactId] of request.artifactIds.entries()) {
      requireNonEmptyString(artifactId, `artifactIds[${index}]`);
    }
  }
}

/**
 * FTS5-backed search projection. Queries are tokenized with the core's shared tokenizer and
 * built only from quoted, prefixed literal tokens (`"term"* OR ...`), so FTS operators,
 * punctuation, column filters and SQL/FTS injection shapes can never act as syntax or throw.
 * Snippets are built by the core's shared code-point-bounded builder; ranking is BM25 with a
 * deterministic `chunkId` tie-break. The index is derived and rebuildable via `repair()`.
 */
export class SqliteSearchIndex implements SearchIndex {
  constructor(private readonly runtime: SqliteRuntime) {}

  async indexChunks(chunks: ChunkRecord[]): Promise<void> {
    if (!Array.isArray(chunks)) throw new TesseraError('INVALID_ARGUMENT', 'chunks must be an array');
    const normalized = chunks.map((chunk, index) => validateChunk(chunk, index));
    if (normalized.length === 0) return;
    return this.runtime.write('search.indexChunks', () => {
      const db = this.runtime.db;
      const selectRowid = db.prepare('SELECT rowid FROM chunks WHERE id = ?');
      const deleteFts = db.prepare('DELETE FROM chunks_fts WHERE rowid = ?');
      const deleteChunk = db.prepare('DELETE FROM chunks WHERE rowid = ?');
      const insertChunk = db.prepare(
        `INSERT INTO chunks (id, workspace_id, artifact_id, session_id, ordinal, text, source_path, start_offset, end_offset, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = db.prepare('INSERT INTO chunks_fts (rowid, text) VALUES (?, ?)');
      for (const chunk of normalized) {
        const existing = selectRowid.get(chunk.id) as { rowid: number } | undefined;
        if (existing !== undefined) {
          deleteFts.run(existing.rowid);
          deleteChunk.run(existing.rowid);
        }
        const result = insertChunk.run(
          chunk.id,
          chunk.workspaceId,
          chunk.artifactId,
          chunk.sessionId ?? null,
          chunk.ordinal,
          chunk.text,
          JSON.stringify(chunk.sourcePath),
          chunk.start ?? null,
          chunk.end ?? null,
          JSON.stringify(chunk.source),
          chunk.createdAt,
        );
        insertFts.run(Number(result.lastInsertRowid), chunk.text);
      }
    });
  }

  async deleteByArtifact(workspaceId: string, artifactId: string): Promise<number> {
    requireNonEmptyString(workspaceId, 'workspaceId');
    requireNonEmptyString(artifactId, 'artifactId');
    return this.runtime.write('search.deleteByArtifact', () => {
      const db = this.runtime.db;
      const rows = db.prepare('SELECT rowid FROM chunks WHERE workspace_id = ? AND artifact_id = ?').all(workspaceId, artifactId) as Array<{ rowid: number }>;
      if (rows.length === 0) return 0;
      const deleteFts = db.prepare('DELETE FROM chunks_fts WHERE rowid = ?');
      const deleteChunk = db.prepare('DELETE FROM chunks WHERE rowid = ?');
      for (const row of rows) {
        deleteFts.run(row.rowid);
        deleteChunk.run(row.rowid);
      }
      return rows.length;
    });
  }

  async deleteWorkspace(workspaceId: string): Promise<number> {
    requireNonEmptyString(workspaceId, 'workspaceId');
    return this.runtime.write('search.deleteWorkspace', () => {
      const db = this.runtime.db;
      const rows = db.prepare('SELECT rowid FROM chunks WHERE workspace_id = ?').all(workspaceId) as Array<{ rowid: number }>;
      if (rows.length === 0) return 0;
      const deleteFts = db.prepare('DELETE FROM chunks_fts WHERE rowid = ?');
      const deleteChunk = db.prepare('DELETE FROM chunks WHERE rowid = ?');
      for (const row of rows) {
        deleteFts.run(row.rowid);
        deleteChunk.run(row.rowid);
      }
      return rows.length;
    });
  }

  async search(request: SearchRequest): Promise<{ hits: SearchHit[]; truncated: boolean }> {
    validateSearchRequest(request);
    const terms = tokenizeSearchTerms(request.query);
    const limit = normaliseLimit(request.limit);
    const maxSnippetChars = normaliseSnippetChars(request.maxSnippetChars);
    return this.runtime.read('search.search', () => {
      if (terms.length === 0) return { hits: [], truncated: false };
      if (request.artifactIds !== undefined && request.artifactIds.length === 0) return { hits: [], truncated: false };
      const db = this.runtime.db;
      // Each token is a literal prefix query; terms are already lowercased Unicode word tokens.
      const match = terms.map((term) => `"${term.replaceAll('"', '""')}"*`).join(' OR ');
      const clauses = ['chunks_fts MATCH ?', 'c.workspace_id = ?'];
      const params: Array<string | number | null> = [match, request.workspaceId];
      if (request.sessionId !== undefined) {
        clauses.push('c.session_id = ?');
        params.push(request.sessionId);
      }
      if (request.artifactIds !== undefined) {
        clauses.push(`c.artifact_id IN (${request.artifactIds.map(() => '?').join(', ')})`);
        params.push(...request.artifactIds);
      }
      params.push(limit + 1);
      const sql = `SELECT c.id, c.artifact_id, c.session_id, c.ordinal, c.text, c.source_path, c.start_offset, c.end_offset, c.source, c.created_at, bm25(chunks_fts) AS rank
        FROM chunks_fts JOIN chunks c ON c.rowid = chunks_fts.rowid
        WHERE ${clauses.join(' AND ')}
        ORDER BY rank ASC, c.id ASC
        LIMIT ?`;
      const rows = db.prepare(sql).all(...params) as unknown as ChunkRow[];
      const truncated = rows.length > limit;
      const hits: SearchHit[] = rows.slice(0, limit).map((row) => {
        const score = -Number(row.rank);
        if (!Number.isFinite(score)) {
          throw new TesseraError('UNAVAILABLE', `search ranking for chunk ${row.id} returned a non-finite score; the search index is corrupt (run repair())`);
        }
        const sourcePath = parseStoredJson<Array<string | number>>(row.source_path, `chunk ${row.id} sourcePath`);
        const source = parseStoredJson<SourceRef>(row.source, `chunk ${row.id} source`);
        return {
          chunkId: row.id,
          artifactId: row.artifact_id,
          ...(row.session_id === null ? {} : { sessionId: row.session_id }),
          ordinal: Number(row.ordinal),
          score,
          snippet: buildSnippet(row.text, terms, maxSnippetChars),
          sourcePath,
          ...(row.start_offset === null ? {} : { start: Number(row.start_offset) }),
          ...(row.end_offset === null ? {} : { end: Number(row.end_offset) }),
          source,
          createdAt: row.created_at,
        };
      });
      return { hits, truncated };
    });
  }
}
