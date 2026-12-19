import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PLUGIN_VERSION } from '../src/config.js';
import {
  callTool,
  FakeContext,
  applyTo,
  installFetchStub,
  invokePost,
  invokeSessionEvent,
  makeAgent,
  makeExec,
  makeTempDir,
  okResponse,
  openReader,
  seedIngest,
  textContent,
  textResult,
  waitForLedger,
  blocksResult,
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

function artifactIdFromPointer(returned: { content?: Array<{ text?: string }> }): string {
  const text = returned.content?.[0]?.text ?? '';
  const match = /artifact: (art_[0-9a-f]{32})/.exec(text);
  if (match === null) throw new Error(`no artifact id in pointer: ${text.slice(0, 200)}`);
  return match[1] as string;
}

describe('execution opt-in (P-04/D10)', () => {
  it('refuses execToolEnabled:true at activation before opening a store or registering anything', () => {
    const temp = makeTempDir();
    try {
      const ctx = new FakeContext();
      const dataDir = join(temp.dir, 'never-created');
      let caught: unknown;
      try {
        applyTo(ctx, { dataDir, execToolEnabled: true });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/execToolEnabled is refused/);
      expect((caught as Error).message).toContain('ctx.sandbox.confine');
      expect((caught as Error).message).toMatch(/no confined ctx_execute path is proven/);
      expect(ctx.registered).toEqual([]);
      expect(ctx.listeners).toEqual([]);
      expect(ctx.effects).toEqual([]);
      expect(ctx.infos).toEqual([]);
      expect(existsSync(dataDir)).toBe(false);
    } finally {
      temp.cleanup();
    }
  });

  it('never registers ctx_execute with the default surface, even with adminTools:true', async () => {
    const r = await rig({ adminTools: true });
    try {
      expect(r.ctx.hasTool('ctx_execute')).toBe(false);
      expect(JSON.stringify(r.ctx.registered.map((tool) => tool.name))).not.toContain('ctx_execute');
      expect(r.ctx.registered.map((tool) => tool.name)).toEqual([
        'ctx_search', 'ctx_get', 'ctx_resume', 'ctx_stats', 'ctx_doctor', 'ctx_purge',
      ]);
    } finally {
      await r.close();
    }
  });

  it('registers no admin tools unless adminTools:true', async () => {
    const r = await rig({ adminTools: false });
    try {
      expect(r.ctx.registered.map((tool) => tool.name)).toEqual(['ctx_search', 'ctx_get', 'ctx_resume']);
      for (const name of ['ctx_stats', 'ctx_doctor', 'ctx_purge']) expect(r.ctx.hasTool(name)).toBe(false);
    } finally {
      await r.close();
    }
  });
});

describe('ctx_stats', () => {
  it('aggregates counts/bytes/tokens/usage from the ledger and separates estimates from actual usage', async () => {
    const r = await rig();
    try {
      // One replaced capture (6000 chars), one search, one get, one checkpoint, one usage event.
      const big = `stats marker ${'s'.repeat(6000)}`;
      const captured = await invokePost(r.ctx, makeExec(r.agent, { name: 'pwsh', callId: 'call_big' }), textResult(big));
      const pointerText = captured.returned.content?.[0]?.text ?? '';
      const artifactId = artifactIdFromPointer(captured.returned);
      const search = await callTool(r.ctx, 'ctx_search', { query: 'stats' }, makeExec(r.agent));
      expect(search.value.hitCount).toBe(1);
      const got = await callTool(r.ctx, 'ctx_get', { artifactId }, makeExec(r.agent));
      expect(got.value.totalChars).toBe(big.length);
      await callTool(r.ctx, 'ctx_resume', { action: 'save', items: [{ kind: 'fact', text: 'stats fact' }] }, makeExec(r.agent));
      invokeSessionEvent(r.ctx, { id: 'session_1', header: { id: 'session_1', cwd: r.temp.dir } }, {
        type: 'assistant/message',
        seq: 5,
        data: {
          turn: 1,
          step: 1,
          usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
          message: { source: { kind: 'model', provider: 'mock', model: 'mock-1' } },
          stream: [],
        },
      });
      await waitForLedger(r.reader, WS, (entry) => entry.action === 'usage');
      await waitForLedger(r.reader, WS, (entry) => entry.action === 'replaced');

      const entries = await r.reader.ledger(WS);
      const artifacts = await r.reader.artifacts(WS);
      const count = (action: string): number => entries.filter((entry) => entry.action === action).length;
      const usageEntries = entries.filter((entry) => entry.action === 'usage');
      const usageSum = (key: string): number => usageEntries.reduce((sum, entry) => {
        const value = (entry.detail as Record<string, unknown> | undefined)?.[key];
        return sum + (typeof value === 'number' ? value : 0);
      }, 0);
      const expected = {
        workspaceId: WS,
        counts: {
          artifacts: artifacts.length,
          captures: count('captured'),
          deduplicated: count('deduplicated'),
          replaced: count('replaced'),
          searches: count('search'),
          retrievals: count('retrieved'),
          checkpoints: count('checkpoint-saved'),
          fallbacks: entries.filter((entry) => entry.outcome === 'fallback' || entry.action === 'fallback').length,
          errors: entries.filter((entry) => entry.outcome === 'error' || entry.action === 'error').length,
        },
        bytes: {
          stored: artifacts.reduce((sum, artifact) => sum + artifact.byteSize, 0),
          displayed: entries.reduce((sum, entry) => sum + (entry.displayedBytes ?? 0), 0),
          avoidedGross: entries.reduce((sum, entry) => {
            if (entry.originalBytes === undefined || entry.displayedBytes === undefined) return sum;
            return entry.displayedBytes < entry.originalBytes ? sum + (entry.originalBytes - entry.displayedBytes) : sum;
          }, 0),
        },
        tokens: {
          avoidedGrossEstimate: entries.reduce((sum, entry) => sum + (entry.avoidedTokensEstimate ?? 0), 0),
          retrievalCostEstimate: entries.reduce((sum, entry) => sum + (entry.retrievalTokensEstimate ?? 0), 0),
          netAvoidedEstimate: 0,
        },
        usage: {
          inputTokens: usageSum('inputTokens'),
          outputTokens: usageSum('outputTokens'),
        },
      };
      expected.tokens.netAvoidedEstimate = expected.tokens.avoidedGrossEstimate - expected.tokens.retrievalCostEstimate;

      const before = (await r.reader.ledger(WS)).length;
      const stats = await callTool(r.ctx, 'ctx_stats', {}, makeExec(r.agent));
      expect((await r.reader.ledger(WS)).length).toBe(before); // stats never writes ledger entries
      expect(stats.value.workspaceId).toBe(WS);
      expect(typeof stats.value.generatedAt).toBe('string');
      expect(stats.value.counts).toEqual(expected.counts);
      expect(stats.value.bytes).toEqual(expected.bytes);
      expect(stats.value.tokens).toEqual(expected.tokens);
      expect(stats.value.usage).toEqual(expected.usage);
      expect(stats.value.counts.captures).toBe(1);
      expect(stats.value.counts.replaced).toBe(1);
      expect(stats.value.counts.searches).toBe(1);
      expect(stats.value.counts.retrievals).toBe(1);
      expect(stats.value.counts.checkpoints).toBe(1);
      expect(stats.value.counts.errors).toBe(0);
      expect(stats.value.usage.inputTokens).toBe(120);
      expect(stats.value.usage.outputTokens).toBe(30);
      // The replaced entry's displayed bytes are the pointer length, not the original.
      expect(pointerText.length).toBeLessThan(1500);
      expect(stats.value.bytes.avoidedGross).toBe(Buffer.byteLength(big, 'utf8') - Buffer.byteLength(pointerText, 'utf8'));
      expect(stats.text).toContain('Tessera stats');
      expect(stats.text).toContain('tokens (estimates, not usage)');
      expect(stats.text).toContain('actual usage (provider-reported): input=120 output=30');
      expect(stats.text).toContain('artifacts=1 captures=1');

      // scope=session restricts to this session's ledger entries and artifacts.
      await seedIngest(r.reader, {
        workspaceId: WS,
        sessionId: 'session_other',
        source: { kind: 'tool', name: 'read', callId: 'call_other' },
        content: textContent(['other session artifact']),
      });
      const workspaceStats = await callTool(r.ctx, 'ctx_stats', { scope: 'workspace' }, makeExec(r.agent));
      expect(workspaceStats.value.counts.artifacts).toBe(2);
      expect(workspaceStats.value.counts.captures).toBe(2);
      const sessionStats = await callTool(r.ctx, 'ctx_stats', { scope: 'session' }, makeExec(r.agent));
      expect(sessionStats.value.counts.artifacts).toBe(1);
      expect(sessionStats.value.counts.captures).toBe(1);
      expect(sessionStats.value.counts.replaced).toBe(1);
      expect(sessionStats.text).toContain('scope=session');

      // Time window filters: a future `since` yields zero entries.
      const future = await callTool(r.ctx, 'ctx_stats', { since: '2999-01-01T00:00:00Z', until: '2999-01-02T00:00:00+00:00' }, makeExec(r.agent));
      // Core `stats` always counts the workspace's artifacts; ledger-derived counts respect the window.
      expect(future.value.counts).toEqual({
        artifacts: 2, captures: 0, deduplicated: 0, replaced: 0, searches: 0, retrievals: 0, checkpoints: 0, fallbacks: 0, errors: 0,
      });
      expect(future.value.usage).toEqual({});
      expect(future.text).toContain('actual usage (provider-reported): none recorded');
    } finally {
      await r.close();
    }
  });

  it('rejects invalid stats arguments', async () => {
    const r = await rig();
    try {
      const cases: Array<{ args: unknown; pattern: RegExp }> = [
        { args: { scope: 'all' }, pattern: /"scope" must be one of/ },
        { args: { since: 'yesterday' }, pattern: /"since" must be an ISO-8601 timestamp/ },
        { args: { until: '2026-12-18' }, pattern: /"until" must be an ISO-8601 timestamp/ },
        { args: { since: '2026-12-18T00:00:00Z', until: '2026-12-17T00:00:00Z' }, pattern: /"since" must not be after "until"/ },
        { args: { since: 5 }, pattern: /"since" must be an ISO-8601 timestamp string/ },
        { args: { extra: true }, pattern: /unknown argument\(s\) "extra"/ },
      ];
      for (const entry of cases) {
        await expectError(callTool(r.ctx, 'ctx_stats', entry.args, makeExec(r.agent)), 'INVALID_ARGUMENT', entry.pattern);
      }
      expect((await r.reader.ledger(WS)).filter((entry) => entry.action === 'error')).toHaveLength(0); // admin tools are not ledgered
    } finally {
      await r.close();
    }
  });
});

describe('ctx_doctor', () => {
  it('reports adapter, config, tools, capture, resume, execution, workspace, core and local store health', async () => {
    const r = await rig();
    try {
      const search = await callTool(r.ctx, 'ctx_search', { query: 'nothing' }, makeExec(r.agent));
      expect(search.value.hitCount).toBe(0);
      const before = (await r.reader.ledger(WS)).length;
      const doctor = await callTool(r.ctx, 'ctx_doctor', {}, makeExec(r.agent));
      expect((await r.reader.ledger(WS)).length).toBe(before);
      expect(doctor.value.counters.some((item: any) => item.name === 'tool:ctx_search' && item.count === 1)).toBe(true);
      expect(doctor.value.ok).toBe(true);
      expect(doctor.value.mode).toBe('local');
      expect(doctor.value.dataDir).toBe(r.temp.dir);
      expect(doctor.value.remoteUrl).toBe('');
      const byName = new Map<string, { name: string; ok: boolean; detail?: string }>(doctor.value.checks.map((check: any) => [check.name, check]));
      for (const name of [
        'adapter', 'config', 'tools', 'capture', 'resume-note', 'execution', 'workspace',
        'core:api-version', 'core:model-version', 'core:content-store', 'core:repository', 'core:search-index', 'core:change-log',
        'store:backend', 'store:schema-version', 'store:journal-mode', 'store:foreign-keys', 'store:fts5',
        'store:content-files', 'store:content-orphans', 'store:pending-cleanup', 'store:counts',
      ]) {
        const check = byName.get(name);
        expect(check, `missing doctor check ${name}`).toBeDefined();
        expect(check?.ok, `doctor check ${name} failed: ${check?.detail ?? ''}`).toBe(true);
      }
      expect(byName.get('tools')?.detail).toContain('ctx_search,ctx_get,ctx_resume,ctx_stats,ctx_doctor,ctx_purge');
      expect(byName.get('adapter')?.detail).toContain(`version=${PLUGIN_VERSION}`);
      expect(byName.get('adapter')?.detail).toMatch(/version=\d+\.\d+\.\d+/);
      expect(byName.get('execution')?.detail).toContain('ctx_execute=absent');
      expect(byName.get('capture')?.detail).toContain('minChars=4000');
      expect(byName.get('capture')?.detail).toContain('hardExcluded=ctx_*,run_code');
      expect(byName.get('workspace')?.detail).toContain('source=override');
      expect(byName.get('store:backend')?.detail).toBe('sqlite-content-files/sqlite/sqlite-fts5/sqlite');
      expect(byName.get('store:counts')?.detail).toContain('fts5=true');
      expect(byName.get('store:counts')?.detail).toContain('schema=1/1');
      expect(doctor.value.events.some((event: any) => event.kind === 'plugin/apply')).toBe(true);
      expect(doctor.value.retained).toBeGreaterThan(0);
      expect(doctor.value.dropped).toBe(0);
      expect(doctor.text).toContain('Tessera doctor: ok');
      expect(doctor.text).toContain('mode=local');
      expect(doctor.text).toContain('[ok] store:counts');
      expect(doctor.text).not.toContain('remoteToken');
    } finally {
      await r.close();
    }
  });

  it('bounds recent events (10 by default, more with verbose) and rejects invalid args', async () => {
    const r = await rig();
    try {
      for (let index = 0; index < 12; index += 1) {
        await callTool(r.ctx, 'ctx_search', { query: `nothing-${index}` }, makeExec(r.agent, { callId: `c_${index}` }));
      }
      const compact = await callTool(r.ctx, 'ctx_doctor', {}, makeExec(r.agent));
      expect(compact.value.events).toHaveLength(10);
      expect(compact.value.events.at(-1).kind).toBe('tool');
      const verbose = await callTool(r.ctx, 'ctx_doctor', { verbose: true }, makeExec(r.agent));
      expect(verbose.value.events.length).toBeGreaterThan(10);
      expect(verbose.value.events.length).toBeLessThanOrEqual(50);
      expect(verbose.value.counters.some((item: any) => item.name === 'tool:ctx_search' && item.count === 12)).toBe(true);
      // The compact doctor call that ran just before this one is counted by the time verbose runs.
      expect(verbose.value.counters.some((item: any) => item.name === 'tool:ctx_doctor' && item.count === 1)).toBe(true);
      expect(verbose.text).toContain('recent events (');
      await expectError(callTool(r.ctx, 'ctx_doctor', { verbose: 'yes' }, makeExec(r.agent)), 'INVALID_ARGUMENT', /"verbose" must be a boolean/);
      await expectError(callTool(r.ctx, 'ctx_doctor', { nope: 1 }, makeExec(r.agent)), 'INVALID_ARGUMENT', /unknown argument\(s\) "nope"/);
    } finally {
      await r.close();
    }
  });

  it('reports degraded health (ok:false) instead of throwing when the local store cannot open', async () => {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    const dataDir = join(temp.dir, 'store');
    // Create a regular file where the store directory must be created → open fails.
    const { writeFileSync, mkdirSync } = await import('node:fs');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'tessera.sqlite'), 'this is not a sqlite database', 'utf8');
    applyTo(ctx, { dataDir, workspaceId: WS, adminTools: true });
    try {
      // Tools return typed UNAVAILABLE instead of throwing arbitrary errors.
      await expectError(callTool(ctx, 'ctx_search', { query: 'x' }, makeExec(makeAgent('session_1', { cwd: temp.dir }))), 'UNAVAILABLE', /local Tessera store is unavailable/);
      const doctor = await callTool(ctx, 'ctx_doctor', {}, makeExec(makeAgent('session_1', { cwd: temp.dir })));
      expect(doctor.value.ok).toBe(false);
      expect(doctor.value.mode).toBe('local');
      expect(doctor.value.checks.some((check: any) => check.ok === false && /^store/.test(check.name))).toBe(true);
      const failingCheck = doctor.value.checks.find((check: any) => check.ok === false && check.name === 'store');
      expect(failingCheck?.detail).toMatch(/UNAVAILABLE|not a database|corrupt|unavailable/i);
      expect(doctor.value.counters.some((item: any) => item.name === 'degradedActivations' && item.count === 1)).toBe(true);
      expect(doctor.text).toContain('Tessera doctor: DEGRADED');
      expect(ctx.warnings.some((warning) => warning.includes('local store is unavailable'))).toBe(true);
      // Agent creation/resume stays safe (no inject) on a degraded store.
      const agent = makeAgent('session_degraded', { cwd: temp.dir });
      await ctx.created().listener({ agent, source: 'startup' });
      expect(agent.injected).toEqual([]);
    } finally {
      await ctx.dispose();
      temp.cleanup();
    }
  });
});

