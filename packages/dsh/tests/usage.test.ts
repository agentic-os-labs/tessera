import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractEventUsage, lastStreamUsage, sanitizeUsage } from '../src/usage.js';
import {
  callTool,
  failureResponse,
  FakeContext,
  applyTo,
  installFetchStub,
  invokeSessionEvent,
  makeAgent,
  makeExec,
  makeTempDir,
  okResponse,
  openReader,
  waitFor,
  waitForLedger,
  type StoreReader,
  type StubCall,
  type TempWorkspace,
  type TestAgent,
} from './harness.js';

const WS = 'ws_test';

interface Rig {
  temp: TempWorkspace;
  ctx: FakeContext;
  reader: StoreReader;
  agent: TestAgent;
  close(): Promise<void>;
}

async function rig(overrides: Record<string, unknown> = {}): Promise<Rig> {
  const temp = makeTempDir();
  const ctx = new FakeContext();
  applyTo(ctx, { dataDir: temp.dir, workspaceId: WS, adminTools: true, ...overrides });
  const reader = await openReader(temp.dir);
  const agent = makeAgent('session_1', { cwd: temp.dir });
  return {
    temp,
    ctx,
    reader,
    agent,
    async close() {
      await ctx.dispose();
      await reader.close();
      temp.cleanup();
    },
  };
}

function sessionOf(r: Rig, id = 'session_1'): { id: string; header: { id: string; cwd: string } } {
  return { id, header: { id, cwd: r.temp.dir } };
}

function assistantMessageEvent(seq: number, usage: unknown, overrides: Record<string, unknown> = {}): any {
  return {
    type: 'assistant/message',
    seq,
    time: 1_700_000_000_000 + seq,
    data: {
      turn: 1,
      step: seq,
      usage,
      stream: [],
      message: { source: { kind: 'model', provider: 'mock', model: 'mock-1' } },
      ...overrides,
    },
  };
}

