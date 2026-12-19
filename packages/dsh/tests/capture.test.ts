import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  POINTER_MARKER,
  POINTER_OVERHEAD_MAX_CHARS,
  buildPointer,
  isHardExcludedTool,
} from '../src/capture.js';
import {
  callTool,
  failureResponse,
  FakeContext,
  applyTo,
  blocksResult,
  hangingHandler,
  installFetchStub,
  invokeCreated,
  invokePost,
  invokeToolResult,
  largeText,
  makeAgent,
  makeExec,
  makeTempDir,
  okResponse,
  openReader,
  remoteGetResult,
  remoteIngestResult,
  textResult,
  waitFor,
  waitForLedger,
  type StoreReader,
  type StubCall,
  type TempWorkspace,
  type TestAgent,
} from './harness.js';

const WS = 'ws_test';
const SPILL_NOTICE = '(Omitted 50000 bytes. Full formatted result stored at: /tmp/spill.txt. Read the file to inspect.)';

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

function pointerArtifactId(returned: { content?: Array<{ text?: string }> }): string {
  const text = returned.content?.[0]?.text ?? '';
  const match = /artifact: (art_[0-9a-f]{32})/.exec(text);
  if (match === null) throw new Error(`pointer has no artifact id: ${text.slice(0, 200)}`);
  return match[1] as string;
}

async function waitForRecord(calls: StubCall[], predicate: (body: any) => boolean): Promise<any[]> {
  return waitFor(async () => {
    const found = calls.filter((call) => call.op === 'record' && predicate(call.body));
    return found.length > 0 ? found.map((call) => call.body) : undefined;
  });
}

