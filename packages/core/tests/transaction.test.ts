import { describe, expect, it } from 'vitest';
import {
  TesseraError,
  createCore,
  createInMemoryPorts,
  type CorePorts,
  type Runner,
} from '../src/index.js';

const workspaceId = 'ws_tx';
const principalId = 'user_tx';
const sessionId = 'session_tx';

interface Instrumented {
  ports: CorePorts;
  calls: string[];
}

/**
 * In-memory ports with a recording transaction seam. The fake does not roll back
 * in-memory state; it proves the core routes mutating operations through the seam
 * and propagates both results and failures. Real rollback is proved against SQLite.
 */
function instrumentedPorts(overrides: Partial<CorePorts> = {}): Instrumented {
  const base = createInMemoryPorts();
  const calls: string[] = [];
  const ports: CorePorts = {
    ...base,
    ...overrides,
    transaction: async <T>(work: () => Promise<T>): Promise<T> => {
      calls.push('begin');
      try {
        const result = await work();
        calls.push('commit');
        return result;
      } catch (error) {
        calls.push('rollback');
        throw error;
      }
    },
  };
  return { ports, calls };
}

function ingestInput(text = 'transaction seam content') {
  return {
    workspaceId,
    sessionId,
    principalId,
    source: { kind: 'tool' as const, name: 'read', callId: 'call_tx' },
    content: [{ kind: 'text' as const, text }],
  };
}

