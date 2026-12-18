import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apply, resolveProbeConfig, type ProbeConfig } from '../src/index.js';
import type {
  ContentBlockLike,
  PostToolDecisionLike,
  ProbeContext,
  ProbeToolDefinition,
  ToolExecutionLike,
  ToolExecutionResultLike,
} from '../src/types.js';

type Listener = (...args: any[]) => any;

interface RecordedListener {
  event: string;
  listener: Listener;
  options?: { prepend?: boolean };
}

/** Minimal fake of the DSH plugin context: only the surfaces the probe uses. */
class FakeContext {
  readonly registered: ProbeToolDefinition[] = [];
  readonly listeners: RecordedListener[] = [];
  readonly logger = { warn: (_message: string): void => {}, info: (_message: string): void => {} };
  readonly tools = {
    register: (tool: ProbeToolDefinition): (() => void) => {
      this.registered.push(tool);
      return (): void => {
        const index = this.registered.indexOf(tool);
        if (index >= 0) this.registered.splice(index, 1);
      };
    },
  };
  on = (event: string, listener: Listener, options?: { prepend?: boolean }): (() => void) => {
    const entry: RecordedListener = { event, listener, ...(options === undefined ? {} : { options }) };
    this.listeners.push(entry);
    return () => {
      const index = this.listeners.indexOf(entry);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  };
  listenersFor(event: string): RecordedListener[] {
    return this.listeners.filter((entry) => entry.event === event);
  }
  postDefault(): RecordedListener {
    const found = this.listenersFor('tools/post-execute').find((entry) => entry.options?.prepend !== true);
    if (found === undefined) throw new Error('missing default post-execute listener');
    return found;
  }
  postPrepended(): RecordedListener {
    const found = this.listenersFor('tools/post-execute').find((entry) => entry.options?.prepend === true);
    if (found === undefined) throw new Error('missing prepended post-execute listener');
    return found;
  }
  ptcListener(): RecordedListener {
    const found = this.listenersFor('tools/ptc-dispatch-log').find((entry) => entry.options?.prepend !== true);
    if (found === undefined) throw new Error('missing ptc-dispatch-log listener');
    return found;
  }
  createdListener(): RecordedListener {
    const found = this.listenersFor('agent/created')[0];
    if (found === undefined) throw new Error('missing agent/created listener');
    return found;
  }
  tool(name: string): ProbeToolDefinition {
    const tool = this.registered.find((candidate) => candidate.name === name);
    if (tool === undefined) throw new Error(`tool ${name} was not registered`);
    return tool;
  }
}

function applyProbe(ctx: FakeContext, config?: ProbeConfig): void {
  apply(ctx as unknown as ProbeContext, config);
}

function readObservations(dir: string): Array<Record<string, any>> {
  const file = join(dir, 'observations.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, any>);
}

function execLike(overrides: Partial<ToolExecutionLike> = {}): ToolExecutionLike {
  return {
    name: 'tessera_probe',
    callId: 'call_followup_1',
    arguments: { message: 'alpha beta' },
    agent: { id: 'agent_1', session: { header: { id: 'session_1' } } },
    ...overrides,
  };
}

function resultLike(content: ContentBlockLike[], overrides: Partial<ToolExecutionResultLike> = {}): ToolExecutionResultLike {
  return { isError: false, content, ...overrides };
}

function largeText(chars: number, prefix = 'BEGIN-'): string {
  return `${prefix}${'x'.repeat(Math.max(0, chars - prefix.length))}`;
}

function agentWithInject(id: string, inject: (message: any) => unknown = () => undefined): any {
  return { id, session: { header: { id } }, inject: vi.fn(inject) };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function remoteArtifact(id: string, text: string): Record<string, unknown> {
  return {
    id,
    workspaceId: 'ws_dsh_probe',
    contentHash: 'sha256:test',
    byteSize: Buffer.byteLength(text, 'utf8'),
    estimatedTokens: Math.ceil(Buffer.byteLength(text, 'utf8') / 4),
    blockKinds: ['text'],
    hasStructuredData: false,
    hasBinary: false,
    origin: {
      workspaceId: 'ws_dsh_probe',
      sessionId: 'agent_1',
      principalId: 'dsh_probe',
      source: { kind: 'tool', name: 'tessera_probe' },
      createdAt: '2026-12-18T00:00:00.000Z',
    },
    searchable: true,
    createdAt: '2026-12-18T00:00:00.000Z',
  };
}

function remoteIngestOk(id: string, text: string): Response {
  return jsonResponse({
    ok: true,
    result: {
      artifact: remoteArtifact(id, text),
      created: true,
      deduplicated: false,
      searchable: true,
    },
  });
}

function remoteGetOk(id: string, text: string): Response {
  return jsonResponse({
    ok: true,
    result: {
      artifact: remoteArtifact(id, text),
      blocks: [{ kind: 'text', text }],
      totalBlocks: 1,
      truncated: false,
    },
  });
}

function remoteSearchOk(id: string, text: string): Response {
  return jsonResponse({
    ok: true,
    result: {
      hits: [{
        chunkId: 'chunk_1',
        artifactId: id,
        ordinal: 0,
        score: 2,
        snippet: text,
        sourcePath: ['blocks', 0],
        source: { kind: 'tool', name: 'tessera_probe' },
        createdAt: '2026-12-18T00:00:00.000Z',
      }],
      truncated: false,
      estimatedTokens: 5,
    },
  });
}

function remoteFailure(status: number, code: string, message: string, retryable = false): Response {
  return jsonResponse({ ok: false, error: { code, message, retryable } }, status);
}

describe('P-02 agent.inject resume note', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tessera-dsh-followup-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('injects a bounded resume note on agent/created when enabled and records the outcome', () => {
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      injectResumeNote: true,
      resumeNoteText: 'Resume note: check Tessera artifact art_123.',
    });
    const listener = ctx.createdListener();
    const agent = agentWithInject('agent_inject_1');
    const returned = listener.listener({ agent, source: 'resume' });
    expect(returned).toBeUndefined();
    expect(agent.inject).toHaveBeenCalledTimes(1);
    const message = agent.inject.mock.calls[0]?.[0];
    expect(message).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: 'Resume note: check Tessera artifact art_123.' }],
      source: { kind: 'tessera-probe', form: 'notice' },
    });
    expect(typeof message?.id).toBe('string');
    expect(message.id.length).toBeGreaterThan(0);
    expect(typeof message?.source?.summary).toBe('string');
    expect(message.source.summary.length).toBeGreaterThan(0);
    const record = readObservations(dir).find((entry) => entry.kind === 'agent/created');
    expect(record).toMatchObject({
      agentId: 'agent_inject_1',
      source: 'resume',
      injectOnCreate: true,
      injectAttempted: true,
      injected: true,
      injectFailure: '',
      injectDuplicate: false,
      injectNoteChars: 'Resume note: check Tessera artifact art_123.'.length,
      injectNoteSource: 'tessera-probe',
    });
  });

  it('is duplicate-free per agent id within one plugin instance: repeated creation does not inject a second note', () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir, injectResumeNote: true });
    const listener = ctx.createdListener();
    const first = agentWithInject('agent_dup_1');
    const second = agentWithInject('agent_dup_1');
    listener.listener({ agent: first, source: 'resume' });
    listener.listener({ agent: second, source: 'resume' });
    expect(first.inject).toHaveBeenCalledTimes(1);
    expect(second.inject).not.toHaveBeenCalled();
    const records = readObservations(dir).filter((entry) => entry.kind === 'agent/created');
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ injected: true, injectDuplicate: false, injectFailure: '' });
    expect(records[1]).toMatchObject({ injected: false, injectDuplicate: true, injectFailure: 'already-injected' });
  });

  it('isolates injection failures and hostile payloads without failing agent creation', () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir, injectResumeNote: true });
    const listener = ctx.createdListener();

    const throwing = agentWithInject('agent_throw_1', () => {
      throw new Error('inject boom');
    });
    expect(() => listener.listener({ agent: throwing, source: 'startup' })).not.toThrow();

    const noInject = { id: 'agent_noinject_1', session: { header: { id: 's' } } };
    expect(() => listener.listener({ agent: noInject, source: 'startup' })).not.toThrow();

    const noId = { id: '', inject: vi.fn() };
    expect(() => listener.listener({ agent: noId, source: 'startup' })).not.toThrow();
    expect(noId.inject).not.toHaveBeenCalled();

    const hostilePayload = {
      get agent(): never {
        throw new Error('agent getter exploded');
      },
      get source(): never {
        throw new Error('source getter exploded');
      },
    };
    expect(() => listener.listener(hostilePayload)).not.toThrow();
    expect(listener.listener(undefined)).toBeUndefined();

    const records = readObservations(dir).filter((entry) => entry.kind === 'agent/created');
    const byAgent = (id: string): Record<string, any> | undefined => records.find((entry) => entry.agentId === id);
    expect(byAgent('agent_throw_1')).toMatchObject({ injected: false, injectAttempted: true });
    expect(String(byAgent('agent_throw_1')?.injectFailure)).toContain('inject boom');
    expect(byAgent('agent_noinject_1')).toMatchObject({ injected: false, injectFailure: 'agent-inject-unavailable' });
    expect(records.some((entry) => entry.injectFailure === 'missing-agent-id')).toBe(true);
    expect(records.some((entry) => entry.agentId === '' && entry.source === '')).toBe(true);
  });

  it('bounds the resume note and covers startup, resume, clear and compact sources', () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir, injectResumeNote: true, resumeNoteText: 'n'.repeat(9000) });
    const listener = ctx.createdListener();
    const sources = ['startup', 'resume', 'clear', 'compact'];
    const agents = sources.map((source, index) => {
      const agent = agentWithInject(`agent_src_${index}`);
      listener.listener({ agent, source });
      return agent;
    });
    for (const agent of agents) expect(agent.inject).toHaveBeenCalledTimes(1);
    const records = readObservations(dir).filter((entry) => entry.kind === 'agent/created');
    expect(records.map((entry) => entry.source)).toEqual(sources);
    for (const record of records) {
      expect(record).toMatchObject({ injected: true, injectFailure: '' });
      expect(record.injectNoteChars).toBeLessThanOrEqual(4000);
    }
    for (const agent of agents) {
      const text = agent.inject.mock.calls[0]?.[0]?.content?.[0]?.text ?? '';
      expect(text.length).toBeGreaterThan(0);
      expect(text.length).toBeLessThanOrEqual(4000);
    }
  });

  it('leaves injection off by default and records why', () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir });
    const listener = ctx.createdListener();
    const agent = agentWithInject('agent_default_off');
    listener.listener({ agent, source: 'startup' });
    expect(agent.inject).not.toHaveBeenCalled();
    const record = readObservations(dir).find((entry) => entry.kind === 'agent/created');
    expect(record).toMatchObject({
      injectOnCreate: false,
      injectAttempted: false,
      injected: false,
      injectFailure: 'disabled',
    });
  });
});

