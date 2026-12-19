import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../src/config.js';
import { measureToolSchemaCosts } from '../src/schema-cost.js';
import {
  callTool,
  failureResponse,
  FakeContext,
  applyTo,
  installFetchStub,
  invokeCreated,
  invokePost,
  makeAgent,
  makeExec,
  makeTempDir,
  okResponse,
  openReader,
  remoteCheckpoint,
  remoteGetResult,
  remoteSearchResult,
  textResult,
  waitFor,
  type StubCall,
  type StubHandler,
} from './harness.js';

const WS = 'ws_test';

async function expectError(promise: Promise<unknown>, code: string, pattern?: RegExp): Promise<Error & { code: string }> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  const error = caught as Error & { code?: string };
  expect(error.code).toBe(code);
  if (pattern !== undefined) expect(error.message).toMatch(pattern);
  return error as Error & { code: string };
}

describe('activation, degraded store and lifecycle', () => {
  it('degrades on a local store-open failure instead of failing activation: tools return UNAVAILABLE, hooks no-op, close succeeds', async () => {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    const dataDir = join(temp.dir, 'blocked-by-a-file');
    // A regular file where the store directory must be created makes store open fail.
    const { writeFileSync } = await import('node:fs');
    writeFileSync(dataDir, 'not a directory', 'utf8');
    applyTo(ctx, { dataDir, workspaceId: WS, adminTools: true });
    const agent = makeAgent('session_1', { cwd: temp.dir });
    try {
      expect(ctx.registered.map((tool) => tool.name)).toEqual(['ctx_search', 'ctx_get', 'ctx_resume', 'ctx_stats', 'ctx_doctor', 'ctx_purge']);
      expect(ctx.warnings.some((warning) => warning.includes('local store is unavailable'))).toBe(true);
      expect(ctx.infos.some((line) => line.includes('DEGRADED'))).toBe(true);

      await expectError(callTool(ctx, 'ctx_search', { query: 'x' }, makeExec(agent)), 'UNAVAILABLE', /local Tessera store is unavailable/);
      await expectError(callTool(ctx, 'ctx_get', { artifactId: 'art_x' }, makeExec(agent)), 'UNAVAILABLE', /local Tessera store is unavailable/);
      await expectError(callTool(ctx, 'ctx_resume', { action: 'load' }, makeExec(agent)), 'UNAVAILABLE', /local Tessera store is unavailable/);
      await expectError(callTool(ctx, 'ctx_stats', {}, makeExec(agent)), 'UNAVAILABLE', /local Tessera store is unavailable/);
      await expectError(callTool(ctx, 'ctx_purge', { everything: true }, makeExec(agent)), 'UNAVAILABLE', /local Tessera store is unavailable/);

      // Capture and resume hooks are safe no-ops; agent creation still succeeds.
      const decision = { kind: 'accept' as const };
      const captured = await invokePost(ctx, makeExec(agent, { name: 'pwsh', callId: 'c1' }), textResult('x'.repeat(6000)), { decision });
      expect(captured.returned).toBe(decision);
      const resumeAgent = makeAgent('session_1', { cwd: temp.dir });
      await expect(invokeCreated(ctx, { agent: resumeAgent, source: 'resume' })).resolves.toBeUndefined();
      expect(resumeAgent.injected).toEqual([]);

      const doctor = await callTool(ctx, 'ctx_doctor', {}, makeExec(agent));
      expect(doctor.value.ok).toBe(false);
      const failing = doctor.value.checks.filter((check: any) => !check.ok);
      expect(failing.length).toBeGreaterThan(0);
      expect(failing.some((check: any) => /^store/.test(check.name))).toBe(true);
      expect(doctor.text).toContain('Tessera doctor: DEGRADED');

      // Closing a degraded plugin is safe and idempotent.
      const closeDispose = ctx.effects[0]!.dispose;
      expect(ctx.effects[0]?.label).toBe('tessera-dsh.close');
      await closeDispose();
      await closeDispose();
      await ctx.dispose();
      expect(ctx.disposeErrors).toEqual([]);
      expect(ctx.registered).toEqual([]);
      expect(ctx.listeners).toEqual([]);
      expect(ctx.warnings.filter((warning) => warning.includes('close failed'))).toEqual([]);
    } finally {
      await ctx.dispose();
      temp.cleanup();
    }
  });

  it('fails activation on invalid config before creating the store or registering anything', () => {
    const temp = makeTempDir();
    try {
      for (const [config, pattern] of [
        [{ dataDir: join(temp.dir, 'never'), adminTools: 'yes' }, /config\.adminTools must be a boolean/],
        [{ dataDir: join(temp.dir, 'never'), captureMinChars: 10 }, /config\.captureMinChars must be between/],
        [{ dataDir: join(temp.dir, 'never'), remoteUrl: 'not a url', remoteToken: 't' }, /config\.remoteUrl/],
        [{ dataDir: join(temp.dir, 'never'), replacePtcNested: true }, /replacePtcNested requires capturePtcNested/],
        [{ dataDir: join(temp.dir, 'never'), resumeNoteOnCompaction: true }, /resumeNoteOnCompaction=true is not supported/],
      ] as const) {
        const ctx = new FakeContext();
        let caught: unknown;
        try {
          applyTo(ctx, config);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(ConfigError);
        expect((caught as Error).message).toMatch(pattern);
        expect(ctx.registered).toEqual([]);
        expect(ctx.listeners).toEqual([]);
        expect(ctx.effects).toEqual([]);
      }
      expect(existsSync(join(temp.dir, 'never'))).toBe(false);
    } finally {
      temp.cleanup();
    }
  });

  it('warns about unknown config keys but activates normally, and reports them in ctx_doctor', async () => {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    applyTo(ctx, { dataDir: temp.dir, workspaceId: WS, observationDir: 'C:\\old', somethingNew: 1, adminTools: true });
    const reader = await openReader(temp.dir);
    const agent = makeAgent('session_1', { cwd: temp.dir });
    try {
      expect(ctx.warnings.some((warning) => warning.includes('ignoring unknown config key(s): observationDir, somethingNew'))).toBe(true);
      expect(ctx.infos[0]).toContain('tessera-dsh applied:');
      expect(ctx.infos[0]).toContain('tools=ctx_search,ctx_get,ctx_resume,ctx_stats,ctx_doctor,ctx_purge');
      // Apply-time P-06 schema measurement covers exactly the registered tool surface.
      const measured = measureToolSchemaCosts(ctx.registered);
      expect(measured.tools.map((cost) => cost.name)).toEqual([
        'ctx_search', 'ctx_get', 'ctx_resume', 'ctx_stats', 'ctx_doctor', 'ctx_purge',
      ]);
      expect(ctx.infos[0]).toContain(`schemaBytes=${measured.totalBytes}`);
      expect(ctx.infos[0]).toContain(`schemaTokens~${measured.totalEstimatedTokens}`);
      expect(measured.totalBytes).toBeGreaterThan(0);
      expect(measured.totalEstimatedTokens).toBe(Math.ceil(measured.totalBytes / 4));
      const doctor = await callTool(ctx, 'ctx_doctor', {}, makeExec(agent));
      const configCheck = doctor.value.checks.find((check: any) => check.name === 'config');
      expect(configCheck?.ok).toBe(true);
      expect(configCheck?.detail).toContain('unknownKeys=observationDir,somethingNew');
      const applyEvent = doctor.value.events.find((event: any) => event.kind === 'plugin/apply');
      expect(applyEvent).toBeDefined();
      expect(applyEvent.summary).toContain('plugin=@agenticos/tessera-dsh');
      expect(applyEvent.summary).toContain('mode=local');
      expect(applyEvent.summary).not.toContain('secret');
      expect(typeof applyEvent.summary).toBe('string');
      expect(applyEvent.summary.length).toBeLessThanOrEqual(240);
    } finally {
      await ctx.dispose();
      await reader.close();
      temp.cleanup();
    }
  });

  it('drains in-flight background writes on close, runs the close effect last, and is idempotent', async () => {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    applyTo(ctx, { dataDir: temp.dir, workspaceId: WS });
    const reader = await openReader(temp.dir);
    try {
      // The listener signature is synchronous; the usage ledger write is scheduled in the background.
      const event = {
        type: 'assistant/message',
        seq: 1,
        data: {
          turn: 1, step: 1, usage: { inputTokens: 11, outputTokens: 4 },
          stream: [], message: { source: { kind: 'model', provider: 'mock', model: 'mock-1' } },
        },
      };
      ctx.sessionEvent().listener({ id: 'session_1', header: { id: 'session_1', cwd: temp.dir } }, event);
      // Unload immediately: effects unregister listeners/tools first and run close last, draining in-flight work.
      await ctx.dispose();
      expect(ctx.disposeErrors).toEqual([]);
      expect(ctx.registered).toEqual([]);
      expect(ctx.listeners).toEqual([]);
      const usage = (await reader.ledger(WS)).filter((entry) => entry.action === 'usage');
      expect(usage).toHaveLength(1);
      expect(usage[0]?.detail).toMatchObject({ source: 'assistant-message', inputTokens: 11, outputTokens: 4 });

      // Calling the close disposer twice is idempotent and never rejects.
      const second = new FakeContext();
      applyTo(second, { dataDir: temp.dir, workspaceId: WS });
      const closeDispose = second.effects[0]!.dispose;
      await closeDispose();
      await closeDispose();
      await second.dispose();
      expect(second.disposeErrors).toEqual([]);
    } finally {
      await reader.close();
      temp.cleanup();
    }
  });
});

describe('remote mode preserved (same tools/capture/resume; fail visibly vs fail open)', () => {
  function remoteSetup(handlers: Record<string, StubHandler>, config: Record<string, unknown> = {}) {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    const agent = makeAgent('session_1', { cwd: temp.dir });
    const stub = installFetchStub(handlers);
    const dataDir = join(temp.dir, 'local-data-ignored');
    applyTo(ctx, {
      workspaceId: WS,
      dataDir,
      remoteUrl: 'http://127.0.0.1:8797/prefix/',
      remoteToken: 'secret-token-value',
      remoteTimeoutMs: 300,
      ...config,
    });
    return {
      temp,
      ctx,
      agent,
      stub,
      dataDir,
      close: async () => {
        await ctx.dispose();
        temp.cleanup();
      },
    };
  }

  it('serves ctx_search/ctx_get/ctx_resume through the HTTP client, records ledger facts remotely and ignores the local data dir', async () => {
    const checkpoint = remoteCheckpoint({
      id: 'ckpt_remote_1',
      workspaceId: WS,
      sessionId: 'session_1',
      revision: 1,
      title: 'Remote checkpoint',
      items: [{ id: 'g1', kind: 'goal', text: 'Remote goal marker' }],
    });
    const handlers: Record<string, StubHandler> = {
      search: (body) => okResponse(remoteSearchResult([{
        artifactId: 'art_remote_1', snippet: 'alpha remote hit', tool: 'pwsh', callId: 'call_seed', sessionId: 'session_1',
      }])),
      get: (body) => okResponse(remoteGetResult({
        id: body.ref.artifactId, workspaceId: WS, text: 'A😀B-remote-text', tool: 'pwsh', callId: 'call_seed', sessionId: 'session_1',
      })),
      saveCheckpoint: (body) => okResponse({ ...checkpoint, revision: 1, items: body.items, title: body.title }),
      loadCheckpoint: (body) => okResponse(body.sessionId === 'session_1' ? checkpoint : null),
      record: (body) => okResponse({ id: 'ledger_remote', outcome: body.outcome ?? 'ok', at: '2026-12-18T00:00:00.000Z', ...body }),
      doctor: () => okResponse({ ok: true, service: 'tessera', apiVersion: 1, checks: [{ name: 'api-version', ok: true, detail: 'api 1' }] }),
    };
    const r = remoteSetup(handlers, { adminTools: true });
    try {
      // ctx_search: workspace scope sends the explicit scope; session scope adds sessionId.
      const search = await callTool(r.ctx, 'ctx_search', { query: 'alpha' }, makeExec(r.agent));
      expect(search.value.hitCount).toBe(1);
      expect(search.value.hits[0]).toMatchObject({ artifactId: 'art_remote_1', tool: 'pwsh', callId: 'call_seed' });
      const searchCall = r.stub.calls.find((call) => call.op === 'search')!;
      expect(searchCall.body).toEqual({ workspaceId: WS, query: 'alpha', limit: 8, maxSnippetChars: 400 });
      expect(searchCall.url).toBe('http://127.0.0.1:8797/prefix/v1/ops/search');
      expect(searchCall.authorization).toBe('Bearer secret-token-value');
      const searchRecord = await waitFor(async () => r.stub.calls.find((call) => call.op === 'record' && call.body.action === 'search'));
      expect(searchRecord.body).toMatchObject({
        workspaceId: WS, sessionId: 'session_1', principalId: 'dsh', action: 'search', outcome: 'ok',
        detail: { query: 'alpha', scope: 'workspace', hitCount: 1, truncated: false },
      });
      const sessionSearch = await callTool(r.ctx, 'ctx_search', { query: 'alpha', scope: 'session' }, makeExec(r.agent));
      expect(sessionSearch.value.hits[0].artifactId).toBe('art_remote_1');
      const sessionSearchBody = r.stub.calls.filter((call) => call.op === 'search').at(-1)?.body;
      expect(sessionSearchBody.sessionId).toBe('session_1');
      expect('scope' in sessionSearchBody).toBe(false);

      // ctx_get: code-point paging works against remote DTOs; range is one block.
      const got = await callTool(r.ctx, 'ctx_get', { artifactId: 'art_remote_1', maxChars: 500 }, makeExec(r.agent));
      expect(got.value.text).toBe('A😀B-remote-text');
      expect(got.value.blockType).toBe('text');
      const getCall = r.stub.calls.find((call) => call.op === 'get')!;
      expect(getCall.body).toEqual({ ref: { workspaceId: WS, artifactId: 'art_remote_1' }, range: { fromBlock: 0, toBlockExclusive: 1 } });
      const getRecord = await waitFor(async () => r.stub.calls.find((call) => call.op === 'record' && call.body.action === 'retrieved' && call.body.detail?.kind === undefined && call.body.detail?.blockType === 'text'));
      expect(getRecord.body).toMatchObject({ action: 'retrieved', outcome: 'ok', artifactId: 'art_remote_1', workspaceId: WS, sessionId: 'session_1' });
      expect(getRecord.body.displayedBytes).toBe(Buffer.byteLength('A😀B-remote-text', 'utf8'));

      // ctx_resume save/load: explicit scope, no adapter ledger entry for save, retrieved entry for load.
      const save = await callTool(r.ctx, 'ctx_resume', { action: 'save', title: 'Remote title', items: [{ kind: 'goal', text: 'Remote goal marker' }] }, makeExec(r.agent));
      expect(save.value).toMatchObject({ ok: true, action: 'save', revision: 1, itemCount: 1, title: 'Remote title' });
      const saveCall = r.stub.calls.find((call) => call.op === 'saveCheckpoint')!;
      expect(saveCall.body).toMatchObject({ workspaceId: WS, sessionId: 'session_1', principalId: 'dsh', title: 'Remote title', items: [{ kind: 'goal', text: 'Remote goal marker' }] });
      // expectedRevision was omitted by the model: the adapter read the latest revision (1) and passed it explicitly.
      expect(saveCall.body.expectedRevision).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(r.stub.calls.filter((call) => call.op === 'record' && call.body.action === 'checkpoint-saved')).toHaveLength(0);
      const load = await callTool(r.ctx, 'ctx_resume', { action: 'load' }, makeExec(r.agent));
      expect(load.value).toMatchObject({ ok: true, action: 'load', found: true, revision: 1, title: 'Remote checkpoint' });
      expect(load.value.items[0].text).toBe('Remote goal marker');
      expect(r.stub.calls.filter((call) => call.op === 'loadCheckpoint').at(-1)?.body).toEqual({ workspaceId: WS, sessionId: 'session_1' });
      const loadRecord = await waitFor(async () => r.stub.calls.find((call) => call.op === 'record' && call.body.action === 'retrieved' && call.body.detail?.kind === 'checkpoint-load'));
      expect(loadRecord.body.detail).toMatchObject({ kind: 'checkpoint-load', found: true, revision: 1, truncated: false });

      // Resume note loads the checkpoint through the client and injects the bounded note.
      await invokeCreated(r.ctx, { agent: r.agent, source: 'resume' });
      expect(r.agent.injected).toHaveLength(1);
      expect((r.agent.injected[0] as any).content[0].text).toContain('Remote goal marker');
      const noteRecord = await waitFor(async () => r.stub.calls.find((call) => call.op === 'record' && call.body.detail?.kind === 'resume-note'));
      expect(noteRecord.body).toMatchObject({ action: 'retrieved', outcome: 'ok', sessionId: 'session_1', workspaceId: WS });
      expect(noteRecord.body.detail).toMatchObject({ kind: 'resume-note', injected: true, found: true, source: 'resume', mode: 'remote' });

      // The local data dir is ignored in remote mode (nothing is created there).
      expect(existsSync(r.dataDir)).toBe(false);
      // The token never appears in logs, diagnostics, tool outputs or ledger records.
      const doctor = await callTool(r.ctx, 'ctx_doctor', { verbose: true }, makeExec(r.agent));
      expect(doctor.value.mode).toBe('remote');
      expect(doctor.value.remoteUrl).toBe('http://127.0.0.1:8797/prefix');
      expect(doctor.value.dataDir).toBe('');
      expect(doctor.value.ok).toBe(true);
      expect(JSON.stringify(doctor.value)).not.toContain('secret-token-value');
      expect(JSON.stringify(search.value)).not.toContain('secret-token-value');
      expect(JSON.stringify(r.stub.calls.filter((call) => call.op === 'record').map((call) => call.body))).not.toContain('secret-token-value');
      expect(ctxText(r.ctx)).not.toContain('secret-token-value');
      // All remote requests carry the bearer token.
      expect(r.stub.calls.every((call) => call.authorization === 'Bearer secret-token-value')).toBe(true);
    } finally {
      await r.close();
    }
  });

  it('fails visible retrieval with typed errors (and records error ledger entries), while capture/resume keep failing open', async () => {
    const calls: StubCall[] = [];
    const handlers: Record<string, StubHandler> = {
      search: () => Promise.reject(new TypeError('fetch failed')),
      get: () => Promise.reject(new TypeError('fetch failed')),
      loadCheckpoint: () => Promise.reject(new TypeError('fetch failed')),
      ingest: () => Promise.reject(new TypeError('fetch failed')),
      record: (body) => {
        calls.push({ op: 'record', body, url: '', authorization: null });
        return okResponse({ id: 'ledger_remote', outcome: body.outcome ?? 'ok', at: '2026-12-18T00:00:00.000Z', ...body });
      },
    };
    const r = remoteSetup(handlers);
    try {
      await expectError(callTool(r.ctx, 'ctx_search', { query: 'x' }, makeExec(r.agent)), 'UNAVAILABLE', /unreachable|fetch failed/i);
      await waitFor(async () => calls.find((call) => call.body.action === 'error' && call.body.tool === 'ctx_search'));
      const searchError = calls.find((call) => call.body.action === 'error' && call.body.tool === 'ctx_search')!.body;
      expect(searchError).toMatchObject({ outcome: 'error', workspaceId: WS, sessionId: 'session_1', detail: { errorCode: 'UNAVAILABLE', retryable: true } });

      await expectError(callTool(r.ctx, 'ctx_get', { artifactId: 'art_missing', maxChars: 500 }, makeExec(r.agent)), 'UNAVAILABLE');
      const getError = await waitFor(async () => calls.find((call) => call.body.action === 'error' && call.body.tool === 'ctx_get'));
      expect(getError.body).toMatchObject({ artifactId: 'art_missing', detail: { errorCode: 'UNAVAILABLE', retryable: true } });

      await expectError(callTool(r.ctx, 'ctx_resume', { action: 'save', items: [{ kind: 'goal', text: 'x' }] }, makeExec(r.agent)), 'UNAVAILABLE');
      const saveError = await waitFor(async () => calls.find((call) => call.body.action === 'error' && call.body.tool === 'ctx_resume'));
      expect(saveError.body).toMatchObject({ detail: { errorCode: 'UNAVAILABLE', retryable: true } });

      // Capture fails open: original decision preserved and a fallback ledger entry is attempted.
      const original = `REMOTE-DOWN ${'d'.repeat(6000)}`;
      const decision = { kind: 'accept' as const };
      const captured = await invokePost(r.ctx, makeExec(r.agent, { name: 'pwsh', callId: 'c_down' }), textResult(original), { decision });
      expect(captured.returned).toBe(decision);
      const fallback = await waitFor(async () => calls.find((call) => call.body.action === 'fallback'));
      expect(fallback.body).toMatchObject({ workspaceId: WS, sessionId: 'session_1', outcome: 'fallback', tool: 'pwsh', detail: { reason: 'ingest-failed', mode: 'remote' } });

      // Resume note fails open: creation succeeds, nothing injected, fallback retrieved entry attempted.
      const resumeAgent = makeAgent('session_2', { cwd: r.temp.dir });
      await expect(invokeCreated(r.ctx, { agent: resumeAgent, source: 'resume' })).resolves.toBeUndefined();
      expect(resumeAgent.injected).toEqual([]);
      const noteFallback = await waitFor(async () => calls.find((call) => call.body.action === 'retrieved' && call.body.detail?.kind === 'resume-note'));
      expect(noteFallback.body).toMatchObject({ outcome: 'fallback', sessionId: 'session_2', detail: { kind: 'resume-note', injected: false, found: false, failure: 'load-failed' } });
    } finally {
      await r.close();
    }
  });

  it('reacts to a remote checkpoint conflict by reading the latest revision and surfacing it', async () => {
    const calls: StubCall[] = [];
    const handlers: Record<string, StubHandler> = {
      loadCheckpoint: (body) => okResponse(body.sessionId === 'session_1' ? remoteCheckpoint({
        workspaceId: WS, sessionId: 'session_1', revision: 2, items: [{ id: 'g1', kind: 'goal', text: 'latest' }],
      }) : null),
      saveCheckpoint: () => failureResponse('CONFLICT', 'expected checkpoint revision 1, latest is 2', false, 409),
      record: (body) => {
        calls.push({ op: 'record', body, url: '', authorization: null });
        return okResponse({ id: 'ledger_remote', outcome: body.outcome ?? 'ok', at: '2026-12-18T00:00:00.000Z', ...body });
      },
    };
    const r = remoteSetup(handlers);
    try {
      const error = await expectError(
        callTool(r.ctx, 'ctx_resume', { action: 'save', expectedRevision: 1, items: [{ kind: 'goal', text: 'stale' }] }, makeExec(r.agent)),
        'CONFLICT',
        /latest stored revision is 2/,
      );
      expect(error.message).toContain('expectedRevision: 2');
      const conflictRecord = await waitFor(async () => calls.find((call) => call.body.action === 'error' && call.body.tool === 'ctx_resume'));
      expect(conflictRecord.body.detail).toMatchObject({ errorCode: 'CONFLICT', latestRevision: 2 });
      // Explicit expectedRevision skips the pre-load; the latest revision is read once on conflict.
      expect(r.stub.calls.filter((call) => call.op === 'loadCheckpoint')).toHaveLength(1);
      // 3 remote requests in the worst case for save with explicit expectedRevision: save + re-load + error record.
      expect(r.stub.calls.map((call) => call.op)).toEqual(['saveCheckpoint', 'loadCheckpoint', 'record']);
    } finally {
      await r.close();
    }
  });

  it('matches the documented remote request counts for the slowest retry paths (save conflict 4, get out-of-range 3)', async () => {
    const calls: StubCall[] = [];
    const handlers: Record<string, StubHandler> = {
      loadCheckpoint: (body) => okResponse(remoteCheckpoint({
        workspaceId: WS,
        sessionId: body.sessionId,
        revision: 2,
        items: [{ id: 'g1', kind: 'goal', text: 'latest' }],
      })),
      saveCheckpoint: () => failureResponse('CONFLICT', 'expected checkpoint revision 2, latest is 2', false, 409),
      get: (body) => {
        if (body?.range?.fromBlock === 0) {
          return okResponse(remoteGetResult({ id: 'art_x', workspaceId: WS, text: 'one block only' }));
        }
        return failureResponse('INVALID_ARGUMENT', 'range must satisfy 0 <= fromBlock <= toBlockExclusive <= 1', false, 400);
      },
      record: (body) => {
        calls.push({ op: 'record', body, url: '', authorization: null });
        return okResponse({ id: 'ledger_remote', outcome: body.outcome ?? 'ok', at: '2026-12-18T00:00:00.000Z', ...body });
      },
    };
    const r = remoteSetup(handlers);
    try {
      // save without expectedRevision on a stale/racing checkpoint: pre-load → save (CONFLICT) → re-load → error record.
      const saveError = await expectError(
        callTool(r.ctx, 'ctx_resume', { action: 'save', items: [{ kind: 'goal', text: 'racing' }] }, makeExec(r.agent)),
        'CONFLICT',
        /latest stored revision is 2/,
      );
      expect(saveError.message).toContain('expectedRevision: 2');
      expect(r.stub.calls.map((call) => call.op)).toEqual(['loadCheckpoint', 'saveCheckpoint', 'loadCheckpoint', 'record']);
      expect(r.stub.calls[3]?.body).toMatchObject({
        action: 'error',
        outcome: 'error',
        tool: 'ctx_resume',
        detail: { errorCode: 'CONFLICT', latestRevision: 2 },
      });

      // ctx_get with an out-of-range blockIndex: failed get → probe get (0..1) → error record.
      r.stub.calls.length = 0;
      const getError = await expectError(
        callTool(r.ctx, 'ctx_get', { artifactId: 'art_x', blockIndex: 3, maxChars: 500 }, makeExec(r.agent)),
        'INVALID_ARGUMENT',
        /blockIndex 3 is out of range: artifact art_x has 1 block\(s\)/,
      );
      expect(getError.message).toContain('0..0');
      expect(r.stub.calls.map((call) => call.op)).toEqual(['get', 'get', 'record']);
      expect(r.stub.calls[0]?.body.range).toEqual({ fromBlock: 3, toBlockExclusive: 4 });
      expect(r.stub.calls[1]?.body.range).toEqual({ fromBlock: 0, toBlockExclusive: 1 });
      expect(r.stub.calls[2]?.body).toMatchObject({
        action: 'error',
        outcome: 'error',
        tool: 'ctx_get',
        artifactId: 'art_x',
        detail: { errorCode: 'INVALID_ARGUMENT', retryable: false },
      });
    } finally {
      await r.close();
    }
  });
});

function ctxText(ctx: FakeContext): string {
  return [...ctx.warnings, ...ctx.infos].join('\n');
}