describe('automatic capture + bounded pointer replacement (D1/D2)', () => {
  it('ingests a large successful text result, verifies read-back, returns a bounded pointer and records exact facts', async () => {
    const r = await rig();
    try {
      const original = `CAPTURE-MARKER ${'q'.repeat(600)}-HIDDEN-TAIL-${'z'.repeat(5000)}`;
      const originalChars = original.length;
      expect(originalChars).toBe(5628);
      const exec = makeExec(r.agent, { name: 'pwsh', callId: 'call_big', arguments: { command: 'echo big' } });
      const result = textResult(original);
      const decision = { kind: 'accept' as const };
      const { returned, nextCalls } = await invokePost(r.ctx, exec, result, { decision });
      expect(nextCalls).toBe(1);
      expect(returned).not.toBe(decision);
      expect(returned.kind).toBe('accept');
      expect(returned.value).toBeUndefined();
      expect(Object.hasOwn(returned, 'value')).toBe(false);
      expect(returned.content).toHaveLength(1);
      const pointer = returned.content?.[0]?.text ?? '';
      expect(pointer.startsWith(POINTER_MARKER)).toBe(true);
      expect(pointer.length).toBeLessThanOrEqual(480 + POINTER_OVERHEAD_MAX_CHARS);
      expect(pointer.length).toBeLessThan(1500);
      const artifactId = pointerArtifactId(returned);
      expect(pointer).toContain(`artifact: ${artifactId}`);
      expect(pointer).toContain(`workspace: ${WS}`);
      expect(pointer).toContain(`size: ${originalChars} chars`);
      expect(pointer).toContain('searchable=true; read-back verified=true');
      expect(pointer).toContain('preview (up to 480 chars):');
      expect(pointer).toContain('CAPTURE-MARKER');
      expect(pointer).toContain(`ctx_get({ artifactId: "${artifactId}" })`);
      // The preview is the first 480 characters of the original text (ellipsis counts inside the bound).
      expect(pointer).toContain(`${original.slice(0, 479)}…`);
      expect(pointer).not.toContain('HIDDEN-TAIL');
      // The original decision object was not mutated.
      expect(Object.hasOwn(decision, 'content')).toBe(false);

      // Core wrote `captured`; the adapter added exactly one `replaced` entry with honest fields.
      const replacedEntries = await waitForLedger(r.reader, WS, (entry) => entry.action === 'replaced');
      expect(replacedEntries).toHaveLength(1);
      const entry = replacedEntries[0]!;
      const originalBytes = Buffer.byteLength(original, 'utf8');
      const pointerBytes = Buffer.byteLength(pointer, 'utf8');
      expect(entry).toMatchObject({
        action: 'replaced',
        outcome: 'ok',
        workspaceId: WS,
        sessionId: 'session_1',
        principalId: 'dsh',
        tool: 'pwsh',
        artifactId,
        originalBytes,
        displayedBytes: pointerBytes,
        avoidedTokensEstimate: Math.ceil((originalBytes - pointerBytes) / 4),
        retrievalTokensEstimate: 0,
        detail: {
          isPtc: false,
          originalChars,
          pointerChars: pointer.length,
          blockCount: 1,
          previewChars: 480,
          mode: 'local',
          recovered: true,
          readBackVerified: true,
          dshSpillBaseline: null,
          captureMode: 'replace',
          created: true,
          deduplicated: false,
          workspaceSource: 'override',
        },
      });
      expect(typeof entry.durationMs).toBe('number');
      const ledger = await r.reader.ledger(WS);
      expect(ledger.filter((item) => item.action === 'captured')).toHaveLength(1);
      expect(ledger.filter((item) => item.action === 'fallback')).toHaveLength(0);
      expect(ledger.filter((item) => item.action === 'deduplicated')).toHaveLength(0);
      const artifact = (await r.reader.artifacts(WS))[0]!;
      expect(artifact.id).toBe(artifactId);
      expect(artifact.byteSize).toBe(originalBytes);
      expect(artifact.origin).toMatchObject({ sessionId: 'session_1', principalId: 'dsh', source: { kind: 'tool', name: 'pwsh', callId: 'call_big' } });

      // Pointer recovery: ctx_get returns the exact original text (paged to the full length).
      const got = await callTool(r.ctx, 'ctx_get', { artifactId, maxChars: 16000 }, makeExec(r.agent));
      expect(got.value.text).toBe(original);
      expect(got.value.totalChars).toBe(originalChars);
      expect(got.value.truncated).toBe(false);
    } finally {
      await r.close();
    }
  });

  it('treats the threshold as inclusive and preserves multi-block boundaries through capture and read-back', async () => {
    const r = await rig();
    try {
      // Exactly at the default threshold (4000) → captured and replaced.
      const atThreshold = largeText(4000, 'AT-THRESHOLD');
      const first = await invokePost(r.ctx, makeExec(r.agent, { name: 'read', callId: 'c_at' }), textResult(atThreshold));
      expect(first.returned.content?.[0]?.text ?? '').toContain('size: 4000 chars');

      // One character below → passes through unchanged, no artifact.
      const below = largeText(3999, 'BELOW');
      const decision = { kind: 'accept' as const };
      const second = await invokePost(r.ctx, makeExec(r.agent, { name: 'read', callId: 'c_below' }), textResult(below), { decision });
      expect(second.returned).toBe(decision);

      // Multi-block: both blocks preserved verbatim (order + boundaries), not joined into one block.
      const blockOne = `BLOCK-ONE ${'a'.repeat(3000)}`;
      const blockTwo = `BLOCK-TWO ${'b'.repeat(3000)}`;
      const multi = await invokePost(
        r.ctx,
        makeExec(r.agent, { name: 'pwsh', callId: 'c_multi' }),
        blocksResult([{ type: 'text', text: blockOne }, { type: 'text', text: blockTwo }]),
      );
      const pointer = multi.returned.content?.[0]?.text ?? '';
      expect(pointer).toContain('2 text block(s)');
      const artifactId = pointerArtifactId(multi.returned);
      const got0 = await callTool(r.ctx, 'ctx_get', { artifactId, blockIndex: 0, maxChars: 16000 }, makeExec(r.agent));
      const got1 = await callTool(r.ctx, 'ctx_get', { artifactId, blockIndex: 1, maxChars: 16000 }, makeExec(r.agent));
      expect(got0.value.text).toBe(blockOne);
      expect(got1.value.text).toBe(blockTwo);
      expect(got0.value.totalBlocks).toBe(2);
      const replaced = await waitForLedger(r.reader, WS, (entry) => entry.action === 'replaced' && entry.artifactId === artifactId);
      expect(replaced[0]?.detail).toMatchObject({ blockCount: 2, originalChars: blockOne.length + blockTwo.length });

      const ledger = await r.reader.ledger(WS);
      expect(ledger.filter((entry) => entry.action === 'captured')).toHaveLength(2); // threshold + multi-block
      expect(ledger.filter((entry) => entry.action === 'replaced')).toHaveLength(2);
      expect(await r.reader.artifacts(WS)).toHaveLength(2);
    } finally {
      await r.close();
    }
  });

  it('honours custom captureMinChars / replacePreviewChars and keeps the pointer bounded', async () => {
    const r = await rig({ captureMinChars: 500, replacePreviewChars: 80 });
    try {
      const original = `CUSTOM ${'m'.repeat(600)}`;
      const { returned } = await invokePost(r.ctx, makeExec(r.agent, { name: 'read', callId: 'c_custom' }), textResult(original));
      const pointer = returned.content?.[0]?.text ?? '';
      expect(pointer).toContain('up to 80 chars');
      expect(pointer).toContain(`${original.slice(0, 79)}…`);
      expect(pointer).not.toContain(original.slice(80, 200));
      expect(pointer.length).toBeLessThanOrEqual(80 + POINTER_OVERHEAD_MAX_CHARS);
      expect(pointer).toContain('size: 607 chars');

      // Below the custom threshold (499) passes through.
      const small = await invokePost(r.ctx, makeExec(r.agent, { name: 'read', callId: 'c_small' }), textResult(largeText(499, 'SMALL')));
      expect(small.returned).toEqual({ kind: 'accept' });
      expect(await r.reader.artifacts(WS)).toHaveLength(1);
    } finally {
      await r.close();
    }
  });

  it('passes through small, error, non-text, empty, own-tool, run_code, pointer and spill-notice results unchanged', async () => {
    const r = await rig({ excludeTools: ['excluded_tool'] });
    try {
      const big = largeText(6000, 'PASSTHROUGH');
      const cases: Array<{ name: string; execName: string; result: ReturnType<typeof textResult>; decision?: Record<string, unknown> }> = [
        { name: 'small text', execName: 'read', result: textResult(largeText(3999, 'SMALL')) },
        { name: 'error result', execName: 'read', result: textResult(big, { isError: true }) },
        { name: 'non-text image', execName: 'read', result: blocksResult([{ type: 'text', text: big }, { type: 'image', attachment: { attachmentId: 'att_1' } }]) },
        { name: 'image only', execName: 'read_image', result: blocksResult([{ type: 'image', attachment: { attachmentId: 'att_2' } }]) },
        { name: 'empty content', execName: 'read', result: blocksResult([]) },
        { name: 'empty text block', execName: 'read', result: blocksResult([{ type: 'text', text: '' }]) },
        { name: 'value-only result (no content blocks)', execName: 'read', result: { isError: false, content: [], value: { structured: true } } as unknown as ReturnType<typeof textResult> },
        { name: 'own ctx_search', execName: 'ctx_search', result: textResult(big) },
        { name: 'own ctx_get', execName: 'ctx_get', result: textResult(big) },
        { name: 'own ctx_resume', execName: 'ctx_resume', result: textResult(big) },
        { name: 'own ctx_stats', execName: 'ctx_stats', result: textResult(big) },
        { name: 'own ctx_doctor', execName: 'ctx_doctor', result: textResult(big) },
        { name: 'own ctx_purge', execName: 'ctx_purge', result: textResult(big) },
        { name: 'run_code', execName: 'run_code', result: textResult(big) },
        { name: 'excluded_tool', execName: 'excluded_tool', result: textResult(big) },
        { name: 'already a pointer', execName: 'read', result: textResult(`${POINTER_MARKER} everything ${'x'.repeat(6000)}`) },
        { name: 'spill notice present', execName: 'read', result: textResult(`${'x'.repeat(6000)}\n${SPILL_NOTICE}`) },
        { name: 'block decision', execName: 'read', result: textResult(big), decision: { kind: 'block', feedback: [{ type: 'text', text: 'denied' }] } },
        { name: 'decision already replaced content', execName: 'read', result: textResult(big), decision: { kind: 'accept', content: [{ type: 'text', text: 'other policy' }] } },
        { name: 'decision replaces value', execName: 'read', result: textResult(big), decision: { kind: 'accept', value: { other: 'policy' } } },
      ];
      for (const [index, entry] of cases.entries()) {
        const decision = entry.decision ?? { kind: 'accept' };
        const exec = makeExec(r.agent, { name: entry.execName, callId: `pass_${index}` });
        const before = { ...decision };
        const { returned } = await invokePost(r.ctx, exec, entry.result, { decision: decision as any });
        expect(returned, entry.name).toBe(decision);
        expect(decision, entry.name).toEqual(before);
        if (entry.decision === undefined) expect(Object.hasOwn(decision, 'content'), entry.name).toBe(false);
      }
      // Nothing was captured, replaced or fell back.
      const ledger = await r.reader.ledger(WS);
      expect(ledger.filter((entry) => entry.action === 'captured' || entry.action === 'replaced' || entry.action === 'fallback' || entry.action === 'error')).toHaveLength(0);
      expect(await r.reader.artifacts(WS)).toHaveLength(0);
    } finally {
      await r.close();
    }
  });

  it('replaces content only for a native result that also carries a canonical value (value is never copied or changed)', async () => {
    const r = await rig();
    try {
      const original = `NATIVE-VALUE ${'v'.repeat(6000)}`;
      const value = { rows: [1, 2, 3], nested: { ok: true } };
      const result = textResult(original, { value });
      const { returned } = await invokePost(r.ctx, makeExec(r.agent, { name: 'read', callId: 'c_native_value' }), result);
      expect(returned.content?.[0]?.text ?? '').toContain(POINTER_MARKER);
      expect(Object.hasOwn(returned, 'value')).toBe(false);
      expect(returned.value).toBeUndefined();
      expect(result.value).toBe(value);
      expect(result.value).toEqual({ rows: [1, 2, 3], nested: { ok: true } });
    } finally {
      await r.close();
    }
  });

  it('hard-excludes own ctx_* tools and run_code regardless of config, while excludeTools adds exact-name exclusions', async () => {
    expect(isHardExcludedTool('ctx_search')).toBe(true);
    expect(isHardExcludedTool('ctx_custom_future')).toBe(true);
    expect(isHardExcludedTool('run_code')).toBe(true);
    expect(isHardExcludedTool('read')).toBe(false);
    const r = await rig({ excludeTools: ['read', 'pwsh'] });
    try {
      await invokePost(r.ctx, makeExec(r.agent, { name: 'read', callId: 'c1' }), textResult(largeText(6000)));
      await invokePost(r.ctx, makeExec(r.agent, { name: 'pwsh', callId: 'c2' }), textResult(largeText(6000)));
      expect(await r.reader.artifacts(WS)).toHaveLength(0);
      const other = await invokePost(r.ctx, makeExec(r.agent, { name: 'grep', callId: 'c3' }), textResult(largeText(6000, 'GREP')));
      expect(other.returned.content?.[0]?.text ?? '').toContain(POINTER_MARKER);
      expect(await r.reader.artifacts(WS)).toHaveLength(1);
    } finally {
      await r.close();
    }
  });

  it('supports capture-only mode: stores + verifies the artifact, leaves the visible result unchanged, writes no adapter ledger entry', async () => {
    const r = await rig({ replaceLargeResults: false, adminTools: true });
    try {
      const original = `OBSERVE-ONLY ${'o'.repeat(6000)}`;
      const decision = { kind: 'accept' as const };
      const { returned, nextCalls } = await invokePost(r.ctx, makeExec(r.agent, { name: 'pwsh', callId: 'c_observe' }), textResult(original), { decision });
      expect(returned).toBe(decision);
      expect(nextCalls).toBe(1);
      const ledger = await r.reader.ledger(WS);
      expect(ledger.filter((entry) => entry.action === 'captured')).toHaveLength(1);
      expect(ledger.filter((entry) => entry.action === 'replaced')).toHaveLength(0);
      expect(ledger.filter((entry) => entry.action === 'fallback')).toHaveLength(0);
      const artifact = (await r.reader.artifacts(WS))[0]!;
      // The artifact is searchable and fully recoverable even though no pointer was shown.
      const search = await callTool(r.ctx, 'ctx_search', { query: 'OBSERVE-ONLY' }, makeExec(r.agent));
      expect(search.value.hitCount).toBe(1);
      expect(search.value.hits[0].artifactId).toBe(artifact.id);
      const got = await callTool(r.ctx, 'ctx_get', { artifactId: artifact.id, maxChars: 16000 }, makeExec(r.agent));
      expect(got.value.text).toBe(original);
      const doctor = await callTool(r.ctx, 'ctx_doctor', {}, makeExec(r.agent));
      expect(doctor.value.counters.some((item: any) => item.name === 'capturesOnly' && item.count === 1)).toBe(true);
    } finally {
      await r.close();
    }
  });

  it('does nothing when captureEnabled is false (even with replaceLargeResults true)', async () => {
    const r = await rig({ captureEnabled: false, replaceLargeResults: true });
    try {
      const decision = { kind: 'accept' as const };
      const { returned } = await invokePost(r.ctx, makeExec(r.agent, { name: 'read', callId: 'c_off' }), textResult(largeText(6000)), { decision });
      expect(returned).toBe(decision);
      expect(await r.reader.artifacts(WS)).toHaveLength(0);
      expect((await r.reader.ledger(WS)).filter((entry) => entry.action === 'captured' || entry.action === 'replaced' || entry.action === 'fallback')).toHaveLength(0);
    } finally {
      await r.close();
    }
  });

  it('dedupes by agent+callId+tool, while core content dedupe still allows a second pointer for a new call', async () => {
    const r = await rig();
    try {
      const original = `DEDUPE ${'d'.repeat(5000)}`;
      const exec = makeExec(r.agent, { name: 'pwsh', callId: 'call_dup' });
      const first = await invokePost(r.ctx, exec, textResult(original));
      const pointer1 = first.returned.content?.[0]?.text ?? '';
      expect(pointer1).toContain(POINTER_MARKER);

      // Same call re-delivered: pass through unchanged, no second replacement.
      const secondDecision = { kind: 'accept' as const };
      const second = await invokePost(r.ctx, exec, textResult(original), { decision: secondDecision });
      expect(second.returned).toBe(secondDecision);

      // A new call with identical content: core dedupes storage to the same artifact; replacement still happens.
      const otherCall = await invokePost(r.ctx, makeExec(r.agent, { name: 'pwsh', callId: 'call_dup_2' }), textResult(original));
      const pointer2 = otherCall.returned.content?.[0]?.text ?? '';
      expect(pointer2).toContain(POINTER_MARKER);
      expect(pointerArtifactId(otherCall.returned)).toBe(pointerArtifactId(first.returned));

      // Empty callId cannot identify a call → no dedupe key; two different texts both capture.
      const noIdA = await invokePost(r.ctx, makeExec(r.agent, { name: 'pwsh', callId: '' }), textResult(largeText(5000, 'NOID-A')));
      const noIdB = await invokePost(r.ctx, makeExec(r.agent, { name: 'pwsh', callId: '' }), textResult(largeText(5000, 'NOID-B')));
      expect(noIdA.returned.content?.[0]?.text ?? '').toContain(POINTER_MARKER);
      expect(noIdB.returned.content?.[0]?.text ?? '').toContain(POINTER_MARKER);
      expect(pointerArtifactId(noIdA.returned)).not.toBe(pointerArtifactId(noIdB.returned));

      const ledger = await r.reader.ledger(WS);
      expect(ledger.filter((entry) => entry.action === 'captured')).toHaveLength(3);
      expect(ledger.filter((entry) => entry.action === 'deduplicated')).toHaveLength(1);
      // replaced: call_dup, call_dup_2 (deduped content, new pointer), and both empty-callId calls.
      expect(ledger.filter((entry) => entry.action === 'replaced')).toHaveLength(4);
      expect(await r.reader.artifacts(WS)).toHaveLength(3);
    } finally {
      await r.close();
    }
  });

  it('passes PTC nested results through by default and never touches canonical values', async () => {
    const r = await rig();
    try {
      const original = `PTC-NESTED ${'p'.repeat(6000)}`;
      const value = { canonical: ['program', 'value'] };
      const result = textResult(original, { value });
      const decision = { kind: 'accept' as const };
      const nestedExec = makeExec(r.agent, { name: 'pwsh', callId: 'parent:ptc:1', parent: { token: 'ptc-token', host: undefined } });
      const { returned } = await invokePost(r.ctx, nestedExec, result, { decision });
      expect(returned).toBe(decision);
      expect(result.value).toBe(value);
      expect(await r.reader.artifacts(WS)).toHaveLength(0);
      expect((await r.reader.ledger(WS)).filter((entry) => entry.action === 'captured' || entry.action === 'replaced')).toHaveLength(0);

      // Outer `run_code` is hard-excluded too (its result is the model-facing program output).
      const outer = await invokePost(r.ctx, makeExec(r.agent, { name: 'run_code', callId: 'call_run_code' }), textResult(largeText(6000, 'RUNCODE')));
      expect(outer.returned).toEqual({ kind: 'accept' });
      expect(await r.reader.artifacts(WS)).toHaveLength(0);
    } finally {
      await r.close();
    }
  });

  it('supports opt-in PTC nested capture (capture-only) and replacement without ever emitting value', async () => {
    const captureOnly = await rig({ capturePtcNested: true });
    try {
      const original = `PTC-OPTIN ${'p'.repeat(6000)}`;
      const value = { canonical: true };
      const nested = makeExec(captureOnly.agent, { name: 'pwsh', callId: 'parent:ptc:2', parent: { token: 'ptc', host: undefined } });
      const decision = { kind: 'accept' as const };
      const result = textResult(original, { value });
      const { returned } = await invokePost(captureOnly.ctx, nested, result, { decision });
      expect(returned).toBe(decision);
      expect(result.value).toBe(value);
      expect(await captureOnly.reader.artifacts(WS)).toHaveLength(1);
      const ledger = await captureOnly.reader.ledger(WS);
      expect(ledger.filter((entry) => entry.action === 'captured')).toHaveLength(1);
      expect(ledger.filter((entry) => entry.action === 'replaced')).toHaveLength(0);
    } finally {
      await captureOnly.close();
    }

    const replace = await rig({ capturePtcNested: true, replacePtcNested: true });
    try {
      const original = `PTC-REPLACE ${'r'.repeat(6000)}`;
      const value = { canonical: { nested: true } };
      const nested = makeExec(replace.agent, { name: 'pwsh', callId: 'parent:ptc:3', parent: { token: 'ptc', host: undefined } });
      const result = textResult(original, { value });
      const { returned } = await invokePost(replace.ctx, nested, result, { decision: { kind: 'accept' } });
      const pointer = returned.content?.[0]?.text ?? '';
      expect(pointer).toContain(POINTER_MARKER);
      expect(Object.hasOwn(returned, 'value')).toBe(false);
      expect(returned.value).toBeUndefined();
      expect(result.value).toBe(value);
      const replaced = await waitForLedger(replace.reader, WS, (entry) => entry.action === 'replaced');
      expect(replaced[0]?.detail).toMatchObject({ isPtc: true, captureMode: 'replace', recovered: true, readBackVerified: true });
      const artifactId = pointerArtifactId(returned);
      const got = await callTool(replace.ctx, 'ctx_get', { artifactId, maxChars: 16000 }, makeExec(replace.agent));
      expect(got.value.text).toBe(original);
      // Direct (non-nested) calls still report isPtc:false.
      await invokePost(replace.ctx, makeExec(replace.agent, { name: 'read', callId: 'c_direct' }), textResult(largeText(5000, 'DIRECT')));
      const direct = await waitForLedger(replace.reader, WS, (entry) => entry.action === 'replaced' && (entry.detail as any).isPtc === false);
      expect(direct).toHaveLength(1);
    } finally {
      await replace.close();
    }
  });

  it('preserves outer spill composition: a small returned pointer is not re-bounded, and capture-only leaves spill to DSH', async () => {
    // Simulate DSH spill composed outside the plugin: it calls next() and then bounds
    // `decision.content ?? result.content` if it exceeds a budget.
    const r = await rig({ replaceLargeResults: true, adminTools: true });
    try {
      const original = largeText(6000, 'SPILL-OUTER');
      let observedFinal: string | undefined;
      const spillBudget = 3000;
      const outerSpill = async (): Promise<void> => {
        const decision = await (r.ctx.postExecute().listener as any)(makeExec(r.agent, { name: 'pwsh', callId: 'c_spill' }), textResult(original), async () => ({ kind: 'accept' }));
        const chosen = decision.content ?? [{ type: 'text', text: original }];
        let text = chosen.map((block: any) => block.text ?? '').join('');
        if (text.length > spillBudget) {
          text = `${text.slice(0, 1000)}\n\n(Omitted ${text.length - 1000} bytes. Full formatted result stored at: /tmp/spill-c.txt. Read the file to inspect.)`;
        }
        observedFinal = text;
      };
      await outerSpill();
      expect(observedFinal?.startsWith(POINTER_MARKER)).toBe(true);
      expect(observedFinal?.length).toBeLessThan(spillBudget);
      expect(observedFinal).not.toContain('Omitted');

      // tools/result sees the final content; for a returned pointer it records no spill baseline event.
      invokeToolResult(r.ctx, makeExec(r.agent, { name: 'pwsh', callId: 'c_spill' }), textResult(observedFinal ?? ''));
    } finally {
      await r.close();
    }

    // When spill ran before the adapter (composed inside us), the adapter sees a bounded
    // result with a spill notice and refuses to capture it as if it were complete.
    const captureOnly = await rig({ replaceLargeResults: false, adminTools: true });
    try {
      const spilled = `${'x'.repeat(1000)}\n\n${SPILL_NOTICE}`;
      const decision = { kind: 'accept' as const };
      const { returned } = await invokePost(captureOnly.ctx, makeExec(captureOnly.agent, { name: 'pwsh', callId: 'c_spilled' }), textResult(spilled), { decision });
      expect(returned).toBe(decision);
      expect(await captureOnly.reader.artifacts(WS)).toHaveLength(0);
      // The tools/result observer records the real DSH spill baseline for this non-replaced call.
      invokeToolResult(captureOnly.ctx, makeExec(captureOnly.agent, { name: 'pwsh', callId: 'c_spilled' }), textResult(spilled));
      const doctor = await callTool(captureOnly.ctx, 'ctx_doctor', { verbose: true }, makeExec(captureOnly.agent));
      expect(doctor.value.counters.some((item: any) => item.name === 'spillObserved' && item.count === 1)).toBe(true);
      const spillEvent = doctor.value.events.find((event: any) => event.kind === 'tool-result');
      expect(spillEvent).toBeDefined();
      expect(spillEvent.summary).toContain('spillNoticeSeen=true');
      expect(spillEvent.summary).toContain('omittedBytes=50000');
      expect(spillEvent.summary).toContain('finalChars=');
    } finally {
      await captureOnly.close();
    }
  });

  it('re-throws next() failures unchanged and swallows internal listener errors as fail-open', async () => {
    const r = await rig({ adminTools: true });
    try {
      const policyError = new Error('inner policy failed');
      await expect(
        invokePost(r.ctx, makeExec(r.agent, { name: 'pwsh', callId: 'c_next_err' }), textResult(largeText(6000)), { nextError: policyError }),
      ).rejects.toBe(policyError);

      // A hostile result getter throws inside the listener; the original decision is returned unchanged.
      const hostile: any = { isError: false };
      Object.defineProperty(hostile, 'content', {
        get() {
          throw new Error('hostile content getter');
        },
      });
      const decision = { kind: 'accept' as const };
      const { returned } = await invokePost(r.ctx, makeExec(r.agent, { name: 'pwsh', callId: 'c_hostile' }), hostile, { decision });
      expect(returned).toBe(decision);
      expect(await r.reader.artifacts(WS)).toHaveLength(0);

      const doctor = await callTool(r.ctx, 'ctx_doctor', {}, makeExec(r.agent));
      const counters = new Map<string, number>(doctor.value.counters.map((item: any) => [item.name, item.count]));
      expect(counters.get('postExecuteErrors')).toBe(1);
      expect(counters.get('captureInternalErrors')).toBe(1);
    } finally {
      await r.close();
    }
  });

  it('no-ops safely on a degraded store (original decision returned, no throw)', async () => {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    const dataDir = join(temp.dir, 'store');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'tessera.sqlite'), 'not a database', 'utf8');
    applyTo(ctx, { dataDir, workspaceId: WS, adminTools: true });
    const agent = makeAgent('session_1', { cwd: temp.dir });
    try {
      const decision = { kind: 'accept' as const };
      const { returned } = await invokePost(ctx, makeExec(agent, { name: 'pwsh', callId: 'c_degraded' }), textResult(largeText(6000)), { decision });
      expect(returned).toBe(decision);
      const doctor = await callTool(ctx, 'ctx_doctor', {}, makeExec(agent));
      const counters = new Map<string, number>(doctor.value.counters.map((item: any) => [item.name, item.count]));
      expect(counters.get('captureSkipped:unavailable')).toBe(1);
      expect(doctor.value.ok).toBe(false);
      await invokeCreated(ctx, { agent, source: 'resume' });
      expect(agent.injected).toEqual([]);
    } finally {
      await ctx.dispose();
      temp.cleanup();
    }
  });

  it('bounds the pointer for pathological inputs and never exceeds previewChars + 1024', () => {
    for (const previewChars of [80, 480, 4000] as const) {
      const result = buildPointer({
        tool: 'T'.repeat(500),
        callId: 'C'.repeat(500),
        artifactId: 'A'.repeat(500),
        workspaceId: 'W'.repeat(500),
        originalChars: 123456,
        originalBytes: 234567,
        blockCount: 7,
        preview: 'P'.repeat(20_000),
        previewChars,
      });
      expect(result.text.length).toBeLessThanOrEqual(previewChars + POINTER_OVERHEAD_MAX_CHARS);
      expect(result.text.startsWith(POINTER_MARKER)).toBe(true);
      expect(result.text).toContain('ctx_get({ artifactId: "');
      expect(result.text).toContain('Recover the full result with ctx_get');
      expect(result.previewChars).toBeLessThanOrEqual(previewChars);
      expect(result.previewTruncated).toBe(true);
      expect(result.bytes).toBe(Buffer.byteLength(result.text, 'utf8'));
      expect(result.chars).toBe(result.text.length);
      expect(result.content).toEqual([{ type: 'text', text: result.text }]);
    }
    // A short preview is not padded or marked truncated.
    const short = buildPointer({
      tool: 'read',
      callId: '',
      artifactId: 'art_' + '0'.repeat(32),
      workspaceId: 'ws_test',
      originalChars: 4000,
      originalBytes: 4000,
      blockCount: 1,
      preview: 'short preview',
      previewChars: 480,
    });
    expect(short.previewTruncated).toBe(false);
    expect(short.previewChars).toBe('short preview'.length);
    expect(short.text).toContain('preview (up to 480 chars):\nshort preview');
    expect(short.text).not.toContain('(call ');
  });
});