describe('P-03 post-execute content replacement', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tessera-dsh-followup-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('replaces an oversized successful text result with a bounded pointer after ingest', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      replaceLargeResults: true,
      replaceMinChars: 2000,
      replacePreviewChars: 120,
    });
    const listener = ctx.postDefault();
    const original = largeText(6000);
    const result = resultLike([{ type: 'text', text: original }], { value: { keep: true } });
    const fallback: PostToolDecisionLike = { kind: 'accept' };
    const returned = await listener.listener(execLike(), result, async () => fallback);
    expect(returned).not.toBe(fallback);
    expect(returned.kind).toBe('accept');
    expect(Object.hasOwn(returned, 'value')).toBe(false);
    expect(result.value).toEqual({ keep: true });
    expect(Array.isArray(returned.content)).toBe(true);
    expect(returned.content).toHaveLength(1);
    const pointerText = returned.content![0]?.text ?? '';
    expect(pointerText.startsWith('[Tessera artifact]')).toBe(true);
    expect(pointerText).toContain('6000');
    expect(pointerText).toContain('BEGIN-');
    expect(pointerText.length).toBeLessThan(1200);
    const match = /art_[0-9a-f]{32}/.exec(pointerText);
    expect(match).not.toBeNull();
    const artifactId = match![0];

    const records = readObservations(dir);
    const replaceRecord = records.find((entry) => entry.kind === 'tools/replace');
    expect(replaceRecord).toMatchObject({
      replaced: true,
      reason: 'ingested',
      tool: 'tessera_probe',
      callId: 'call_followup_1',
      originalChars: 6000,
      isPtc: false,
      artifactId,
      pointerChars: pointerText.length,
    });
    const decisionRecord = records
      .filter((entry) => entry.kind === 'tools/post-execute' && entry.phase === 'decision' && entry.stage === 'default')
      .at(-1);
    expect(decisionRecord).toMatchObject({
      decisionKind: 'accept',
      decisionReplacedContent: true,
      decisionContentFrom: 'decision.content',
      decisionReplacesValue: false,
    });
    expect(decisionRecord?.decisionTextLengths).toEqual([pointerText.length]);

    const report = ctx.tool('tessera_probe_report');
    const value = await report.execute({ limit: 50 }, execLike({ name: 'tessera_probe_report', callId: 'call_report' })) as Record<string, any>;
    expect(value.counts.map((entry: any) => entry.kind)).toEqual(expect.arrayContaining(['tools/replace']));
    expect(value.replacements.some((entry: any) => entry.artifactId === artifactId && entry.replaced === true)).toBe(true);
    const rendered = report.output.render({}, value)[0]?.text ?? '';
    expect(rendered).toContain('replacements:');
  });

  it('preserves small, error, non-text and policy-overridden results, returning the original decision', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      replaceLargeResults: true,
      replaceMinChars: 2000,
      replacePreviewChars: 120,
    });
    const listener = ctx.postDefault();

    const smallDecision: PostToolDecisionLike = { kind: 'accept' };
    const smallResult = resultLike([{ type: 'text', text: 'tiny result' }]);
    expect(await listener.listener(execLike({ callId: 'small' }), smallResult, async () => smallDecision)).toBe(smallDecision);

    const errorDecision: PostToolDecisionLike = { kind: 'accept' };
    const errorResult = resultLike([{ type: 'text', text: largeText(5000) }], { isError: true });
    expect(await listener.listener(execLike({ callId: 'error' }), errorResult, async () => errorDecision)).toBe(errorDecision);

    const imageDecision: PostToolDecisionLike = { kind: 'accept' };
    const imageResult = resultLike([
      { type: 'text', text: largeText(5000) },
      { type: 'image', attachment: { attachmentId: 'att_img' } },
    ]);
    expect(await listener.listener(execLike({ callId: 'image' }), imageResult, async () => imageDecision)).toBe(imageDecision);

    const valueDecision: PostToolDecisionLike = { kind: 'accept', value: { replaced: 'by-policy' } };
    const plainResult = resultLike([{ type: 'text', text: largeText(5000) }]);
    expect(await listener.listener(execLike({ callId: 'value' }), plainResult, async () => valueDecision)).toBe(valueDecision);

    const blockDecision: PostToolDecisionLike = { kind: 'block', feedback: [{ type: 'text', text: 'no' }] };
    expect(await listener.listener(execLike({ callId: 'block' }), plainResult, async () => blockDecision)).toBe(blockDecision);

    const reasons = readObservations(dir)
      .filter((entry) => entry.kind === 'tools/replace')
      .map((entry) => [entry.callId, entry.reason, entry.replaced]);
    expect(reasons).toEqual(expect.arrayContaining([
      ['small', 'below-threshold', false],
      ['error', 'error-result', false],
      ['image', 'non-text-content', false],
      ['value', 'decision-replaces-value', false],
      ['block', 'non-accept-decision', false],
    ]));
    expect(readObservations(dir).filter((entry) => entry.kind === 'tools/replace' && entry.replaced === true)).toHaveLength(0);
  });

  it('never replaces value and keeps a PTC nested call value untouched', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      replaceLargeResults: true,
      replaceMinChars: 1000,
      replacePreviewChars: 100,
    });
    const listener = ctx.postDefault();
    const value = { answer: 42, nested: true };
    const result = resultLike([{ type: 'text', text: largeText(4000) }], { value });
    const decision: PostToolDecisionLike = { kind: 'accept' };
    const returned = await listener.listener(
      execLike({ callId: 'outer:ptc:1', parent: { token: 'parent_token', host: undefined } }),
      result,
      async () => decision,
    );
    expect(returned).not.toBe(decision);
    expect(Object.hasOwn(returned, 'value')).toBe(false);
    expect(result.value).toBe(value);
    expect(returned.content?.[0]?.text?.startsWith('[Tessera artifact]')).toBe(true);
    const replaceRecord = readObservations(dir).find((entry) => entry.kind === 'tools/replace');
    expect(replaceRecord).toMatchObject({ isPtc: true, replaced: true, reason: 'ingested' });
  });

  it('fails open on ingest failure, keeping the original decision and host output intact', async () => {
    const fakeFetch = vi.fn(async (): Promise<Response> => remoteFailure(403, 'FORBIDDEN', 'invalid bearer token'));
    vi.stubGlobal('fetch', fakeFetch);
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      remoteUrl: 'http://127.0.0.1:8799',
      remoteToken: 'secret-followup-token',
      replaceLargeResults: true,
      replaceMinChars: 1000,
      replacePreviewChars: 120,
    });
    const listener = ctx.postDefault();
    const original = largeText(5000);
    const result = resultLike([{ type: 'text', text: original }]);
    const fallback: PostToolDecisionLike = { kind: 'accept' };
    const returned = await listener.listener(execLike({ callId: 'remote_fail_replace' }), result, async () => fallback);
    expect(returned).toBe(fallback);
    const records = readObservations(dir);
    const replaceRecord = records.find((entry) => entry.kind === 'tools/replace');
    expect(replaceRecord).toMatchObject({
      replaced: false,
      reason: 'ingest-failed',
      errorCode: 'FORBIDDEN',
    });
    expect(replaceRecord?.artifactId).toBeUndefined();
    const decisionRecord = records
      .filter((entry) => entry.kind === 'tools/post-execute' && entry.phase === 'decision' && entry.stage === 'default')
      .at(-1);
    expect(decisionRecord).toMatchObject({ decisionReplacedContent: false });
    expect(decisionRecord?.decisionTextLengths).toEqual([5000]);
    expect(readFileSync(join(dir, 'observations.jsonl'), 'utf8')).not.toContain('secret-followup-token');
  });

  it('is idempotent per call and leaves an already-replaced decision unchanged', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      replaceLargeResults: true,
      replaceMinChars: 1000,
      replacePreviewChars: 100,
    });
    const listener = ctx.postDefault();
    const result = resultLike([{ type: 'text', text: largeText(3000) }]);
    const exec = execLike({ callId: 'idem_1' });
    const first: PostToolDecisionLike = { kind: 'accept' };
    const replaced = await listener.listener(exec, result, async () => first);
    expect(replaced).not.toBe(first);
    expect(replaced.content?.[0]?.text?.startsWith('[Tessera artifact]')).toBe(true);

    const second: PostToolDecisionLike = { kind: 'accept' };
    const secondReturned = await listener.listener(exec, result, async () => second);
    expect(secondReturned).toBe(second);

    const pointerDecision: PostToolDecisionLike = { kind: 'accept', content: replaced.content };
    const thirdReturned = await listener.listener(
      execLike({ callId: 'idem_2' }),
      result,
      async () => pointerDecision,
    );
    expect(thirdReturned).toBe(pointerDecision);

    const records = readObservations(dir).filter((entry) => entry.kind === 'tools/replace');
    expect(records.filter((entry) => entry.replaced === true)).toHaveLength(1);
    expect(records.map((entry) => entry.reason)).toEqual(expect.arrayContaining(['ingested', 'duplicate-call', 'decision-already-replaced']));
  });

  it('cooperates with a spill policy mounted outside or between the probe listeners', async () => {
    const spillCap = 2000;
    const fakeSpill = async (_exec: unknown, result: ToolExecutionResultLike, next: () => Promise<PostToolDecisionLike>): Promise<PostToolDecisionLike> => {
      const decision = await next();
      if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision;
      const content = decision.content ?? result.content ?? [];
      const chars = content.reduce((total, block) => total + (block.type === 'text' && typeof block.text === 'string' ? block.text.length : 0), 0);
      if (chars <= spillCap) return decision;
      return { kind: 'accept', content: [{ type: 'text', text: `(Omitted ${chars} bytes. Full formatted result stored at: /tmp/spill.txt. Read the file to inspect.)` }] };
    };
    const runChain = async (chain: Listener[], exec: ToolExecutionLike, result: ToolExecutionResultLike): Promise<PostToolDecisionLike> => {
      const fallback = async (): Promise<PostToolDecisionLike> => ({ kind: 'accept' });
      const dispatch = (index: number): Promise<PostToolDecisionLike> => {
        const listener = chain[index];
        if (listener === undefined) return fallback();
        return listener(exec, result, () => dispatch(index + 1));
      };
      return dispatch(0);
    };

    const enabled = new FakeContext();
    applyProbe(enabled, { observationDir: join(dir, 'enabled'), replaceLargeResults: true, replaceMinChars: 1000, replacePreviewChars: 100 });
    const disabled = new FakeContext();
    applyProbe(disabled, { observationDir: join(dir, 'disabled') });
    const result = resultLike([{ type: 'text', text: largeText(6000) }]);

    // Order A: spill outside → prepended observer → default listener (the live composition).
    const orderA = await runChain([fakeSpill, enabled.postPrepended().listener, enabled.postDefault().listener], execLike({ callId: 'spill_a' }), result);
    expect(orderA.content?.[0]?.text?.startsWith('[Tessera artifact]')).toBe(true);
    expect(orderA.content?.[0]?.text).not.toContain('Omitted');

    const orderADisabled = await runChain([fakeSpill, disabled.postPrepended().listener, disabled.postDefault().listener], execLike({ callId: 'spill_a_off' }), result);
    expect(orderADisabled.content?.[0]?.text?.startsWith('(Omitted 6000 bytes.')).toBe(true);

    // Order B: prepended observer → spill → default listener.
    const orderB = await runChain([enabled.postPrepended().listener, fakeSpill, enabled.postDefault().listener], execLike({ callId: 'spill_b' }), result);
    expect(orderB.content?.[0]?.text?.startsWith('[Tessera artifact]')).toBe(true);
    expect(orderB.content?.[0]?.text).not.toContain('Omitted');

    const orderBDisabled = await runChain([disabled.postPrepended().listener, fakeSpill, disabled.postDefault().listener], execLike({ callId: 'spill_b_off' }), result);
    expect(orderBDisabled.content?.[0]?.text?.startsWith('(Omitted 6000 bytes.')).toBe(true);

    const enabledRecords = readObservations(join(dir, 'enabled'));
    const outerDecision = enabledRecords
      .filter((entry) => entry.kind === 'tools/post-execute' && entry.phase === 'decision' && entry.stage === 'prepended' && entry.callId === 'spill_a')
      .at(-1);
    expect(outerDecision).toMatchObject({ decisionReplacedContent: true, decisionContentFrom: 'decision.content' });
    expect(outerDecision?.decisionFirstTextPreview).toContain('[Tessera artifact]');
  });

  it('ingests and verifies the complete result through the remote service when configured', async () => {
    const original = largeText(4000);
    const artifactId = 'art_remote_result_0000000000000001';
    const calls: Array<{ url: string; auth: string | null; body: any }> = [];
    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const headers = new Headers(init?.headers as HeadersInit | undefined);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, auth: headers.get('authorization'), body });
      if (url.endsWith('/v1/ops/ingest')) return remoteIngestOk(artifactId, original);
      if (url.endsWith('/v1/ops/get')) return remoteGetOk(artifactId, original);
      return remoteFailure(404, 'NOT_FOUND', 'unexpected');
    });
    vi.stubGlobal('fetch', fakeFetch);
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      remoteUrl: 'http://127.0.0.1:8799',
      remoteToken: 'remote-result-token',
      replaceLargeResults: true,
      replaceMinChars: 1000,
      replacePreviewChars: 120,
    });
    const listener = ctx.postDefault();
    const result = resultLike([{ type: 'text', text: original }]);
    const decision: PostToolDecisionLike = { kind: 'accept' };
    const returned = await listener.listener(execLike({ callId: 'remote_result_1' }), result, async () => decision);
    expect(returned).not.toBe(decision);
    expect(returned.content?.[0]?.text).toContain(artifactId);
    expect(calls.map((call) => call.url)).toEqual([
      'http://127.0.0.1:8799/v1/ops/ingest',
      'http://127.0.0.1:8799/v1/ops/get',
    ]);
    expect(calls.every((call) => call.auth === 'Bearer remote-result-token')).toBe(true);
    expect(calls[0]?.body).toMatchObject({
      workspaceId: 'ws_dsh_probe',
      source: { kind: 'tool', name: 'tessera_probe', callId: 'remote_result_1' },
      content: [{ kind: 'text', text: original }],
    });
    expect(calls[1]?.body).toEqual({ ref: { workspaceId: 'ws_dsh_probe', artifactId } });
    const record = readObservations(dir).find((entry) => entry.kind === 'tools/replace');
    expect(record).toMatchObject({ replaced: true, artifactId, recovered: true, mode: 'remote' });
    expect(readFileSync(join(dir, 'observations.jsonl'), 'utf8')).not.toContain('remote-result-token');
  });

  it('limits replacement to configured tool names', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      replaceLargeResults: true,
      replaceMinChars: 1000,
      replaceToolNames: ['tessera_probe'],
    });
    const listener = ctx.postDefault();
    const result = resultLike([{ type: 'text', text: largeText(3000) }]);
    const otherDecision: PostToolDecisionLike = { kind: 'accept' };
    expect(await listener.listener(execLike({ name: 'other_tool', callId: 'other_1' }), result, async () => otherDecision)).toBe(otherDecision);
    const probeDecision: PostToolDecisionLike = { kind: 'accept' };
    const returned = await listener.listener(execLike({ name: 'tessera_probe', callId: 'probe_1' }), result, async () => probeDecision);
    expect(returned).not.toBe(probeDecision);
    const records = readObservations(dir).filter((entry) => entry.kind === 'tools/replace');
    expect(records.find((entry) => entry.callId === 'other_1')).toMatchObject({ replaced: false, reason: 'tool-not-allowed' });
    expect(records.find((entry) => entry.callId === 'probe_1')).toMatchObject({ replaced: true, reason: 'ingested' });
  });
});

