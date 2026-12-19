import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AdapterError } from '../src/errors.js';
import {
  GET_MAX_MAX_CHARS,
  GET_MIN_MAX_CHARS,
  SEARCH_MAX_LIMIT,
  SEARCH_MAX_SNIPPET_CHARS,
  SEARCH_MIN_SNIPPET_CHARS,
  SEARCH_RENDER_MAX_CHARS,
  SEARCH_DEFAULT_SNIPPET_CHARS,
  RESUME_MAX_ITEMS,
  RESUME_MAX_ITEM_CHARS,
  RESUME_MAX_TOTAL_CHARS,
  RESUME_TOTAL_EVIDENCE,
} from '../src/tools.js';
import {
  callTool,
  expectedWorkspaceId,
  makeAgent,
  makeExec,
  makeTempDir,
  openReader,
  seedCheckpoint,
  seedIngest,
  textContent,
  toolSurfaceViolations,
  FakeContext,
  applyTo,
  type StoreReader,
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

async function rig(overrides: Record<string, unknown> = {}, agentOptions: { cwd?: string } = {}): Promise<Rig> {
  const temp = makeTempDir();
  const ctx = new FakeContext();
  applyTo(ctx, { dataDir: temp.dir, workspaceId: WS, ...overrides });
  const reader = await openReader(temp.dir);
  const agent = makeAgent('session_1', { cwd: agentOptions.cwd ?? temp.dir });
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

async function expectAdapterError(promise: Promise<unknown>, code: string, pattern?: RegExp): Promise<Error & { code: string }> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, 'expected a thrown typed error').toBeInstanceOf(Error);
  const error = caught as Error & { code?: string };
  expect(error.code).toBe(code);
  if (pattern !== undefined) expect(error.message).toMatch(pattern);
  return error as Error & { code: string };
}

describe('tool surface and schemas', () => {
  it('registers exactly the 3 default tools, the expected hooks and no probe/admin/exec tools', async () => {
    const r = await rig();
    try {
      expect(r.ctx.registered.map((tool) => tool.name)).toEqual(['ctx_search', 'ctx_get', 'ctx_resume']);
      expect(r.ctx.listenersFor('tools/post-execute')).toHaveLength(1);
      expect(r.ctx.listenersFor('tools/post-execute')[0]?.options?.prepend).not.toBe(true);
      expect(r.ctx.listenersFor('tools/result')).toHaveLength(1);
      expect(r.ctx.listenersFor('agent/created')).toHaveLength(1);
      expect(r.ctx.listenersFor('session/event')).toHaveLength(1);
      expect(r.ctx.listenersFor('tools/pre-execute')).toHaveLength(0);
      expect(r.ctx.listenersFor('tools/ptc-dispatch-log')).toHaveLength(0);
      expect(r.ctx.effects.map((effect) => effect.label).slice(0, 2)).toEqual(['tessera-dsh.close', 'tessera-dsh.tool.ctx_search']);
      expect(r.ctx.effects[0]?.label).toBe('tessera-dsh.close');
      for (const name of ['tessera_probe', 'tessera_probe_report', 'ctx_execute', 'ctx_stats', 'ctx_doctor', 'ctx_purge']) {
        expect(r.ctx.hasTool(name), `${name} must not be registered by default`).toBe(false);
      }
      expect(r.ctx.tool('ctx_search')).toBeDefined();
      expect(r.ctx.tool('ctx_get')).toBeDefined();
      expect(r.ctx.tool('ctx_resume')).toBeDefined();
    } finally {
      await r.close();
    }
  });

  it('every registered tool stays inside DSH\'s schema subset and the PTC binding path', async () => {
    const r = await rig({ adminTools: true });
    try {
      expect(r.ctx.registered.map((tool) => tool.name)).toEqual(['ctx_search', 'ctx_get', 'ctx_resume', 'ctx_stats', 'ctx_doctor', 'ctx_purge']);
      for (const tool of r.ctx.registered) {
        expect(toolSurfaceViolations(tool), tool.name).toEqual([]);
        // PTC renders the SDK from the object-rooted parameters schema; bindings are automatic.
        expect(tool.parameters.type, tool.name).toBe('object');
        expect(tool.parameters.additionalProperties, tool.name).toBe(false);
        expect(tool.output.schema.type, tool.name).toBe('object');
        expect(tool.output.schema.additionalProperties, tool.name).toBe(false);
      }
      // D13: no `tool` filter on ctx_search in v1.
      const searchParams = r.ctx.tool('ctx_search').parameters as { properties: Record<string, any>; required?: string[] };
      expect(Object.keys(searchParams.properties).sort()).toEqual(['limit', 'maxSnippetChars', 'query', 'scope']);
      expect((searchParams.properties as any).scope.enum).toEqual(['workspace', 'session']);
      expect(searchParams.required).toEqual(['query']);
      // D12: code-point semantics documented in the ctx_get schema.
      const getParams = r.ctx.tool('ctx_get').parameters as { properties: Record<string, any> };
      expect(Object.keys(getParams.properties).sort()).toEqual(['artifactId', 'blockIndex', 'maxChars', 'offset']);
      expect(getParams.properties.offset.description).toMatch(/code point/i);
      expect(getParams.properties.maxChars.description).toMatch(/code points/i);
      // ctx_resume schema enumerates save/load/list and item kinds; no session/workspace params.
      const resumeParams = r.ctx.tool('ctx_resume').parameters as { properties: Record<string, any> };
      expect(Object.keys(resumeParams.properties).sort()).toEqual(['action', 'expectedRevision', 'includeEvidence', 'items', 'maxChars', 'title']);
      expect(resumeParams.properties.action.enum).toEqual(['save', 'load', 'list']);
      expect(resumeParams.properties.items.items.properties.kind.enum).toEqual(['goal', 'decision', 'fact', 'next-step', 'open-question']);
      for (const tool of r.ctx.registered) {
        const params = JSON.stringify(tool.parameters);
        expect(params, tool.name).not.toMatch(/"(sessionId|workspaceId)"/);
        expect(params, tool.name).not.toMatch(/"(minimum|maximum|minLength|maxLength|pattern|format)"/);
      }
      // No execution tool schema in the surface at all.
      expect(JSON.stringify(r.ctx.registered.map((tool) => tool.parameters))).not.toContain('ctx_execute');
    } finally {
      await r.close();
    }
  });

  it('disposes tools/listeners and closes the store through ctx.effect on unload', async () => {
    const r = await rig();
    try {
      expect(r.ctx.effects[0]?.label).toBe('tessera-dsh.close');
      await r.ctx.dispose();
      expect(r.ctx.disposeErrors).toEqual([]);
      expect(r.ctx.registered).toEqual([]);
      expect(r.ctx.listeners).toEqual([]);
      expect(r.ctx.effects).toEqual([]);
      // Dispose is idempotent and the underlying store is closed.
      await r.ctx.dispose();
    } finally {
      await r.reader.close();
      r.temp.cleanup();
    }
  });
});