describe('session event usage extraction (pure)', () => {
  it('sanitizes provider-reported TokenUsage and rejects malformed samples', () => {
    expect(sanitizeUsage({ inputTokens: 10, outputTokens: 5 })).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(sanitizeUsage({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      reasoningTokens: 3,
      provider: 'ignored-extra',
    })).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 2, cacheWriteTokens: 1, reasoningTokens: 3 });
    expect(sanitizeUsage(null)).toBeNull();
    expect(sanitizeUsage({})).toBeNull();
    expect(sanitizeUsage({ inputTokens: 10 })).toBeNull();
    expect(sanitizeUsage({ inputTokens: -1, outputTokens: 5 })).toBeNull();
    expect(sanitizeUsage({ inputTokens: '10', outputTokens: 5 })).toBeNull();
    expect(sanitizeUsage({ inputTokens: Number.NaN, outputTokens: 5 })).toBeNull();
    expect(sanitizeUsage({ inputTokens: 10, outputTokens: 5, cacheReadTokens: -3 })).toEqual({ inputTokens: 10, outputTokens: 5 });
  });

  it('reads the last raw usage stream chunk (DSH compact stream shape)', () => {
    const stream = [
      { type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['hi'] },
      { type: 'chunk', time: 2, chunk: { type: 'usage', usage: { inputTokens: 7, outputTokens: 1 } } },
      { type: 'chunk', time: 3, chunk: { type: 'usage', usage: { inputTokens: 8, outputTokens: 2 } } },
      { type: 'chunk', time: 4, chunk: { type: 'finish', reason: 'stop' } },
    ];
    expect(lastStreamUsage(stream)).toEqual({ inputTokens: 8, outputTokens: 2 });
    expect(lastStreamUsage([{ type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: 'bad', outputTokens: 1 } } }])).toBeNull();
    expect(lastStreamUsage('not-a-stream')).toBeNull();
    expect(lastStreamUsage(undefined)).toBeNull();
  });

  it('maps assistant/message, assistant/attempt and compaction/summary events', () => {
    const message = extractEventUsage(assistantMessageEvent(1, { inputTokens: 10, outputTokens: 2 }) as any);
    expect(message).toEqual({
      source: 'assistant-message',
      usage: { inputTokens: 10, outputTokens: 2 },
      turn: 1,
      step: 1,
      provider: 'mock',
      model: 'mock-1',
    });
    // data.usage wins over stream usage.
    const withStream = extractEventUsage(assistantMessageEvent(2, undefined, {
      stream: [{ type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: 99, outputTokens: 99 } } }],
      usage: { inputTokens: 4, outputTokens: 3 },
    }) as any);
    expect(withStream?.usage).toEqual({ inputTokens: 4, outputTokens: 3 });
    // Fallback to the stream when usage is absent.
    const streamOnly = extractEventUsage(assistantMessageEvent(3, undefined, {
      stream: [{ type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: 9, outputTokens: 1 } } }],
    }) as any);
    expect(streamOnly?.usage).toEqual({ inputTokens: 9, outputTokens: 1 });

    const attempt = extractEventUsage({
      type: 'assistant/attempt',
      seq: 4,
      data: { turn: 2, step: 3, stream: [{ type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: 11, outputTokens: 0 } } }] },
    });
    expect(attempt).toEqual({ source: 'assistant-attempt', usage: { inputTokens: 11, outputTokens: 0 }, turn: 2, step: 3 });

    const compaction = extractEventUsage({
      type: 'compaction/summary',
      seq: 5,
      data: {
        compactionId: 'cmp_1',
        provider: 'mock',
        model: 'mock-1',
        usage: { inputTokens: 30, outputTokens: 4, cacheReadTokens: 2 },
        shadowedTokenCount: 500,
        llmStreamCall: true,
      },
    });
    expect(compaction).toEqual({
      source: 'compaction-summary',
      usage: { inputTokens: 30, outputTokens: 4, cacheReadTokens: 2 },
      compactionId: 'cmp_1',
      provider: 'mock',
      model: 'mock-1',
      shadowedTokenCount: 500,
      llmStreamCall: true,
    });

    expect(extractEventUsage({ type: 'turn/end', seq: 6, data: { turn: 1 } })).toBeNull();
    expect(extractEventUsage({ type: 'assistant/message', seq: 7, data: { usage: null, stream: [] } })).toBeNull();
    expect(extractEventUsage(null as any)).toBeNull();
  });
});

