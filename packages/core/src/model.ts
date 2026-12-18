import type {
  ArtifactId,
  ChangeId,
  CheckpointId,
  ChunkId,
  LedgerEntryId,
  PrincipalId,
  SessionId,
  WorkspaceId,
} from './ids.js';

export type IsoTimestamp = string;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

/**
 * Harness-neutral content. Adapters normalise host results into these blocks;
 * binary content stays a reference because Tessera Core does not own attachment bytes.
 */
export type ContentBlock =
  | { kind: 'text'; text: string }
  | { kind: 'data'; value: JsonValue; mediaType?: string }
  | {
      kind: 'binary';
      mediaType: string;
      byteSize: number;
      digest?: string;
      attachmentId?: string;
      name?: string;
    };

export type ContentBlockKind = ContentBlock['kind'];

export interface SourceRef {
  kind: 'tool' | 'file' | 'web' | 'analysis' | 'checkpoint' | 'import' | 'other';
  name: string;
  callId?: string;
  uri?: string;
}

export interface Workspace {
  id: WorkspaceId;
  name: string;
  createdAt: IsoTimestamp;
  revision: number;
}

export interface SessionScope {
  workspaceId: WorkspaceId;
  sessionId: SessionId;
}

export interface ArtifactRef {
  workspaceId: WorkspaceId;
  artifactId: ArtifactId;
}

export interface Origin {
  workspaceId: WorkspaceId;
  sessionId?: SessionId;
  principalId: PrincipalId;
  source: SourceRef;
  createdAt: IsoTimestamp;
}

export interface Artifact {
  id: ArtifactId;
  workspaceId: WorkspaceId;
  /** SHA-256 of the canonical content representation; stable across adapters and copies. */
  contentHash: string;
  /** Byte estimate of the stored content, used for reporting; not an exact token count. */
  byteSize: number;
  /** Rough estimate (bytes / 4); adapters may report exact usage separately in the ledger. */
  estimatedTokens: number;
  blockKinds: ContentBlockKind[];
  hasStructuredData: boolean;
  hasBinary: boolean;
  origin: Origin;
  /** True once content is stored and the search index has committed its chunks. */
  searchable: boolean;
  createdAt: IsoTimestamp;
}

export interface IngestInput {
  workspaceId: WorkspaceId;
  sessionId?: SessionId;
  principalId: PrincipalId;
  source: SourceRef;
  content: ContentBlock[];
  /** Optional caller idempotency key associated with the capture attempt. */
  operationId?: string;
}

export interface IngestResult {
  artifact: Artifact;
  created: boolean;
  deduplicated: boolean;
  searchable: boolean;
}

export interface ContentRange {
  fromBlock?: number;
  toBlockExclusive?: number;
}

export interface ArtifactContent {
  artifact: Artifact;
  blocks: ContentBlock[];
  totalBlocks: number;
  truncated: boolean;
}

export interface ChunkRecord {
  id: ChunkId;
  workspaceId: WorkspaceId;
  artifactId: ArtifactId;
  sessionId?: SessionId;
  ordinal: number;
  text: string;
  /** Path to the source field inside the stored content: ['blocks', blockIndex, ...]. */
  sourcePath: Array<string | number>;
  /** Unicode code point offsets in the source text field, when applicable. */
  start?: number;
  end?: number;
  source: SourceRef;
  createdAt: IsoTimestamp;
}

export interface SearchRequest {
  workspaceId: WorkspaceId;
  query: string;
  limit?: number;
  maxSnippetChars?: number;
  sessionId?: SessionId;
  artifactIds?: ArtifactId[];
}

export interface SearchHit {
  chunkId: ChunkId;
  artifactId: ArtifactId;
  sessionId?: SessionId;
  ordinal: number;
  score: number;
  snippet: string;
  sourcePath: Array<string | number>;
  start?: number;
  end?: number;
  source: SourceRef;
  createdAt: IsoTimestamp;
}

export interface SearchResult {
  hits: SearchHit[];
  truncated: boolean;
  estimatedTokens: number;
}

export interface EvidenceRef {
  artifactId: ArtifactId;
  chunkId?: ChunkId;
  /** Zero-based block index inside the stored artifact. */
  blockIndex?: number;
  /** JSONPath-like location inside a structured block. */
  path?: Array<string | number>;
  /** Offsets in Unicode code points inside the referenced text field. */
  start?: number;
  end?: number;
  note?: string;
}

export type CheckpointItemKind = 'goal' | 'decision' | 'fact' | 'next-step' | 'open-question';

export interface CheckpointItem {
  id: string;
  kind: CheckpointItemKind;
  text: string;
  evidence?: EvidenceRef[];
}

