import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

/** Minimal fake DSH context for the review-fix regression tests. */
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
    callId: 'call_review_1',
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
    result: { artifact: remoteArtifact(id, text), created: true, deduplicated: false, searchable: true },
  });
}

function remoteGetOk(id: string, text: string): Response {
  return jsonResponse({
    ok: true,
    result: { artifact: remoteArtifact(id, text), blocks: [{ kind: 'text', text }], totalBlocks: 1, truncated: false },
  });
}

function remoteFailure(status: number, code: string, message: string, retryable = false): Response {
  return jsonResponse({ ok: false, error: { code, message, retryable } }, status);
}

/** A fetch that never resolves until its request signal aborts (client timeout path). */
function hangingFetch(): ReturnType<typeof vi.fn> {
  return vi.fn((_input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    new Promise<Response>((_resolve, reject) => {
      const abort = (): void => {
        reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      };
      const signal = init?.signal;
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
    }));
}

describe('review fixes: replacement configuration and pointer bounds', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tessera-dsh-review-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('distinguishes omitted replaceToolNames (all tools) from an explicit empty/blank list (none)', async () => {
    expect(resolveProbeConfig({}, {}).replaceToolNames).toBeNull();
    expect(resolveProbeConfig({ replaceToolNames: null }, {}).replaceToolNames).toBeNull();
    expect(resolveProbeConfig({ replaceToolNames: [] }, {}).replaceToolNames).toEqual([]);
    expect(resolveProbeConfig({ replaceToolNames: ['', '   '] }, {}).replaceToolNames).toEqual([]);
    expect(resolveProbeConfig({ replaceToolNames: ['tessera_probe', ' tessera_probe ', ''] }, {}).replaceToolNames).toEqual(['tessera_probe']);

    const noneCtx = new FakeContext();
    applyProbe(noneCtx, {
      observationDir: join(dir, 'none'),
      replaceLargeResults: true,
      replaceMinChars: 1000,
      replaceToolNames: [],
    });
    const noneResult = resultLike([{ type: 'text', text: largeText(4000) }]);
    const noneDecision: PostToolDecisionLike = { kind: 'accept' };
    expect(await noneCtx.postDefault().listener(execLike({ callId: 'none_1' }), noneResult, async () => noneDecision)).toBe(noneDecision);
    expect(readObservations(join(dir, 'none')).find((entry) => entry.kind === 'tools/replace')).toMatchObject({
      replaced: false,
      reason: 'tool-not-allowed',
    });

    const blankCtx = new FakeContext();
    applyProbe(blankCtx, {
      observationDir: join(dir, 'blank'),
      replaceLargeResults: true,
      replaceMinChars: 1000,
      replaceToolNames: ['   ', ''],
    });
    const blankDecision: PostToolDecisionLike = { kind: 'accept' };
    expect(await blankCtx.postDefault().listener(execLike({ callId: 'blank_1' }), noneResult, async () => blankDecision)).toBe(blankDecision);
    expect(readObservations(join(dir, 'blank')).find((entry) => entry.kind === 'tools/replace')).toMatchObject({
      replaced: false,
      reason: 'tool-not-allowed',
    });

    const allCtx = new FakeContext();
    applyProbe(allCtx, {
      observationDir: join(dir, 'all'),
      replaceLargeResults: true,
      replaceMinChars: 1000,
    });
    const allDecision: PostToolDecisionLike = { kind: 'accept' };
    const replaced = await allCtx.postDefault().listener(
      execLike({ name: 'some_other_tool', callId: 'all_1' }),
      noneResult,
      async () => allDecision,
    );
    expect(replaced).not.toBe(allDecision);
    expect(replaced.content?.[0]?.text?.startsWith('[Tessera artifact]')).toBe(true);
  });

  it('strictly bounds the pointer block, including oversized tool and call fields', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      replaceLargeResults: true,
      replaceMinChars: 1000,
      replacePreviewChars: 80,
    });
    const decision: PostToolDecisionLike = { kind: 'accept' };
    const result = resultLike([{ type: 'text', text: largeText(5000) }]);
    const returned = await ctx.postDefault().listener(
      execLike({ name: 't'.repeat(500), callId: 'c'.repeat(500) }),
      result,
      async () => decision,
    );
    expect(returned).not.toBe(decision);
    const pointer = returned.content?.[0]?.text ?? '';
    expect(pointer.startsWith('[Tessera artifact]')).toBe(true);
    // Hard bound: preview (80) + fixed overhead (1024).
    expect(pointer.length).toBeLessThanOrEqual(80 + 1024);
    expect(pointer).not.toContain('t'.repeat(200));
    expect(pointer).not.toContain('c'.repeat(200));
    const record = readObservations(dir).find((entry) => entry.kind === 'tools/replace');
    expect(record).toMatchObject({ replaced: true, pointerChars: pointer.length });
  });

  it('keeps multi-block char and byte counts consistent (sum of blocks, no separator bytes)', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      replaceLargeResults: true,
      replaceMinChars: 500,
      replacePreviewChars: 120,
    });
    // 600 ASCII chars (600 bytes) + 400 two-byte chars (800 bytes) = 1000 chars, 1400 bytes.
    const result = resultLike([
      { type: 'text', text: 'a'.repeat(600) },
      { type: 'text', text: 'é'.repeat(400) },
    ]);
    const decision: PostToolDecisionLike = { kind: 'accept' };
    const returned = await ctx.postDefault().listener(execLike({ callId: 'multi_1' }), result, async () => decision);
    const pointer = returned.content?.[0]?.text ?? '';
    expect(pointer).toContain('1000 chars across 2 text block(s), 1400 UTF-8 bytes');
    const record = readObservations(dir).find((entry) => entry.kind === 'tools/replace');
    expect(record).toMatchObject({ replaced: true, originalChars: 1000, originalBytes: 1400 });
  });

  it('does not collide dedupe keys for distinct calls with an empty callId', async () => {
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      replaceLargeResults: true,
      replaceMinChars: 1000,
      replacePreviewChars: 100,
    });
    const listener = ctx.postDefault();
    const firstDecision: PostToolDecisionLike = { kind: 'accept' };
    const secondDecision: PostToolDecisionLike = { kind: 'accept' };
    const first = await listener.listener(
      execLike({ callId: '', agent: { id: 'agent_same' } }),
      resultLike([{ type: 'text', text: largeText(3000, 'AAA-') }]),
      async () => firstDecision,
    );
    const second = await listener.listener(
      execLike({ callId: '', agent: { id: 'agent_same' } }),
      resultLike([{ type: 'text', text: largeText(3000, 'BBB-') }]),
      async () => secondDecision,
    );
    expect(first).not.toBe(firstDecision);
    expect(second).not.toBe(secondDecision);
    const records = readObservations(dir).filter((entry) => entry.kind === 'tools/replace');
    expect(records.filter((entry) => entry.replaced === true)).toHaveLength(2);
    expect(records.some((entry) => entry.reason === 'duplicate-call')).toBe(false);
    expect(first.content?.[0]?.text).not.toBe(second.content?.[0]?.text);
  });
});

