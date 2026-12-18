import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  apply,
  PROBE_VERSION,
  resolveProbeConfig,
  type ProbeConfig,
} from '../src/index.js';
import { inspectContent, hasSpillNotice, previewJson } from '../src/content.js';
import type {
  ContentBlockLike,
  PostToolDecisionLike,
  PreToolDecisionLike,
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
  readonly registeredDisposers: Array<() => void> = [];
  readonly listeners: RecordedListener[] = [];
  readonly warnings: string[] = [];
  readonly tools = {
    register: (tool: ProbeToolDefinition): (() => void) => {
      this.registered.push(tool);
      const dispose = (): void => {
        const index = this.registered.indexOf(tool);
        if (index >= 0) this.registered.splice(index, 1);
      };
      this.registeredDisposers.push(dispose);
      return dispose;
    },
  };
  readonly logger = {
    warn: (message: string): void => {
      this.warnings.push(message);
    },
    info: (message: string): void => {
      this.warnings.push(message);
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
  tool(name: string): ProbeToolDefinition {
    const tool = this.registered.find((candidate) => candidate.name === name);
    if (tool === undefined) throw new Error(`tool ${name} was not registered`);
    return tool;
  }
}

const SPILL_NOTICE = '(Omitted 50000 bytes. Full formatted result stored at: /tmp/spill.txt. Read the file to inspect.)';
const SPILL_NOTICE_ONLY = '(Omitted 10 bytes. Full formatted result stored at: /tmp/spill2.txt. Read the file to inspect.)';

function applyProbe(ctx: FakeContext, config?: ProbeConfig): void {
  apply(ctx as unknown as ProbeContext, config);
}

function obsFile(dir: string): string {
  return join(dir, 'observations.jsonl');
}

function readObservations(dir: string): Array<Record<string, any>> {
  const file = obsFile(dir);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, any>);
}

function execLike(overrides: Partial<ToolExecutionLike> = {}): ToolExecutionLike {
  return {
    name: 'tessera_probe',
    callId: 'call_1',
    arguments: { message: 'alpha beta' },
    agent: { id: 'agent_1', session: { header: { id: 'session_1' } } },
    ...overrides,
  };
}

function resultLike(content: ContentBlockLike[], isError = false): ToolExecutionResultLike {
  return { isError, content };
}

describe('tessera-dsh probe plugin', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tessera-dsh-probe-test-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('registers both tools and all observe-only hooks, and records plugin/apply', () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir });

    expect(ctx.registered.map((tool) => tool.name)).toEqual(['tessera_probe', 'tessera_probe_report']);
    expect(ctx.registeredDisposers).toHaveLength(2);
    expect(ctx.listenersFor('tools/pre-execute')).toHaveLength(1);
    expect(ctx.listenersFor('tools/post-execute')).toHaveLength(2);
    expect(ctx.listenersFor('tools/ptc-dispatch-log')).toHaveLength(2);
    expect(ctx.listenersFor('tools/result')).toHaveLength(1);
    expect(ctx.listenersFor('agent/created')).toHaveLength(1);
    expect(ctx.listenersFor('tools/post-execute').filter((entry) => entry.options?.prepend === true)).toHaveLength(1);
    expect(ctx.listenersFor('tools/ptc-dispatch-log').filter((entry) => entry.options?.prepend === true)).toHaveLength(1);

    const records = readObservations(dir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      seq: 1,
      kind: 'plugin/apply',
      plugin: '@agenticos/tessera-dsh',
      pluginVersion: PROBE_VERSION,
      observationDir: dir,
      observationFile: obsFile(dir),
      captureArguments: true,
      observeOuter: true,
      observeResult: true,
      injectOnCreate: false,
      coreMode: 'local',
      remoteUrl: '',
      remoteWarning: '',
      coreApiVersion: 1,
      coreModelVersion: 1,
    });
    expect(typeof records[0]?.at).toBe('string');
    expect(typeof records[0]?.pid).toBe('number');
  });

  it('derives the observation directory from TESSERA_PROBE_DIR when config omits it', () => {
    const envDir = join(dir, 'from-env');
    const config = resolveProbeConfig({}, { TESSERA_PROBE_DIR: envDir });
    expect(config.observationDir).toBe(envDir);
    expect(config.fileName).toBe('observations.jsonl');
    expect(config.captureArguments).toBe(true);
    expect(config.observeOuter).toBe(true);
    expect(config.observeResult).toBe(true);
    expect(config.maxPreviewChars).toBe(160);
    expect(config.maxRecords).toBe(5000);
    expect(config.remote).toBeNull();
    expect(config.remoteWarning).toBe('');

    const explicit = resolveProbeConfig(
      { observationDir: join(dir, 'explicit'), captureArguments: false, observeOuter: false, observeResult: false, fileName: '../escape.jsonl', maxPreviewChars: 10_000, maxRecords: 5 },
      { TESSERA_PROBE_DIR: envDir },
    );
    expect(explicit.observationDir).toBe(join(dir, 'explicit'));
    expect(explicit.captureArguments).toBe(false);
    expect(explicit.observeOuter).toBe(false);
    expect(explicit.observeResult).toBe(false);
    expect(explicit.fileName).toBe('observations.jsonl');
    expect(explicit.maxPreviewChars).toBe(2000);
    expect(explicit.maxRecords).toBe(100);
    expect(explicit.remote).toBeNull();
    expect(explicit.remoteWarning).toBe('');
  });

  it('resolves remote mode from env/config and falls back to local when only one half is set', () => {
    const fromEnv = resolveProbeConfig({}, {
      TESSERA_PROBE_URL: 'http://127.0.0.1:8797',
      TESSERA_PROBE_TOKEN: 'env-token',
    });
    expect(fromEnv.remote).toEqual({ url: 'http://127.0.0.1:8797', token: 'env-token' });
    expect(fromEnv.remoteWarning).toBe('');

    const explicit = resolveProbeConfig(
      { remoteUrl: 'http://127.0.0.1:9000', remoteToken: 'config-token' },
      { TESSERA_PROBE_URL: 'http://127.0.0.1:8797', TESSERA_PROBE_TOKEN: 'env-token' },
    );
    expect(explicit.remote).toEqual({ url: 'http://127.0.0.1:9000', token: 'config-token' });

    const mixed = resolveProbeConfig({ remoteUrl: 'http://127.0.0.1:9000' }, { TESSERA_PROBE_TOKEN: 'env-token' });
    expect(mixed.remote).toEqual({ url: 'http://127.0.0.1:9000', token: 'env-token' });

    const urlOnly = resolveProbeConfig({ remoteUrl: 'http://127.0.0.1:9000' }, {});
    expect(urlOnly.remote).toBeNull();
    expect(urlOnly.remoteWarning).toContain('token is missing');

    const tokenOnly = resolveProbeConfig({}, { TESSERA_PROBE_TOKEN: 'orphan-token' });
    expect(tokenOnly.remote).toBeNull();
    expect(tokenOnly.remoteWarning).toContain('URL is missing');
  });

  it('pre-execute records request details and returns next() decisions unchanged', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir });
    const [entry] = ctx.listenersFor('tools/pre-execute');
    if (entry === undefined) throw new Error('missing pre-execute listener');

    const allow: PreToolDecisionLike = { kind: 'allow' };
    const allowed = await entry.listener(execLike(), async () => allow);
    expect(allowed).toBe(allow);

    const deny: PreToolDecisionLike = {
      kind: 'deny',
      reason: 'not allowed in probe test',
      info: { name: 'Denied', code: 'DENIED_FOR_TEST' },
    };
    const denied = await entry.listener(execLike({ callId: 'call_2', arguments: { message: 'secretless' } }), async () => deny);
    expect(denied).toBe(deny);

    const records = readObservations(dir).filter((record) => record.kind === 'tools/pre-execute');
    expect(records).toHaveLength(4);
    expect(records[0]).toMatchObject({
      phase: 'enter',
      tool: 'tessera_probe',
      callId: 'call_1',
      agentId: 'agent_1',
      argumentKeys: ['message'],
    });
    expect(records[0]?.argumentsPreview).toContain('alpha beta');
    expect(records[1]).toMatchObject({ phase: 'decision', decisionKind: 'allow', decisionKeys: ['kind'] });
    expect(records[2]).toMatchObject({ phase: 'enter', callId: 'call_2' });
    expect(records[3]).toMatchObject({
      phase: 'decision',
      decisionKind: 'deny',
      decisionKeys: ['kind', 'reason', 'info'],
      decisionReason: 'not allowed in probe test',
      decisionInfoCode: 'DENIED_FOR_TEST',
    });
  });

  it('post-execute records content block types, lengths and spill notices, and returns next() unchanged', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir });
    const [defaultListener] = ctx.listenersFor('tools/post-execute').filter((entry) => entry.options?.prepend !== true);
    const [prependedListener] = ctx.listenersFor('tools/post-execute').filter((entry) => entry.options?.prepend === true);
    if (defaultListener === undefined || prependedListener === undefined) throw new Error('missing post-execute listeners');

    const inputContent: ContentBlockLike[] = [
      { type: 'text', text: 'preview of a large result' },
      { type: 'image', attachment: { attachmentId: 'att_1' } },
      { type: 'text', text: `tail\n\n${SPILL_NOTICE}` },
    ];
    const result = resultLike(inputContent);
    const decision: PostToolDecisionLike = { kind: 'accept' };
    const returned = await defaultListener.listener(execLike(), result, async () => decision);
    expect(returned).toBe(decision);

    let records = readObservations(dir).filter((record) => record.kind === 'tools/post-execute');
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      phase: 'enter',
      stage: 'default',
      tool: 'tessera_probe',
      callId: 'call_1',
      agentId: 'agent_1',
      isError: false,
      blockTypes: ['text', 'image', 'text'],
      otherBlockTypes: ['image'],
      textBlockCount: 2,
      textLengths: [25, `tail\n\n${SPILL_NOTICE}`.length],
      totalTextChars: 25 + `tail\n\n${SPILL_NOTICE}`.length,
      firstTextChars: 25,
      firstTextPreview: 'preview of a large result',
      lastTextTail: `tail\n\n${SPILL_NOTICE}`,
      firstTextHasSpillNotice: false,
      anyTextHasSpillNotice: true,
      lastTextEndsWithSpillNotice: true,
    });
    expect(records[1]).toMatchObject({
      phase: 'decision',
      stage: 'default',
      decisionKind: 'accept',
      decisionReplacedContent: false,
      decisionContentFrom: 'result.content',
      decisionFirstTextHasSpillNotice: false,
      decisionAnyTextHasSpillNotice: true,
      decisionLastTextEndsWithSpillNotice: true,
      decisionTextLengths: [25, `tail\n\n${SPILL_NOTICE}`.length],
      decisionLastTextTail: `tail\n\n${SPILL_NOTICE}`,
    });

    // The prepended (outer) observer sees the spill-bounded decision it receives from next().
    const spilled: ContentBlockLike[] = [{ type: 'text', text: SPILL_NOTICE_ONLY }];
    const boundedDecision: PostToolDecisionLike = { kind: 'accept', content: spilled };
    const outerReturned = await prependedListener.listener(execLike({ callId: 'call_3' }), result, async () => boundedDecision);
    expect(outerReturned).toBe(boundedDecision);
    records = readObservations(dir).filter((record) => record.kind === 'tools/post-execute');
    expect(records).toHaveLength(4);
    expect(records[2]).toMatchObject({ phase: 'enter', stage: 'prepended', callId: 'call_3' });
    expect(records[3]).toMatchObject({
      phase: 'decision',
      stage: 'prepended',
      callId: 'call_3',
      decisionKind: 'accept',
      decisionReplacedContent: true,
      decisionContentFrom: 'decision.content',
      decisionBlockTypes: ['text'],
      decisionTextLengths: [SPILL_NOTICE_ONLY.length],
      decisionFirstTextHasSpillNotice: true,
      decisionAnyTextHasSpillNotice: true,
      decisionLastTextEndsWithSpillNotice: true,
    });

    // Error results keep their isError flag and their Error: text.
    const failure = resultLike([{ type: 'text', text: 'Error: boom' }], true);
    const block: PostToolDecisionLike = { kind: 'block', feedback: [{ type: 'text', text: 'rejected by policy' }] };
    const blocked = await defaultListener.listener(execLike({ callId: 'call_4' }), failure, async () => block);
    expect(blocked).toBe(block);
    const failureRecord = readObservations(dir)
      .filter((record) => record.kind === 'tools/post-execute' && record.callId === 'call_4' && record.phase === 'decision')
      .at(-1);
    expect(failureRecord).toMatchObject({
      isError: true,
      decisionKind: 'block',
      decisionReplacedContent: true,
      decisionContentFrom: 'decision.feedback',
      decisionFirstTextHasSpillNotice: false,
    });
  });

  it('ptc-dispatch-log records the log copy shape and returns next() content unchanged', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir });
    const [defaultListener] = ctx.listenersFor('tools/ptc-dispatch-log').filter((entry) => entry.options?.prepend !== true);
    const [prependedListener] = ctx.listenersFor('tools/ptc-dispatch-log').filter((entry) => entry.options?.prepend === true);
    if (defaultListener === undefined || prependedListener === undefined) throw new Error('missing ptc listeners');

    const raw: ContentBlockLike[] = [{ type: 'text', text: 'sub result from the program' }];
    const dispatch = {
      exec: { name: 'run_code', callId: 'outer_1', agent: { id: 'agent_1' } },
      agent: { id: 'agent_1' },
      subCallId: 'outer_1:ptc:1',
      name: 'tessera_probe',
      isError: false,
      content: raw,
    };
    const returned = await defaultListener.listener(dispatch, async () => raw);
    expect(returned).toBe(raw);

    let records = readObservations(dir).filter((record) => record.kind === 'tools/ptc-dispatch-log');
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      phase: 'enter',
      stage: 'default',
      tool: 'tessera_probe',
      subCallId: 'outer_1:ptc:1',
      parentTool: 'run_code',
      parentCallId: 'outer_1',
      agentId: 'agent_1',
      isError: false,
      blockTypes: ['text'],
      textLengths: [raw[0]!.text!.length],
      firstTextHasSpillNotice: false,
      anyTextHasSpillNotice: false,
    });
    expect(records[1]).toMatchObject({
      phase: 'decision',
      stage: 'default',
      decisionChanged: false,
      decisionBlockTypes: ['text'],
      decisionTextLengths: [raw[0]!.text!.length],
      decisionFirstTextHasSpillNotice: false,
    });

    const bounded: ContentBlockLike[] = [{ type: 'text', text: SPILL_NOTICE_ONLY }];
    const outerReturned = await prependedListener.listener(dispatch, async () => bounded);
    expect(outerReturned).toBe(bounded);
    records = readObservations(dir).filter((record) => record.kind === 'tools/ptc-dispatch-log');
    expect(records[3]).toMatchObject({
      phase: 'decision',
      stage: 'prepended',
      decisionChanged: true,
      decisionFirstTextHasSpillNotice: true,
      decisionAnyTextHasSpillNotice: true,
    });
  });

  it('tools/result records the authoritative final outcome', () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir });
    const [listener] = ctx.listenersFor('tools/result');
    if (listener === undefined) throw new Error('missing tools/result listener');
    const returned = listener.listener(
      execLike({ callId: 'call_9' }),
      resultLike([{ type: 'text', text: SPILL_NOTICE_ONLY }]),
    );
    expect(returned).toBeUndefined();
    const record = readObservations(dir).find((entry) => entry.kind === 'tools/result');
    expect(record).toMatchObject({
      phase: 'final',
      tool: 'tessera_probe',
      callId: 'call_9',
      agentId: 'agent_1',
      isError: false,
      firstTextHasSpillNotice: true,
      anyTextHasSpillNotice: true,
      textLengths: [SPILL_NOTICE_ONLY.length],
    });
  });

  it('agent/created records source and ids, never injects, and never throws', () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir });
    const [listener] = ctx.listenersFor('agent/created');
    if (listener === undefined) throw new Error('missing agent/created listener');

    const returned = listener.listener({
      agent: { id: 'agent_created_1', session: { header: { id: 'session_created_1' } } },
      source: 'startup',
    });
    expect(returned).toBeUndefined();
    const record = readObservations(dir).find((entry) => entry.kind === 'agent/created');
    expect(record).toMatchObject({
      agentId: 'agent_created_1',
      source: 'startup',
      sessionId: 'session_created_1',
      injectOnCreate: false,
    });

    const hostilePayload = {
      get agent(): never {
        throw new Error('agent getter exploded');
      },
      source: 'resume',
    };
    expect(() => listener.listener(hostilePayload)).not.toThrow();
    expect(listener.listener(undefined)).toBeUndefined();
    const afterHostile = readObservations(dir).filter((entry) => entry.kind === 'agent/created');
    expect(afterHostile.length).toBeGreaterThanOrEqual(2);
    expect(afterHostile.some((entry) => entry.source === 'resume')).toBe(true);
  });

  it('records next() failures and rethrows them instead of hiding policy errors', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir });
    const pre = ctx.listenersFor('tools/pre-execute')[0]!;
    const post = ctx.listenersFor('tools/post-execute')[0]!;
    const ptc = ctx.listenersFor('tools/ptc-dispatch-log')[0]!;

    await expect(pre.listener(execLike(), async () => {
      throw new Error('pre boom');
    })).rejects.toThrow('pre boom');
    await expect(post.listener(execLike(), resultLike([]), async () => {
      throw new Error('post boom');
    })).rejects.toThrow('post boom');
    await expect(ptc.listener({ name: 'tessera_probe', isError: false, content: [] }, async () => {
      throw new Error('ptc boom');
    })).rejects.toThrow('ptc boom');

    const errors = readObservations(dir).filter((record) => record.phase === 'error');
    expect(errors.map((record) => [record.kind, record.error])).toEqual([
      ['tools/pre-execute', 'pre boom'],
      ['tools/post-execute', 'post boom'],
      ['tools/ptc-dispatch-log', 'ptc boom'],
    ]);
  });

  it('works when the observation directory cannot be written: hooks still pass through and report still reads memory', async () => {
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'i am a file, not a directory', 'utf8');
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: join(blocker, 'nested') });

    const pre = ctx.listenersFor('tools/pre-execute')[0]!;
    const post = ctx.listenersFor('tools/post-execute')[0]!;
    const ptc = ctx.listenersFor('tools/ptc-dispatch-log')[0]!;
    const created = ctx.listenersFor('agent/created')[0]!;
    const allow: PreToolDecisionLike = { kind: 'allow' };
    expect(await pre.listener(execLike(), async () => allow)).toBe(allow);
    const accept: PostToolDecisionLike = { kind: 'accept' };
    expect(await post.listener(execLike(), resultLike([{ type: 'text', text: 'ok' }]), async () => accept)).toBe(accept);
    const raw: ContentBlockLike[] = [{ type: 'text', text: 'ok' }];
    expect(await ptc.listener({ name: 'tessera_probe', isError: false, content: raw }, async () => raw)).toBe(raw);
    expect(created.listener({ agent: { id: 'agent_x' }, source: 'startup' })).toBeUndefined();

    const report = ctx.tool('tessera_probe_report');
    const value = await report.execute({ limit: 10 }, execLike({ name: 'tessera_probe_report', callId: 'call_report' })) as Record<string, any>;
    expect(value.total).toBeGreaterThanOrEqual(7);
    expect(value.writeErrors).toBeGreaterThan(0);
    expect(value.lastWriteError).toBeTruthy();
    expect(value.fileExists).toBe(false);
    expect(value.fileLines).toBe(0);
    expect(value.observationDir).toBe(join(blocker, 'nested'));
    expect(value.counts.map((entry: any) => entry.kind)).toEqual(expect.arrayContaining(['plugin/apply', 'tools/pre-execute', 'tools/post-execute', 'agent/created']));
    expect(value.events.length).toBeLessThanOrEqual(10);
    expect(value.events.some((event: any) => event.kind === 'tools/post-execute')).toBe(true);
    const rendered = report.output.render({}, value);
    expect(rendered).toHaveLength(1);
    expect(rendered[0]?.type).toBe('text');
    expect(rendered[0]?.text).toContain('Tessera DSH probe report.');
    expect(rendered[0]?.text).toContain('write errors:');
  });

  it('tessera_probe exercises the bundled Tessera Core, pads output, and supports intentional failure', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir });
    const probe = ctx.tool('tessera_probe');
    const exec = execLike({ name: 'tessera_probe', callId: 'call_core' });

    const value = await probe.execute({ message: 'alpha beta gamma probe core exercise' }, exec) as Record<string, any>;
    expect(value).toMatchObject({
      ok: true,
      message: 'alpha beta gamma probe core exercise',
      coreApiVersion: 1,
      coreModelVersion: 1,
      coreMode: 'local',
      remoteUrl: '',
      workspaceId: 'ws_dsh_probe',
      created: true,
      searchable: true,
      padChars: 0,
      callId: 'call_core',
      observationDir: dir,
      observationFile: obsFile(dir),
    });
    expect(value.artifactId).toMatch(/^art_[0-9a-f]{32}$/);
    expect(value.searchHits).toBeGreaterThanOrEqual(1);
    const rendered = probe.output.render({}, value);
    expect(rendered).toHaveLength(1);
    expect(typeof rendered[0]?.text).toBe('string');
    expect(rendered[0]?.text).toContain('Tessera core probe ok.');
    expect(rendered[0]?.text).toContain(String(value.artifactId));
    expect(rendered[0]?.text?.length).toBe(value.emittedChars);

    // A second call with the same message deduplicates in the in-memory core but is still searchable.
    const duplicate = await probe.execute({ message: 'alpha beta gamma probe core exercise' }, execLike({ callId: 'call_dup' })) as Record<string, any>;
    expect(duplicate.created).toBe(false);
    expect(duplicate.searchHits).toBeGreaterThanOrEqual(1);

    const padded = await probe.execute({ message: 'padded probe', padChars: 2000 }, execLike({ callId: 'call_pad' })) as Record<string, any>;
    expect(padded.padChars).toBe(2000);
    expect(padded.emittedChars).toBeGreaterThanOrEqual(2000);
    const paddedRendered = probe.output.render({}, padded);
    expect(paddedRendered[0]?.text?.length).toBe(padded.emittedChars);
    expect(paddedRendered[0]?.text?.endsWith('x')).toBe(true);

    await expect(probe.execute({ fail: true }, execLike({ callId: 'call_fail' }))).rejects.toThrow('intentional failure');
    const exitRecord = readObservations(dir)
      .filter((record) => record.kind === 'tool/execute' && record.callId === 'call_fail' && record.phase === 'exit')
      .at(-1);
    expect(exitRecord).toMatchObject({ ok: false, error: 'tessera_probe intentional failure (fail=true)' });

    const report = ctx.tool('tessera_probe_report');
    const reportValue = await report.execute({ limit: 50 }, execLike({ name: 'tessera_probe_report', callId: 'call_report' })) as Record<string, any>;
    expect(reportValue.coreApiVersion).toBe(1);
    expect(reportValue.coreModelVersion).toBe(1);
    expect(reportValue.coreMode).toBe('local');
    expect(reportValue.remoteUrl).toBe('');
    expect(reportValue.fileExists).toBe(true);
    expect(reportValue.fileLines).toBe(reportValue.total);
    expect(reportValue.writeErrors).toBe(0);
    expect(reportValue.lastWriteError).toBe('');
    expect(reportValue.counts.map((entry: any) => entry.kind)).toEqual(expect.arrayContaining(['plugin/apply', 'tool/execute']));
    expect(reportValue.events.every((event: any) => typeof event.seq === 'number' && typeof event.summary === 'string')).toBe(true);
    expect(reportValue.spillObservations).toEqual([]);
    expect(reportValue.events.length).toBeLessThanOrEqual(50);
    const since = reportValue.events.at(-1)?.seq ?? 0;
    const emptyReport = await report.execute({ sinceSeq: since }, execLike({ name: 'tessera_probe_report', callId: 'call_report_2' })) as Record<string, any>;
    expect(emptyReport.events).toEqual([]);
    expect(emptyReport.sinceSeq).toBe(since);
  });

  it('report lists spill observations from post-execute, ptc-dispatch-log and tools/result', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir });
    const post = ctx.listenersFor('tools/post-execute')[0]!;
    const ptc = ctx.listenersFor('tools/ptc-dispatch-log')[0]!;
    const resultObserver = ctx.listenersFor('tools/result')[0]!;

    const spilled: ContentBlockLike[] = [{ type: 'text', text: SPILL_NOTICE_ONLY }];
    await post.listener(execLike({ callId: 'call_spill_post' }), resultLike(spilled), async () => ({ kind: 'accept' }));
    await ptc.listener(
      { exec: { name: 'run_code', callId: 'call_spill_parent' }, name: 'tessera_probe', subCallId: 'call_spill_parent:ptc:1', isError: false, content: [{ type: 'text', text: 'raw' }] },
      async () => spilled,
    );
    resultObserver.listener(execLike({ callId: 'call_spill_result' }), resultLike(spilled));

    const report = ctx.tool('tessera_probe_report');
    const value = await report.execute({ limit: 100 }, execLike({ name: 'tessera_probe_report' })) as Record<string, any>;
    const spill = value.spillObservations as Array<Record<string, any>>;
    expect(spill.length).toBeGreaterThanOrEqual(3);
    expect(spill.some((entry) => entry.kind === 'tools/post-execute' && entry.tool === 'tessera_probe' && entry.stage === 'default')).toBe(true);
    expect(spill.some((entry) => entry.kind === 'tools/ptc-dispatch-log' && entry.tool === 'tessera_probe' && entry.stage === 'default')).toBe(true);
    expect(spill.some((entry) => entry.kind === 'tools/result' && entry.stage === 'final')).toBe(true);
    expect(spill.every((entry) => entry.firstTextHasSpillNotice || entry.anyTextHasSpillNotice)).toBe(true);
    const rendered = report.output.render({}, value)[0]?.text ?? '';
    expect(rendered).toContain('spill observations:');
  });

  it('remote mode calls the service through createRemoteTessera and never records the token', async () => {
    const calls: Array<{ url: string; auth: string | null; body: any }> = [];
    const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const headers = new Headers(init?.headers as HeadersInit | undefined);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, auth: headers.get('authorization'), body });
      if (url.endsWith('/v1/ops/ingest')) {
        return new Response(JSON.stringify({
          ok: true,
          result: {
            artifact: {
              id: 'art_remote_1',
              workspaceId: 'ws_dsh_probe',
              contentHash: 'sha256:test',
              byteSize: 20,
              estimatedTokens: 5,
              blockKinds: ['text'],
              hasStructuredData: false,
              hasBinary: false,
              origin: {
                workspaceId: 'ws_dsh_probe',
                sessionId: 'agent_remote_1',
                principalId: 'dsh_probe',
                source: { kind: 'tool', name: 'tessera_probe' },
                createdAt: '2026-12-18T00:00:00.000Z',
              },
              searchable: true,
              createdAt: '2026-12-18T00:00:00.000Z',
            },
            created: true,
            deduplicated: false,
            searchable: true,
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/v1/ops/search')) {
        return new Response(JSON.stringify({
          ok: true,
          result: {
            hits: [{ chunkId: 'chunk_1', artifactId: 'art_remote_1', ordinal: 0, score: 2, snippet: 'remote probe', sourcePath: ['blocks', 0], source: { kind: 'tool', name: 'tessera_probe' }, createdAt: '2026-12-18T00:00:00.000Z' }],
            truncated: false,
            estimatedTokens: 5,
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'unexpected', retryable: false } }), { status: 404 });
    });
    vi.stubGlobal('fetch', fakeFetch);
    try {
      const ctx = new FakeContext();
      applyProbe(ctx, {
        observationDir: dir,
        remoteUrl: 'http://127.0.0.1:8799',
        remoteToken: 'remote-test-token',
      });
      const probe = ctx.tool('tessera_probe');
      const value = await probe.execute(
        { message: 'remote probe message' },
        execLike({ callId: 'call_remote_1', agent: { id: 'agent_remote_1' } }),
      ) as Record<string, any>;
      expect(value).toMatchObject({
        ok: true,
        coreMode: 'remote',
        remoteUrl: 'http://127.0.0.1:8799',
        artifactId: 'art_remote_1',
        created: true,
        searchable: true,
        searchHits: 1,
        workspaceId: 'ws_dsh_probe',
      });
      expect(fakeFetch).toHaveBeenCalledTimes(2);
      expect(calls.map((call) => call.url)).toEqual([
        'http://127.0.0.1:8799/v1/ops/ingest',
        'http://127.0.0.1:8799/v1/ops/search',
      ]);
      expect(calls[0]?.auth).toBe('Bearer remote-test-token');
      expect(calls[1]?.auth).toBe('Bearer remote-test-token');
      expect(calls[0]?.body).toMatchObject({
        workspaceId: 'ws_dsh_probe',
        sessionId: 'agent_remote_1',
        principalId: 'dsh_probe',
        source: { kind: 'tool', name: 'tessera_probe', callId: 'call_remote_1' },
      });
      expect(calls[1]?.body).toMatchObject({ workspaceId: 'ws_dsh_probe', query: 'remote probe message', limit: 5 });

      const rendered = probe.output.render({}, value)[0]?.text ?? '';
      expect(rendered).toContain('core: mode=remote url=http://127.0.0.1:8799');

      const records = readObservations(dir);
      expect(records[0]).toMatchObject({
        kind: 'plugin/apply',
        coreMode: 'remote',
        remoteUrl: 'http://127.0.0.1:8799',
        remoteWarning: '',
        coreApiVersion: 1,
        coreModelVersion: 1,
      });
      expect(records.find((record) => record.kind === 'tool/execute' && record.phase === 'exit')).toMatchObject({
        ok: true,
        artifactId: 'art_remote_1',
      });
      const persisted = readFileSync(obsFile(dir), 'utf8');
      expect(persisted).not.toContain('remote-test-token');
      expect(JSON.stringify(records)).not.toContain('remote-test-token');

      const report = ctx.tool('tessera_probe_report');
      const reportValue = await report.execute({ limit: 10 }, execLike({ name: 'tessera_probe_report', callId: 'call_remote_report' })) as Record<string, any>;
      expect(reportValue).toMatchObject({
        coreMode: 'remote',
        remoteUrl: 'http://127.0.0.1:8799',
        coreApiVersion: 1,
        coreModelVersion: 1,
      });
      expect(JSON.stringify(reportValue)).not.toContain('remote-test-token');
      expect(report.output.render({}, reportValue)[0]?.text ?? '').toContain('core: mode=remote url=http://127.0.0.1:8799');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('remote service failures surface as tool failures and are recorded', async () => {
    const fakeFetch = vi.fn(async (): Promise<Response> => new Response(JSON.stringify({
      ok: false,
      error: { code: 'FORBIDDEN', message: 'invalid bearer token', retryable: false },
    }), { status: 403, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fakeFetch);
    try {
      const ctx = new FakeContext();
      applyProbe(ctx, { observationDir: dir, remoteUrl: 'http://127.0.0.1:8799', remoteToken: 'wrong-token' });
      const probe = ctx.tool('tessera_probe');
      await expect(probe.execute({ message: 'will fail' }, execLike({ callId: 'call_remote_fail' }))).rejects.toThrow('invalid bearer token');
      const exitRecord = readObservations(dir)
        .filter((record) => record.kind === 'tool/execute' && record.callId === 'call_remote_fail' && record.phase === 'exit')
        .at(-1);
      expect(exitRecord).toMatchObject({ ok: false });
      expect(exitRecord?.error).toContain('invalid bearer token');
      expect(readFileSync(obsFile(dir), 'utf8')).not.toContain('wrong-token');
      const report = ctx.tool('tessera_probe_report');
      const reportValue = await report.execute({ limit: 10 }, execLike({ name: 'tessera_probe_report' })) as Record<string, any>;
      expect(reportValue.coreMode).toBe('remote');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps local mode and records a warning when only one remote setting is supplied', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, { observationDir: dir, remoteUrl: 'http://127.0.0.1:8799' });
    const probe = ctx.tool('tessera_probe');
    const value = await probe.execute({ message: 'local fallback probe' }, execLike({ callId: 'call_fallback' })) as Record<string, any>;
    expect(value).toMatchObject({ coreMode: 'local', remoteUrl: '' });
    expect(value.artifactId).toMatch(/^art_[0-9a-f]{32}$/);
    const applied = readObservations(dir).find((record) => record.kind === 'plugin/apply');
    expect(applied).toMatchObject({ coreMode: 'local', remoteUrl: '', remoteWarning: expect.stringContaining('token is missing') });
    const report = ctx.tool('tessera_probe_report');
    const reportValue = await report.execute({ limit: 10 }, execLike({ name: 'tessera_probe_report' })) as Record<string, any>;
    expect(reportValue).toMatchObject({ coreMode: 'local', remoteUrl: '' });
  });
});

describe('content helpers', () => {
  it('detects the DSH spill notice convention and reports block shape', () => {
    expect(hasSpillNotice(SPILL_NOTICE)).toBe(true);
    expect(hasSpillNotice(SPILL_NOTICE_ONLY)).toBe(true);
    expect(hasSpillNotice('(Omitted 2 images. Full formatted result stored at: /x. hint)')).toBe(false);
    expect(hasSpillNotice('(Omitted 12 bytes. Omitted 2 images. Full formatted result stored at: /x. hint)')).toBe(true);
    expect(hasSpillNotice('(More bytes were omitted. Full formatted result stored at: /x. hint)')).toBe(true);
    expect(hasSpillNotice('plain text')).toBe(false);
    expect(hasSpillNotice('(Omitted 12 bytes. Full formatted result stored at: /x. hint')).toBe(false);

    const stats = inspectContent([
      { type: 'text', text: 'hello' },
      { type: 'image' },
      { type: 'text', text: SPILL_NOTICE },
    ], 10);
    expect(stats.blockCount).toBe(3);
    expect(stats.blockTypes).toEqual(['text', 'image', 'text']);
    expect(stats.otherBlockTypes).toEqual(['image']);
    expect(stats.textLengths).toEqual([5, SPILL_NOTICE.length]);
    expect(stats.firstTextPreview).toBe('hello');
    expect(stats.firstTextHasSpillNotice).toBe(false);
    expect(stats.anyTextHasSpillNotice).toBe(true);
    expect(stats.lastTextEndsWithSpillNotice).toBe(true);
    expect(stats.totalTextChars).toBe(5 + SPILL_NOTICE.length);
    expect(stats.totalTextBytes).toBe(Buffer.byteLength(`hello${SPILL_NOTICE}`, 'utf8'));

    const empty = inspectContent(undefined);
    expect(empty).toMatchObject({ blockCount: 0, blockTypes: [], textBlockCount: 0, textLengths: [], firstTextHasSpillNotice: false, anyTextHasSpillNotice: false });
    const onlyFirst = inspectContent([{ type: 'text', text: SPILL_NOTICE_ONLY }]);
    expect(onlyFirst.firstTextHasSpillNotice).toBe(true);
    expect(onlyFirst.anyTextHasSpillNotice).toBe(true);
    expect(onlyFirst.lastTextEndsWithSpillNotice).toBe(true);
  });

  it('previews JSON safely', () => {
    expect(previewJson({ a: 1, b: 'two' }, 100)).toBe('{"a":1,"b":"two"}');
    expect(previewJson({ a: 1, b: 'two' }, 8)).toBe('{"a":1,"…');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(previewJson(circular, 50)).toBe('[unserializable]');
  });
});
