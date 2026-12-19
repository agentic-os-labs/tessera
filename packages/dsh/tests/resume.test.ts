import { describe, expect, it } from 'vitest';
import type { Checkpoint } from '@agenticos/tessera-core';
import { buildResumeMessage, buildResumeNote, RESUME_NOTE_SOURCE_KIND } from '../src/resume-note.js';
import {
  callTool,
  failureResponse,
  fakeWorkingDirectory,
  FakeContext,
  applyTo,
  hangingHandler,
  installFetchStub,
  invokeCreated,
  makeAgent,
  makeExec,
  makeTempDir,
  okResponse,
  openReader,
  seedCheckpoint,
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
  applyTo(ctx, { dataDir: temp.dir, workspaceId: WS, ...overrides });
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

async function saveViaTool(r: Rig, agent: TestAgent, items: unknown[], title?: string): Promise<void> {
  await callTool(r.ctx, 'ctx_resume', { action: 'save', ...(title === undefined ? {} : { title }), items }, makeExec(agent));
}

function messageText(injected: unknown): string {
  const message = injected as { content?: Array<{ type?: string; text?: string }> };
  return message.content?.map((block) => block.text ?? '').join('') ?? '';
}

describe('resume note injection on agent/created (D9)', () => {
  it('injects a bounded checkpoint-derived note for startup and resume, frozen as a tessera-dsh notice', async () => {
    const r = await rig({ adminTools: true });
    try {
      const artifactId = 'art_resume_evidence';
      await saveViaTool(r, r.agent, [
        { kind: 'goal', text: 'Goal marker: finish the production adapter', evidence: [{ artifactId, blockIndex: 0, start: 0, end: 12, note: 'goal evidence' }] },
        { kind: 'decision', text: 'Decision marker: keep checkpoints session-private' },
        { kind: 'fact', text: 'Fact marker: store suite is green' },
        { kind: 'next-step', text: 'Next step marker: run the live walk' },
        { kind: 'open-question', text: 'Open question marker: retention policy' },
      ], 'Adapter resume');

      const startupAgent = makeAgent('session_1', { cwd: r.temp.dir });
      const returned = await invokeCreated(r.ctx, { agent: startupAgent, source: 'startup' });
      expect(returned).toBeUndefined();
      expect(startupAgent.injected).toHaveLength(1);
      const message = startupAgent.injected[0] as any;
      expect(message.role).toBe('user');
      expect(typeof message.id).toBe('string');
      expect(message.id.length).toBeGreaterThan(10);
      expect(Object.isFrozen(message)).toBe(true);
      expect(Object.isFrozen(message.content)).toBe(true);
      expect(Object.isFrozen(message.content[0])).toBe(true);
      expect(Object.isFrozen(message.source)).toBe(true);
      expect(message.content).toHaveLength(1);
      expect(message.content[0].type).toBe('text');
      expect(message.source).toEqual({
        kind: RESUME_NOTE_SOURCE_KIND,
        form: 'notice',
        summary: expect.any(String),
      });
      expect(message.source.kind).toBe('tessera-dsh');
      expect(message.source.summary.length).toBeLessThanOrEqual(120);

      const note = message.content[0].text as string;
      expect(note.length).toBeLessThanOrEqual(2000);
      expect(note.startsWith('Tessera resume note for this session.')).toBe(true);
      expect(note).toContain('checkpoint ckpt_');
      expect(note).toContain('rev 1');
      expect(note).toContain('title: Adapter resume');
      // Priority order: goal → next-step → decision → fact → open-question.
      const positions = [
        'Goal:', 'Next steps:', 'Decisions:', 'Verified facts:', 'Open questions:',
      ].map((label) => note.indexOf(label));
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
      expect(note).toContain('- Goal marker: finish the production adapter');
      expect(note).toContain('- Next step marker: run the live walk');
      expect(note).toContain('- Decision marker: keep checkpoints session-private');
      expect(note).toContain('- Fact marker: store suite is green');
      expect(note).toContain('- Open question marker: retention policy');
      expect(note).toContain('Recover the full checkpoint with ctx_resume load or search captured results with ctx_search.');
      // Evidence stays out of the note (it is available via ctx_resume load).
      expect(note).not.toContain(artifactId);
      expect(note).not.toContain('evidence');

      const entries = await waitForLedger(r.reader, WS, (entry) => entry.action === 'retrieved' && (entry.detail as any).kind === 'resume-note');
      expect(entries).toHaveLength(1);
      const entry = entries[0]!;
      const noteBytes = Buffer.byteLength(note, 'utf8');
      expect(entry).toMatchObject({
        action: 'retrieved',
        outcome: 'ok',
        workspaceId: WS,
        sessionId: 'session_1',
        principalId: 'dsh',
        displayedBytes: noteBytes,
        retrievalTokensEstimate: Math.ceil(noteBytes / 4),
        detail: {
          kind: 'resume-note',
          source: 'startup',
          injected: true,
          found: true,
          revision: 1,
          noteChars: note.length,
          truncated: false,
          omittedItems: 0,
          mode: 'local',
          workspaceSource: 'override',
        },
      });

      // A duplicate agent/created for the same agent id within this plugin process does not inject again.
      const duplicateAgent = makeAgent('session_1', { cwd: r.temp.dir });
      await invokeCreated(r.ctx, { agent: duplicateAgent, source: 'resume' });
      expect(duplicateAgent.injected).toEqual([]);
      const doctor = await callTool(r.ctx, 'ctx_doctor', {}, makeExec(r.agent));
      const counters = new Map<string, number>(doctor.value.counters.map((item: any) => [item.name, item.count]));
      expect(counters.get('resumeInjected')).toBe(1);
      expect(counters.get('resumeDuplicate')).toBe(1);

      // A different agent id (resumed session) gets its own note once.
      await seedCheckpoint(r.reader, {
        workspaceId: WS,
        sessionId: 'session_2',
        items: [{ id: 'g1', kind: 'goal', text: 'Session two goal marker' }],
      });
      const resumed = makeAgent('session_2', { cwd: r.temp.dir });
      await invokeCreated(r.ctx, { agent: resumed, source: 'resume' });
      expect(resumed.injected).toHaveLength(1);
      const resumedNote = messageText(resumed.injected[0]);
      expect(resumedNote).toContain('Session two goal marker');
      expect(resumedNote.startsWith('Tessera resume note for this session.\ncheckpoint ')).toBe(true);
      expect(resumedNote).toContain('rev 1');
      const resumeEntries = await waitForLedger(r.reader, WS, (entry) => entry.action === 'retrieved' && (entry.detail as any).kind === 'resume-note', { minCount: 2 });
      expect(resumeEntries).toHaveLength(2);
      expect(resumeEntries[1]?.detail).toMatchObject({ kind: 'resume-note', source: 'resume', injected: true, found: true, revision: 1 });
    } finally {
      await r.close();
    }
  });

  it('injects nothing (and writes no ledger entry) when no checkpoint exists; a session with a checkpoint is unaffected', async () => {
    const r = await rig({ adminTools: true });
    try {
      const agent = makeAgent('session_none', { cwd: r.temp.dir });
      const returned = await invokeCreated(r.ctx, { agent, source: 'startup' });
      expect(returned).toBeUndefined();
      expect(agent.injected).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect((await r.reader.ledger(WS)).filter((entry) => entry.action === 'retrieved')).toHaveLength(0);
      const doctor = await callTool(r.ctx, 'ctx_doctor', {}, makeExec(r.agent));
      const counters = new Map<string, number>(doctor.value.counters.map((item: any) => [item.name, item.count]));
      expect(counters.get('resumeNoCheckpoint')).toBe(1);
      expect(counters.get('resumeInjected') ?? 0).toBe(0);
    } finally {
      await r.close();
    }
  });

  it('accepts fake clear and compact sources (no installed emitter in rc.4; fake-context only)', async () => {
    const r = await rig();
    try {
      for (const sessionId of ['session_clear', 'session_compact']) {
        await seedCheckpoint(r.reader, {
          workspaceId: WS,
          sessionId,
          items: [{ id: 'g1', kind: 'goal', text: `${sessionId} goal marker` }],
        });
      }
      for (const [source, sessionId] of [['clear', 'session_clear'], ['compact', 'session_compact']] as const) {
        const agent = makeAgent(sessionId, { cwd: r.temp.dir });
        await invokeCreated(r.ctx, { agent, source });
        expect(agent.injected, source).toHaveLength(1);
        expect(messageText(agent.injected[0])).toContain(`${sessionId} goal marker`);
      }
      const entries = await waitForLedger(r.reader, WS, (entry) => entry.action === 'retrieved' && (entry.detail as any).kind === 'resume-note', { minCount: 2 });
      expect(entries.map((entry) => (entry.detail as any).source).sort()).toEqual(['clear', 'compact']);
    } finally {
      await r.close();
    }
  });

  it('is disabled by resumeNoteEnabled:false (no load, no inject, no ledger entry)', async () => {
    const r = await rig({ resumeNoteEnabled: false, adminTools: true });
    try {
      await seedCheckpoint(r.reader, {
        workspaceId: WS,
        sessionId: 'session_1',
        items: [{ id: 'g1', kind: 'goal', text: 'should not inject' }],
      });
      const agent = makeAgent('session_1', { cwd: r.temp.dir });
      await invokeCreated(r.ctx, { agent, source: 'startup' });
      expect(agent.injected).toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect((await r.reader.ledger(WS)).filter((entry) => entry.action === 'retrieved')).toHaveLength(0);
      const doctor = await callTool(r.ctx, 'ctx_doctor', {}, makeExec(r.agent));
      expect(doctor.value.counters.some((item: any) => item.name === 'resumeSkipped' && item.count === 1)).toBe(true);
    } finally {
      await r.close();
    }
  });

  it('honours the optional preamble override and bounds the note to resumeNoteMaxChars with omitted/truncated facts', async () => {
    const r = await rig({ resumeNoteMaxChars: 200, resumeNotePreamble: 'Custom resume header.', adminTools: true });
    try {
      const items = Array.from({ length: 5 }, (_, index) => ({
        kind: index === 0 ? 'goal' : 'fact',
        text: `item-${index} ${'x'.repeat(280)}`,
      }));
      await saveViaTool(r, r.agent, items);
      const agent = makeAgent('session_1', { cwd: r.temp.dir });
      await invokeCreated(r.ctx, { agent, source: 'resume' });
      expect(agent.injected).toHaveLength(1);
      const note = messageText(agent.injected[0]);
      expect(note.length).toBeLessThanOrEqual(200);
      expect(note.startsWith('Custom resume header.\ncheckpoint ')).toBe(true);
      expect(note).toContain('(truncated; call ctx_resume load for the full checkpoint)');
      const entries = await waitForLedger(r.reader, WS, (entry) => entry.action === 'retrieved' && (entry.detail as any).kind === 'resume-note');
      expect(entries[0]?.detail).toMatchObject({ kind: 'resume-note', truncated: true, injected: true, found: true });
      expect((entries[0]?.detail as any).omittedItems).toBeGreaterThan(0);
      expect((entries[0]?.detail as any).noteChars).toBe(note.length);
      expect((entries[0]?.detail as any).noteChars).toBeLessThanOrEqual(200);
      // Item text inside the note is bounded too.
      const itemLine = note.split('\n').find((line) => line.startsWith('- item-0'));
      expect(itemLine).toBeDefined();
      expect(itemLine!.length).toBeLessThanOrEqual(1 + 240 + 1);
    } finally {
      await r.close();
    }
  });

  it('respects ledgerRetrieval:false (injection works, no resume-note ledger entry)', async () => {
    const r = await rig({ ledgerRetrieval: false });
    try {
      await seedCheckpoint(r.reader, {
        workspaceId: WS,
        sessionId: 'session_1',
        items: [{ id: 'g1', kind: 'goal', text: 'ledger off marker' }],
      });
      const agent = makeAgent('session_1', { cwd: r.temp.dir });
      await invokeCreated(r.ctx, { agent, source: 'startup' });
      expect(agent.injected).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect((await r.reader.ledger(WS)).filter((entry) => entry.action === 'retrieved')).toHaveLength(0);
    } finally {
      await r.close();
    }
  });

  it('resolves the workspace through the optional workingDirectory service when no override is configured', async () => {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    const cwd = temp.dir;
    ctx.registerService('workingDirectory', fakeWorkingDirectory({ session_wd: cwd }));
    applyTo(ctx, { dataDir: temp.dir });
    const reader = await openReader(temp.dir);
    try {
      // Derive the workspace id exactly as the adapter does for the service-provided cwd.
      const resolved = (await import('../src/workspace.js')).resolveWorkspace(
        { id: 'session_wd', header: { id: 'session_wd' } },
        { config: { workspaceId: null }, workingDirectory: fakeWorkingDirectory({ session_wd: cwd }) },
      );
      expect(resolved?.source).toBe('service-default');
      await seedCheckpoint(reader, {
        workspaceId: resolved!.workspaceId,
        sessionId: 'session_wd',
        items: [{ id: 'g1', kind: 'goal', text: 'service-mapped goal' }],
      });
      const agent = makeAgent('session_wd');
      await invokeCreated(ctx, { agent, source: 'resume' });
      expect(agent.injected).toHaveLength(1);
      expect(messageText(agent.injected[0])).toContain('service-mapped goal');
      const entries = await waitForLedger(reader, resolved!.workspaceId, (entry) => entry.action === 'retrieved' && (entry.detail as any).kind === 'resume-note');
      expect(entries[0]?.detail).toMatchObject({ workspaceSource: 'service-default' });
    } finally {
      await ctx.dispose();
      await reader.close();
      temp.cleanup();
    }
  });

  it('skips safely when a session has no resolvable workspace', async () => {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    applyTo(ctx, { dataDir: temp.dir, adminTools: true });
    try {
      const agent = makeAgent('session_no_cwd');
      const returned = await invokeCreated(ctx, { agent, source: 'startup' });
      expect(returned).toBeUndefined();
      expect(agent.injected).toEqual([]);
      const doctor = await callTool(ctx, 'ctx_doctor', {}, makeExec(makeAgent('session_probe', { cwd: temp.dir })));
      expect(doctor.value.counters.some((item: any) => item.name === 'resumeSkipped' && item.count === 1)).toBe(true);
      expect(doctor.value.counters.some((item: any) => item.name === 'resumeFailures' && item.count > 0)).toBe(false);
    } finally {
      await ctx.dispose();
      temp.cleanup();
    }
  });

  it('contains missing injectors, throwing injectors and thenable rejections without failing creation', async () => {
    const r = await rig({ adminTools: true });
    try {
      await seedCheckpoint(r.reader, {
        workspaceId: WS,
        sessionId: 'session_no_injector',
        items: [{ id: 'g1', kind: 'goal', text: 'needs injector' }],
      });
      const noInjector = makeAgent('session_no_injector', { cwd: r.temp.dir, noInjector: true });
      await expect(invokeCreated(r.ctx, { agent: noInjector, source: 'startup' })).resolves.toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect((await r.reader.ledger(WS)).filter((entry) => entry.action === 'retrieved')).toHaveLength(0);

      // Synchronous inject throw: contained, not marked injected, fallback ledger entry.
      await seedCheckpoint(r.reader, {
        workspaceId: WS,
        sessionId: 'session_throw',
        items: [{ id: 'g1', kind: 'goal', text: 'throw marker' }],
      });
      const throwAgent = makeAgent('session_throw', {
        cwd: r.temp.dir,
        inject: () => {
          throw new Error('injector exploded');
        },
      });
      await expect(invokeCreated(r.ctx, { agent: throwAgent, source: 'startup' })).resolves.toBeUndefined();
      const fallbackEntries = await waitForLedger(r.reader, WS, (entry) => entry.action === 'retrieved' && entry.outcome === 'fallback' && (entry.detail as any).kind === 'resume-note');
      expect(fallbackEntries[0]).toMatchObject({
        action: 'retrieved',
        outcome: 'fallback',
        sessionId: 'session_throw',
        detail: { kind: 'resume-note', injected: false, found: true, failure: 'inject-failed', errorCode: 'INTERNAL' },
      });
      expect(fallbackEntries[0]?.displayedBytes).toBeUndefined();
      // A later successful injection for the same agent id is possible because the failure was not remembered.
      const retryAgent = makeAgent('session_throw', { cwd: r.temp.dir });
      await invokeCreated(r.ctx, { agent: retryAgent, source: 'resume' });
      expect(retryAgent.injected).toHaveLength(1);

      // Returned thenable rejection: contained; the inject call itself succeeded.
      await seedCheckpoint(r.reader, {
        workspaceId: WS,
        sessionId: 'session_thenable',
        items: [{ id: 'g1', kind: 'goal', text: 'thenable marker' }],
      });
      const thenableAgent = makeAgent('session_thenable', {
        cwd: r.temp.dir,
        inject: () => Promise.reject(new Error('async injector failure')),
      });
      await expect(invokeCreated(r.ctx, { agent: thenableAgent, source: 'startup' })).resolves.toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Missing agent id: skip, never throw.
      const emptyAgent = { session: { header: { id: '' } } } as unknown as TestAgent;
      await expect(invokeCreated(r.ctx, { agent: emptyAgent, source: 'startup' })).resolves.toBeUndefined();
      await expect(invokeCreated(r.ctx, {} as any)).resolves.toBeUndefined();

      const doctor = await callTool(r.ctx, 'ctx_doctor', {}, makeExec(r.agent));
      const counters = new Map<string, number>(doctor.value.counters.map((item: any) => [item.name, item.count]));
      expect(counters.get('resumeFailures')).toBeGreaterThanOrEqual(2); // no injector + inject throw
      expect(counters.get('resumeInjected')).toBeGreaterThanOrEqual(2); // retry + thenable (sync success counted)
    } finally {
      await r.close();
    }
  });

  it('times out a slow checkpoint load within resumeNoteTimeoutMs and never stalls agent creation', async () => {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    const agent = makeAgent('session_slow', { cwd: temp.dir });
    const records: StubCall[] = [];
    installFetchStub({
      loadCheckpoint: hangingHandler(),
      record: (body: any) => {
        records.push({ op: 'record', body, url: '', authorization: null });
        return okResponse({ id: 'ledger_remote', outcome: body.outcome ?? 'ok', at: '2026-12-18T00:00:00.000Z', ...body });
      },
      doctor: () => okResponse({ ok: true, service: 'tessera', apiVersion: 1, checks: [] }),
    });
    applyTo(ctx, {
      workspaceId: WS,
      remoteUrl: 'http://127.0.0.1:8797',
      remoteToken: 'tok',
      remoteTimeoutMs: 250,
      resumeNoteTimeoutMs: 50,
      adminTools: true,
    });
    try {
      const startedAt = Date.now();
      await expect(invokeCreated(ctx, { agent, source: 'resume' })).resolves.toBeUndefined();
      const elapsed = Date.now() - startedAt;
      expect(elapsed).toBeGreaterThanOrEqual(40);
      expect(elapsed).toBeLessThan(500);
      expect(agent.injected).toEqual([]);
      await waitFor(async () => {
        const found = records.filter((call) => call.body?.action === 'retrieved');
        return found.length > 0 ? found : undefined;
      });
      const fallback = records.find((call) => call.body?.action === 'retrieved')!.body;
      expect(fallback).toMatchObject({
        action: 'retrieved',
        outcome: 'fallback',
        workspaceId: WS,
        sessionId: 'session_slow',
        principalId: 'dsh',
        detail: { kind: 'resume-note', source: 'resume', injected: false, found: false, failure: 'timeout', mode: 'remote', workspaceSource: 'override' },
      });
      expect(fallback.displayedBytes).toBeUndefined();
      const doctor = await callTool(ctx, 'ctx_doctor', {}, makeExec(makeAgent('session_probe', { cwd: temp.dir })));
      const counters = new Map<string, number>(doctor.value.counters.map((item: any) => [item.name, item.count]));
      expect(counters.get('resumeTimeouts')).toBe(1);
      expect(counters.get('resumeFailures')).toBe(1);
    } finally {
      await ctx.dispose();
      temp.cleanup();
    }
  });

  it('fails open on a checkpoint load error (fallback ledger, no inject, creation succeeds)', async () => {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    const agent = makeAgent('session_err', { cwd: temp.dir });
    const records: StubCall[] = [];
    installFetchStub({
      loadCheckpoint: () => failureResponse('UNAVAILABLE', 'service unavailable', true, 503),
      record: (body: any) => {
        records.push({ op: 'record', body, url: '', authorization: null });
        return okResponse({ id: 'ledger_remote', outcome: body.outcome ?? 'ok', at: '2026-12-18T00:00:00.000Z', ...body });
      },
    });
    applyTo(ctx, { workspaceId: WS, remoteUrl: 'http://127.0.0.1:8797', remoteToken: 'tok' });
    try {
      await expect(invokeCreated(ctx, { agent, source: 'startup' })).resolves.toBeUndefined();
      expect(agent.injected).toEqual([]);
      await waitFor(async () => {
        const found = records.filter((call) => call.body?.action === 'retrieved');
        return found.length > 0 ? found : undefined;
      });
      expect(records.find((call) => call.body?.action === 'retrieved')!.body.detail).toMatchObject({
        kind: 'resume-note',
        injected: false,
        found: false,
        failure: 'load-failed',
        errorCode: 'UNAVAILABLE',
        retryable: true,
      });
    } finally {
      await ctx.dispose();
      temp.cleanup();
    }
  });
});

describe('resume note builder (bounds, priority, empty)', () => {
  function checkpoint(overrides: Partial<Checkpoint> = {}): Checkpoint {
    return {
      id: 'ckpt_test',
      workspaceId: WS,
      sessionId: 'session_1',
      revision: 3,
      previousCheckpointId: 'ckpt_prev',
      title: 'Build plan',
      items: [
        { id: 'o1', kind: 'open-question', text: 'Open question text' },
        { id: 'f1', kind: 'fact', text: 'First fact' },
        { id: 'n1', kind: 'next-step', text: 'Next step text' },
        { id: 'd1', kind: 'decision', text: 'Decision text' },
        { id: 'g1', kind: 'goal', text: 'Goal text' },
        { id: 'f2', kind: 'fact', text: 'Second fact' },
      ],
      createdBy: 'dsh',
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T01:00:00.000Z',
      ...overrides,
    };
  }

  it('orders sections goal → next-step → decision → fact → open-question and preserves order within a kind', () => {
    const note = buildResumeNote(checkpoint(), { maxChars: 2000 });
    expect(note.truncated).toBe(false);
    expect(note.omittedItems).toBe(0);
    expect(note.totalItems).toBe(6);
    expect(note.includedItems).toBe(6);
    const text = note.text;
    expect(text.startsWith('Tessera resume note for this session.\ncheckpoint ckpt_test rev 3, updated 2026-12-18T01:00:00.000Z, title: Build plan')).toBe(true);
    const order = ['Goal:', 'Next steps:', 'Decisions:', 'Verified facts:', 'Open questions:'].map((label) => text.indexOf(label));
    expect(order.every((position) => position >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text.indexOf('- Goal text')).toBeLessThan(text.indexOf('- Next step text'));
    expect(text.indexOf('- Next step text')).toBeLessThan(text.indexOf('- Decision text'));
    expect(text.indexOf('- Decision text')).toBeLessThan(text.indexOf('- First fact'));
    expect(text.indexOf('- First fact')).toBeLessThan(text.indexOf('- Second fact'));
    expect(text.indexOf('- Second fact')).toBeLessThan(text.indexOf('- Open question text'));
    expect(text.endsWith('Recover the full checkpoint with ctx_resume load or search captured results with ctx_search.')).toBe(true);
    expect(text.length).toBe(note.chars);
    expect(text.length).toBeLessThanOrEqual(2000);
  });

  it('bounds long item text (240 chars), cuts the boundary item and marks truncation/omission in the bounded path', () => {
    const long = checkpoint({
      items: [
        { id: 'g1', kind: 'goal', text: `goal ${'g'.repeat(380)}` },
        { id: 'f1', kind: 'fact', text: 'second item' },
      ],
    });
    const single = buildResumeNote(long, { maxChars: 2000 });
    // First item exceeds the 240-char item bound → truncated note with an ellipsis, nothing omitted.
    expect(single.truncated).toBe(true);
    expect(single.omittedItems).toBe(0);
    expect(single.includedItems).toBe(2);
    const goalLine = single.text.split('\n').find((line) => line.startsWith('- goal '));
    expect(goalLine).toBeDefined();
    expect(goalLine!.endsWith('…')).toBe(true);
    expect(goalLine!.length).toBeLessThanOrEqual(1 + 240 + 1); // "- " + <=240 bound + safety
    expect(goalLine!).toContain('g'.repeat(200));
    expect(single.text).toContain('(truncated; call ctx_resume load for the full checkpoint)');
    expect(single.text.length).toBeLessThanOrEqual(2000);

    // Tiny budget: header + first item cut; remaining items omitted; total still respects maxChars.
    const tight = buildResumeNote(long, { maxChars: 200 });
    expect(tight.text.length).toBeLessThanOrEqual(200);
    expect(tight.truncated).toBe(true);
    expect(tight.omittedItems).toBeGreaterThanOrEqual(1);
    expect(tight.includedItems + tight.omittedItems).toBe(2);
    expect(tight.text).toContain('(truncated; call ctx_resume load for the full checkpoint)');
    // Bounded path always fits the header when the budget is at the configured floor.
    expect(tight.text).toContain('rev 3');
  });

  it('renders an empty checkpoint without claiming truncation and keeps the full footer when it fits', () => {
    const empty = buildResumeNote(checkpoint({ items: [], title: undefined }), { maxChars: 2000 });
    expect(empty.truncated).toBe(false);
    expect(empty.omittedItems).toBe(0);
    expect(empty.totalItems).toBe(0);
    expect(empty.text).toContain('(checkpoint has no items)');
    expect(empty.text).toContain('Recover the full checkpoint with ctx_resume load');
    expect(empty.text).not.toContain('truncated;');
    // Even at the 200 floor, an empty checkpoint never loses its "no items" line.
    const tightEmpty = buildResumeNote(checkpoint({ items: [], title: undefined }), { maxChars: 200 });
    expect(tightEmpty.truncated).toBe(false);
    expect(tightEmpty.text.length).toBeLessThanOrEqual(200);
    expect(tightEmpty.text).toContain('(checkpoint has no items)');
  });

  it('builds a frozen user-role notice with a bounded summary and the tessera-dsh source kind', () => {
    const note = `Tessera resume note for this session.\n${'line '.repeat(100)}`;
    const message = buildResumeMessage(note);
    expect(message.role).toBe('user');
    expect(message.content[0]?.text).toBe(note);
    expect(message.source.kind).toBe('tessera-dsh');
    expect(message.source.form).toBe('notice');
    expect(message.source.summary.length).toBeLessThanOrEqual(120);
    expect(message.source.summary).not.toContain('\n');
    expect(Object.isFrozen(message)).toBe(true);
    expect(Object.isFrozen(message.content)).toBe(true);
    expect(Object.isFrozen(message.content[0])).toBe(true);
    expect(Object.isFrozen(message.source)).toBe(true);
    // Each message gets a fresh id.
    expect(buildResumeMessage(note).id).not.toBe(message.id);
  });
});
