import { buildContentChunks } from './chunking.js';
import { TesseraError } from './errors.js';
import { approximateTokens, canonicalContent, measureContent, sha256Hex, type ContentMetrics } from './hash.js';
import type {
  AnalysisRequest,
  AnalysisResult,
  Artifact,
  ArtifactContent,
  ArtifactRef,
  ChangeRecord,
  Checkpoint,
  CheckpointInput,
  CheckpointItem,
  ContentBlock,
  ContentRange,
  DoctorReport,
  EvidenceRef,
  IngestInput,
  IngestResult,
  JsonValue,
  LedgerEntry,
  LedgerEntryInput,
  PurgeReport,
  PurgeRequest,
  SearchRequest,
  SearchResult,
  SessionScope,
  StatsQuery,
  StatsReport,
  UsageSummary,
} from './model.js';
import type { CorePorts, Runner, StoredContent } from './ports.js';
import type { Tessera } from './operations.js';
import { TESSERA_API_VERSION, TESSERA_MODEL_VERSION } from './version.js';

export interface CoreOptions {
  runner?: Runner;
}

const CHECKPOINT_MAX_ITEMS = 100;
const CHECKPOINT_MAX_CHARS = 16_000;
const MAX_RANGE_BLOCKS = 1_000;
const DEFAULT_SEARCH_LIMIT = 8;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_SNIPPET_CHARS = 400;
const MAX_SNIPPET_CHARS = 4_000;

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TesseraError('INVALID_ARGUMENT', `${field} must be a non-empty string`);
  }
  return value;
}

function assertWorkspace(workspaceId: unknown): asserts workspaceId is string {
  nonEmptyString(workspaceId, 'workspaceId');
}

function contentKey(workspaceId: string, contentHash: string): string {
  return `${workspaceId}:${contentHash}`;
}

function finiteNonNegative(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TesseraError('INVALID_ARGUMENT', `${field} must be a non-negative finite number`);
  }
  return value;
}

function validateContent(content: ContentBlock[]): void {
  if (!Array.isArray(content) || content.length === 0) {
    throw new TesseraError('INVALID_ARGUMENT', 'content must contain at least one block');
  }
  for (const [index, block] of content.entries()) {
    if (block === null || typeof block !== 'object') {
      throw new TesseraError('INVALID_ARGUMENT', `content[${index}] must be an object`);
    }
    if (block.kind === 'text') {
      if (typeof block.text !== 'string') {
        throw new TesseraError('INVALID_ARGUMENT', `content[${index}].text must be a string`);
      }
    } else if (block.kind === 'data') {
      if (!('value' in block)) {
        throw new TesseraError('INVALID_ARGUMENT', `content[${index}].value is required`);
      }
    } else if (block.kind === 'binary') {
      nonEmptyString(block.mediaType, `content[${index}].mediaType`);
      if (typeof block.byteSize !== 'number' || !Number.isSafeInteger(block.byteSize) || block.byteSize < 0) {
        throw new TesseraError('INVALID_ARGUMENT', `content[${index}].byteSize must be a non-negative integer`);
      }
    } else {
      throw new TesseraError('INVALID_ARGUMENT', `content[${index}].kind is unsupported`);
    }
  }
}

function validateEvidence(evidence: EvidenceRef[] | undefined, field: string): void {
  if (evidence === undefined) return;
  if (!Array.isArray(evidence)) throw new TesseraError('INVALID_ARGUMENT', `${field} must be an array`);
  for (const [index, ref] of evidence.entries()) {
    nonEmptyString(ref.artifactId, `${field}[${index}].artifactId`);
    if (ref.blockIndex !== undefined && (!Number.isSafeInteger(ref.blockIndex) || ref.blockIndex < 0)) {
      throw new TesseraError('INVALID_ARGUMENT', `${field}[${index}].blockIndex must be a non-negative integer`);
    }
    if (ref.start !== undefined && (!Number.isSafeInteger(ref.start) || ref.start < 0)) {
      throw new TesseraError('INVALID_ARGUMENT', `${field}[${index}].start must be a non-negative integer`);
    }
    if (ref.end !== undefined && (!Number.isSafeInteger(ref.end) || ref.end < 0)) {
      throw new TesseraError('INVALID_ARGUMENT', `${field}[${index}].end must be a non-negative integer`);
    }
    if (ref.start !== undefined && ref.end !== undefined && ref.end < ref.start) {
      throw new TesseraError('INVALID_ARGUMENT', `${field}[${index}] has an invalid span`);
    }
  }
}

