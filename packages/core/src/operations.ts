import type {
  AnalysisRequest,
  AnalysisResult,
  ArtifactContent,
  ArtifactRef,
  Checkpoint,
  CheckpointInput,
  ContentRange,
  DoctorReport,
  IngestInput,
  IngestResult,
  LedgerEntry,
  LedgerEntryInput,
  PurgeReport,
  PurgeRequest,
  SearchRequest,
  SearchResult,
  SessionScope,
  StatsQuery,
  StatsReport,
} from './model.js';

/**
 * The single Tessera operation contract. Implemented both by the in-process core
 * and by the remote client; all values are serialisable DTOs.
 */
export interface Tessera {
  ingest(input: IngestInput): Promise<IngestResult>;
  get(ref: ArtifactRef, range?: ContentRange): Promise<ArtifactContent>;
  search(request: SearchRequest): Promise<SearchResult>;
  saveCheckpoint(input: CheckpointInput): Promise<Checkpoint>;
  loadCheckpoint(scope: SessionScope): Promise<Checkpoint | null>;
  record(entry: LedgerEntryInput): Promise<LedgerEntry>;
  stats(query: StatsQuery): Promise<StatsReport>;
  doctor(): Promise<DoctorReport>;
  purge(request: PurgeRequest): Promise<PurgeReport>;
  analyze(request: AnalysisRequest): Promise<AnalysisResult>;
}