describe('ctx_search', () => {
  it('searches the caller workspace, returns bounded hits/provenance and records a search ledger entry', async () => {
    const r = await rig();
    try {
      await seedIngest(r.reader, {
        workspaceId: WS,
        sessionId: 'session_seed',
        source: { kind: 'tool', name: 'pwsh', callId: 'call_seed' },
        content: textContent(['The northwind invoice total is 420 CAD.']),
      });
      // Same content in another workspace must never leak across workspaces.
      await seedIngest(r.reader, {
        workspaceId: 'ws_other',
        sessionId: 'session_seed',
        source: { kind: 'tool', name: 'pwsh', callId: 'call_other' },
        content: textContent(['The northwind invoice total is 999 EUR.']),
      });
      const { value, text } = await callTool(r.ctx, 'ctx_search', { query: 'northwind' }, makeExec(r.agent));
      expect(value.ok).toBe(true);
      expect(value.workspaceId).toBe(WS);
      expect(value.scope).toBe('workspace');
      expect(value.query).toBe('northwind');
      expect(value.hitCount).toBe(1);
      expect(value.truncated).toBe(false);
      expect(value.estimatedTokens).toBeGreaterThan(0);
      const hit = value.hits[0];
      expect(hit.artifactId).toMatch(/^art_[0-9a-f]{32}$/);
      expect(hit.snippet).toContain('northwind');
      expect(hit.location).toBe('blocks[0]');
      expect(typeof hit.start).toBe('number');
      expect(typeof hit.end).toBe('number');
      expect(hit.tool).toBe('pwsh');
      expect(hit.callId).toBe('call_seed');
      expect(hit.sessionId).toBe('session_seed');
      expect(typeof hit.createdAt).toBe('string');
      expect(typeof hit.score).toBe('number');
      expect(text).toContain('Tessera search "northwind"');
      expect(text).toContain(hit.artifactId);
      expect(text).toContain('ctx_get({ artifactId:');
      expect(text).toContain('northwind');

      const ledger = await r.reader.ledger(WS);
      const searchEntries = ledger.filter((entry) => entry.action === 'search');
      expect(searchEntries).toHaveLength(1);
      expect(searchEntries[0]).toMatchObject({
        action: 'search',
        outcome: 'ok',
        sessionId: 'session_1',
        principalId: 'dsh',
        retrievalTokensEstimate: value.estimatedTokens,
        detail: { query: 'northwind', scope: 'workspace', hitCount: 1, truncated: false },
      });
      expect(typeof searchEntries[0]?.durationMs).toBe('number');
      // The other workspace's artifact is untouched.
      expect((await r.reader.ledger('ws_other')).filter((entry) => entry.action === 'search')).toHaveLength(0);
    } finally {
      await r.close();
    }
  });

  it('restricts scope=session to the caller\'s own session captures', async () => {
    const r = await rig();
    try {
      const mine = await seedIngest(r.reader, {
        workspaceId: WS,
        sessionId: 'session_1',
        source: { kind: 'tool', name: 'read', callId: 'c1' },
        content: textContent(['alpha from my session']),
      });
      const theirs = await seedIngest(r.reader, {
        workspaceId: WS,
        sessionId: 'session_2',
        source: { kind: 'tool', name: 'read', callId: 'c2' },
        content: textContent(['alpha from another session']),
      });
      const workspaceScope = await callTool(r.ctx, 'ctx_search', { query: 'alpha' }, makeExec(r.agent));
      expect(workspaceScope.value.hitCount).toBe(2);
      expect(new Set(workspaceScope.value.hits.map((hit: any) => hit.artifactId))).toEqual(new Set([mine.artifact.id, theirs.artifact.id]));

      const sessionScope = await callTool(r.ctx, 'ctx_search', { query: 'alpha', scope: 'session' }, makeExec(r.agent));
      expect(sessionScope.value.scope).toBe('session');
      expect(sessionScope.value.hitCount).toBe(1);
      expect(sessionScope.value.hits[0].artifactId).toBe(mine.artifact.id);
      expect(sessionScope.text).toContain('scope=session');
    } finally {
      await r.close();
    }
  });

  it('honours limit/truncation and clamps numeric bounds', async () => {
    const r = await rig();
    try {
      for (const [index, suffix] of ['one', 'two', 'three'].entries()) {
        await seedIngest(r.reader, {
          workspaceId: WS,
          sessionId: 'session_1',
          source: { kind: 'tool', name: 'read', callId: `call_${index}` },
          content: textContent([`alpha artifact ${suffix}`]),
        });
      }
      const limited = await callTool(r.ctx, 'ctx_search', { query: 'alpha', limit: 2 }, makeExec(r.agent));
      expect(limited.value.hitCount).toBe(2);
      expect(limited.value.truncated).toBe(true);
      expect(limited.value.hits).toHaveLength(2);

      const clampedLow = await callTool(r.ctx, 'ctx_search', { query: 'alpha', limit: 0 }, makeExec(r.agent));
      expect(clampedLow.value.hitCount).toBe(1);
      const clampedHigh = await callTool(r.ctx, 'ctx_search', { query: 'alpha', limit: 999 }, makeExec(r.agent));
      expect(clampedHigh.value.hitCount).toBe(3);
      expect(SEARCH_MAX_LIMIT).toBe(20);

      // maxSnippetChars: 80-1200, clamped; snippets never exceed the bound (+ at most two ellipses).
      await seedIngest(r.reader, {
        workspaceId: WS,
        sessionId: 'session_1',
        source: { kind: 'tool', name: 'read', callId: 'call_long' },
        content: textContent([`needle ${'n'.repeat(2000)}`]),
      });
      const short = await callTool(r.ctx, 'ctx_search', { query: 'needle', maxSnippetChars: 10 }, makeExec(r.agent));
      expect(Array.from(short.value.hits[0].snippet).length).toBeLessThanOrEqual(SEARCH_MIN_SNIPPET_CHARS + 2);
      const long = await callTool(r.ctx, 'ctx_search', { query: 'needle', maxSnippetChars: 5000 }, makeExec(r.agent));
      const longSnippet = long.value.hits[0].snippet as string;
      expect(Array.from(longSnippet).length).toBeGreaterThan(1000);
      expect(Array.from(longSnippet).length).toBeLessThanOrEqual(SEARCH_MAX_SNIPPET_CHARS + 2);
      const defaultBound = await callTool(r.ctx, 'ctx_search', { query: 'needle' }, makeExec(r.agent));
      expect(Array.from(defaultBound.value.hits[0].snippet).length).toBeLessThanOrEqual(SEARCH_DEFAULT_SNIPPET_CHARS + 2);
    } finally {
      await r.close();
    }
  });

  it('drops trailing hits to keep the rendered text bounded and reports truncation/estimated tokens honestly', async () => {
    const r = await rig();
    try {
      for (let index = 0; index < 10; index += 1) {
        await seedIngest(r.reader, {
          workspaceId: WS,
          sessionId: 'session_1',
          source: { kind: 'tool', name: 'read', callId: `call_${index}` },
          content: textContent([`commonterm artifact-${index} ${'w'.repeat(880)}`]),
        });
      }
      const { value, text } = await callTool(
        r.ctx,
        'ctx_search',
        { query: 'commonterm', limit: 10, maxSnippetChars: 1200 },
        makeExec(r.agent),
      );
      expect(value.hits.length).toBeGreaterThan(0);
      expect(value.hits.length).toBeLessThan(10);
      expect(value.hitCount).toBe(value.hits.length);
      expect(value.truncated).toBe(true);
      expect(text.length).toBeLessThanOrEqual(SEARCH_RENDER_MAX_CHARS);
      expect(text).toContain('truncated');
      const expectedTokens = value.hits.reduce((sum: number, hit: any) => sum + Math.ceil(Array.from(hit.snippet as string).length / 4), 0);
      expect(value.estimatedTokens).toBe(expectedTokens);
    } finally {
      await r.close();
    }
  });

  it('returns an empty bounded result for no matches or a punctuation-only query (safe FTS handling)', async () => {
    const r = await rig();
    try {
      await seedIngest(r.reader, {
        workspaceId: WS,
        sessionId: 'session_1',
        source: { kind: 'tool', name: 'read', callId: 'call_1' },
        content: textContent(['some captured text']),
      });
      const none = await callTool(r.ctx, 'ctx_search', { query: 'zzzznomatch' }, makeExec(r.agent));
      expect(none.value).toMatchObject({ ok: true, hitCount: 0, truncated: false, estimatedTokens: 0, hits: [] });
      expect(none.text).toContain('No captured results matched');
      expect(none.text.length).toBeLessThanOrEqual(SEARCH_RENDER_MAX_CHARS);

      const punctuation = await callTool(r.ctx, 'ctx_search', { query: '!!! ***' }, makeExec(r.agent));
      expect(punctuation.value.hitCount).toBe(0);
      // Operator shapes are treated as literal tokens, never syntax and never a throw.
      const operators = await callTool(r.ctx, 'ctx_search', { query: 'captured OR text NOT "missing"' }, makeExec(r.agent));
      expect(operators.value.ok).toBe(true);
    } finally {
      await r.close();
    }
  });

  it('rejects invalid arguments with INVALID_ARGUMENT and records an error ledger entry', async () => {
    const r = await rig();
    try {
      const cases: Array<{ args: unknown; pattern: RegExp }> = [
        { args: {}, pattern: /"query" is required/ },
        { args: { query: '' }, pattern: /"query" must be a non-empty string/ },
        { args: { query: '   ' }, pattern: /"query" must be a non-empty string/ },
        { args: { query: 'q'.repeat(2001) }, pattern: /the limit is 2000/ },
        { args: { query: 7 }, pattern: /"query" is required and must be a string/ },
        { args: { query: 'ok', tool: 'read' }, pattern: /unknown argument\(s\) "tool"/ },
        { args: { query: 'ok', limit: '5' }, pattern: /"limit" must be an integer/ },
        { args: { query: 'ok', limit: 1.5 }, pattern: /"limit" must be an integer/ },
        { args: { query: 'ok', maxSnippetChars: 'x' }, pattern: /"maxSnippetChars" must be an integer/ },
        { args: { query: 'ok', scope: 'everything' }, pattern: /"scope" must be one of/ },
        { args: ['not', 'an', 'object'], pattern: /arguments must be a JSON object/ },
      ];
      for (const [index, entry] of cases.entries()) {
        await expectAdapterError(
          callTool(r.ctx, 'ctx_search', entry.args, makeExec(r.agent, { callId: `bad_${index}` })),
          'INVALID_ARGUMENT',
          entry.pattern,
        );
      }
      const errors = (await r.reader.ledger(WS)).filter((entry) => entry.action === 'error' && entry.tool === 'ctx_search');
      expect(errors).toHaveLength(cases.length);
      for (const entry of errors) {
        expect(entry.outcome).toBe('error');
        expect(entry.sessionId).toBe('session_1');
        expect(entry.detail).toMatchObject({ errorCode: 'INVALID_ARGUMENT' });
      }
    } finally {
      await r.close();
    }
  });

  it('fails with a typed UNAVAILABLE error when the call has no session or no resolvable workspace', async () => {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    applyTo(ctx, { dataDir: join(temp.dir, 'data') });
    const reader = await openReader(join(temp.dir, 'data'));
    try {
      // No agent at all → no session.
      await expectAdapterError(callTool(ctx, 'ctx_search', { query: 'x' }, makeExec(undefined)), 'UNAVAILABLE', /requires a session context/);
      // Agent + session but no cwd and no override → no workspace.
      await expectAdapterError(
        callTool(ctx, 'ctx_search', { query: 'x' }, makeExec(makeAgent('session_no_cwd'))),
        'UNAVAILABLE',
        /cannot resolve a workspace/,
      );
      // No ledger entry can be written without a workspace/session.
      expect((await reader.ledger('anything')).filter((entry) => entry.action === 'error')).toHaveLength(0);
    } finally {
      await ctx.dispose();
      await reader.close();
      temp.cleanup();
    }
  });

  it('respects ledgerRetrieval:false (search still works, no adapter ledger entries)', async () => {
    const r = await rig({ ledgerRetrieval: false });
    try {
      await seedIngest(r.reader, {
        workspaceId: WS,
        sessionId: 'session_1',
        source: { kind: 'tool', name: 'read', callId: 'c1' },
        content: textContent(['alpha text']),
      });
      const result = await callTool(r.ctx, 'ctx_search', { query: 'alpha' }, makeExec(r.agent));
      expect(result.value.hitCount).toBe(1);
      const entries = await r.reader.ledger(WS);
      expect(entries.filter((entry) => entry.action === 'search')).toHaveLength(0);
    } finally {
      await r.close();
    }
  });
});

