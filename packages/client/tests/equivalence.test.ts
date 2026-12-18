import { describe, expect, it } from 'vitest';
import { createInMemoryTessera, type Tessera } from '@agenticos/tessera-core';
import { startService } from '@agenticos/tessera-service';
import { createRemoteTessera } from '../src/index.js';
import {
  TEST_PRINCIPAL,
  TEST_SESSION,
  TEST_TOKEN,
  TEST_WORKSPACE,
  alphaContent,
  createFakeRunner,
} from './helpers.js';

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const RANDOM_ID = /^(ckpt|ledger|change)_/;

/**
 * Removes only non-deterministic fields: ISO timestamps (clock) and random
 * checkpoint/ledger IDs. Deterministic IDs such as `art_*`, chunk IDs and
 * content hashes are kept so equivalence proves they match exactly.
 */
function normalize(value: unknown): unknown {
  if (typeof value === 'string') {
    if (ISO_TIMESTAMP.test(value)) return '<timestamp>';
    const match = RANDOM_ID.exec(value);
    if (match !== null) return `<${match[1]}-id>`;
    return value;
  }
  if (Array.isArray(value)) return value.map(normalize);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) out[key] = normalize(child);
  return out;
}

async function errorSummary(run: () => Promise<unknown>): Promise<{ name: unknown; code: unknown; retryable: unknown }> {
  try {
    await run();
  } catch (error) {
    const e = error as { name?: unknown; code?: unknown; retryable?: unknown };
    return { name: e.name, code: e.code, retryable: e.retryable };
  }
  return { name: 'NO_ERROR', code: 'NO_ERROR', retryable: false };
}