describe('optional CorePorts.transaction seam', () => {
  it('leaves in-memory behaviour unchanged when no transaction port is provided', async () => {
    const base = createInMemoryPorts();
    expect(base.transaction).toBeUndefined();
    const tessera = createCore(base);
    const result = await tessera.ingest(ingestInput());
    expect(result.created).toBe(true);
    expect((await tessera.search({ workspaceId, query: 'transaction' })).hits).toHaveLength(1);
    const checkpoint = await tessera.saveCheckpoint({
      workspaceId,
      sessionId,
      principalId,
      items: [{ id: 'i1', kind: 'goal', text: 'no seam' }],
    });
    expect(checkpoint.revision).toBe(1);
    const purged = await tessera.purge({ workspaceId, principalId, artifactIds: [result.artifact.id] });
    expect(purged.artifactsRemoved).toBe(1);
  });

  it('wraps ingest (new and deduplicated) and saveCheckpoint in one transaction each', async () => {
    const { ports, calls } = instrumentedPorts();
    const tessera = createCore(ports);

    const first = await tessera.ingest(ingestInput('same content'));
    expect(first.created).toBe(true);
    expect(calls).toEqual(['begin', 'commit']);

    calls.length = 0;
    const second = await tessera.ingest(ingestInput('same content'));
    expect(second.deduplicated).toBe(true);
    expect(calls).toEqual(['begin', 'commit']);

    calls.length = 0;
    await tessera.saveCheckpoint({
      workspaceId,
      sessionId,
      principalId,
      items: [{ id: 'i1', kind: 'goal', text: 'wrapped' }],
    });
    expect(calls).toEqual(['begin', 'commit']);
  });

  it('rolls back the transaction when a mutating operation fails', async () => {
    const { ports, calls } = instrumentedPorts();
    const tessera = createCore(ports);

    // A stale checkpoint revision is detected inside the transaction.
    await tessera.saveCheckpoint({
      workspaceId,
      sessionId,
      principalId,
      items: [{ id: 'i1', kind: 'goal', text: 'first' }],
    });
    calls.length = 0;
    await expect(
      tessera.saveCheckpoint({
        workspaceId,
        sessionId,
        principalId,
        expectedRevision: 0,
        items: [{ id: 'i1', kind: 'goal', text: 'stale' }],
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(calls).toEqual(['begin', 'rollback']);
    expect((await tessera.loadCheckpoint({ workspaceId, sessionId }))?.revision).toBe(1);

    // A failing ledger write during ingest rolls the ingest transaction back.
    const failing = instrumentedPorts({
      ledger: {
        ...createInMemoryPorts().ledger,
        async append() {
          throw new TesseraError('UNAVAILABLE', 'ledger down');
        },
      },
    });
    const failingTessera = createCore(failing.ports);
    await expect(failingTessera.ingest(ingestInput('will fail'))).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: 'ledger down',
    });
    expect(failing.calls).toEqual(['begin', 'rollback']);
  });

  it('does not open a transaction for reads, doctor, record or invalid input', async () => {
    const { ports, calls } = instrumentedPorts();
    const tessera = createCore(ports);
    const ingested = await tessera.ingest(ingestInput('read only path'));
    calls.length = 0;

    await tessera.get({ workspaceId, artifactId: ingested.artifact.id });
    await tessera.search({ workspaceId, query: 'read' });
    await tessera.loadCheckpoint({ workspaceId, sessionId });
    await tessera.record({ workspaceId, action: 'retrieved', artifactId: ingested.artifact.id });
    await tessera.stats({ workspaceId });
    await tessera.doctor();
    await expect(tessera.analyze({
      workspaceId,
      principalId,
      artifactRefs: [{ workspaceId, artifactId: ingested.artifact.id }],
      language: 'javascript',
      code: 'return 1',
    })).rejects.toMatchObject({ code: 'RUNNER_UNAVAILABLE' });
    await expect(tessera.search({ workspaceId, query: '   ' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(tessera.ingest({
      workspaceId,
      principalId,
      source: { kind: 'tool', name: 'read' },
      content: [],
    })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(tessera.saveCheckpoint({
      workspaceId,
      sessionId,
      principalId,
      items: [{ id: 'i1', kind: 'not-a-kind' as never, text: 'bad' }],
    })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(tessera.purge({ workspaceId, principalId })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(calls).toEqual([]);
  });

  it('does not open a transaction for a purge dry run, but wraps a real purge', async () => {
    const { ports, calls } = instrumentedPorts();
    const tessera = createCore(ports);
    const ingested = await tessera.ingest(ingestInput('purge me'));
    calls.length = 0;

    const dry = await tessera.purge({ workspaceId, principalId, artifactIds: [ingested.artifact.id], dryRun: true });
    expect(dry.artifactsRemoved).toBe(1);
    expect(calls).toEqual([]);

    const real = await tessera.purge({ workspaceId, principalId, artifactIds: [ingested.artifact.id] });
    expect(real.artifactsRemoved).toBe(1);
    expect(calls).toEqual(['begin', 'commit']);
  });

  it('runs the analysis runner outside the transaction and commits its writes together', async () => {
    const events: string[] = [];
    const runner: Runner = {
      async run(request) {
        events.push(`runner:${request.artifacts.length}`);
        return { output: [{ kind: 'text', text: 'analysis result 42' }], value: { answer: 42 } };
      },
    };
    const base = createInMemoryPorts();
    const ports: CorePorts = {
      ...base,
      transaction: async <T>(work: () => Promise<T>): Promise<T> => {
        events.push('begin');
        try {
          const result = await work();
          events.push('commit');
          return result;
        } catch (error) {
          events.push('rollback');
          throw error;
        }
      },
    };
    const tessera = createCore(ports, { runner });

    // Seed an input artifact outside the recording window.
    events.length = 0;
    const seed = await tessera.ingest(ingestInput('data for analysis'));
    events.length = 0;

    const result = await tessera.analyze({
      workspaceId,
      sessionId,
      principalId,
      artifactRefs: [{ workspaceId, artifactId: seed.artifact.id }],
      language: 'javascript',
      code: 'return 42',
      input: { hint: true },
    });
    expect(result.value).toEqual({ answer: 42 });
    expect(result.artifactId).toBeTypeOf('string');
    // Runner runs first (no write lock held), then the output ingest + analyzed ledger commit once.
    expect(events).toEqual(['runner:1', 'begin', 'commit']);
    expect((await tessera.search({ workspaceId, query: 'analysis' })).hits.length).toBeGreaterThanOrEqual(1);
  });

  it('commits only the analyzed ledger entry when the runner returns no output', async () => {
    const events: string[] = [];
    const runner: Runner = {
      async run() {
        events.push('runner');
        return { output: [] };
      },
    };
    const base = createInMemoryPorts();
    const ports: CorePorts = {
      ...base,
      transaction: async <T>(work: () => Promise<T>): Promise<T> => {
        events.push('begin');
        const result = await work();
        events.push('commit');
        return result;
      },
    };
    const tessera = createCore(ports, { runner });
    const seed = await tessera.ingest(ingestInput('seed only'));
    events.length = 0;
    const result = await tessera.analyze({
      workspaceId,
      principalId,
      artifactRefs: [{ workspaceId, artifactId: seed.artifact.id }],
      language: 'javascript',
      code: 'return undefined',
    });
    expect(result.output).toEqual([]);
    expect(result.artifactId).toBeUndefined();
    expect(events).toEqual(['runner', 'begin', 'commit']);
  });
});
