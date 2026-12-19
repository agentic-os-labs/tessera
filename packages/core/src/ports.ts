import type {
  AnalysisResult,
  Artifact,
  ArtifactContent,
  ArtifactRef,
  ChangeDraft,
  ChangeRecord,
  Checkpoint,
  ChunkRecord,
  ContentBlock,
  IngestInput,
  JsonValue,
  LedgerEntry,
  LedgerEntryInput,
  RunnerLanguage,
  SearchHit,
  SearchRequest,
  SessionScope,
} from './model.js';
import type { ArtifactId, Clock, IdGenerator, PrincipalId, SessionId, WorkspaceId } from './ids.js';

export interface StoredContent {
  /** Storage key, scoped by workspace so identical content in different workspaces is not shared implicitly. */
  key: string;
  workspaceId: WorkspaceId;
  contentHash: string;
  blocks: ContentBlock[];
  byteSize: number;
}

/** Immutable content storage. Implementations may be local files, SQLite or object storage. */
export interface ContentStore {
  put(content: StoredContent): Promise<{ created: boolean }>;
  get(key: string): Promise<StoredContent | undefined>;
  delete(key: string): Promise<void>;
}

/** Metadata records for artifacts. Search indexes and blobs are separate ports. */
export interface ArtifactRepository {
  get(workspaceId: WorkspaceId, artifactId: ArtifactId): Promise<Artifact | undefined>;
  findByHash(workspaceId: WorkspaceId, contentHash: string): Promise<Artifact | undefined>;
  save(artifact: Artifact): Promise<void>;
  delete(workspaceId: WorkspaceId, artifactId: ArtifactId): Promise<boolean>;
  listByWorkspace(workspaceId: WorkspaceId): Promise<Artifact[]>;
}

/** Versioned checkpoints. Implementations must reject save() when the latest revision differs. */
export interface CheckpointRepository {
  latest(scope: SessionScope): Promise<Checkpoint | undefined>;
  get(workspaceId: WorkspaceId, checkpointId: string): Promise<Checkpoint | undefined>;
  listVersions(scope: SessionScope): Promise<Checkpoint[]>;
  save(checkpoint: Checkpoint, expectedRevision: number): Promise<void>;
  deleteSession(scope: SessionScope): Promise<number>;
}

/** Derived full-text/search projection. The implementation can always rebuild from stored content. */
export interface SearchIndex {
  indexChunks(chunks: ChunkRecord[]): Promise<void>;
  deleteByArtifact(workspaceId: WorkspaceId, artifactId: ArtifactId): Promise<number>;
  deleteWorkspace(workspaceId: WorkspaceId): Promise<number>;
  search(request: SearchRequest): Promise<{ hits: SearchHit[]; truncated: boolean }>;
}

export interface LedgerRepository {
  append(entry: LedgerEntry): Promise<void>;
  list(workspaceId: WorkspaceId, options?: { sessionId?: SessionId; from?: string; to?: string }): Promise<LedgerEntry[]>;
}

/** Ordered per-workspace change feed for audit, sync outbox and tombstones. */
export interface ChangeLog {
  append(draft: ChangeDraft): Promise<ChangeRecord>;
  list(workspaceId: WorkspaceId, afterSequence?: number): Promise<ChangeRecord[]>;
}

export interface RunnerArtifact {
  ref: ArtifactRef;
  content: ArtifactContent;
}

export interface RunnerRequest {
  workspaceId: WorkspaceId;
  sessionId?: SessionId;
  principalId: PrincipalId;
  artifacts: RunnerArtifact[];
  language: RunnerLanguage;
  code: string;
  timeoutMs?: number;
  input?: JsonValue;
}

/**
 * Host-supplied code execution port. The core never spawns a process itself;
 * confinement and approval are owned by the implementation (for example a DSH adapter).
 */
export interface Runner {
  run(request: RunnerRequest): Promise<{ output: ContentBlock[]; value?: JsonValue }>;
}

export interface BackendDescription {
  content: string;
  repository: string;
  search: string;
  changeLog: string;
}

export interface CorePorts {
  contentStore: ContentStore;
  artifacts: ArtifactRepository;
  checkpoints: CheckpointRepository;
  search: SearchIndex;
  ledger: LedgerRepository;
  changes: ChangeLog;
  clock: Clock;
  ids: IdGenerator;
  describe?: () => BackendDescription | Promise<BackendDescription>;
  /**
   * Optional transaction seam. When provided, the core wraps each multi-step mutating
   * operation (`ingest`, `saveCheckpoint`, `purge`, and the write phase of `analyze`) in one
   * transaction so content, index, artifact, checkpoint, change and ledger writes commit or
   * roll back together. The callback must be safe to call re-entrantly (nested calls join
   * the enclosing transaction). When absent, every port call commits on its own, exactly as
   * in the Phase 0 in-memory reference. The core never imports a database; only the store
   * implementation supplies this seam.
   */
  transaction?<T>(work: () => Promise<T>): Promise<T>;
}

export type { AnalysisResult, IngestInput };