describe('ctx_get', () => {
  it('pages text by Unicode code points, never splits surrogate pairs, and reports nextOffset/truncation', async () => {
    const r = await rig();
    try {
      const original = `${'😀'.repeat(300)}${'x'.repeat(700)}end`;
      expect(Array.from(original).length).toBe(1003);
      expect(original.length).toBe(1303);
      const seeded = await seedIngest(r.reader, {
        workspaceId: WS,
        sessionId: 'session_seed',
        source: { kind: 'tool', name: 'pwsh', callId: 'call_seed' },
        content: textContent([original]),
      });
      const artifactId = seeded.artifact.id;

      const page1 = await callTool(r.ctx, 'ctx_get', { artifactId, maxChars: 500 }, makeExec(r.agent));
      expect(page1.value).toMatchObject({
        ok: true,
        artifactId,
        workspaceId: WS,
        blockIndex: 0,
        blockType: 'text',
        offset: 0,
        endOffset: 500,
        totalChars: 1003,
        totalBlocks: 1,
        truncated: true,
        nextOffset: 500,
        tool: 'pwsh',
        callId: 'call_seed',
        sessionId: 'session_seed',
      });
      expect(Array.from(page1.value.text).length).toBe(500);
      // 300 emoji (2 code units each) + 200 ASCII x.
      expect(page1.value.text.length).toBe(800);
      expect(page1.value.text.startsWith('😀')).toBe(true);
      expect(page1.text).toContain('More: call ctx_get({ artifactId: "' + artifactId + '", blockIndex: 0, offset: 500 })');
      expect(page1.text).toContain('code points 0..500 of 1003');

      const page2 = await callTool(r.ctx, 'ctx_get', { artifactId, offset: 500, maxChars: 500 }, makeExec(r.agent));
      expect(page2.value).toMatchObject({ offset: 500, endOffset: 1000, truncated: true, nextOffset: 1000 });
      expect(page2.value.text).toBe('x'.repeat(500));

      const page3 = await callTool(r.ctx, 'ctx_get', { artifactId, offset: 1000, maxChars: 500 }, makeExec(r.agent));
      expect(page3.value).toMatchObject({ offset: 1000, endOffset: 1003, truncated: false, totalChars: 1003 });
      expect(page3.value.text).toBe('end');
      expect(page3.value.nextOffset).toBeUndefined();
      expect(page3.text).toContain('End of block 0');

      expect(page1.value.text + page2.value.text + page3.value.text).toBe(original);

      // Offset 299 is the last emoji; the next code point at 300 is ASCII x.
      const boundary = await callTool(r.ctx, 'ctx_get', { artifactId, offset: 299, maxChars: 500 }, makeExec(r.agent));
      expect(boundary.value.offset).toBe(299);
      expect(boundary.value.endOffset).toBe(799);
      expect(boundary.value.text.startsWith('😀x')).toBe(true);
      expect(Array.from(boundary.value.text).length).toBe(500);
      expect(boundary.value.text.includes('\uFFFD')).toBe(false);

      // Clamping: maxChars below the floor becomes 500; maxChars above the ceiling becomes 16000.
      const low = await callTool(r.ctx, 'ctx_get', { artifactId, maxChars: 10 }, makeExec(r.agent));
      expect(low.value.endOffset).toBe(GET_MIN_MAX_CHARS);
      const high = await callTool(r.ctx, 'ctx_get', { artifactId, maxChars: 99999 }, makeExec(r.agent));
      expect(high.value.text).toBe(original);
      expect(high.value.truncated).toBe(false);
      expect(GET_MAX_MAX_CHARS).toBe(16000);

      // Offsets at/past the end return empty text with no next page and a clear note.
      const atEnd = await callTool(r.ctx, 'ctx_get', { artifactId, offset: 1003 }, makeExec(r.agent));
      expect(atEnd.value).toMatchObject({ offset: 1003, endOffset: 1003, text: '', truncated: false, totalChars: 1003 });
      expect(atEnd.value.nextOffset).toBeUndefined();
      expect(atEnd.text).toContain('No content');
      const pastEnd = await callTool(r.ctx, 'ctx_get', { artifactId, offset: 99999 }, makeExec(r.agent));
      expect(pastEnd.value).toMatchObject({ offset: 1003, endOffset: 1003, text: '', truncated: false });
      expect(pastEnd.value.nextOffset).toBeUndefined();
    } finally {
      await r.close();
    }
  });

  it('returns data blocks as pretty JSON and binary blocks as bounded metadata only', async () => {
    const r = await rig();
    try {
      const data = await seedIngest(r.reader, {
        workspaceId: WS,
        sessionId: 'session_1',
        source: { kind: 'tool', name: 'read', callId: 'c_data' },
        content: [{ kind: 'data', value: { b: 2, a: [1, 2] } }],
      });
      const dataValue = await callTool(r.ctx, 'ctx_get', { artifactId: data.artifact.id }, makeExec(r.agent));
      const expectedJson = JSON.stringify({ b: 2, a: [1, 2] }, null, 2);
      expect(dataValue.value).toMatchObject({ blockType: 'data', text: expectedJson, totalChars: expectedJson.length, truncated: false });
      expect(dataValue.text).toContain('type=data');
      expect(dataValue.text).toContain(expectedJson);

      const binary = await seedIngest(r.reader, {
        workspaceId: WS,
        sessionId: 'session_1',
        source: { kind: 'tool', name: 'read_image', callId: 'c_bin' },
        content: [{ kind: 'binary', mediaType: 'image/png', byteSize: 1234, name: 'pic.png' }],
      });
      const binaryValue = await callTool(r.ctx, 'ctx_get', { artifactId: binary.artifact.id }, makeExec(r.agent));
      expect(binaryValue.value).toMatchObject({
        blockType: 'binary',
        text: '',
        totalChars: 0,
        offset: 0,
        endOffset: 0,
        truncated: false,
        mediaType: 'image/png',
        byteSize: 1234,
        name: 'pic.png',
      });
      expect(binaryValue.value.nextOffset).toBeUndefined();
      expect(binaryValue.text).toContain('binary block');
      expect(binaryValue.text).toContain('image/png');
      expect(binaryValue.text).toContain('stored by reference only');
    } finally {
      await r.close();
    }
  });

  it('records a retrieved ledger entry with displayed bytes and retrieval token estimate', async () => {
    const r = await rig();
    try {
      const text = `ledger-marker ${'z'.repeat(700)}`;
      const seeded = await seedIngest(r.reader, {
        workspaceId: WS,
        sessionId: 'session_seed',
        source: { kind: 'tool', name: 'read', callId: 'c1' },
        content: textContent([text]),
      });
      const result = await callTool(r.ctx, 'ctx_get', { artifactId: seeded.artifact.id, maxChars: 500 }, makeExec(r.agent));
      const returned = result.value.text as string;
      const entries = (await r.reader.ledger(WS)).filter((entry) => entry.action === 'retrieved');
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'retrieved',
        outcome: 'ok',
        artifactId: seeded.artifact.id,
        sessionId: 'session_1',
        principalId: 'dsh',
        displayedBytes: Buffer.byteLength(returned, 'utf8'),
        retrievalTokensEstimate: Math.ceil(Buffer.byteLength(returned, 'utf8') / 4),
        detail: {
          blockIndex: 0,
          blockType: 'text',
          chars: 500,
          offset: 0,
          endOffset: 500,
          totalChars: text.length,
          totalBlocks: 1,
          truncated: true,
          nextOffset: 500,
        },
      });
      expect(entries[0]?.avoidedTokensEstimate).toBeUndefined();
    } finally {
      await r.close();
    }
  });

  it('reports clear typed errors for unknown ids, out-of-range blocks and invalid arguments', async () => {
    const r = await rig();
    try {
      const seeded = await seedIngest(r.reader, {
        workspaceId: WS,
        sessionId: 'session_1',
        source: { kind: 'tool', name: 'read', callId: 'c1' },
        content: textContent(['one block only']),
      });
      const artifactId = seeded.artifact.id;

      await expectAdapterError(
        callTool(r.ctx, 'ctx_get', { artifactId: 'art_doesnotexist' }, makeExec(r.agent)),
        'NOT_FOUND',
        /was not found in this workspace/,
      );
      const blockError = await expectAdapterError(
        callTool(r.ctx, 'ctx_get', { artifactId, blockIndex: 1 }, makeExec(r.agent)),
        'INVALID_ARGUMENT',
        /blockIndex 1 is out of range/,
      );
      expect(blockError.message).toContain('has 1 block(s)');
      expect(blockError.message).toContain('0..0');
      await expectAdapterError(callTool(r.ctx, 'ctx_get', { artifactId, blockIndex: -1 }, makeExec(r.agent)), 'INVALID_ARGUMENT', /"blockIndex" must be a non-negative integer/);
      await expectAdapterError(callTool(r.ctx, 'ctx_get', { artifactId, offset: -1 }, makeExec(r.agent)), 'INVALID_ARGUMENT', /"offset" must be a non-negative integer/);
      await expectAdapterError(callTool(r.ctx, 'ctx_get', { artifactId, offset: 1.5 }, makeExec(r.agent)), 'INVALID_ARGUMENT', /"offset" must be an integer/);
      await expectAdapterError(callTool(r.ctx, 'ctx_get', { artifactId, blockIndex: '0' }, makeExec(r.agent)), 'INVALID_ARGUMENT', /"blockIndex" must be an integer/);
      await expectAdapterError(callTool(r.ctx, 'ctx_get', { artifactId, maxChars: 'x' }, makeExec(r.agent)), 'INVALID_ARGUMENT', /"maxChars" must be an integer/);
      await expectAdapterError(callTool(r.ctx, 'ctx_get', {}, makeExec(r.agent)), 'INVALID_ARGUMENT', /"artifactId" is required/);
      await expectAdapterError(callTool(r.ctx, 'ctx_get', { artifactId, workspaceId: 'ws_other' }, makeExec(r.agent)), 'INVALID_ARGUMENT', /unknown argument\(s\) "workspaceId"/);
      await expectAdapterError(callTool(r.ctx, 'ctx_get', { artifactId: 'art_' + 'x'.repeat(201) }, makeExec(r.agent)), 'INVALID_ARGUMENT', /the limit is 200/);

      const errors = (await r.reader.ledger(WS)).filter((entry) => entry.action === 'error' && entry.tool === 'ctx_get');
      // 10 failures above (the oversized id and missing id fail validation before the artifactId is known).
      expect(errors).toHaveLength(10);
      const notFound = errors.find((entry) => entry.detail && (entry.detail as any).errorCode === 'NOT_FOUND');
      expect(notFound).toMatchObject({ outcome: 'error', artifactId: 'art_doesnotexist' });
      const outOfRange = errors.find((entry) => entry.detail && (entry.detail as any).errorCode === 'INVALID_ARGUMENT' && entry.artifactId === artifactId);
      expect(outOfRange).toBeDefined();
      for (const entry of errors) expect(entry.sessionId).toBe('session_1');
    } finally {
      await r.close();
    }
  });

  it('does not write retrieved ledger entries when ledgerRetrieval is false', async () => {
    const r = await rig({ ledgerRetrieval: false });
    try {
      const seeded = await seedIngest(r.reader, {
        workspaceId: WS,
        sessionId: 'session_1',
        source: { kind: 'tool', name: 'read', callId: 'c1' },
        content: textContent(['hello']),
      });
      const result = await callTool(r.ctx, 'ctx_get', { artifactId: seeded.artifact.id }, makeExec(r.agent));
      expect(result.value.text).toBe('hello');
      expect((await r.reader.ledger(WS)).filter((entry) => entry.action === 'retrieved')).toHaveLength(0);
    } finally {
      await r.close();
    }
  });
});