/** Runs the same operation sequence against any Tessera implementation and records every result. */
async function runScenario(tessera: Tessera): Promise<unknown[]> {
  const workspaceId = TEST_WORKSPACE;
  const sessionId = TEST_SESSION;
  const principalId = TEST_PRINCIPAL;
  const steps: unknown[] = [];

  steps.push({ step: 'doctor', result: await tessera.doctor() });

  // Ingest alpha: long text (multiple chunks), structured data and a binary reference.
  const alpha = await tessera.ingest({
    workspaceId,
    sessionId,
    principalId,
    source: { kind: 'tool', name: 'read', callId: 'call_alpha' },
    content: alphaContent(),
  });
  steps.push({ step: 'ingest:alpha', result: alpha });
  const alphaId = alpha.artifact.id;

  const alphaDuplicate = await tessera.ingest({
    workspaceId,
    sessionId,
    principalId,
    source: { kind: 'tool', name: 'read', callId: 'call_alpha_retry' },
    content: alphaContent(),
  });
  steps.push({ step: 'ingest:alpha-duplicate', result: alphaDuplicate });

  const beta = await tessera.ingest({
    workspaceId,
    sessionId,
    principalId,
    source: { kind: 'web', name: 'fetch', uri: 'https://example.test/beta' },
    content: [{ kind: 'text', text: 'Beta artifact unique marker: zebra-42 for purge testing.' }],
  });
  steps.push({ step: 'ingest:beta', result: beta });
  const betaId = beta.artifact.id;

  const gamma = await tessera.ingest({
    workspaceId,
    sessionId: 'session_other',
    principalId,
    source: { kind: 'import', name: 'seed' },
    content: [{ kind: 'text', text: 'Gamma artifact in another session: session-private-checkpoint marker.' }],
  });
  steps.push({ step: 'ingest:gamma', result: gamma });
  const gammaId = gamma.artifact.id;

  steps.push({
    step: 'search:northwind',
    result: await tessera.search({ workspaceId, query: 'northwind invoice', limit: 10 }),
  });
  steps.push({
    step: 'search:tail',
    result: await tessera.search({ workspaceId, query: 'tail-marker-omega', maxSnippetChars: 120 }),
  });
  steps.push({
    step: 'search:gamma',
    result: await tessera.search({ workspaceId, query: 'session-private-checkpoint' }),
  });
  steps.push({
    step: 'search:session-scope',
    result: await tessera.search({ workspaceId, query: 'marker', sessionId: 'session_other' }),
  });

  steps.push({ step: 'get:alpha', result: await tessera.get({ workspaceId, artifactId: alphaId }) });
  steps.push({
    step: 'get:alpha-range',
    result: await tessera.get({ workspaceId, artifactId: alphaId }, { fromBlock: 0, toBlockExclusive: 2 }),
  });
  steps.push({
    step: 'get:missing',
    error: await errorSummary(() => tessera.get({ workspaceId, artifactId: 'art_missing' })),
  });

  steps.push({
    step: 'record:retrieved',
    result: await tessera.record({
      workspaceId,
      sessionId,
      principalId,
      action: 'retrieved',
      outcome: 'ok',
      tool: 'ctx_search',
      artifactId: alphaId,
      originalBytes: 4000,
      displayedBytes: 500,
      avoidedTokensEstimate: 300,
      retrievalTokensEstimate: 40,
      occurredAt: '2026-01-02T03:04:05.000Z',
      detail: { source: 'equivalence' },
    }),
  });
  steps.push({
    step: 'record:replaced',
    result: await tessera.record({
      workspaceId,
      sessionId,
      principalId,
      action: 'replaced',
      outcome: 'ok',
      tool: 'pwsh',
      originalBytes: 2000,
      displayedBytes: 300,
      avoidedTokensEstimate: 120,
      retrievalTokensEstimate: 10,
    }),
  });
  steps.push({
    step: 'record:usage',
    result: await tessera.record({
      workspaceId,
      sessionId,
      principalId,
      action: 'usage',
      outcome: 'ok',
      detail: { inputTokens: 500, outputTokens: 120, cacheReadTokens: 40 },
    }),
  });
  steps.push({
    step: 'record:fallback',
    result: await tessera.record({
      workspaceId,
      sessionId,
      principalId,
      action: 'fallback',
      outcome: 'fallback',
      tool: 'pwsh',
    }),
  });

  steps.push({ step: 'stats:workspace', result: await tessera.stats({ workspaceId }) });
  steps.push({ step: 'stats:session', result: await tessera.stats({ workspaceId, sessionId }) });
  steps.push({ step: 'stats:other-session', result: await tessera.stats({ workspaceId, sessionId: 'session_other' }) });

  const checkpointItems = [
    {
      id: 'goal-1',
      kind: 'goal' as const,
      text: 'Prove remote equals core',
      evidence: [
        { artifactId: alphaId, chunkId: `${alphaId}:0`, blockIndex: 0, start: 0, end: 5, note: 'quoted' },
        { artifactId: alphaId, blockIndex: 1 },
      ],
    },
    {
      id: 'fact-1',
      kind: 'fact' as const,
      text: 'Invoice total is 420 CAD',
      evidence: [{ artifactId: alphaId, blockIndex: 1 }],
    },
  ];
  steps.push({
    step: 'checkpoint:rev1',
    result: await tessera.saveCheckpoint({
      workspaceId,
      sessionId,
      principalId,
      title: 'Equivalence goal',
      items: checkpointItems,
    }),
  });
  steps.push({
    step: 'checkpoint:rev2',
    result: await tessera.saveCheckpoint({
      workspaceId,
      sessionId,
      principalId,
      expectedRevision: 1,
      title: 'Equivalence goal (rev 2)',
      items: checkpointItems,
    }),
  });
  steps.push({
    step: 'checkpoint:conflict-stale',
    error: await errorSummary(() =>
      tessera.saveCheckpoint({ workspaceId, sessionId, principalId, expectedRevision: 1, items: [] }),
    ),
  });
  steps.push({
    step: 'checkpoint:conflict-missing',
    error: await errorSummary(() =>
      tessera.saveCheckpoint({ workspaceId, sessionId, principalId, items: [] }),
    ),
  });
  steps.push({
    step: 'checkpoint:load-latest',
    result: await tessera.loadCheckpoint({ workspaceId, sessionId }),
  });
  steps.push({
    step: 'checkpoint:load-other-session',
    result: await tessera.loadCheckpoint({ workspaceId, sessionId: 'session_other' }),
  });

  steps.push({
    step: 'analyze:alpha',
    result: await tessera.analyze({
      workspaceId,
      sessionId,
      principalId,
      artifactRefs: [{ workspaceId, artifactId: alphaId }],
      language: 'javascript',
      code: 'return 42',
      input: { question: 'answer' },
    }),
  });
  steps.push({
    step: 'search:analysis-output',
    result: await tessera.search({ workspaceId, query: 'answer 42', limit: 5 }),
  });

  steps.push({
    step: 'purge:beta-dry-run',
    result: await tessera.purge({ workspaceId, principalId, artifactIds: [betaId], dryRun: true }),
  });
  steps.push({
    step: 'purge:beta',
    result: await tessera.purge({ workspaceId, principalId, artifactIds: [betaId] }),
  });
  steps.push({
    step: 'get:beta-after-purge',
    error: await errorSummary(() => tessera.get({ workspaceId, artifactId: betaId })),
  });
  steps.push({
    step: 'search:zebra-after-purge',
    result: await tessera.search({ workspaceId, query: 'zebra-42' }),
  });
  steps.push({ step: 'stats:after-purge', result: await tessera.stats({ workspaceId }) });
  steps.push({
    step: 'purge:everything-dry-run',
    result: await tessera.purge({ workspaceId, principalId, everything: true, dryRun: true }),
  });
  steps.push({ step: 'get:gamma', result: await tessera.get({ workspaceId, artifactId: gammaId }) });

  return steps;
}