describe('ctx_purge', () => {
  async function seedTwo(r: Rig) {
    const a = await seedIngest(r.reader, {
      workspaceId: WS,
      sessionId: 'session_1',
      source: { kind: 'tool', name: 'read', callId: 'c_a' },
      content: textContent(['purge target alpha']),
    });
    const b = await seedIngest(r.reader, {
      workspaceId: WS,
      sessionId: 'session_1',
      source: { kind: 'tool', name: 'read', callId: 'c_b' },
      content: textContent(['purge target beta']),
    });
    const other = await seedIngest(r.reader, {
      workspaceId: 'ws_other',
      sessionId: 'session_other',
      source: { kind: 'tool', name: 'read', callId: 'c_other' },
      content: textContent(['other workspace gamma']),
    });
    return { a, b, other };
  }

  it('defaults to a dry run and requires dryRun:false AND confirm:true for a real purge', async () => {
    const r = await rig();
    try {
      const { a, b, other } = await seedTwo(r);
      await callTool(r.ctx, 'ctx_resume', { action: 'save', items: [{ kind: 'goal', text: 'keep checkpoint' }] }, makeExec(r.agent));
      const ledgerBefore = (await r.reader.ledger(WS)).length;

      const defaultDry = await callTool(r.ctx, 'ctx_purge', { artifactIds: [a.artifact.id] }, makeExec(r.agent));
      expect(defaultDry.value).toMatchObject({
        ok: true,
        workspaceId: WS,
        dryRun: true,
        requestedDryRun: true,
        confirmed: false,
        forcedDryRun: false,
        artifactsRemoved: 1,
        chunksRemoved: 0,
        bytesReleased: a.artifact.byteSize,
      });
      expect(defaultDry.value.reason).toContain('dry run by default');
      expect(defaultDry.value.note).toContain('checkpoints and DSH session logs are not touched');
      expect(defaultDry.text).toContain('DRY RUN (nothing deleted)');
      expect(defaultDry.text).toContain('would be removed');
      expect((await r.reader.artifacts(WS)).map((artifact) => artifact.id).sort()).toEqual([a.artifact.id, b.artifact.id].sort());
      expect((await r.reader.ledger(WS)).length).toBe(ledgerBefore);

      // dryRun:false without confirm is forced back into a dry run.
      const forced = await callTool(r.ctx, 'ctx_purge', { artifactIds: [a.artifact.id], dryRun: false }, makeExec(r.agent));
      expect(forced.value).toMatchObject({ dryRun: true, requestedDryRun: false, confirmed: false, forcedDryRun: true, artifactsRemoved: 1, bytesReleased: a.artifact.byteSize });
      expect(forced.value.reason).toContain('confirm: true; forced dry run');
      expect(forced.text).toContain('No data was deleted');
      expect((await r.reader.artifacts(WS)).map((artifact) => artifact.id).sort()).toEqual([a.artifact.id, b.artifact.id].sort());
      expect((await r.reader.ledger(WS)).length).toBe(ledgerBefore);

      // Explicit dryRun:true with confirm:true stays a dry run.
      const explicitDry = await callTool(r.ctx, 'ctx_purge', { artifactIds: [a.artifact.id], dryRun: true, confirm: true }, makeExec(r.agent));
      expect(explicitDry.value).toMatchObject({ dryRun: true, requestedDryRun: true, confirmed: true, forcedDryRun: false, artifactsRemoved: 1 });
      expect(explicitDry.value.reason).toBe('dry run requested');
      expect((await r.reader.artifacts(WS)).length).toBe(2);

      // Real purge: dryRun:false + confirm:true, scoped to the caller workspace.
      const real = await callTool(r.ctx, 'ctx_purge', { artifactIds: [a.artifact.id], dryRun: false, confirm: true }, makeExec(r.agent));
      expect(real.value).toMatchObject({
        ok: true,
        workspaceId: WS,
        dryRun: false,
        requestedDryRun: false,
        confirmed: true,
        forcedDryRun: false,
        artifactsRemoved: 1,
        bytesReleased: a.artifact.byteSize,
      });
      expect(real.value.chunksRemoved).toBeGreaterThanOrEqual(1);
      expect(real.value.reason).toContain('real purge confirmed');
      expect(real.text).toContain('REAL PURGE');
      expect(real.text).not.toContain('DRY RUN');
      expect((await r.reader.artifacts(WS)).map((artifact) => artifact.id)).toEqual([b.artifact.id]);
      // Other workspace and the checkpoint survive the purge.
      expect((await r.reader.artifacts('ws_other')).map((artifact) => artifact.id)).toEqual([other.artifact.id]);
      expect((await r.reader.checkpoint(WS, 'session_1'))?.items[0]?.text).toBe('keep checkpoint');
      // Core wrote the tombstone ledger entry; the adapter adds no duplicates or errors.
      const entries = await r.reader.ledger(WS);
      expect(entries.filter((entry) => entry.action === 'purged' && entry.artifactId === a.artifact.id)).toHaveLength(1);
      expect(entries.filter((entry) => entry.action === 'error')).toHaveLength(0);

      // everything:true purges the rest of this workspace only.
      const everything = await callTool(r.ctx, 'ctx_purge', { everything: true, dryRun: false, confirm: true }, makeExec(r.agent));
      expect(everything.value).toMatchObject({ dryRun: false, artifactsRemoved: 1, forcedDryRun: false });
      expect(await r.reader.artifacts(WS)).toEqual([]);
      expect((await r.reader.artifacts('ws_other')).map((artifact) => artifact.id)).toEqual([other.artifact.id]);
      expect((await r.reader.checkpoint(WS, 'session_1'))?.items[0]?.text).toBe('keep checkpoint');
    } finally {
      await r.close();
    }
  });

  it('supports before filters and rejects unsafe/invalid selectors and arguments', async () => {
    const r = await rig();
    try {
      const { a, b } = await seedTwo(r);
      const futureDry = await callTool(r.ctx, 'ctx_purge', { before: '2999-01-01T00:00:00Z' }, makeExec(r.agent));
      expect(futureDry.value).toMatchObject({ dryRun: true, artifactsRemoved: 2 });
      const pastDry = await callTool(r.ctx, 'ctx_purge', { before: '2000-01-01T00:00:00Z' }, makeExec(r.agent));
      expect(pastDry.value).toMatchObject({ dryRun: true, artifactsRemoved: 0, bytesReleased: 0 });
      expect((await r.reader.artifacts(WS)).length).toBe(2);

      const cases: Array<{ args: unknown; pattern: RegExp }> = [
        { args: {}, pattern: /supply one of "artifactIds", "before", or "everything: true"/ },
        { args: { artifactIds: [] }, pattern: /"artifactIds" must not be empty/ },
        { args: { artifactIds: 'art_1' }, pattern: /"artifactIds" must be an array/ },
        { args: { artifactIds: [''] }, pattern: /artifactIds\[0\] must be a non-empty string/ },
        { args: { artifactIds: Array.from({ length: 101 }, (_, index) => `art_${index}`) }, pattern: /the limit is 100/ },
        { args: { everything: true, artifactIds: [a.artifact.id] }, pattern: /"everything: true" cannot be combined/ },
        { args: { everything: true, before: '2999-01-01T00:00:00Z' }, pattern: /"everything: true" cannot be combined/ },
        { args: { before: 'soon' }, pattern: /"before" must be an ISO-8601 timestamp/ },
        { args: { artifactIds: [a.artifact.id], dryRun: 'no' }, pattern: /"dryRun" must be a boolean/ },
        { args: { artifactIds: [a.artifact.id], confirm: 1 }, pattern: /"confirm" must be a boolean/ },
        { args: { artifactIds: [a.artifact.id], force: true }, pattern: /unknown argument\(s\) "force"/ },
      ];
      for (const entry of cases) {
        await expectError(callTool(r.ctx, 'ctx_purge', entry.args, makeExec(r.agent)), 'INVALID_ARGUMENT', entry.pattern);
      }
      expect((await r.reader.artifacts(WS)).map((artifact) => artifact.id).sort()).toEqual([a.artifact.id, b.artifact.id].sort());
      expect((await r.reader.ledger(WS)).filter((entry) => entry.action === 'error')).toHaveLength(0);
    } finally {
      await r.close();
    }
  });
});