describe('ctx_resume', () => {
  it('saves the session checkpoint with core revision semantics and writes no duplicate ledger entry', async () => {
    const r = await rig();
    try {
      const artifactId = 'art_evidence_1';
      const save = await callTool(
        r.ctx,
        'ctx_resume',
        {
          action: 'save',
          title: '  Checkout flow  ',
          items: [
            { kind: 'goal', text: 'Ship the checkout flow', evidence: [{ artifactId, blockIndex: 0, start: 10, end: 40, note: 'plan' }] },
            { id: 'decision-1', kind: 'decision', text: 'Use the durable SQLite store' },
            { kind: 'fact', text: 'Store tests pass' },
            { kind: 'next-step', text: 'Run the live walk' },
            { kind: 'open-question', text: 'TBD retention' },
          ],
        },
        makeExec(r.agent),
      );
      expect(save.value).toMatchObject({
        ok: true,
        action: 'save',
        revision: 1,
        itemCount: 5,
        title: 'Checkout flow',
      });
      expect(save.value.checkpointId).toMatch(/^ckpt_/);
      expect(typeof save.value.updatedAt).toBe('string');
      expect(save.value.totalChars).toBeGreaterThan(0);
      expect(save.value.found).toBeUndefined();
      expect(save.text).toContain('Checkpoint saved');
      expect(save.text).toContain('revision=1');
      expect(save.text).toContain('title: Checkout flow');

      const stored = await r.reader.checkpoint(WS, 'session_1');
      expect(stored).not.toBeNull();
      expect(stored?.revision).toBe(1);
      expect(stored?.sessionId).toBe('session_1');
      expect(stored?.items.map((item) => item.id)).toEqual(['item-1', 'decision-1', 'item-3', 'item-4', 'item-5']);
      expect(stored?.items[0]?.text).toBe('Ship the checkout flow');
      expect(stored?.items[0]?.evidence).toEqual([{ artifactId, blockIndex: 0, start: 10, end: 40, note: 'plan' }]);
      const ledger = await r.reader.ledger(WS);
      expect(ledger.filter((entry) => entry.action === 'checkpoint-saved')).toHaveLength(1);
      // The adapter adds no duplicate 'saved' fact; only core's checkpoint-saved exists for this save.
      expect(ledger.filter((entry) => entry.action === 'retrieved')).toHaveLength(0);
      expect(ledger.filter((entry) => entry.action === 'error')).toHaveLength(0);

      // Omitting expectedRevision auto-advances from the latest revision (race-safe).
      const second = await callTool(
        r.ctx,
        'ctx_resume',
        { action: 'save', items: [{ kind: 'goal', text: 'Second revision goal' }] },
        makeExec(r.agent),
      );
      expect(second.value.revision).toBe(2);
      expect(second.value.title).toBeUndefined();
      const latest = await r.reader.checkpoint(WS, 'session_1');
      expect(latest?.revision).toBe(2);
      expect(latest?.previousCheckpointId).toBe(stored?.id);

      // Explicit expectedRevision must match the latest.
      const third = await callTool(
        r.ctx,
        'ctx_resume',
        { action: 'save', expectedRevision: 2, items: [{ kind: 'fact', text: 'Third revision fact' }] },
        makeExec(r.agent),
      );
      expect(third.value.revision).toBe(3);
    } finally {
      await r.close();
    }
  });

  it('rejects a stale expectedRevision with CONFLICT, latestRevision detail and an unchanged checkpoint', async () => {
    const r = await rig();
    try {
      await callTool(r.ctx, 'ctx_resume', { action: 'save', items: [{ kind: 'goal', text: 'v1' }] }, makeExec(r.agent));
      await callTool(r.ctx, 'ctx_resume', { action: 'save', items: [{ kind: 'goal', text: 'v2' }] }, makeExec(r.agent));

      const error = await expectAdapterError(
        callTool(r.ctx, 'ctx_resume', { action: 'save', expectedRevision: 1, items: [{ kind: 'goal', text: 'stale' }] }, makeExec(r.agent)),
        'CONFLICT',
        /latest stored revision is 2/,
      );
      expect(error.message).toContain('ctx_resume({ action: "load" })');
      expect(error.message).toContain('expectedRevision: 2');

      const latest = await r.reader.checkpoint(WS, 'session_1');
      expect(latest?.revision).toBe(2);
      expect(latest?.items[0]?.text).toBe('v2');

      const errors = (await r.reader.ledger(WS)).filter((entry) => entry.action === 'error');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        action: 'error',
        outcome: 'error',
        tool: 'ctx_resume',
        sessionId: 'session_1',
        detail: { errorCode: 'CONFLICT', latestRevision: 2 },
      });

      // On a session with no checkpoint yet, an out-of-range expectedRevision reports that fact.
      const fresh = makeAgent('session_fresh', { cwd: r.temp.dir });
      await expectAdapterError(
        callTool(r.ctx, 'ctx_resume', { action: 'save', expectedRevision: 5, items: [{ kind: 'goal', text: 'x' }] }, makeExec(fresh)),
        'CONFLICT',
        /no checkpoint exists/,
      );
      const freshErrors = (await r.reader.ledger(WS, { sessionId: 'session_fresh' })).filter((entry) => entry.action === 'error');
      expect(freshErrors[0]?.detail).toMatchObject({ errorCode: 'CONFLICT', latestRevision: null });

      // expectedRevision: 0 is accepted when no checkpoint exists yet.
      const zero = await callTool(
        r.ctx,
        'ctx_resume',
        { action: 'save', expectedRevision: 0, items: [{ kind: 'goal', text: 'first' }] },
        makeExec(fresh),
      );
      expect(zero.value.revision).toBe(1);
    } finally {
      await r.close();
    }
  });

  it('validates save arguments and item/total bounds without writing anything', async () => {
    const r = await rig();
    try {
      const base = { action: 'save' };
      const cases: Array<{ args: unknown; pattern: RegExp }> = [
        { args: { ...base }, pattern: /"items" is required/ },
        { args: { ...base, items: 'nope' }, pattern: /"items" is required for action "save" and must be an array/ },
        { args: { ...base, items: [] }, pattern: /must contain 1-100 items/ },
        { args: { ...base, items: Array.from({ length: RESUME_MAX_ITEMS + 1 }, () => ({ kind: 'goal', text: 'x' })) }, pattern: /the limit is 100/ },
        { args: { ...base, items: [{ kind: 'goal', text: '   ' }] }, pattern: /text must be a non-empty string/ },
        { args: { ...base, items: [{ kind: 'goal', text: 'x'.repeat(RESUME_MAX_ITEM_CHARS + 1) }] }, pattern: /the limit is 2000/ },
        { args: { ...base, items: [{ kind: 'bogus', text: 'x' }] }, pattern: /kind must be one of/ },
        { args: { ...base, items: [{ kind: 'goal' }] }, pattern: /text is required/ },
        { args: { ...base, items: [{ kind: 'goal', text: 'x', extra: 1 }] }, pattern: /unknown argument\(s\) "extra"/ },
        { args: { ...base, items: [{ kind: 'goal', text: 'x', id: 'a' }, { kind: 'goal', text: 'y', id: 'a' }] }, pattern: /"a" is duplicated/ },
        { args: { ...base, items: [{ kind: 'goal', text: 'x', id: 'item-2' }, { kind: 'fact', text: 'y' }] }, pattern: /"item-2" is duplicated/ },
        { args: { ...base, title: 't'.repeat(201), items: [{ kind: 'goal', text: 'x' }] }, pattern: /"title" is 201 characters; the limit is 200/ },
        {
          args: { ...base, items: [{ kind: 'goal', text: 'x', evidence: [{ artifactId: '' }] }] },
          pattern: /evidence\[0\]\.artifactId is required/,
        },
        {
          args: { ...base, items: [{ kind: 'goal', text: 'x', evidence: [{ artifactId: 'art_1', start: 10, end: 5 }] }] },
          pattern: /end \(5\) must be greater than or equal to start \(10\)/,
        },
        {
          args: { ...base, items: [{ kind: 'goal', text: 'x', evidence: [{ artifactId: 'art_1', start: -1 }] }] },
          pattern: /"start" must be a non-negative integer/,
        },
        {
          args: { ...base, items: [{ kind: 'goal', text: 'x', evidence: Array.from({ length: 9 }, () => ({ artifactId: 'art_1' })) }] },
          pattern: /the limit is 8 per item/,
        },
        {
          args: { ...base, items: [{ kind: 'goal', text: 'x', evidence: [{ artifactId: 'art_1', note: 'n'.repeat(501) }] }] },
          pattern: /note is 501 characters; the limit is 500/,
        },
        {
          // 9 items x 2000 chars = 18000 > 16000.
          args: { ...base, items: Array.from({ length: 9 }, () => ({ kind: 'goal', text: 'x'.repeat(2000) })) },
          pattern: new RegExp(`the limit is ${RESUME_MAX_TOTAL_CHARS}`),
        },
        { args: { ...base, expectedRevision: -1, items: [{ kind: 'goal', text: 'x' }] }, pattern: /"expectedRevision" must be a non-negative integer/ },
        { args: { action: 'clear' }, pattern: /"action" must be one of/ },
        { args: { ...base, items: [{ kind: 'goal', text: 'x' }], sessionId: 'other_session' }, pattern: /unknown argument\(s\) "sessionId"/ },
        { args: { ...base, items: [{ kind: 'goal', text: 'x' }], workspaceId: 'ws_other' }, pattern: /unknown argument\(s\) "workspaceId"/ },
      ];
      for (const [index, entry] of cases.entries()) {
        await expectAdapterError(
          callTool(r.ctx, 'ctx_resume', entry.args, makeExec(r.agent, { callId: `bad_${index}` })),
          'INVALID_ARGUMENT',
          entry.pattern,
        );
      }
      expect(await r.reader.checkpoint(WS, 'session_1')).toBeNull();
      expect((await r.reader.ledger(WS)).filter((entry) => entry.action === 'error')).toHaveLength(cases.length);
      expect((await r.reader.ledger(WS)).filter((entry) => entry.action === 'checkpoint-saved')).toHaveLength(0);
    } finally {
      await r.close();
    }
  });

  it('loads the latest checkpoint with bounded text/evidence and a retrieved ledger entry', async () => {
    const r = await rig();
    try {
      const notFound = await callTool(r.ctx, 'ctx_resume', { action: 'load' }, makeExec(r.agent));
      expect(notFound.value).toEqual({ ok: true, action: 'load', found: false });
      expect(notFound.text).toContain('No checkpoint has been saved');
      let ledger = await r.reader.ledger(WS);
      expect(ledger.filter((entry) => entry.action === 'retrieved')).toHaveLength(1);
      expect(ledger.find((entry) => entry.action === 'retrieved')?.detail).toMatchObject({ kind: 'checkpoint-load', found: false, truncated: false });

      const first = await callTool(
        r.ctx,
        'ctx_resume',
        {
          action: 'save',
          title: 'Resume test',
          items: [
            { kind: 'goal', text: 'Goal marker: finish the adapter', evidence: [{ artifactId: 'art_aaa', blockIndex: 0, start: 0, end: 12, note: 'goal evidence' }] },
            { kind: 'decision', text: 'Decision text' },
            { kind: 'fact', text: 'Fact text' },
            { kind: 'next-step', text: 'Next step text' },
            { kind: 'open-question', text: 'Open question text' },
          ],
        },
        makeExec(r.agent),
      );
      const loaded = await callTool(r.ctx, 'ctx_resume', { action: 'load' }, makeExec(r.agent));
      expect(loaded.value).toMatchObject({
        ok: true,
        action: 'load',
        found: true,
        checkpointId: first.value.checkpointId,
        revision: 1,
        title: 'Resume test',
        itemCount: 5,
        truncated: false,
        omittedItems: 0,
      });
      expect(loaded.value.items.map((item: any) => item.kind)).toEqual(['goal', 'decision', 'fact', 'next-step', 'open-question']);
      expect(loaded.value.items[0].text).toBe('Goal marker: finish the adapter');
      expect(loaded.value.items[0].evidence).toEqual([{ artifactId: 'art_aaa', blockIndex: 0, start: 0, end: 12, note: 'goal evidence' }]);
      expect(loaded.text).toContain('Tessera checkpoint');
      expect(loaded.text).toContain('Goal marker: finish the adapter');
      expect(loaded.text).toContain('evidence: artifact=art_aaa block=0 offsets 0..12');
      expect(loaded.text).toContain('rev 1');

      // includeEvidence:false omits evidence from the value and render.
      const noEvidence = await callTool(r.ctx, 'ctx_resume', { action: 'load', includeEvidence: false }, makeExec(r.agent));
      expect(noEvidence.value.items[0].evidence).toBeUndefined();
      expect(noEvidence.text).not.toContain('evidence:');
      expect(noEvidence.value.found).toBe(true);

      ledger = await r.reader.ledger(WS);
      const retrieved = ledger.filter((entry) => entry.action === 'retrieved' && (entry.detail as any).kind === 'checkpoint-load');
      expect(retrieved).toHaveLength(3);
      const loadedEntry = retrieved[1];
      expect(loadedEntry).toMatchObject({
        action: 'retrieved',
        outcome: 'ok',
        sessionId: 'session_1',
        principalId: 'dsh',
        detail: { kind: 'checkpoint-load', found: true, revision: 1, truncated: false, itemCount: 5, omittedItems: 0, includeEvidence: true },
      });
      expect(loadedEntry?.displayedBytes).toBeGreaterThan(0);
      expect(loadedEntry?.retrievalTokensEstimate).toBe(Math.ceil((loadedEntry?.displayedBytes ?? 0) / 4));
      expect(loadedEntry?.avoidedTokensEstimate).toBeUndefined();
    } finally {
      await r.close();
    }
  });

  it('bounds load output to maxChars, truncates the boundary item, and reports omittedItems/truncated', async () => {
    const r = await rig();
    try {
      const items = [0, 1, 2, 3].map((index) => ({ kind: 'fact', text: `fact-${index} ${'f'.repeat(1490)}` }));
      await callTool(r.ctx, 'ctx_resume', { action: 'save', items }, makeExec(r.agent));
      // maxChars 10 clamps to the 500 floor; the first item is cut at the boundary.
      const bounded = await callTool(r.ctx, 'ctx_resume', { action: 'load', maxChars: 10 }, makeExec(r.agent));
      expect(bounded.value.truncated).toBe(true);
      expect(bounded.value.itemCount).toBe(4);
      expect(bounded.value.items).toHaveLength(1);
      expect(bounded.value.omittedItems).toBe(3);
      expect(bounded.value.totalChars).toBe(items.reduce((sum, item) => sum + item.text.length, 0));
      const firstText = bounded.value.items[0].text as string;
      expect(firstText.length).toBe(500);
      expect(firstText.endsWith('…')).toBe(true);
      expect(bounded.text).toContain('truncated');
      expect(bounded.text).toContain('item(s) omitted');
      const lastEntry = (await r.reader.ledger(WS)).filter((entry) => entry.action === 'retrieved').at(-1);
      expect(lastEntry?.detail).toMatchObject({ kind: 'checkpoint-load', found: true, truncated: true, itemCount: 1, omittedItems: 3 });

      // A large maxChars returns everything (clamped ceiling is 16000, larger than this checkpoint).
      const full = await callTool(r.ctx, 'ctx_resume', { action: 'load', maxChars: 16000 }, makeExec(r.agent));
      expect(full.value.truncated).toBe(false);
      expect(full.value.omittedItems).toBe(0);
      expect(full.value.items).toHaveLength(4);
      expect(full.value.items.map((item: any) => item.text)).toEqual(items.map((item) => item.text));
    } finally {
      await r.close();
    }
  });

  it('lists the latest checkpoint as bounded previews (D8: no history) and never exposes evidence', async () => {
    const r = await rig();
    try {
      const empty = await callTool(r.ctx, 'ctx_resume', { action: 'list' }, makeExec(r.agent));
      expect(empty.value).toEqual({ ok: true, action: 'list', found: false });
      expect(empty.text).toContain('Nothing to list');

      const longText = `long-item ${'p'.repeat(300)}`;
      await callTool(
        r.ctx,
        'ctx_resume',
        {
          action: 'save',
          title: 'List test',
          items: [
            { kind: 'goal', text: longText, evidence: [{ artifactId: 'art_1' }] },
            { kind: 'next-step', text: 'short' },
            { kind: 'fact', text: 'fact one' },
          ],
        },
        makeExec(r.agent),
      );
      await callTool(r.ctx, 'ctx_resume', { action: 'save', items: [{ kind: 'goal', text: 'latest goal' }] }, makeExec(r.agent));

      const list = await callTool(r.ctx, 'ctx_resume', { action: 'list' }, makeExec(r.agent));
      expect(list.value).toMatchObject({ ok: true, action: 'list', found: true, revision: 2, itemCount: 1, totalChars: 11, truncated: false, omittedItems: 0 });
      expect(list.value.items).toEqual([{ id: 'item-1', kind: 'goal', text: 'latest goal', charCount: 11 }]);
      expect(list.text).toContain('showing 1 item(s)');
      expect(list.text).not.toContain('evidence');

      // Save a large checkpoint (still latest revision 3) and list with the 500 floor to exercise list paging.
      const many = Array.from({ length: 6 }, (_, index) => ({ kind: 'fact', text: `entry-${index} ${'q'.repeat(150)}` }));
      await callTool(r.ctx, 'ctx_resume', { action: 'save', items: many }, makeExec(r.agent));
      const boundedList = await callTool(r.ctx, 'ctx_resume', { action: 'list', maxChars: 500 }, makeExec(r.agent));
      expect(boundedList.value.truncated).toBe(true);
      expect(boundedList.value.omittedItems).toBeGreaterThan(0);
      expect(boundedList.value.items.length).toBeLessThan(6);
      for (const item of boundedList.value.items) {
        expect(item.text.length).toBeLessThanOrEqual(161);
        expect(item.charCount).toBeGreaterThanOrEqual(item.text.length);
      }
      expect(boundedList.text.length).toBeLessThan(1400);
      const listEntry = (await r.reader.ledger(WS)).filter((entry) => entry.action === 'retrieved' && (entry.detail as any).kind === 'checkpoint-list').at(-1);
      expect(listEntry?.detail).toMatchObject({ kind: 'checkpoint-list', found: true, revision: 3, truncated: true });
    } finally {
      await r.close();
    }
  });

  it('keeps checkpoints session-private: another session cannot load/list or overwrite them', async () => {
    const r = await rig();
    try {
      await callTool(
        r.ctx,
        'ctx_resume',
        { action: 'save', title: 'Private', items: [{ kind: 'goal', text: 'session_1 secret goal' }] },
        makeExec(r.agent),
      );
      const other = makeAgent('session_2', { cwd: r.temp.dir });
      const loadOther = await callTool(r.ctx, 'ctx_resume', { action: 'load' }, makeExec(other));
      expect(loadOther.value).toEqual({ ok: true, action: 'load', found: false });
      const listOther = await callTool(r.ctx, 'ctx_resume', { action: 'list' }, makeExec(other));
      expect(listOther.value).toEqual({ ok: true, action: 'list', found: false });
      // The other session starts its own revision 1 and cannot see session_1's items.
      const saveOther = await callTool(r.ctx, 'ctx_resume', { action: 'save', items: [{ kind: 'goal', text: 'session_2 goal' }] }, makeExec(other));
      expect(saveOther.value.revision).toBe(1);
      const loadMine = await callTool(r.ctx, 'ctx_resume', { action: 'load' }, makeExec(r.agent));
      expect(loadMine.value.items[0].text).toBe('session_1 secret goal');
      expect(loadMine.value.revision).toBe(1);
      expect((await r.reader.checkpoint(WS, 'session_2'))?.items[0]?.text).toBe('session_2 goal');
    } finally {
      await r.close();
    }
  });

  it('requires action and rejects save-only/load-only argument combinations in both directions', async () => {
    const r = await rig();
    try {
      // `action` is required: a missing action never silently defaults to "load".
      for (const args of [{}, { items: [{ kind: 'goal', text: 'x' }] }, { maxChars: 6000 }]) {
        await expectAdapterError(
          callTool(r.ctx, 'ctx_resume', args, makeExec(r.agent)),
          'INVALID_ARGUMENT',
          /"action" is required and must be one of "save", "load", "list"/,
        );
      }
      expect(await r.reader.checkpoint(WS, 'session_1')).toBeNull();

      for (const action of ['load', 'list'] as const) {
        await expectAdapterError(
          callTool(r.ctx, 'ctx_resume', { action, items: [{ kind: 'goal', text: 'x' }] }, makeExec(r.agent)),
          'INVALID_ARGUMENT',
          /only valid with action: "save"/,
        );
        await expectAdapterError(
          callTool(r.ctx, 'ctx_resume', { action, expectedRevision: 1 }, makeExec(r.agent)),
          'INVALID_ARGUMENT',
          /only valid with action: "save"/,
        );
        await expectAdapterError(
          callTool(r.ctx, 'ctx_resume', { action, title: 'x' }, makeExec(r.agent)),
          'INVALID_ARGUMENT',
          /only valid with action: "save"/,
        );
      }
      // load/list-only args are rejected for save (never silently ignored).
      for (const extra of [{ maxChars: 1000 }, { includeEvidence: false }, { maxChars: 1000, includeEvidence: true }]) {
        await expectAdapterError(
          callTool(r.ctx, 'ctx_resume', { action: 'save', items: [{ kind: 'goal', text: 'x' }], ...extra }, makeExec(r.agent)),
          'INVALID_ARGUMENT',
          /"maxChars" and "includeEvidence" are only valid with action: "load" or "list"/,
        );
      }
      expect(await r.reader.checkpoint(WS, 'session_1')).toBeNull();
      await expectAdapterError(
        callTool(r.ctx, 'ctx_resume', { action: 'load', maxChars: 'lots' }, makeExec(r.agent)),
        'INVALID_ARGUMENT',
        /"maxChars" must be an integer/,
      );
      await expectAdapterError(
        callTool(r.ctx, 'ctx_resume', { action: 'load', includeEvidence: 'yes' }, makeExec(r.agent)),
        'INVALID_ARGUMENT',
        /"includeEvidence" must be a boolean/,
      );
      // list accepts includeEvidence (validated, unused) and still enforces its type.
      const listWithFlag = await callTool(r.ctx, 'ctx_resume', { action: 'list', includeEvidence: false }, makeExec(r.agent));
      expect(listWithFlag.value).toEqual({ ok: true, action: 'list', found: false });
      await expectAdapterError(
        callTool(r.ctx, 'ctx_resume', { action: 'list', includeEvidence: 'no' }, makeExec(r.agent)),
        'INVALID_ARGUMENT',
        /"includeEvidence" must be a boolean/,
      );
      // No delete/clear action exists in v1.
      await expectAdapterError(callTool(r.ctx, 'ctx_resume', { action: 'delete' }, makeExec(r.agent)), 'INVALID_ARGUMENT', /"action" must be one of/);
      // Every rejected call after scope resolution wrote exactly one error ledger entry (3 + 6 + 3 + 2 + 1 + 1 = 16).
      const errors = (await r.reader.ledger(WS)).filter((entry) => entry.action === 'error' && entry.tool === 'ctx_resume');
      expect(errors).toHaveLength(16);
      expect(await r.reader.checkpoint(WS, 'session_1')).toBeNull();
    } finally {
      await r.close();
    }
  });

  it('caps evidence per item (8) and in total (32) when loading externally-written checkpoints', async () => {
    const r = await rig({ adminTools: true });
    try {
      // Seed a checkpoint directly through the store with heavier evidence than the tool allows.
      await seedCheckpoint(r.reader, {
        workspaceId: WS,
        sessionId: 'session_ext',
        items: Array.from({ length: 5 }, (_, index) => ({
          id: `ext-${index}`,
          kind: 'fact' as const,
          text: `external fact ${index}`,
          evidence: Array.from({ length: 10 }, (_, ev) => ({ artifactId: `art_ext_${index}_${ev}`, blockIndex: 0, start: 0, end: 4 })),
        })),
      });
      const extAgent = makeAgent('session_ext', { cwd: r.temp.dir });
      const loaded = await callTool(r.ctx, 'ctx_resume', { action: 'load' }, makeExec(extAgent));
      expect(loaded.value.items).toHaveLength(5);
      for (const item of loaded.value.items) expect((item.evidence ?? []).length).toBeLessThanOrEqual(8);
      const totalEvidence = loaded.value.items.reduce((sum: number, item: any) => sum + (item.evidence?.length ?? 0), 0);
      expect(totalEvidence).toBe(RESUME_TOTAL_EVIDENCE);
      // 5 items x 10 refs = 50; 32 returned, 18 omitted (2/item over the per-item cap + 8 over the total cap).
      expect(loaded.value.evidenceOmitted).toBe(18);
      expect(loaded.text).toContain('18 evidence reference(s) omitted');
    } finally {
      await r.close();
    }
  });

  it('does not write checkpoint retrieval ledger entries when ledgerRetrieval is false (core save still records)', async () => {
    const r = await rig({ ledgerRetrieval: false });
    try {
      await callTool(r.ctx, 'ctx_resume', { action: 'save', items: [{ kind: 'goal', text: 'x' }] }, makeExec(r.agent));
      const load = await callTool(r.ctx, 'ctx_resume', { action: 'load' }, makeExec(r.agent));
      expect(load.value.found).toBe(true);
      await callTool(r.ctx, 'ctx_resume', { action: 'list' }, makeExec(r.agent));
      const ledger = await r.reader.ledger(WS);
      expect(ledger.filter((entry) => entry.action === 'retrieved')).toHaveLength(0);
      expect(ledger.filter((entry) => entry.action === 'checkpoint-saved')).toHaveLength(1);
    } finally {
      await r.close();
    }
  });
});