describe('P-04 execution/sandbox decision', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tessera-dsh-followup-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('registers no execution tool and records the disabled-by-default decision', () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir });
    expect(ctx.registered.map((tool) => tool.name)).toEqual(['tessera_probe', 'tessera_probe_report']);
    expect(ctx.registered.some((tool) => /exec/i.test(tool.name))).toBe(false);
    const applied = readObservations(dir).find((entry) => entry.kind === 'plugin/apply');
    expect(applied).toMatchObject({
      execToolEnabled: false,
      executionTool: 'disabled',
      executionDecision: 'disabled-by-default',
    });
    expect(String(applied?.executionReason)).toContain('sandbox');
  });

  it('refuses an explicitly privileged execution option instead of running unconfined', () => {
    const ctx = new FakeContext();
    expect(() => applyProbe(ctx, { observationDir: dir, execToolEnabled: true })).toThrow(/sandbox|confined|disabled/i);
    expect(ctx.registered).toHaveLength(0);
    expect(ctx.listeners).toHaveLength(0);
    expect(resolveProbeConfig({ execToolEnabled: true }, {}).execToolEnabled).toBe(true);
  });
});

describe('P-05 DSH state directory helper', () => {
  it('defaults plugin state under the DSH home state directory and keeps explicit overrides', () => {
    const root = mkdtempSync(join(tmpdir(), 'tessera-dsh-state-'));
    try {
      const dshHome = join(root, 'dsh-home');
      const envDir = join(root, 'from-env');
      const explicitDir = join(root, 'explicit');

      const fromHome = resolveProbeConfig({}, { DSH_HOME: dshHome });
      expect(fromHome.observationDir).toBe(resolve(dshHome, 'state', 'tessera-dsh-probe'));
      expect(fromHome.observationDirSource).toBe('dsh-state');

      const fromEnv = resolveProbeConfig({}, { TESSERA_PROBE_DIR: envDir, DSH_HOME: dshHome });
      expect(fromEnv.observationDir).toBe(resolve(envDir));
      expect(fromEnv.observationDirSource).toBe('env');

      const fromConfig = resolveProbeConfig({ observationDir: explicitDir }, { TESSERA_PROBE_DIR: envDir, DSH_HOME: dshHome });
      expect(fromConfig.observationDir).toBe(resolve(explicitDir));
      expect(fromConfig.observationDirSource).toBe('config');

      const blankHome = resolveProbeConfig({}, { DSH_HOME: '   ' });
      expect(blankHome.observationDir).toBe(resolve(homedir(), '.dsh', 'state', 'tessera-dsh-probe'));

      const tildeHome = resolveProbeConfig({}, { DSH_HOME: '~/custom-dsh-home' });
      expect(tildeHome.observationDir).toBe(resolve(homedir(), 'custom-dsh-home', 'state', 'tessera-dsh-probe'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes observations under the DSH home state path when no explicit directory is given', () => {
    const root = mkdtempSync(join(tmpdir(), 'tessera-dsh-state-run-'));
    try {
      const dshHome = join(root, 'home');
      vi.stubEnv('DSH_HOME', dshHome);
      vi.stubEnv('TESSERA_PROBE_DIR', '');
      const ctx = new FakeContext();
      applyProbe(ctx, {});
      const expected = resolve(dshHome, 'state', 'tessera-dsh-probe');
      const applied = readObservations(expected).find((entry) => entry.kind === 'plugin/apply');
      expect(applied).toMatchObject({
        observationDir: expected,
        observationDirSource: 'dsh-state',
      });
      expect(existsSync(join(expected, 'observations.jsonl'))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('P-06 tool schema token cost', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tessera-dsh-followup-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('records probe tool schema cost estimates at apply and reports them', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir });
    const applied = readObservations(dir).find((entry) => entry.kind === 'plugin/apply');
    const costs = applied?.toolSchemaCosts as Array<Record<string, any>>;
    expect(Array.isArray(costs)).toBe(true);
    expect(costs.map((entry) => entry.name)).toEqual(['tessera_probe', 'tessera_probe_report']);
    for (const cost of costs) {
      expect(cost.chars).toBeGreaterThan(0);
      expect(cost.bytes).toBeGreaterThanOrEqual(cost.chars);
      expect(cost.estimatedTokens).toBe(Math.ceil(cost.bytes / 4));
    }
    const totalBytes = costs.reduce((total, cost) => total + cost.bytes, 0);
    expect(applied?.toolSchemaTotalBytes).toBe(totalBytes);
    expect(applied?.toolSchemaEstimatedTokens).toBe(Math.ceil(totalBytes / 4));
    expect(applied?.toolSchemaEstimateMethod).toBe('utf8-bytes-div-4');

    const report = ctx.tool('tessera_probe_report');
    const value = await report.execute({ limit: 10 }, execLike({ name: 'tessera_probe_report', callId: 'call_schema_report' })) as Record<string, any>;
    expect(value.toolSchemaTotalBytes).toBe(totalBytes);
    expect(value.toolSchemaEstimatedTokens).toBe(Math.ceil(totalBytes / 4));
    expect(value.toolSchemaCosts.map((entry: any) => entry.name)).toEqual(['tessera_probe', 'tessera_probe_report']);
    expect(report.output.render({}, value)[0]?.text ?? '').toContain('tool schema:');
  });
});

describe('P-07 remote-mode edge cases', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tessera-dsh-followup-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('runs a PTC nested probe call through the same remote core bridge', async () => {
    const original = 'ptc remote nested probe message';
    const artifactId = 'art_ptc_remote_000000000000000001';
    const calls: Array<{ url: string; auth: string | null; body: any }> = [];
    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const headers = new Headers(init?.headers as HeadersInit | undefined);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, auth: headers.get('authorization'), body });
      if (url.endsWith('/v1/ops/ingest')) return remoteIngestOk(artifactId, original);
      if (url.endsWith('/v1/ops/search')) return remoteSearchOk(artifactId, original);
      return remoteFailure(404, 'NOT_FOUND', 'unexpected');
    });
    vi.stubGlobal('fetch', fakeFetch);
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      remoteUrl: 'http://127.0.0.1:8799',
      remoteToken: 'ptc-remote-token',
    });
    const probe = ctx.tool('tessera_probe');
    const value = await probe.execute(
      { message: original },
      execLike({
        callId: 'outer_1:ptc:1',
        parent: { token: 'parent_token', host: undefined },
        agent: { id: 'agent_ptc_remote', session: { header: { id: 'agent_ptc_remote' } } },
      }),
    ) as Record<string, any>;
    expect(value).toMatchObject({ ok: true, coreMode: 'remote', artifactId, searchable: true, searchHits: 1 });
    expect(calls.map((call) => call.url)).toEqual([
      'http://127.0.0.1:8799/v1/ops/ingest',
      'http://127.0.0.1:8799/v1/ops/search',
    ]);
    expect(calls.every((call) => call.auth === 'Bearer ptc-remote-token')).toBe(true);
    const exitRecord = readObservations(dir)
      .filter((entry) => entry.kind === 'tool/execute' && entry.phase === 'exit')
      .at(-1);
    expect(exitRecord).toMatchObject({ ok: true, nested: true, coreMode: 'remote', artifactId });
  });

  it('maps a remote auth failure to a typed error, records it, and leaves host hooks intact', async () => {
    const fakeFetch = vi.fn(async (): Promise<Response> => remoteFailure(403, 'FORBIDDEN', 'invalid bearer token'));
    vi.stubGlobal('fetch', fakeFetch);
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      remoteUrl: 'http://127.0.0.1:8799',
      remoteToken: 'wrong-followup-token',
    });
    const probe = ctx.tool('tessera_probe');
    let caught: any;
    try {
      await probe.execute({ message: 'will fail auth' }, execLike({ callId: 'remote_auth_fail' }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect(caught.name).toBe('TesseraError');
    expect(caught.code).toBe('FORBIDDEN');
    expect(caught.retryable).toBe(false);
    expect(String(caught.message)).toContain('invalid bearer token');
    const exitRecord = readObservations(dir)
      .filter((entry) => entry.kind === 'tool/execute' && entry.phase === 'exit')
      .at(-1);
    expect(exitRecord).toMatchObject({
      ok: false,
      nested: false,
      errorCode: 'FORBIDDEN',
      errorName: 'TesseraError',
      retryable: false,
    });
    // Host hooks still behave after the remote failure.
    const decision: PostToolDecisionLike = { kind: 'accept' };
    const post = ctx.postDefault();
    expect(await post.listener(execLike({ callId: 'after_auth_fail' }), resultLike([{ type: 'text', text: 'normal output' }]), async () => decision)).toBe(decision);
    const report = ctx.tool('tessera_probe_report');
    const reportValue = await report.execute({ limit: 10 }, execLike({ name: 'tessera_probe_report' })) as Record<string, any>;
    expect(reportValue.coreMode).toBe('remote');
    const persisted = readFileSync(join(dir, 'observations.jsonl'), 'utf8');
    expect(persisted).not.toContain('wrong-followup-token');
  });

  it('maps a remote network failure to UNAVAILABLE and fails open on replacement', async () => {
    const networkError = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8799'), { code: 'ECONNREFUSED' });
    const fakeFetch = vi.fn(async (): Promise<Response> => {
      throw networkError;
    });
    vi.stubGlobal('fetch', fakeFetch);
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      remoteUrl: 'http://127.0.0.1:8799',
      remoteToken: 'unreachable-token',
      replaceLargeResults: true,
      replaceMinChars: 1000,
      replacePreviewChars: 120,
    });

    const post = ctx.postDefault();
    const original = largeText(4000);
    const result = resultLike([{ type: 'text', text: original }]);
    const fallback: PostToolDecisionLike = { kind: 'accept' };
    const returned = await post.listener(execLike({ callId: 'network_replace' }), result, async () => fallback);
    expect(returned).toBe(fallback);

    const probe = ctx.tool('tessera_probe');
    let caught: any;
    try {
      await probe.execute({ message: 'unreachable probe' }, execLike({ callId: 'network_probe' }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    expect(caught.name).toBe('TesseraError');
    expect(caught.code).toBe('UNAVAILABLE');
    expect(caught.retryable).toBe(true);

    const records = readObservations(dir);
    const replaceRecord = records.find((entry) => entry.kind === 'tools/replace');
    expect(replaceRecord).toMatchObject({
      replaced: false,
      reason: 'ingest-failed',
      errorCode: 'UNAVAILABLE',
      errorName: 'TesseraError',
    });
    const exitRecord = records
      .filter((entry) => entry.kind === 'tool/execute' && entry.phase === 'exit')
      .at(-1);
    expect(exitRecord).toMatchObject({ ok: false, errorCode: 'UNAVAILABLE', retryable: true });
    const decisionRecord = records
      .filter((entry) => entry.kind === 'tools/post-execute' && entry.phase === 'decision' && entry.stage === 'default')
      .at(-1);
    expect(decisionRecord).toMatchObject({ decisionReplacedContent: false });
    expect(decisionRecord?.decisionTextLengths).toEqual([4000]);
    const report = ctx.tool('tessera_probe_report');
    const reportValue = await report.execute({ limit: 10 }, execLike({ name: 'tessera_probe_report' })) as Record<string, any>;
    expect(reportValue.coreMode).toBe('remote');
    expect(reportValue.writeErrors).toBe(0);
  });
});