describe('remote admin surfaces', () => {
  it('ctx_doctor reports remote health without throwing when the service is unreachable', async () => {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    installFetchStub({
      doctor: () => Promise.reject(new TypeError('fetch failed')),
    });
    applyTo(ctx, {
      dataDir: join(temp.dir, 'ignored'),
      workspaceId: WS,
      adminTools: true,
      remoteUrl: 'http://127.0.0.1:8797',
      remoteToken: 'secret-token-value',
      remoteTimeoutMs: 250,
    });
    try {
      const agent = makeAgent('session_1', { cwd: temp.dir });
      const doctor = await callTool(ctx, 'ctx_doctor', {}, makeExec(agent));
      expect(doctor.value.ok).toBe(false);
      expect(doctor.value.mode).toBe('remote');
      expect(doctor.value.dataDir).toBe('');
      expect(doctor.value.remoteUrl).toBe('http://127.0.0.1:8797');
      const byName = new Map<string, any>(doctor.value.checks.map((check: any) => [check.name, check]));
      expect(byName.get('remote')).toMatchObject({ ok: false });
      expect(byName.get('remote').detail).toContain('http://127.0.0.1:8797');
      expect(byName.get('remote').detail).not.toContain('secret-token-value');
      expect(byName.get('remote').detail).not.toContain('fetch failed');
      expect(byName.get('core:remote')?.ok).toBe(false);
      expect(byName.get('adapter')?.detail).toContain('mode=remote');
      expect(doctor.text).toContain('Tessera doctor: DEGRADED');
      expect(doctor.text).not.toContain('secret-token-value');
      expect(existsSync(join(temp.dir, 'ignored'))).toBe(false); // local data dir ignored in remote mode
    } finally {
      await ctx.dispose();
      temp.cleanup();
    }
  });

  it('ctx_doctor reports ok for a reachable remote service and never leaks the token', async () => {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    const stub = installFetchStub({
      doctor: () => okResponse({
        ok: true,
        service: 'tessera',
        apiVersion: 1,
        checks: [
          { name: 'api-version', ok: true, detail: 'api 1' },
          { name: 'content-store', ok: true, detail: 'service-content' },
        ],
      }),
    });
    applyTo(ctx, {
      workspaceId: WS,
      adminTools: true,
      remoteUrl: 'http://127.0.0.1:8797',
      remoteToken: 'secret-token-value',
    });
    try {
      const agent = makeAgent('session_1', { cwd: temp.dir });
      const doctor = await callTool(ctx, 'ctx_doctor', {}, makeExec(agent));
      expect(doctor.value.ok).toBe(true);
      expect(doctor.value.mode).toBe('remote');
      expect(doctor.value.checks.some((check: any) => check.name === 'core:api-version' && check.ok)).toBe(true);
      const remoteCheck = doctor.value.checks.find((check: any) => check.name === 'remote');
      expect(remoteCheck?.ok).toBe(true);
      expect(doctor.value.dataDir).toBe('');
      expect(doctor.text).not.toContain('secret-token-value');
      // The bearer token is sent on the wire, never recorded in value/render/diagnostics.
      expect(stub.calls).toHaveLength(1);
      expect(stub.calls[0]?.authorization).toBe('Bearer secret-token-value');
      expect(JSON.stringify(doctor.value)).not.toContain('secret-token-value');
    } finally {
      await ctx.dispose();
      temp.cleanup();
    }
  });
});