describe('usage ledger entries from session/event', () => {
  it('writes one usage entry per committed assistant message, dedupes by seq, and stats aggregates the token fields', async () => {
    const r = await rig();
    try {
      const session = sessionOf(r);
      const event = assistantMessageEvent(1, {
        inputTokens: 120,
        outputTokens: 30,
        totalTokens: 150,
        cacheReadTokens: 10,
        cacheWriteTokens: 5,
        reasoningTokens: 7,
      });
      const returned = invokeSessionEvent(r.ctx, session, event);
      expect(returned).toBeUndefined();
      const entries = await waitForLedger(r.reader, WS, (entry) => entry.action === 'usage');
      expect(entries).toHaveLength(1);
      const entry = entries[0]!;
      expect(entry).toMatchObject({
        action: 'usage',
        outcome: 'ok',
        workspaceId: WS,
        sessionId: 'session_1',
        principalId: 'dsh',
        detail: {
          source: 'assistant-message',
          eventType: 'assistant/message',
          mode: 'local',
          inputTokens: 120,
          outputTokens: 30,
          cacheReadTokens: 10,
          cacheWriteTokens: 5,
          reasoningTokens: 7,
          totalTokens: 150,
          turn: 1,
          step: 1,
          provider: 'mock',
          model: 'mock-1',
          sessionSeq: 1,
        },
      });
      expect(entry.originalBytes).toBeUndefined();
      expect(entry.displayedBytes).toBeUndefined();
      expect(entry.avoidedTokensEstimate).toBeUndefined();
      expect(entry.retrievalTokensEstimate).toBeUndefined();

      // The exact same session+seq event again is ignored (no double counting).
      invokeSessionEvent(r.ctx, session, event);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect((await r.reader.ledger(WS)).filter((item) => item.action === 'usage')).toHaveLength(1);

      // Same seq in another session is a different event and is recorded.
      invokeSessionEvent(r.ctx, { id: 'session_2', header: { id: 'session_2', cwd: r.temp.dir } }, event);
      await waitForLedger(r.reader, WS, (entry) => entry.action === 'usage' && entry.sessionId === 'session_2');

      // Core stats sums the four UsageSummary fields only (reasoning/total are preserved, not summed).
      const stats = await callTool(r.ctx, 'ctx_stats', { scope: 'session' }, makeExec(r.agent));
      expect(stats.value.usage).toEqual({ inputTokens: 120, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 5 });
      expect(stats.value.usage.reasoningTokens).toBeUndefined();
      expect(stats.value.usage.totalTokens).toBeUndefined();
      expect(stats.value.counts).toMatchObject({ captures: 0, replaced: 0, searches: 0, retrievals: 0, errors: 0, fallbacks: 0 });
      // The stats call itself adds no ledger entry.
      expect((await r.reader.ledger(WS)).filter((entry) => entry.action === 'usage')).toHaveLength(2);

      const doctor = await callTool(r.ctx, 'ctx_doctor', {}, makeExec(r.agent));
      const counters = new Map<string, number>(doctor.value.counters.map((item: any) => [item.name, item.count]));
      expect(counters.get('usageRecorded')).toBe(2);
      expect(counters.get('usageDuplicate')).toBe(1);
      expect(counters.get('usage:assistant-message')).toBe(2);
    } finally {
      await r.close();
    }
  });

  it('records failed attempts and compaction summaries from their streams/samples without inventing other actions', async () => {
    const r = await rig();
    try {
      const session = sessionOf(r);
      invokeSessionEvent(r.ctx, session, {
        type: 'assistant/attempt',
        seq: 2,
        data: {
          turn: 1,
          step: 1,
          stream: [
            { type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: 10, outputTokens: 2 } } },
            { type: 'chunk', time: 2, chunk: { type: 'usage', usage: { inputTokens: 22, outputTokens: 3 } } },
          ],
        },
      });
      invokeSessionEvent(r.ctx, session, {
        type: 'assistant/message',
        seq: 3,
        data: {
          turn: 1,
          step: 2,
          stream: [{ type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: 44, outputTokens: 6, cacheReadTokens: 4 } } }],
          message: { source: { kind: 'model', provider: 'mock', model: 'mock-2' } },
        },
      });
      invokeSessionEvent(r.ctx, session, {
        type: 'compaction/summary',
        seq: 4,
        data: {
          compactionId: 'cmp_9',
          provider: 'mock',
          model: 'mock-1',
          usage: { inputTokens: 300, outputTokens: 40 },
          shadowedTokenCount: 900,
          llmStreamCall: true,
        },
      });
      invokeSessionEvent(r.ctx, session, { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: 'completed' } } });
      invokeSessionEvent(r.ctx, session, { type: 'compaction/end', seq: 6, data: { compactionId: 'cmp_9', turn: 1 } });
      invokeSessionEvent(r.ctx, session, { type: 'tool/call', seq: 7, data: { turn: 1, step: 2, callId: 'c1', name: 'read', arguments: '{}' } });
      invokeSessionEvent(r.ctx, session, { type: 'user/message', seq: 8, data: {} });

      const entries = await waitForLedger(r.reader, WS, (entry) => entry.action === 'usage', { minCount: 3 });
      const bySource = new Map(entries.map((entry) => [(entry.detail as any).source, entry]));
      expect([...bySource.keys()].sort()).toEqual(['assistant-attempt', 'assistant-message', 'compaction-summary']);
      expect((bySource.get('assistant-attempt')?.detail as any)).toMatchObject({
        eventType: 'assistant/attempt', inputTokens: 22, outputTokens: 3, turn: 1, step: 1, sessionSeq: 2,
      });
      expect((bySource.get('assistant-attempt')?.detail as any).provider).toBeUndefined();
      expect((bySource.get('assistant-message')?.detail as any)).toMatchObject({
        eventType: 'assistant/message', inputTokens: 44, outputTokens: 6, cacheReadTokens: 4, turn: 1, step: 2, provider: 'mock', model: 'mock-2', sessionSeq: 3,
      });
      expect((bySource.get('compaction-summary')?.detail as any)).toMatchObject({
        eventType: 'compaction/summary', inputTokens: 300, outputTokens: 40, compactionId: 'cmp_9', provider: 'mock', model: 'mock-1', shadowedTokenCount: 900, llmStreamCall: true, sessionSeq: 4,
      });
      // turn/end and compaction/end are diagnostics counters, never invented ledger actions.
      await new Promise((resolve) => setTimeout(resolve, 40));
      const all = await r.reader.ledger(WS);
      expect(new Set(all.map((entry) => entry.action))).toEqual(new Set(['usage']));
      const doctor = await callTool(r.ctx, 'ctx_doctor', {}, makeExec(r.agent));
      const counters = new Map<string, number>(doctor.value.counters.map((item: any) => [item.name, item.count]));
      expect(counters.get('turnEnded')).toBe(1);
      expect(counters.get('compactionEnded')).toBe(1);
      expect(counters.get('usageMissing')).toBeUndefined();
    } finally {
      await r.close();
    }
  });

  it('skips missing or zero-token samples without writing zero usage entries', async () => {
    const r = await rig();
    try {
      const session = sessionOf(r);
      invokeSessionEvent(r.ctx, session, { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, stream: [], message: { source: { kind: 'model', provider: 'p', model: 'm' } } } });
      invokeSessionEvent(r.ctx, session, { type: 'assistant/attempt', seq: 2, data: { turn: 1, step: 1, stream: [{ type: 'chunk', time: 1, chunk: { type: 'finish', reason: 'error' } }] } });
      invokeSessionEvent(r.ctx, session, { type: 'compaction/summary', seq: 3, data: { compactionId: 'c', provider: 'p', model: 'm' } });
      invokeSessionEvent(r.ctx, session, assistantMessageEvent(4, { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0 }));
      invokeSessionEvent(r.ctx, session, assistantMessageEvent(5, { inputTokens: 0, outputTokens: 0, totalTokens: 5 }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      const entries = (await r.reader.ledger(WS)).filter((entry) => entry.action === 'usage');
      // seq 5 reports totalTokens 5 → recorded; the all-zero and missing samples are skipped.
      expect(entries).toHaveLength(1);
      expect((entries[0]?.detail as any).sessionSeq).toBe(5);
      const doctor = await callTool(r.ctx, 'ctx_doctor', {}, makeExec(r.agent));
      const counters = new Map<string, number>(doctor.value.counters.map((item: any) => [item.name, item.count]));
      expect(counters.get('usageMissing')).toBe(3);
      expect(counters.get('usageZero')).toBe(1);
    } finally {
      await r.close();
    }
  });

  it('skips when the session or workspace is unknown and only writes what the ledger accepts', async () => {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    applyTo(ctx, { dataDir: temp.dir, adminTools: true });
    const reader = await openReader(temp.dir);
    try {
      // Unknown session id (non-empty) but no cwd/override → no workspace.
      invokeSessionEvent(ctx, { id: 'session_orphan' }, assistantMessageEvent(1, { inputTokens: 5, outputTokens: 1 }));
      // No session id at all.
      invokeSessionEvent(ctx, {}, assistantMessageEvent(2, { inputTokens: 5, outputTokens: 1 }));
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(await reader.ledger('anything')).toHaveLength(0);
      const doctor = await callTool(ctx, 'ctx_doctor', {}, makeExec(makeAgent('session_probe', { cwd: temp.dir })));
      const counters = new Map<string, number>(doctor.value.counters.map((item: any) => [item.name, item.count]));
      expect(counters.get('usageSkipped')).toBe(2);
      expect(counters.get('usageRecorded') ?? 0).toBe(0);
      // No usage skipped events for non-usage events (they are simply ignored).
      const skippedEvents = doctor.value.events.filter((event: any) => event.kind === 'usage' && event.summary.includes('skipped'));
      expect(skippedEvents.length).toBeGreaterThanOrEqual(1);
    } finally {
      await ctx.dispose();
      await reader.close();
      temp.cleanup();
    }
  });

  it('respects ledgerUsage:false and never throws from the emit listener', async () => {
    const r = await rig({ ledgerUsage: false });
    try {
      const session = sessionOf(r);
      invokeSessionEvent(r.ctx, session, assistantMessageEvent(1, { inputTokens: 50, outputTokens: 5 }));
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect((await r.reader.ledger(WS)).filter((entry) => entry.action === 'usage')).toHaveLength(0);
      const doctor = await callTool(r.ctx, 'ctx_doctor', {}, makeExec(r.agent));
      const counters = new Map<string, number>(doctor.value.counters.map((item: any) => [item.name, item.count]));
      expect(counters.get('usageSkipped')).toBe(1);
      expect(counters.get('usageRecorded') ?? 0).toBe(0);

      // Hostile event getter: contained and counted, listener still returns undefined.
      const hostile = { type: 'assistant/message', seq: 9 };
      Object.defineProperty(hostile, 'data', {
        get() {
          throw new Error('hostile data');
        },
      });
      expect(invokeSessionEvent(r.ctx, session, hostile as any)).toBeUndefined();
      expect(invokeSessionEvent(r.ctx, session, null as any)).toBeUndefined();
      const after = await callTool(r.ctx, 'ctx_doctor', {}, makeExec(r.agent));
      const afterCounters = new Map<string, number>(after.value.counters.map((item: any) => [item.name, item.count]));
      expect(afterCounters.get('usageErrors')).toBe(1);
    } finally {
      await r.close();
    }
  });

  it('never blocks the session event: the write is backgrounded and a ledger failure is counted, not thrown', async () => {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    const calls: StubCall[] = [];
    // Install the fetch stub BEFORE apply: the remote client captures `globalThis.fetch` at construction.
    installFetchStub({
      record: (body) => {
        calls.push({ op: 'record', body, url: '', authorization: 'Bearer secret-token-value' });
        return failureResponse('INTERNAL', 'ledger store failed', false, 500);
      },
      doctor: () => okResponse({ ok: true, service: 'tessera', apiVersion: 1, checks: [] }),
    });
    applyTo(ctx, {
      workspaceId: WS,
      adminTools: true,
      remoteUrl: 'http://127.0.0.1:8797',
      remoteToken: 'secret-token-value',
      remoteTimeoutMs: 300,
    });
    try {
      const session = { id: 'session_1', header: { id: 'session_1', cwd: temp.dir } };
      const startedAt = Date.now();
      const returned = invokeSessionEvent(ctx, session, assistantMessageEvent(1, { inputTokens: 9, outputTokens: 2 }));
      const elapsed = Date.now() - startedAt;
      expect(returned).toBeUndefined();
      expect(elapsed).toBeLessThan(50); // synchronous emission, fetch is scheduled in the background
      await waitFor(async () => {
        const found = calls.filter((call) => call.body?.action === 'usage');
        return found.length > 0 ? found : undefined;
      });
      expect(calls[0]?.body).toMatchObject({
        workspaceId: WS,
        sessionId: 'session_1',
        principalId: 'dsh',
        action: 'usage',
        outcome: 'ok',
        detail: { source: 'assistant-message', inputTokens: 9, outputTokens: 2 },
      });
      const doctor = await waitFor(async () => {
        const result = await callTool(ctx, 'ctx_doctor', {}, makeExec(makeAgent('session_1', { cwd: temp.dir })));
        const count = result.value.counters.find((item: any) => item.name === 'ledgerWriteErrors')?.count ?? 0;
        return count >= 1 ? result : undefined;
      });
      expect(doctor.value.counters.find((item: any) => item.name === 'ledgerWriteErrors')?.count).toBe(1);
      expect(JSON.stringify(doctor.value)).not.toContain('secret-token-value');
      expect(JSON.stringify(calls[0]?.body)).not.toContain('secret-token-value');
    } finally {
      await ctx.dispose();
      temp.cleanup();
    }
  });
});