function validateCheckpointItems(items: CheckpointItem[]): void {
  if (!Array.isArray(items)) throw new TesseraError('INVALID_ARGUMENT', 'items must be an array');
  if (items.length > CHECKPOINT_MAX_ITEMS) {
    throw new TesseraError('LIMIT_EXCEEDED', `checkpoint items exceed ${CHECKPOINT_MAX_ITEMS}`);
  }
  const kinds = new Set(['goal', 'decision', 'fact', 'next-step', 'open-question']);
  let totalChars = 0;
  for (const [index, item] of items.entries()) {
    nonEmptyString(item.id, `items[${index}].id`);
    if (!kinds.has(item.kind)) throw new TesseraError('INVALID_ARGUMENT', `items[${index}].kind is invalid`);
    totalChars += nonEmptyString(item.text, `items[${index}].text`).length;
    validateEvidence(item.evidence, `items[${index}].evidence`);
  }
  if (totalChars > CHECKPOINT_MAX_CHARS) {
    throw new TesseraError('LIMIT_EXCEEDED', `checkpoint text exceeds ${CHECKPOINT_MAX_CHARS} characters`);
  }
}

export function createCore(ports: CorePorts, options: CoreOptions = {}): Tessera {
  const { contentStore, artifacts, checkpoints, search, ledger, changes, clock, ids } = ports;
  const transaction = ports.transaction === undefined ? undefined : ports.transaction.bind(ports);

  /**
   * Runs `work` inside the store's transaction seam when the assembly provides one.
   * The core itself stays database-free; without a seam every port call commits on its own.
   */
  async function withTransaction<T>(work: () => Promise<T>): Promise<T> {
    return transaction === undefined ? work() : transaction(work);
  }

  async function appendChange(
    workspaceId: string,
    kind: string,
    at: string,
    data: ChangeRecord['data'],
    entityId?: string,
    revision?: number,
  ): Promise<ChangeRecord> {
    return changes.append({
      workspaceId,
      kind,
      at,
      ...(entityId === undefined ? {} : { entityId }),
      ...(revision === undefined ? {} : { revision }),
      ...(data === undefined ? {} : { data }),
    });
  }

  async function appendLedger(entry: LedgerEntryInput): Promise<LedgerEntry> {
    const record: LedgerEntry = {
      id: ids.newId('ledger'),
      outcome: entry.outcome ?? 'ok',
      at: entry.occurredAt ?? clock.now(),
      workspaceId: entry.workspaceId,
      action: entry.action,
      ...(entry.sessionId === undefined ? {} : { sessionId: entry.sessionId }),
      ...(entry.principalId === undefined ? {} : { principalId: entry.principalId }),
      ...(entry.tool === undefined ? {} : { tool: entry.tool }),
      ...(entry.artifactId === undefined ? {} : { artifactId: entry.artifactId }),
      ...(entry.originalBytes === undefined ? {} : { originalBytes: entry.originalBytes }),
      ...(entry.displayedBytes === undefined ? {} : { displayedBytes: entry.displayedBytes }),
      ...(entry.avoidedTokensEstimate === undefined ? {} : { avoidedTokensEstimate: entry.avoidedTokensEstimate }),
      ...(entry.retrievalTokensEstimate === undefined ? {} : { retrievalTokensEstimate: entry.retrievalTokensEstimate }),
      ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
      ...(entry.detail === undefined ? {} : { detail: entry.detail }),
    };
    await ledger.append(record);
    return record;
  }

  async function ingest(input: IngestInput): Promise<IngestResult> {
    // Validation and hashing happen before the transaction so invalid input never opens a write lock.
    const prepared = await prepareIngest(input);
    return withTransaction(() => ingestPrepared(prepared.input, prepared.now, prepared.contentHash, prepared.metrics));
  }

  async function prepareIngest(input: IngestInput): Promise<{
    input: IngestInput;
    now: string;
    contentHash: string;
    metrics: ContentMetrics;
  }> {
    assertWorkspace(input?.workspaceId);
    nonEmptyString(input.principalId, 'principalId');
    if (input.source === null || typeof input.source !== 'object') {
      throw new TesseraError('INVALID_ARGUMENT', 'source is required');
    }
    nonEmptyString(input.source.name, 'source.name');
    validateContent(input.content);
    const now = clock.now();
    const canonical = canonicalContent(input.content);
    const contentHash = await sha256Hex(canonical);
    const metrics = measureContent(input.content);
    return { input, now, contentHash, metrics };
  }

  async function ingestPrepared(
    input: IngestInput,
    now: string,
    contentHash: string,
    metrics: ContentMetrics,
  ): Promise<IngestResult> {
    const existing = await artifacts.findByHash(input.workspaceId, contentHash);
    if (existing !== undefined) {
      await appendLedger({
        workspaceId: input.workspaceId,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        principalId: input.principalId,
        action: 'deduplicated',
        outcome: 'ok',
        tool: input.source.name,
        artifactId: existing.id,
        originalBytes: metrics.byteSize,
        occurredAt: now,
      });
      return { artifact: existing, created: false, deduplicated: true, searchable: existing.searchable };
    }

    const artifactId = `art_${(await sha256Hex(`${input.workspaceId}\u0000${contentHash}`)).slice(0, 32)}`;
    const origin = {
      workspaceId: input.workspaceId,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      principalId: input.principalId,
      source: input.source,
      createdAt: now,
    };
    const artifact: Artifact = {
      id: artifactId,
      workspaceId: input.workspaceId,
      contentHash,
      byteSize: metrics.byteSize,
      estimatedTokens: metrics.estimatedTokens,
      blockKinds: input.content.map((block) => block.kind),
      hasStructuredData: input.content.some((block) => block.kind === 'data'),
      hasBinary: input.content.some((block) => block.kind === 'binary'),
      origin,
      searchable: false,
      createdAt: now,
    };
    const stored: StoredContent = {
      key: contentKey(input.workspaceId, contentHash),
      workspaceId: input.workspaceId,
      contentHash,
      blocks: input.content,
      byteSize: metrics.byteSize,
    };
    await contentStore.put(stored);
    const chunks = buildContentChunks(artifact, input.content);
    await search.indexChunks(chunks);
    const ready: Artifact = { ...artifact, searchable: true };
    await artifacts.save(ready);
    await appendChange(input.workspaceId, 'artifact.ingested', now, {
      contentHash,
      byteSize: metrics.byteSize,
      searchable: chunks.length > 0,
    }, ready.id, 1);
    await appendLedger({
      workspaceId: input.workspaceId,
      ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      principalId: input.principalId,
      action: 'captured',
      outcome: 'ok',
      tool: input.source.name,
      artifactId: ready.id,
      originalBytes: metrics.byteSize,
      occurredAt: now,
    });
    return { artifact: ready, created: true, deduplicated: false, searchable: true };
  }

  async function get(ref: ArtifactRef, range?: ContentRange): Promise<ArtifactContent> {
    assertWorkspace(ref?.workspaceId);
    nonEmptyString(ref.artifactId, 'artifactId');
    const artifact = await artifacts.get(ref.workspaceId, ref.artifactId);
    if (artifact === undefined) throw new TesseraError('NOT_FOUND', `artifact ${ref.artifactId} was not found in this workspace`);
    const stored = await contentStore.get(contentKey(ref.workspaceId, artifact.contentHash));
    if (stored === undefined) throw new TesseraError('NOT_FOUND', `content for artifact ${ref.artifactId} is unavailable`);
    const totalBlocks = stored.blocks.length;
    let from = range?.fromBlock ?? 0;
    let to = range?.toBlockExclusive ?? totalBlocks;
    if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(to)) {
      throw new TesseraError('INVALID_ARGUMENT', 'range bounds must be non-negative integers');
    }
    if (to < from || to > totalBlocks) {
      throw new TesseraError('INVALID_ARGUMENT', `range must satisfy 0 <= fromBlock <= toBlockExclusive <= ${totalBlocks}`);
    }
    if (to - from > MAX_RANGE_BLOCKS) {
      throw new TesseraError('LIMIT_EXCEEDED', `requested block range exceeds ${MAX_RANGE_BLOCKS}`);
    }
    return {
      artifact,
      blocks: stored.blocks.slice(from, to),
      totalBlocks,
      truncated: from > 0 || to < totalBlocks,
    };
  }

  async function searchRequest(request: SearchRequest): Promise<SearchResult> {
    assertWorkspace(request?.workspaceId);
    const query = nonEmptyString(request.query, 'query').trim();
    const limit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(request.limit ?? DEFAULT_SEARCH_LIMIT)));
    const maxSnippetChars = Math.max(80, Math.min(MAX_SNIPPET_CHARS, Math.floor(request.maxSnippetChars ?? DEFAULT_SNIPPET_CHARS)));
    const result = await search.search({ ...request, workspaceId: request.workspaceId, query, limit, maxSnippetChars });
    return {
      hits: result.hits.slice(0, limit),
      truncated: result.truncated,
      estimatedTokens: result.hits.slice(0, limit).reduce((sum, hit) => sum + approximateTokens(hit.snippet), 0),
    };
  }

  async function saveCheckpoint(input: CheckpointInput): Promise<Checkpoint> {
    assertWorkspace(input?.workspaceId);
    nonEmptyString(input.sessionId, 'sessionId');
    nonEmptyString(input.principalId, 'principalId');
    validateCheckpointItems(input.items);
    if (input.title !== undefined && typeof input.title !== 'string') {
      throw new TesseraError('INVALID_ARGUMENT', 'title must be a string');
    }
    return withTransaction(() => saveCheckpointPrepared(input));
  }

  async function saveCheckpointPrepared(input: CheckpointInput): Promise<Checkpoint> {
    const scope: SessionScope = { workspaceId: input.workspaceId, sessionId: input.sessionId };
    const latest = await checkpoints.latest(scope);
    const currentRevision = latest?.revision ?? 0;
    if (currentRevision > 0) {
      if (input.expectedRevision === undefined) {
        throw new TesseraError('CONFLICT', `checkpoint already exists at revision ${currentRevision}; supply expectedRevision`);
      }
      if (input.expectedRevision !== currentRevision) {
        throw new TesseraError('CONFLICT', `expected checkpoint revision ${input.expectedRevision}, latest is ${currentRevision}`);
      }
    } else if (input.expectedRevision !== undefined && input.expectedRevision !== 0) {
      throw new TesseraError('CONFLICT', `no checkpoint exists; expectedRevision must be 0 or omitted`);
    }
    const now = clock.now();
    const checkpoint: Checkpoint = {
      id: ids.newId('ckpt'),
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      revision: currentRevision + 1,
      ...(latest === undefined ? {} : { previousCheckpointId: latest.id }),
      ...(input.title === undefined ? {} : { title: input.title }),
      items: input.items,
      createdBy: input.principalId,
      createdAt: latest?.createdAt ?? now,
      updatedAt: now,
    };
    await checkpoints.save(checkpoint, currentRevision);
    await appendChange(input.workspaceId, 'checkpoint.saved', now, {
      sessionId: input.sessionId,
      previousCheckpointId: latest?.id ?? null,
    }, checkpoint.id, checkpoint.revision);
    await appendLedger({
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      principalId: input.principalId,
      action: 'checkpoint-saved',
      outcome: 'ok',
      artifactId: undefined,
      occurredAt: now,
      detail: { checkpointId: checkpoint.id, revision: checkpoint.revision },
    } as LedgerEntryInput);
    return checkpoint;
  }

  async function loadCheckpoint(scope: SessionScope): Promise<Checkpoint | null> {
    assertWorkspace(scope?.workspaceId);
    nonEmptyString(scope.sessionId, 'sessionId');
    return (await checkpoints.latest(scope)) ?? null;
  }

  async function record(entry: LedgerEntryInput): Promise<LedgerEntry> {
    assertWorkspace(entry?.workspaceId);
    if (typeof entry.action !== 'string' || entry.action.length === 0) {
      throw new TesseraError('INVALID_ARGUMENT', 'action is required');
    }
    finiteNonNegative(entry.originalBytes, 'originalBytes');
    finiteNonNegative(entry.displayedBytes, 'displayedBytes');
    finiteNonNegative(entry.avoidedTokensEstimate, 'avoidedTokensEstimate');
    finiteNonNegative(entry.retrievalTokensEstimate, 'retrievalTokensEstimate');
    finiteNonNegative(entry.durationMs, 'durationMs');
    return appendLedger(entry);
  }

  async function stats(query: StatsQuery): Promise<StatsReport> {
    assertWorkspace(query?.workspaceId);
    const [allArtifacts, entries] = await Promise.all([
      artifacts.listByWorkspace(query.workspaceId),
      ledger.list(query.workspaceId, {
        ...(query.sessionId === undefined ? {} : { sessionId: query.sessionId }),
        ...(query.from === undefined ? {} : { from: query.from }),
        ...(query.to === undefined ? {} : { to: query.to }),
      }),
    ]);
    const scopedArtifacts = query.sessionId === undefined
      ? allArtifacts
      : allArtifacts.filter((artifact) => artifact.origin.sessionId === query.sessionId);
    let avoidedGrossEstimate = 0;
    let retrievalCostEstimate = 0;
    let displayed = 0;
    let avoidedGrossBytes = 0;
    const usage: UsageSummary = {};
    for (const entry of entries) {
      avoidedGrossEstimate += entry.avoidedTokensEstimate ?? 0;
      retrievalCostEstimate += entry.retrievalTokensEstimate ?? 0;
      displayed += entry.displayedBytes ?? 0;
      if (entry.originalBytes !== undefined && entry.displayedBytes !== undefined && entry.displayedBytes < entry.originalBytes) {
        avoidedGrossBytes += entry.originalBytes - entry.displayedBytes;
      }
      if (entry.action === 'usage' && entry.detail !== null && typeof entry.detail === 'object' && !Array.isArray(entry.detail)) {
        for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
          const value = entry.detail[key];
          if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
            usage[key] = (usage[key] ?? 0) + value;
          }
        }
      }
    }
    const count = (action: LedgerEntryInput['action']) => entries.filter((entry) => entry.action === action).length;
    return {
      workspaceId: query.workspaceId,
      generatedAt: clock.now(),
      counts: {
        artifacts: scopedArtifacts.length,
        captures: count('captured'),
        deduplicated: count('deduplicated'),
        replaced: count('replaced'),
        searches: count('search'),
        retrievals: count('retrieved'),
        checkpoints: count('checkpoint-saved'),
        fallbacks: entries.filter((entry) => entry.outcome === 'fallback' || entry.action === 'fallback').length,
        errors: entries.filter((entry) => entry.outcome === 'error' || entry.action === 'error').length,
      },
      bytes: {
        stored: scopedArtifacts.reduce((sum, artifact) => sum + artifact.byteSize, 0),
        displayed,
        avoidedGross: avoidedGrossBytes,
      },
      tokens: {
        avoidedGrossEstimate,
        retrievalCostEstimate,
        netAvoidedEstimate: avoidedGrossEstimate - retrievalCostEstimate,
      },
      usage,
    };
  }

  async function doctor(): Promise<DoctorReport> {
    let backend = { content: 'unknown', repository: 'unknown', search: 'unknown', changeLog: 'unknown' };
    let describeError: string | undefined;
    try {
      if (ports.describe !== undefined) backend = await ports.describe();
    } catch (error) {
      describeError = error instanceof Error ? error.message : String(error);
    }
    const checks = [
      { name: 'api-version', ok: TESSERA_API_VERSION === 1, detail: `api ${TESSERA_API_VERSION}` },
      { name: 'model-version', ok: TESSERA_MODEL_VERSION === 1, detail: `model ${TESSERA_MODEL_VERSION}` },
      { name: 'content-store', ok: backend.content !== 'unknown', detail: backend.content },
      { name: 'repository', ok: backend.repository !== 'unknown', detail: backend.repository },
      { name: 'search-index', ok: backend.search !== 'unknown', detail: backend.search },
      { name: 'change-log', ok: backend.changeLog !== 'unknown', detail: backend.changeLog },
      ...(describeError === undefined ? [] : [{ name: 'backend-describe', ok: false, detail: describeError }]),
    ];
    return {
      ok: checks.every((check) => check.ok),
      service: 'tessera',
      apiVersion: TESSERA_API_VERSION,
      checks,
    };
  }

  async function purge(request: PurgeRequest): Promise<PurgeReport> {
    assertWorkspace(request?.workspaceId);
    nonEmptyString(request.principalId, 'principalId');
    if (request.everything !== true && request.before === undefined && (request.artifactIds === undefined || request.artifactIds.length === 0)) {
      throw new TesseraError('INVALID_ARGUMENT', 'purge requires artifactIds, before, or everything: true');
    }
    // A dry run only reads; a real purge commits content deletion, tombstones and ledger writes together.
    if (request.dryRun === true) return purgePrepared(request);
    return withTransaction(() => purgePrepared(request));
  }

  async function purgePrepared(request: PurgeRequest): Promise<PurgeReport> {
    const all = await artifacts.listByWorkspace(request.workspaceId);
    const ids = request.artifactIds === undefined ? undefined : new Set(request.artifactIds);
    const targets = all.filter((artifact) => {
      if (ids !== undefined && !ids.has(artifact.id)) return false;
      if (request.before !== undefined && !(artifact.createdAt < request.before)) return false;
      return true;
    });
    if (request.dryRun === true) {
      return {
        workspaceId: request.workspaceId,
        dryRun: true,
        artifactsRemoved: targets.length,
        chunksRemoved: 0,
        bytesReleased: targets.reduce((sum, artifact) => sum + artifact.byteSize, 0),
      };
    }
    let artifactsRemoved = 0;
    let chunksRemoved = 0;
    let bytesReleased = 0;
    const now = clock.now();
    for (const artifact of targets) {
      const chunks = await search.deleteByArtifact(request.workspaceId, artifact.id);
      const removed = await artifacts.delete(request.workspaceId, artifact.id);
      if (!removed) continue;
      await contentStore.delete(contentKey(request.workspaceId, artifact.contentHash));
      await appendChange(request.workspaceId, 'artifact.purged', now, {
        contentHash: artifact.contentHash,
        byteSize: artifact.byteSize,
      }, artifact.id, 1);
      await appendLedger({
        workspaceId: request.workspaceId,
        principalId: request.principalId,
        action: 'purged',
        outcome: 'ok',
        artifactId: artifact.id,
        originalBytes: artifact.byteSize,
        occurredAt: now,
      });
      artifactsRemoved += 1;
      chunksRemoved += chunks;
      bytesReleased += artifact.byteSize;
    }
    return {
      workspaceId: request.workspaceId,
      dryRun: false,
      artifactsRemoved,
      chunksRemoved,
      bytesReleased,
    };
  }

  async function analyze(request: AnalysisRequest): Promise<AnalysisResult> {
    assertWorkspace(request?.workspaceId);
    nonEmptyString(request.principalId, 'principalId');
    if (!Array.isArray(request.artifactRefs) || request.artifactRefs.length === 0) {
      throw new TesseraError('INVALID_ARGUMENT', 'artifactRefs must contain at least one artifact');
    }
    if (typeof request.code !== 'string' || request.code.length === 0) {
      throw new TesseraError('INVALID_ARGUMENT', 'code is required');
    }
    if (options.runner === undefined) {
      throw new TesseraError('RUNNER_UNAVAILABLE', 'analysis requires a configured Runner; none is available');
    }
    const runnerArtifacts = [];
    for (const ref of request.artifactRefs) {
      runnerArtifacts.push({ ref, content: await get(ref) });
    }
    let result: { output: ContentBlock[]; value?: JsonValue };
    try {
      result = await options.runner.run({
        workspaceId: request.workspaceId,
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        principalId: request.principalId,
        artifacts: runnerArtifacts,
        language: request.language,
        code: request.code,
        ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
        ...(request.input === undefined ? {} : { input: request.input }),
      });
    } catch (error) {
      // A host Runner may throw any value; surface a typed error consistently across stores.
      if (error instanceof TesseraError) throw error;
      throw new TesseraError('INTERNAL', `analysis runner failed: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
    if (!Array.isArray(result.output)) {
      throw new TesseraError('INTERNAL', 'runner returned no output block array');
    }
    // The runner may be slow or external: it runs before any write lock is taken. The output
    // artifact ingest and the analyzed ledger entry then commit together (or roll back together).
    return withTransaction(async () => {
      let artifactId: string | undefined;
      if (result.output.length > 0) {
        // Already inside the transaction opened by analyze; write the output without a nested transaction.
        const outputInput: IngestInput = {
          workspaceId: request.workspaceId,
          ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
          principalId: request.principalId,
          source: { kind: 'analysis', name: 'analyze' },
          content: result.output,
        };
        const prepared = await prepareIngest(outputInput);
        const ingested = await ingestPrepared(prepared.input, prepared.now, prepared.contentHash, prepared.metrics);
        artifactId = ingested.artifact.id;
      }
      await appendLedger({
        workspaceId: request.workspaceId,
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        principalId: request.principalId,
        action: 'analyzed',
        outcome: 'ok',
        ...(artifactId === undefined ? {} : { artifactId }),
        detail: { artifactCount: runnerArtifacts.length, outputBlocks: result.output.length },
      });
      return {
        output: result.output,
        ...(result.value === undefined ? {} : { value: result.value }),
        ...(artifactId === undefined ? {} : { artifactId }),
      };
    });
  }

  return {
    ingest,
    get,
    search: searchRequest,
    saveCheckpoint,
    loadCheckpoint,
    record,
    stats,
    doctor,
    purge,
    analyze,
  };
}