describe('remote-mode capture and fail-open semantics', () => {
  const remoteConfig = {
    workspaceId: WS,
    remoteUrl: 'http://127.0.0.1:8797',
    remoteToken: 'remote-token-value',
    remoteTimeoutMs: 250,
  };

  function remoteRig(handlers: Record<string, any>, overrides: Record<string, unknown> = {}) {
    const temp = makeTempDir();
    const ctx = new FakeContext();
    const agent = makeAgent('session_1', { cwd: temp.dir });
    const stub = installFetchStub(handlers);
    applyTo(ctx, { ...remoteConfig, ...overrides });
    return { temp, ctx, agent, stub, close: async () => { await ctx.dispose(); temp.cleanup(); } };
  }

  it('captures through the remote client and records replaced facts with the sanitized mode (no token/URL in the pointer)', async () => {
    const original = `REMOTE-CAPTURE ${'r'.repeat(6000)}`;
    const handlers = {
      ingest: (body: any) => okResponse(remoteIngestResult({
        id: 'art_remote_1', workspaceId: WS, text: original, tool: body.source.name, callId: body.source.callId, sessionId: body.sessionId,
      })),
      get: () => okResponse(remoteGetResult({ id: 'art_remote_1', workspaceId: WS, text: original, tool: 'pwsh', callId: 'c_remote', sessionId: 'session_1' })),
      record: (body: any) => okResponse({ id: 'ledger_remote', outcome: 'ok', at: '2026-12-18T00:00:00.000Z', ...body }),
    };
    const r = remoteRig(handlers);
    try {
      const { returned } = await invokePost(r.ctx, makeExec(r.agent, { name: 'pwsh', callId: 'c_remote' }), textResult(original));
      const pointer = returned.content?.[0]?.text ?? '';
      expect(pointer.startsWith(POINTER_MARKER)).toBe(true);
      expect(pointer).toContain('artifact: art_remote_1');
      expect(pointer).toContain(`workspace: ${WS}`);
      expect(pointer).not.toContain('remote-token-value');
      expect(pointer).not.toContain('127.0.0.1');
      expect(pointer).not.toContain('mode=');
      expect(r.stub.calls.filter((call) => call.op !== 'record').map((call) => call.op)).toEqual(['ingest', 'get']);
      expect(r.stub.calls[0]?.body).toMatchObject({ workspaceId: WS, sessionId: 'session_1', principalId: 'dsh', source: { kind: 'tool', name: 'pwsh', callId: 'c_remote' } });
      expect(r.stub.calls[0]?.authorization).toBe('Bearer remote-token-value');

      const records = await waitForRecord(r.stub.calls, (body) => body.action === 'replaced');
      expect(records).toHaveLength(1);
      const entry = records[0];
      expect(entry).toMatchObject({
        workspaceId: WS,
        sessionId: 'session_1',
        principalId: 'dsh',
        action: 'replaced',
        outcome: 'ok',
        tool: 'pwsh',
        artifactId: 'art_remote_1',
        originalBytes: Buffer.byteLength(original, 'utf8'),
        displayedBytes: Buffer.byteLength(pointer, 'utf8'),
        avoidedTokensEstimate: Math.ceil((Buffer.byteLength(original, 'utf8') - Buffer.byteLength(pointer, 'utf8')) / 4),
        retrievalTokensEstimate: 0,
        detail: { isPtc: false, mode: 'remote', recovered: true, readBackVerified: true, dshSpillBaseline: null, captureMode: 'replace' },
      });
      expect(JSON.stringify(entry)).not.toContain('remote-token-value');
      expect(JSON.stringify(entry)).not.toContain('127.0.0.1');
    } finally {
      await r.close();
    }
  });

  it('fails open on ingest failure with a fallback ledger entry and never returns a pointer', async () => {
    const handlers = {
      ingest: () => failureResponse('UNAVAILABLE', 'service down', true, 503),
      record: (body: any) => okResponse({ id: 'ledger_remote', outcome: body.outcome ?? 'ok', at: '2026-12-18T00:00:00.000Z', ...body }),
    };
    const r = remoteRig(handlers);
    try {
      const original = largeText(6000, 'INGEST-FAIL');
      const decision = { kind: 'accept' as const };
      const { returned } = await invokePost(r.ctx, makeExec(r.agent, { name: 'pwsh', callId: 'c_fail' }), textResult(original), { decision });
      expect(returned).toBe(decision);
      expect(r.stub.calls.map((call) => call.op)).toEqual(['ingest', 'record']);
      const records = await waitForRecord(r.stub.calls, (body) => body.action === 'fallback');
      const entry = records[0];
      expect(entry).toMatchObject({
        workspaceId: WS,
        sessionId: 'session_1',
        principalId: 'dsh',
        action: 'fallback',
        outcome: 'fallback',
        tool: 'pwsh',
        originalBytes: Buffer.byteLength(original, 'utf8'),
        detail: { reason: 'ingest-failed', mode: 'remote', isPtc: false, errorCode: 'UNAVAILABLE', retryable: true, errorName: 'TesseraError', workspaceSource: 'override' },
      });
      expect(JSON.stringify(entry)).not.toContain('remote-token-value');
    } finally {
      await r.close();
    }
  });

  it('fails open when the artifact is not searchable', async () => {
    const original = largeText(6000, 'NOT-SEARCHABLE');
    const handlers = {
      ingest: () => okResponse(remoteIngestResult({ id: 'art_ns', workspaceId: WS, text: original, searchable: false })),
      record: (body: any) => okResponse({ id: 'ledger_remote', outcome: body.outcome ?? 'ok', at: '2026-12-18T00:00:00.000Z', ...body }),
    };
    const r = remoteRig(handlers);
    try {
      const decision = { kind: 'accept' as const };
      const { returned } = await invokePost(r.ctx, makeExec(r.agent, { name: 'read', callId: 'c_ns' }), textResult(original), { decision });
      expect(returned).toBe(decision);
      expect(r.stub.calls.map((call) => call.op)).toEqual(['ingest', 'record']);
      const records = await waitForRecord(r.stub.calls, (body) => body.action === 'fallback');
      expect(records[0]?.detail).toMatchObject({ reason: 'not-searchable', artifactId: 'art_ns', mode: 'remote' });
    } finally {
      await r.close();
    }
  });

  it('fails open when read-back verification mismatches or throws', async () => {
    const original = largeText(6000, 'READBACK-MISMATCH');
    const mismatchHandlers = {
      ingest: () => okResponse(remoteIngestResult({ id: 'art_mismatch', workspaceId: WS, text: original })),
      get: () => okResponse(remoteGetResult({ id: 'art_mismatch', workspaceId: WS, text: 'different stored text' })),
      record: (body: any) => okResponse({ id: 'ledger_remote', outcome: body.outcome ?? 'ok', at: '2026-12-18T00:00:00.000Z', ...body }),
    };
    const mismatch = remoteRig(mismatchHandlers);
    try {
      const decision = { kind: 'accept' as const };
      const { returned } = await invokePost(mismatch.ctx, makeExec(mismatch.agent, { name: 'read', callId: 'c_mm' }), textResult(original), { decision });
      expect(returned).toBe(decision);
      expect(mismatch.stub.calls.map((call) => call.op)).toEqual(['ingest', 'get', 'record']);
      const records = await waitForRecord(mismatch.stub.calls, (body) => body.action === 'fallback');
      expect(records[0]?.detail).toMatchObject({ reason: 'verification-failed', artifactId: 'art_mismatch', mode: 'remote' });
      expect(String((records[0]?.detail as any).verificationError)).toMatch(/does not match|expected/);
    } finally {
      await mismatch.close();
    }

    const throwHandlers = {
      ingest: () => okResponse(remoteIngestResult({ id: 'art_get_fail', workspaceId: WS, text: original })),
      get: () => failureResponse('UNAVAILABLE', 'content unavailable', true, 503),
      record: (body: any) => okResponse({ id: 'ledger_remote', outcome: body.outcome ?? 'ok', at: '2026-12-18T00:00:00.000Z', ...body }),
    };
    const throwRig = remoteRig(throwHandlers);
    try {
      const decision = { kind: 'accept' as const };
      const { returned } = await invokePost(throwRig.ctx, makeExec(throwRig.agent, { name: 'read', callId: 'c_gf' }), textResult(original), { decision });
      expect(returned).toBe(decision);
      const records = await waitForRecord(throwRig.stub.calls, (body) => body.action === 'fallback');
      expect(records[0]?.detail).toMatchObject({ reason: 'verification-failed', artifactId: 'art_get_fail' });
      expect(String((records[0]?.detail as any).verificationError)).toMatch(/UNAVAILABLE/);
    } finally {
      await throwRig.close();
    }
  });

  it('fails open on a remote timeout within the configured per-request bound', async () => {
    const handlers = {
      ingest: hangingHandler(),
      record: (body: any) => okResponse({ id: 'ledger_remote', outcome: body.outcome ?? 'ok', at: '2026-12-18T00:00:00.000Z', ...body }),
    };
    const r = remoteRig(handlers);
    try {
      const original = largeText(6000, 'TIMEOUT');
      const decision = { kind: 'accept' as const };
      const startedAt = Date.now();
      const { returned } = await invokePost(r.ctx, makeExec(r.agent, { name: 'pwsh', callId: 'c_timeout' }), textResult(original), { decision });
      const elapsed = Date.now() - startedAt;
      expect(returned).toBe(decision);
      expect(elapsed).toBeGreaterThanOrEqual(200);
      expect(elapsed).toBeLessThan(2_000);
      const records = await waitForRecord(r.stub.calls, (body) => body.action === 'fallback');
      expect(records[0]?.detail).toMatchObject({ reason: 'timeout', mode: 'remote', errorCode: 'UNAVAILABLE', retryable: true });
    } finally {
      await r.close();
    }
  });

  it('keeps the verified pointer even if the replaced ledger write fails, counting the ledger error', async () => {
    const original = `LEDGER-FAIL ${'l'.repeat(6000)}`;
    const handlers = {
      ingest: () => okResponse(remoteIngestResult({ id: 'art_ledger_fail', workspaceId: WS, text: original })),
      get: () => okResponse(remoteGetResult({ id: 'art_ledger_fail', workspaceId: WS, text: original })),
      record: () => failureResponse('INTERNAL', 'ledger unavailable', true, 500),
      doctor: () => okResponse({ ok: true, service: 'tessera', apiVersion: 1, checks: [] }),
    };
    const r = remoteRig(handlers, { adminTools: true });
    try {
      const { returned } = await invokePost(r.ctx, makeExec(r.agent, { name: 'pwsh', callId: 'c_ledger_fail' }), textResult(original));
      const pointer = returned.content?.[0]?.text ?? '';
      expect(pointer.startsWith(POINTER_MARKER)).toBe(true);
      expect(pointer).toContain('artifact: art_ledger_fail');
      // The failure is counted in diagnostics (the pointer was already returned).
      const doctor = await waitFor(async () => {
        const result = await callTool(r.ctx, 'ctx_doctor', {}, makeExec(r.agent));
        const count = result.value.counters.find((item: any) => item.name === 'ledgerWriteErrors')?.count ?? 0;
        return count >= 1 ? result : undefined;
      });
      expect(doctor.value.counters.find((item: any) => item.name === 'ledgerWriteErrors')?.count).toBe(1);
      expect(doctor.value.counters.some((item: any) => item.name === 'capturesReplaced' && item.count === 1)).toBe(true);
      expect(returned.content?.[0]?.text).toBe(pointer);
    } finally {
      await r.close();
    }
  });

  it('fails open when the remote service is unreachable (no pointer, fallback recorded)', async () => {
    const handlers = {
      ingest: () => Promise.reject(new TypeError('fetch failed')),
      record: (body: any) => okResponse({ id: 'ledger_remote', outcome: body.outcome ?? 'ok', at: '2026-12-18T00:00:00.000Z', ...body }),
    };
    const r = remoteRig(handlers);
    try {
      const decision = { kind: 'accept' as const };
      const { returned } = await invokePost(r.ctx, makeExec(r.agent, { name: 'read', callId: 'c_unreachable' }), textResult(largeText(6000, 'UNREACHABLE')), { decision });
      expect(returned).toBe(decision);
      const records = await waitForRecord(r.stub.calls, (body) => body.action === 'fallback');
      expect(records[0]?.detail).toMatchObject({ reason: 'ingest-failed', errorCode: 'UNAVAILABLE', retryable: true, mode: 'remote' });
    } finally {
      await r.close();
    }
  });
});