export interface Checkpoint {
  id: CheckpointId;
  workspaceId: WorkspaceId;
  sessionId: SessionId;
  revision: number;
  previousCheckpointId?: CheckpointId;
  title?: string;
  items: CheckpointItem[];
  createdBy: PrincipalId;
  createdAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

export interface CheckpointInput {
  workspaceId: WorkspaceId;
  sessionId: SessionId;
  principalId: PrincipalId;
  /** Latest revision the caller observed. Required when a checkpoint already exists. */
  expectedRevision?: number;
  title?: string;
  items: CheckpointItem[];
}

export type LedgerAction =
  | 'captured'
  | 'deduplicated'
  | 'replaced'
  | 'skipped'
  | 'retrieved'
  | 'search'
  | 'checkpoint-saved'
  | 'analyzed'
  | 'fallback'
  | 'error'
  | 'purged'
  | 'usage';

export type LedgerOutcome = 'ok' | 'fallback' | 'error';

export interface LedgerEntryInput {
  workspaceId: WorkspaceId;
  sessionId?: SessionId;
  principalId?: PrincipalId;
  action: LedgerAction;
  outcome?: LedgerOutcome;
  tool?: string;
  artifactId?: ArtifactId;
  originalBytes?: number;
  displayedBytes?: number;
  /** Estimated tokens avoided against a recorded baseline; never presented as actual usage. */
  avoidedTokensEstimate?: number;
  /** Estimated tokens returned by retrieval/analysis; kept separate from gross reduction. */
  retrievalTokensEstimate?: number;
  durationMs?: number;
  occurredAt?: IsoTimestamp;
  detail?: JsonValue;
}

export interface LedgerEntry extends Required<Pick<LedgerEntryInput, 'workspaceId' | 'action'>> {
  id: LedgerEntryId;
  outcome: LedgerOutcome;
  at: IsoTimestamp;
  sessionId?: SessionId;
  principalId?: PrincipalId;
  tool?: string;
  artifactId?: ArtifactId;
  originalBytes?: number;
  displayedBytes?: number;
  avoidedTokensEstimate?: number;
  retrievalTokensEstimate?: number;
  durationMs?: number;
  detail?: JsonValue;
}

export interface UsageSummary {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface StatsQuery {
  workspaceId: WorkspaceId;
  sessionId?: SessionId;
  from?: IsoTimestamp;
  to?: IsoTimestamp;
}

export interface StatsReport {
  workspaceId: WorkspaceId;
  generatedAt: IsoTimestamp;
  counts: {
    artifacts: number;
    captures: number;
    deduplicated: number;
    replaced: number;
    searches: number;
    retrievals: number;
    checkpoints: number;
    fallbacks: number;
    errors: number;
  };
  bytes: {
    stored: number;
    displayed: number;
    avoidedGross: number;
  };
  tokens: {
    avoidedGrossEstimate: number;
    retrievalCostEstimate: number;
    netAvoidedEstimate: number;
  };
  usage: UsageSummary;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface DoctorReport {
  ok: boolean;
  service: 'tessera';
  apiVersion: number;
  checks: DoctorCheck[];
}

export interface PurgeRequest {
  workspaceId: WorkspaceId;
  principalId: PrincipalId;
  artifactIds?: ArtifactId[];
  /** Remove artifacts created strictly before this timestamp. */
  before?: IsoTimestamp;
  /** Explicit workspace-wide artifact purge. */
  everything?: boolean;
  dryRun?: boolean;
}

export interface PurgeReport {
  workspaceId: WorkspaceId;
  dryRun: boolean;
  artifactsRemoved: number;
  chunksRemoved: number;
  bytesReleased: number;
}

export type RunnerLanguage = 'javascript' | 'typescript';

export interface AnalysisRequest {
  workspaceId: WorkspaceId;
  sessionId?: SessionId;
  principalId: PrincipalId;
  artifactRefs: ArtifactRef[];
  language: RunnerLanguage;
  code: string;
  timeoutMs?: number;
  input?: JsonValue;
}

export interface AnalysisResult {
  output: ContentBlock[];
  value?: JsonValue;
  /** Artifact that stores this analysis output, when non-empty. */
  artifactId?: ArtifactId;
}

export interface ChangeDraft {
  workspaceId: WorkspaceId;
  kind: string;
  entityId?: string;
  revision?: number;
  at: IsoTimestamp;
  data?: JsonValue;
}

export interface ChangeRecord extends ChangeDraft {
  id: ChangeId;
  /** Monotonic per-workspace sequence assigned by the ChangeLog port. */
  sequence: number;
}