describe('workspace override in tool scope', () => {
  it('uses a configured workspaceId override instead of cwd derivation and records it', async () => {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    applyTo(ctx, { dataDir: temp.dir, workspaceId: 'ws_override_x' });
    const reader = await openReader(temp.dir);
    try {
      const agent = makeAgent('session_1', { cwd: temp.dir });
      await seedIngest(reader, {
        workspaceId: 'ws_override_x',
        sessionId: 'session_1',
        source: { kind: 'tool', name: 'read', callId: 'c1' },
        content: textContent(['override marker text']),
      });
      const result = await callTool(ctx, 'ctx_search', { query: 'override' }, makeExec(agent));
      expect(result.value.workspaceId).toBe('ws_override_x');
      expect(result.value.hitCount).toBe(1);
      const entry = (await reader.ledger('ws_override_x')).find((ledgerEntry) => ledgerEntry.action === 'search');
      expect(entry?.workspaceId).toBe('ws_override_x');
      // The cwd-derived workspace (if it were used) would be a different id and must stay empty.
      const derived = expectedWorkspaceId(temp.dir);
      expect(derived).not.toBe('ws_override_x');
      expect(await reader.ledger(derived)).toHaveLength(0);
    } finally {
      await ctx.dispose();
      await reader.close();
      temp.cleanup();
    }
  });
});