describe('remote client / in-process core contract equivalence', () => {
  it('returns equivalent normalised DTOs for the same operation sequence', async () => {
    const core = createInMemoryTessera({ runner: createFakeRunner() });
    const service = await startService({ port: 0, token: TEST_TOKEN, runner: createFakeRunner() });
    try {
      const remote = createRemoteTessera({ baseUrl: service.url, token: TEST_TOKEN });

      const coreSteps = await runScenario(core.tessera);
      const remoteSteps = await runScenario(remote);

      const normalisedCore = normalize(coreSteps) as Array<Record<string, any>>;
      const normalisedRemote = normalize(remoteSteps) as Array<Record<string, any>>;

      // The whole sequence must match step-for-step after removing only clock/random fields.
      expect(normalisedRemote).toEqual(normalisedCore);

      // Artifact IDs are deterministic and identical across transports; they are not normalised away.
      const findStep = (steps: Array<Record<string, any>>, step: string): Record<string, any> | undefined =>
        steps.find((entry) => entry['step'] === step);
      const coreAlphaId = findStep(normalisedCore, 'ingest:alpha')?.['result']?.['artifact']?.['id'];
      const remoteAlphaId = findStep(normalisedRemote, 'ingest:alpha')?.['result']?.['artifact']?.['id'];
      expect(coreAlphaId).toMatch(/^art_[0-9a-f]{32}$/);
      expect(remoteAlphaId).toBe(coreAlphaId);

      // Random IDs and timestamps were normalised; deterministic IDs remain.
      const serialised = JSON.stringify(normalisedRemote);
      expect(serialised).not.toMatch(/\b(?:ckpt|ledger|change)_/);
      expect(serialised).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
      expect(serialised).toMatch(/art_[0-9a-f]{32}/);

      // The sequence genuinely covered every operation and the expected failure paths.
      const stepNames = new Set(normalisedRemote.map((entry) => entry['step']));
      for (const expected of [
        'doctor',
        'ingest:alpha',
        'search:northwind',
        'get:alpha',
        'get:alpha-range',
        'record:retrieved',
        'stats:workspace',
        'checkpoint:rev1',
        'checkpoint:rev2',
        'checkpoint:load-latest',
        'analyze:alpha',
        'purge:beta-dry-run',
        'purge:beta',
        'get:gamma',
      ]) {
        expect(stepNames.has(expected), `missing scenario step ${expected}`).toBe(true);
      }
      expect(findStep(normalisedRemote, 'checkpoint:conflict-stale')?.['error']).toEqual({
        name: 'TesseraError',
        code: 'CONFLICT',
        retryable: false,
      });
      expect(findStep(normalisedRemote, 'get:missing')?.['error']).toEqual({
        name: 'TesseraError',
        code: 'NOT_FOUND',
        retryable: false,
      });
      expect(findStep(normalisedRemote, 'get:beta-after-purge')?.['error']).toEqual({
        name: 'TesseraError',
        code: 'NOT_FOUND',
        retryable: false,
      });
    } finally {
      await Promise.all([core.close(), service.close()]);
    }
  });
});
