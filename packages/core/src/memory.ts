import { createCore } from './core.js';
import { TesseraError } from './errors.js';
import { randomIds, systemClock, type Clock, type IdGenerator } from './ids.js';
import type {
  Artifact,
  ArtifactRef,
  ChangeDraft,
  ChangeRecord,
  Checkpoint,
  ChunkRecord,
  LedgerEntry,
  SearchHit,
  SearchRequest,
  SessionScope,
} from './model.js';
import type { Tessera } from './operations.js';
import type {
  ArtifactRepository,
  ChangeLog,
  CheckpointRepository,
  ContentStore,
  CorePorts,
  LedgerRepository,
  Runner,
  SearchIndex,
  StoredContent,
} from './ports.js';

function clone<T>(value: T): T {
  return structuredClone(value);
}

function scopeKey(scope: SessionScope): string {
  return `${scope.workspaceId}\u0000${scope.sessionId}`;
}

function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

function makeSnippet(text: string, terms: string[], maxChars: number): string {
  const lower = text.toLowerCase();
  let first = -1;
  for (const term of terms) {
    const index = lower.indexOf(term);
    if (index !== -1 && (first === -1 || index < first)) first = index;
  }
  if (text.length <= maxChars) return text;
  const anchor = first === -1 ? 0 : first;
  const start = Math.max(0, anchor - Math.floor(maxChars / 3));
  const end = Math.min(text.length, start + maxChars);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

export class InMemoryContentStore implements ContentStore {
  readonly backendName = 'memory-content';
  private readonly records = new Map<string, StoredContent>();

  async put(content: StoredContent): Promise<{ created: boolean }> {
    if (this.records.has(content.key)) return { created: false };
    this.records.set(content.key, clone(content));
    return { created: true };
  }

  async get(key: string): Promise<StoredContent | undefined> {
    const value = this.records.get(key);
    return value === undefined ? undefined : clone(value);
  }

  async delete(key: string): Promise<void> {
    this.records.delete(key);
  }
}

export class InMemoryArtifactRepository implements ArtifactRepository {
  readonly backendName = 'memory-artifacts';
  private readonly byWorkspace = new Map<string, Map<string, Artifact>>();

  async get(workspaceId: string, artifactId: string): Promise<Artifact | undefined> {
    const value = this.byWorkspace.get(workspaceId)?.get(artifactId);
    return value === undefined ? undefined : clone(value);
  }

  async findByHash(workspaceId: string, contentHash: string): Promise<Artifact | undefined> {
    const entries = this.byWorkspace.get(workspaceId);
    if (entries === undefined) return undefined;
    for (const artifact of entries.values()) {
      if (artifact.contentHash === contentHash) return clone(artifact);
    }
    return undefined;
  }

  async save(artifact: Artifact): Promise<void> {
    let entries = this.byWorkspace.get(artifact.workspaceId);
    if (entries === undefined) {
      entries = new Map();
      this.byWorkspace.set(artifact.workspaceId, entries);
    }
    entries.set(artifact.id, clone(artifact));
  }

  async delete(workspaceId: string, artifactId: string): Promise<boolean> {
    return this.byWorkspace.get(workspaceId)?.delete(artifactId) ?? false;
  }

  async listByWorkspace(workspaceId: string): Promise<Artifact[]> {
    return Array.from(this.byWorkspace.get(workspaceId)?.values() ?? [])
      .map(clone)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  }
}

export class InMemoryCheckpointRepository implements CheckpointRepository {
  readonly backendName = 'memory-checkpoints';
  private readonly versions = new Map<string, Checkpoint[]>();

  async latest(scope: SessionScope): Promise<Checkpoint | undefined> {
    const list = this.versions.get(scopeKey(scope));
    const value = list?.at(-1);
    return value === undefined ? undefined : clone(value);
  }

  async get(workspaceId: string, checkpointId: string): Promise<Checkpoint | undefined> {
    for (const list of this.versions.values()) {
      const found = list.find((item) => item.workspaceId === workspaceId && item.id === checkpointId);
      if (found !== undefined) return clone(found);
    }
    return undefined;
  }

  async listVersions(scope: SessionScope): Promise<Checkpoint[]> {
    return (this.versions.get(scopeKey(scope)) ?? []).map(clone);
  }

  async save(checkpoint: Checkpoint, expectedRevision: number): Promise<void> {
    const key = scopeKey(checkpoint);
    let list = this.versions.get(key);
    if (list === undefined) {
      list = [];
      this.versions.set(key, list);
    }
    const current = list.at(-1)?.revision ?? 0;
    if (current !== expectedRevision) {
      throw new TesseraError('CONFLICT', `checkpoint revision changed: expected ${expectedRevision}, current ${current}`);
    }
    list.push(clone(checkpoint));
  }

  async deleteSession(scope: SessionScope): Promise<number> {
    const list = this.versions.get(scopeKey(scope));
    this.versions.delete(scopeKey(scope));
    return list?.length ?? 0;
  }
}

export class InMemorySearchIndex implements SearchIndex {
  readonly backendName = 'memory-search';
  private readonly chunks = new Map<string, ChunkRecord>();

  async indexChunks(chunks: ChunkRecord[]): Promise<void> {
    for (const chunk of chunks) this.chunks.set(chunk.id, clone(chunk));
  }

  async deleteByArtifact(workspaceId: string, artifactId: string): Promise<number> {
    let removed = 0;
    for (const [id, chunk] of this.chunks) {
      if (chunk.workspaceId === workspaceId && chunk.artifactId === artifactId) {
        this.chunks.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  async deleteWorkspace(workspaceId: string): Promise<number> {
    let removed = 0;
    for (const [id, chunk] of this.chunks) {
      if (chunk.workspaceId === workspaceId) {
        this.chunks.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  async search(request: SearchRequest): Promise<{ hits: SearchHit[]; truncated: boolean }> {
    const terms = Array.from(new Set(tokenize(request.query)));
    if (terms.length === 0) return { hits: [], truncated: false };
    const limit = request.limit ?? 8;
    const maxSnippetChars = request.maxSnippetChars ?? 400;
    const artifactFilter = request.artifactIds === undefined ? undefined : new Set(request.artifactIds);
    const matches: SearchHit[] = [];
    for (const chunk of this.chunks.values()) {
      if (chunk.workspaceId !== request.workspaceId) continue;
      if (request.sessionId !== undefined && chunk.sessionId !== request.sessionId) continue;
      if (artifactFilter !== undefined && !artifactFilter.has(chunk.artifactId)) continue;
      const lower = chunk.text.toLowerCase();
      let score = 0;
      for (const term of terms) score += countOccurrences(lower, term);
      if (score === 0) continue;
      matches.push({
        chunkId: chunk.id,
        artifactId: chunk.artifactId,
        ...(chunk.sessionId === undefined ? {} : { sessionId: chunk.sessionId }),
        ordinal: chunk.ordinal,
        score,
        snippet: makeSnippet(chunk.text, terms, maxSnippetChars),
        sourcePath: chunk.sourcePath,
        ...(chunk.start === undefined ? {} : { start: chunk.start }),
        ...(chunk.end === undefined ? {} : { end: chunk.end }),
        source: chunk.source,
        createdAt: chunk.createdAt,
      });
    }
    matches.sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId));
    return { hits: matches.slice(0, limit), truncated: matches.length > limit };
  }
}

export class InMemoryLedgerRepository implements LedgerRepository {
  readonly backendName = 'memory-ledger';
  private readonly entries: LedgerEntry[] = [];

  async append(entry: LedgerEntry): Promise<void> {
    this.entries.push(clone(entry));
  }

  async list(
    workspaceId: string,
    options: { sessionId?: string; from?: string; to?: string } = {},
  ): Promise<LedgerEntry[]> {
    return this.entries
      .filter((entry) => entry.workspaceId === workspaceId)
      .filter((entry) => options.sessionId === undefined || entry.sessionId === options.sessionId)
      .filter((entry) => options.from === undefined || entry.at >= options.from)
      .filter((entry) => options.to === undefined || entry.at <= options.to)
      .map(clone);
  }
}

export class InMemoryChangeLog implements ChangeLog {
  readonly backendName = 'memory-change-log';
  private readonly records: ChangeRecord[] = [];
  private readonly sequence = new Map<string, number>();

  constructor(private readonly ids: IdGenerator) {}

  async append(draft: ChangeDraft): Promise<ChangeRecord> {
    const next = (this.sequence.get(draft.workspaceId) ?? 0) + 1;
    this.sequence.set(draft.workspaceId, next);
    const record: ChangeRecord = { ...draft, id: this.ids.newId('change'), sequence: next };
    this.records.push(clone(record));
    return clone(record);
  }

  async list(workspaceId: string, afterSequence = 0): Promise<ChangeRecord[]> {
    return this.records
      .filter((record) => record.workspaceId === workspaceId && record.sequence > afterSequence)
      .sort((a, b) => a.sequence - b.sequence)
      .map(clone);
  }
}

export interface InMemoryPortOptions {
  clock?: Clock;
  ids?: IdGenerator;
}

export interface InMemoryPorts extends CorePorts {
  contentStore: InMemoryContentStore;
  artifacts: InMemoryArtifactRepository;
  checkpoints: InMemoryCheckpointRepository;
  search: InMemorySearchIndex;
  ledger: InMemoryLedgerRepository;
  changes: InMemoryChangeLog;
}

export function createInMemoryPorts(options: InMemoryPortOptions = {}): InMemoryPorts {
  const ids = options.ids ?? randomIds;
  const contentStore = new InMemoryContentStore();
  const artifacts = new InMemoryArtifactRepository();
  const checkpoints = new InMemoryCheckpointRepository();
  const search = new InMemorySearchIndex();
  const ledger = new InMemoryLedgerRepository();
  const changes = new InMemoryChangeLog(ids);
  return {
    contentStore,
    artifacts,
    checkpoints,
    search,
    ledger,
    changes,
    clock: options.clock ?? systemClock,
    ids,
    describe: () => ({
      content: contentStore.backendName,
      repository: artifacts.backendName,
      search: search.backendName,
      changeLog: changes.backendName,
    }),
  };
}

export interface InMemoryTessera {
  tessera: Tessera;
  ports: InMemoryPorts;
  close(): Promise<void>;
}

export function createInMemoryTessera(options: InMemoryPortOptions & { runner?: Runner } = {}): InMemoryTessera {
  const ports = createInMemoryPorts(options);
  const tessera = createCore(ports, options.runner === undefined ? {} : { runner: options.runner });
  return {
    tessera,
    ports,
    async close() {},
  };
}

/** Convenience for tests and smoke scripts that need only a workspace key. */
export const DEFAULT_WORKSPACE_ID = 'ws_local';

export function referenceFor(workspaceId: string, artifactId: string): ArtifactRef {
  return { workspaceId, artifactId };
}