describe('review fixes: remote timeout and read-back recovery', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tessera-dsh-review-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('resolves remoteTimeoutMs with a short default and sane clamp, and records it', () => {
    expect(resolveProbeConfig({}, {}).remoteTimeoutMs).toBe(5000);
    expect(resolveProbeConfig({ remoteTimeoutMs: 10 }, {}).remoteTimeoutMs).toBe(250);
    expect(resolveProbeConfig({ remoteTimeoutMs: 999_999 }, {}).remoteTimeoutMs).toBe(60_000);
    expect(resolveProbeConfig({ remoteTimeoutMs: 1500 }, {}).remoteTimeoutMs).toBe(1500);

    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      remoteUrl: 'http://127.0.0.1:8799',
      remoteToken: 'timeout-config-token',
      remoteTimeoutMs: 1500,
    });
    expect(readObservations(dir).find((entry) => entry.kind === 'plugin/apply')).toMatchObject({
      coreMode: 'remote',
      remoteTimeoutMs: 1500,
    });
  });

  it('wires remoteTimeoutMs into the remote client so a hanging request fails UNAVAILABLE', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', hangingFetch());
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      remoteUrl: 'http://127.0.0.1:8799',
      remoteToken: 'timeout-token',
      remoteTimeoutMs: 1000,
    });
    const probe = ctx.tool('tessera_probe');
    const outcome = probe.execute({ message: 'hang forever' }, execLike({ callId: 'timeout_tool_1' })).then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    let settled: any = await Promise.race([outcome, Promise.resolve('pending')]);
    if (settled === 'pending') {
      // Parent (default 30s timeout) path: settle at 30s so the assertion message shows the wrong budget.
      await vi.advanceTimersByTimeAsync(30_000);
      settled = await outcome;
    }
    expect(settled).not.toBe('pending');
    expect(settled.ok).toBe(false);
    expect(settled.error.name).toBe('TesseraError');
    expect(settled.error.code).toBe('UNAVAILABLE');
    expect(String(settled.error.message)).toContain('timed out after 1000 ms');
    const exit = readObservations(dir).filter((entry) => entry.kind === 'tool/execute' && entry.phase === 'exit').at(-1);
    expect(exit).toMatchObject({ ok: false, errorCode: 'UNAVAILABLE', retryable: true });
  });

  it('propagates a read-back get failure as verification-failed with typed recovery error fields', async () => {
    const original = largeText(4000);
    const artifactId = 'art_readback_denied_000000000001';
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/v1/ops/ingest')) return remoteIngestOk(artifactId, original);
      if (url.endsWith('/v1/ops/get')) return remoteFailure(403, 'FORBIDDEN', 'read-back denied');
      return remoteFailure(404, 'NOT_FOUND', 'unexpected');
    }));
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      remoteUrl: 'http://127.0.0.1:8799',
      remoteToken: 'readback-token',
      replaceLargeResults: true,
      replaceMinChars: 1000,
      replacePreviewChars: 120,
    });
    const decision: PostToolDecisionLike = { kind: 'accept' };
    const result = resultLike([{ type: 'text', text: original }]);
    const returned = await ctx.postDefault().listener(execLike({ callId: 'readback_1' }), result, async () => decision);
    expect(returned).toBe(decision);
    const record = readObservations(dir).find((entry) => entry.kind === 'tools/replace');
    expect(record).toMatchObject({
      replaced: false,
      reason: 'verification-failed',
      artifactId,
      recoveryErrorName: 'TesseraError',
      recoveryErrorCode: 'FORBIDDEN',
      recoveryRetryable: false,
    });
    expect(String(record?.recoveryError)).toContain('read-back denied');
  });

  it('bounds read-back wait by remoteTimeoutMs and fails open with verification-failed', async () => {
    vi.useFakeTimers();
    const original = largeText(4000);
    const artifactId = 'art_readback_timeout_000000000001';
    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.endsWith('/v1/ops/ingest')) return Promise.resolve(remoteIngestOk(artifactId, original));
      if (url.endsWith('/v1/ops/get')) {
        return new Promise<Response>((_resolve, reject) => {
          const abort = (): void => {
            reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
          };
          const signal = init?.signal;
          if (signal?.aborted) {
            abort();
            return;
          }
          signal?.addEventListener('abort', abort, { once: true });
        });
      }
      return Promise.resolve(remoteFailure(404, 'NOT_FOUND', 'unexpected'));
    }));
    const ctx = new FakeContext();
    applyProbe(ctx, {
      observationDir: dir,
      remoteUrl: 'http://127.0.0.1:8799',
      remoteToken: 'readback-timeout-token',
      remoteTimeoutMs: 1000,
      replaceLargeResults: true,
      replaceMinChars: 1000,
      replacePreviewChars: 120,
    });
    const decision: PostToolDecisionLike = { kind: 'accept' };
    const result = resultLike([{ type: 'text', text: original }]);
    const pending = ctx.postDefault().listener(execLike({ callId: 'readback_timeout_1' }), result, async () => decision);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    let settled: any = await Promise.race([pending, Promise.resolve('pending')]);
    if (settled === 'pending') {
      await vi.advanceTimersByTimeAsync(30_000);
      settled = await pending;
    }
    expect(settled).toBe(decision);
    const record = readObservations(dir).find((entry) => entry.kind === 'tools/replace');
    expect(record).toMatchObject({
      replaced: false,
      reason: 'verification-failed',
      artifactId,
      recoveryErrorCode: 'UNAVAILABLE',
      recoveryRetryable: true,
    });
    expect(String(record?.recoveryError)).toContain('timed out after 1000 ms');
  });
});
