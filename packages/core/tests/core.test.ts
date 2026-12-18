import { describe, expect, it } from 'vitest';
import {
  TESSERA_API_VERSION,
  TesseraError,
  chunkText,
  createInMemoryTessera,
  type InMemoryTessera,
} from '../src/index.js';

const workspaceId = 'ws_test';
const principalId = 'user_test';
const sessionId = 'session_test';

function setup(): InMemoryTessera {
  return createInMemoryTessera();
}

async function capture(t: InMemoryTessera, text: string, overrides: { sessionId?: string; workspaceId?: string } = {}) {
  return t.tessera.ingest({
    workspaceId: overrides.workspaceId ?? workspaceId,
    sessionId: overrides.sessionId ?? sessionId,
    principalId,
    source: { kind: 'tool', name: 'read', callId: 'call_1' },
    content: [{ kind: 'text', text }],
  });
}

describe('core contracts', () => {
  it('ingests, searches and retrieves content with provenance', async () => {
    const t = setup();
    const result = await capture(t, 'The invoice total is 420.00 CAD for account northwind.');
    expect(result.created).toBe(true);
    expect(result.deduplicated).toBe(false);
    expect(result.searchable).toBe(true);
    expect(result.artifact.origin.sessionId).toBe(sessionId);
    expect(result.artifact.origin.source.name).toBe('read');
    expect(result.artifact.blockKinds).toEqual(['text']);

    const found = await t.tessera.search({ workspaceId, query: 'northwind invoice' });
    expect(found.hits).toHaveLength(1);
    expect(found.hits[0]?.artifactId).toBe(result.artifact.id);
    expect(found.hits[0]?.source.kind).toBe('tool');
    expect(found.hits[0]?.sourcePath).toEqual(['blocks', 0]);
    expect(found.estimatedTokens).toBeGreaterThan(0);

    const content = await t.tessera.get({ workspaceId, artifactId: result.artifact.id });
    expect(content.blocks).toEqual([{ kind: 'text', text: 'The invoice total is 420.00 CAD for account northwind.' }]);
    expect(content.truncated).toBe(false);
  });

  it('deduplicates identical content in one workspace and never across workspaces', async () => {
    const t = setup();
    const first = await capture(t, 'same content');
    const second = await capture(t, 'same content');
    expect(second.created).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.artifact.id).toBe(first.artifact.id);

    const otherWorkspace = await capture(t, 'same content', { workspaceId: 'ws_other' });
    expect(otherWorkspace.created).toBe(true);
    expect(otherWorkspace.artifact.id).not.toBe(first.artifact.id);
  });

  it('derives the same artifact id for the same workspace and content in separate stores', async () => {
    const a = setup();
    const b = setup();
    const one = await capture(a, 'deterministic identity');
    const two = await capture(b, 'deterministic identity');
    expect(two.artifact.id).toBe(one.artifact.id);
    expect(two.artifact.contentHash).toBe(one.artifact.contentHash);
  });

  it('preserves structured and binary blocks without indexing binary bytes', async () => {
    const t = setup();
    const result = await t.tessera.ingest({
      workspaceId,
      sessionId,
      principalId,
      source: { kind: 'tool', name: 'run_code' },
      content: [
        { kind: 'data', value: { rows: 3, label: 'structured-only-token' } },
        { kind: 'binary', mediaType: 'image/png', byteSize: 2048, attachmentId: 'att_1', name: 'plot.png' },
      ],
    });
    expect(result.artifact.hasStructuredData).toBe(true);
    expect(result.artifact.hasBinary).toBe(true);
    expect(result.artifact.blockKinds).toEqual(['data', 'binary']);

    const found = await t.tessera.search({ workspaceId, query: 'structured-only-token' });
    expect(found.hits).toHaveLength(1);
    const content = await t.tessera.get({ workspaceId, artifactId: result.artifact.id });
    expect(content.blocks[1]).toEqual({
      kind: 'binary',
      mediaType: 'image/png',
      byteSize: 2048,
      attachmentId: 'att_1',
      name: 'plot.png',
    });
  });

  it('chunks long text and retrieves a bounded block range', async () => {
    const t = setup();
    const longText = `${'alpha '.repeat(300)}needle-unique-marker ${'omega '.repeat(100)}`;
    expect(chunkText(longText).length).toBeGreaterThan(1);
    const result = await t.tessera.ingest({
      workspaceId,
      sessionId,
      principalId,
      source: { kind: 'tool', name: 'read' },
      content: [{ kind: 'text', text: longText }, { kind: 'text', text: 'second block' }],
    });
    const found = await t.tessera.search({ workspaceId, query: 'needle-unique-marker', maxSnippetChars: 120 });
    expect(found.hits).toHaveLength(1);
    const hit = found.hits[0]!;
    expect(hit.sourcePath).toEqual(['blocks', 0]);
    expect(hit.start).toBeTypeOf('number');
    expect(hit.end).toBeTypeOf('number');

    const all = await t.tessera.get({ workspaceId, artifactId: result.artifact.id });
    expect(all.blocks).toHaveLength(2);
    const sliced = await t.tessera.get({ workspaceId, artifactId: result.artifact.id }, { fromBlock: 1, toBlockExclusive: 2 });
    expect(sliced.truncated).toBe(true);
    expect(sliced.blocks).toHaveLength(1);
    expect(sliced.totalBlocks).toBe(2);
    expect(sliced.blocks[0]).toEqual({ kind: 'text', text: 'second block' });
    await expect(
      t.tessera.get({ workspaceId, artifactId: result.artifact.id }, { fromBlock: 0, toBlockExclusive: 3 }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('keeps checkpoints versioned, session-private and evidence-linked', async () => {
    const t = setup();
    const evidence = { artifactId: 'art_example', blockIndex: 0, start: 0, end: 5, note: 'quoted' };
    const first = await t.tessera.saveCheckpoint({
      workspaceId,
      sessionId,
      principalId,
      title: 'Goal',
      items: [{ id: 'i1', kind: 'goal', text: 'Ship Phase 0', evidence: [evidence] }],
    });
    expect(first.revision).toBe(1);
    expect(first.items[0]?.evidence?.[0]).toEqual(evidence);
    expect(first.createdBy).toBe(principalId);

    const second = await t.tessera.saveCheckpoint({
      workspaceId,
      sessionId,
      principalId,
      expectedRevision: 1,
      items: [{ id: 'i1', kind: 'goal', text: 'Ship Phase 0', evidence: [evidence] }],
    });
    expect(second.revision).toBe(2);
    expect(second.previousCheckpointId).toBe(first.id);

    await expect(
      t.tessera.saveCheckpoint({ workspaceId, sessionId, principalId, expectedRevision: 1, items: [] }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      t.tessera.saveCheckpoint({ workspaceId, sessionId, principalId, items: [] }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    const latest = await t.tessera.loadCheckpoint({ workspaceId, sessionId });
    expect(latest?.revision).toBe(2);
    const otherSession = await t.tessera.loadCheckpoint({ workspaceId, sessionId: 'session_other' });
    expect(otherSession).toBeNull();
  });

  it('records honest ledger statistics and actual usage separately', async () => {
    const t = setup();
    await capture(t, 'some large output '.repeat(100));
    await t.tessera.record({
      workspaceId,
      sessionId,
      principalId,
      action: 'replaced',
      outcome: 'ok',
      tool: 'pwsh',
      originalBytes: 1000,
      displayedBytes: 120,
      avoidedTokensEstimate: 220,
      retrievalTokensEstimate: 30,
    });
    await t.tessera.record({
      workspaceId,
      sessionId,
      principalId,
      action: 'usage',
      outcome: 'ok',
      detail: { inputTokens: 500, outputTokens: 100 },
    });
    await t.tessera.record({
      workspaceId,
      sessionId,
      principalId,
      action: 'captured',
      outcome: 'fallback',
      tool: 'pwsh',
    });
    const report = await t.tessera.stats({ workspaceId });
    expect(report.counts.captures).toBeGreaterThanOrEqual(1);
    expect(report.counts.replaced).toBe(1);
    expect(report.counts.fallbacks).toBe(1);
    expect(report.bytes.avoidedGross).toBe(880);
    expect(report.tokens.avoidedGrossEstimate).toBe(220);
    expect(report.tokens.retrievalCostEstimate).toBe(30);
    expect(report.tokens.netAvoidedEstimate).toBe(190);
    expect(report.usage.inputTokens).toBe(500);
    expect(report.usage.outputTokens).toBe(100);
    const sessionOnly = await t.tessera.stats({ workspaceId, sessionId: 'session_other' });
    expect(sessionOnly.counts.replaced).toBe(0);
  });

  it('purges artifacts by id, writes tombstones and honors dryRun', async () => {
    const t = setup();
    const keep = await capture(t, 'keep this alpha');
    const remove = await capture(t, 'remove this beta');
    const dry = await t.tessera.purge({ workspaceId, principalId, artifactIds: [remove.artifact.id], dryRun: true });
    expect(dry.artifactsRemoved).toBe(1);
    expect((await t.tessera.get({ workspaceId, artifactId: remove.artifact.id })).artifact.id).toBe(remove.artifact.id);

    const real = await t.tessera.purge({ workspaceId, principalId, artifactIds: [remove.artifact.id] });
    expect(real.artifactsRemoved).toBe(1);
    expect(real.bytesReleased).toBe(remove.artifact.byteSize);
    await expect(t.tessera.get({ workspaceId, artifactId: remove.artifact.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const searches = await t.tessera.search({ workspaceId, query: 'beta' });
    expect(searches.hits).toHaveLength(0);
    expect((await t.tessera.get({ workspaceId, artifactId: keep.artifact.id })).artifact.id).toBe(keep.artifact.id);
    const changes = await t.ports.changes.list(workspaceId);
    expect(changes.some((change) => change.kind === 'artifact.purged' && change.entityId === remove.artifact.id)).toBe(true);
    expect(changes.every((change, index) => change.sequence === index + 1)).toBe(true);
  });

  it('requires a runner for analysis and ingests analysis output when one is supplied', async () => {
    const noRunner = setup();
    const captured = await capture(noRunner, 'data');
    await expect(
      noRunner.tessera.analyze({
        workspaceId,
        sessionId,
        principalId,
        artifactRefs: [{ workspaceId, artifactId: captured.artifact.id }],
        language: 'javascript',
        code: 'return 1',
      }),
    ).rejects.toMatchObject({ code: 'RUNNER_UNAVAILABLE' });
    expect(noRunner.ports.ledger).toBeDefined();

    const withRunner = createInMemoryTessera({
      runner: {
        async run(request) {
          expect(request.artifacts).toHaveLength(1);
          return { output: [{ kind: 'text', text: 'analysis result: 42' }], value: 42 };
        },
      },
    });
    const input = await capture(withRunner, 'data for analysis');
    const result = await withRunner.tessera.analyze({
      workspaceId,
      sessionId,
      principalId,
      artifactRefs: [{ workspaceId, artifactId: input.artifact.id }],
      language: 'javascript',
      code: 'return 42',
    });
    expect(result.value).toBe(42);
    expect(result.artifactId).toBeTypeOf('string');
    expect((await withRunner.tessera.search({ workspaceId, query: '42' })).hits).toHaveLength(1);
  });

  it('reports doctor health and rejects invalid input with typed errors', async () => {
    const t = setup();
    const report = await t.tessera.doctor();
    expect(report.ok).toBe(true);
    expect(report.service).toBe('tessera');
    expect(report.apiVersion).toBe(TESSERA_API_VERSION);
    expect(report.checks.every((check) => check.ok)).toBe(true);

    await expect(
      t.tessera.ingest({
        workspaceId,
        principalId,
        source: { kind: 'tool', name: 'read' },
        content: [],
      }),
    ).rejects.toBeInstanceOf(TesseraError);
    await expect(
      t.tessera.search({ workspaceId, query: '   ' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
