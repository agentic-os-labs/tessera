import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const EXP = 'C:\\Workspace\\agenticos\\.dsh\\experiments\\2026-12-19-tessera-ab';
const TEST_HOME = path.join(EXP, 'home');
const RUNS = path.join(EXP, 'runs');

const pairArg = process.argv[2];
if (!pairArg) throw new Error('usage: node analyze-ab.mjs <pair-name>');
const result = JSON.parse(fs.readFileSync(path.join(RUNS, `${pairArg}-result.json`), 'utf8'));

const PRICE = {
  offPeak: { miss: 0.15, hit: 0.003, out: 0.6 },
  peak: { miss: 0.3, hit: 0.006, out: 1.2 },
};

function findSessionLog(sessionId) {
  const root = path.join(TEST_HOME, 'sessions');
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name === 'session.v4.jsonl.zstd' && p.includes(sessionId)) return p;
    }
  }
  return null;
}

function isPeak(timeMs) {
  const d = new Date(timeMs);
  const day = d.getUTCDay();
  const h = d.getUTCHours();
  return day >= 1 && day <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10));
}

function extractText(data) {
  const msg = data?.message || {};
  if (Array.isArray(msg.content)) return msg.content.map((c) => c.text || c.content || '').join('\n');
  return typeof msg.content === 'string' ? msg.content : '';
}

function parseArm(arm, a) {
  const log = findSessionLog(a.sessionId);
  if (!log) throw new Error(`session log not found for ${arm} ${a.sessionId}`);
  const dec = spawnSync('zstd', ['-dc', log], { encoding: 'utf8', maxBuffer: 200 * 1024 * 1024 });
  if (dec.status !== 0) throw new Error('zstd failed: ' + dec.stderr);
  const lines = dec.stdout.split('\n').filter(Boolean);
  const events = [];
  for (const l of lines) { try { events.push(JSON.parse(l)); } catch { /* ignore */ } }
  const usage = { input: 0, cacheRead: 0, output: 0, total: 0, count: 0 };
  const byClass = { offPeak: { input: 0, cacheRead: 0, output: 0, count: 0, cost: 0 }, peak: { input: 0, cacheRead: 0, output: 0, count: 0, cost: 0 } };
  const toolCalls = [];
  const bigCallIds = new Set();
  const bigResult = { chars: 0, pointer: false, spill: false, targetPresent: false };
  for (const ev of events) {
    if (ev.type === 'assistant/message') {
      const u = ev.data?.usage;
      if (u) {
        const inp = u.inputTokens || 0;
        const cr = u.cacheReadTokens || 0;
        const out = u.outputTokens || 0;
        usage.input += inp; usage.cacheRead += cr; usage.output += out; usage.total += (u.totalTokens ?? inp + cr + out); usage.count += 1;
        const cls = isPeak(ev.time) ? 'peak' : 'offPeak';
        const p = PRICE[cls];
        byClass[cls].input += inp; byClass[cls].cacheRead += cr; byClass[cls].output += out; byClass[cls].count += 1;
        byClass[cls].cost += (inp * p.miss + cr * p.hit + out * p.out) / 1e6;
      }
    }
    if (ev.type === 'tool/call') {
      let args = {};
      try { args = JSON.parse(ev.data?.arguments || '{}'); } catch {}
      toolCalls.push({ name: ev.data?.name, command: args.command ?? '', description: args.description ?? '', step: ev.data?.step });
      if (ev.data?.name === 'pwsh' && /Get-Content\s+-Raw\s+\.exp\/big-/.test(args.command ?? '')) bigCallIds.add(ev.data?.callId);
    }
    if (ev.type === 'tool/result') {
      const callId = ev.data?.message?.source?.callId || ev.data?.callId;
      if (bigCallIds.has(callId)) {
        const text = extractText(ev.data);
        bigResult.chars = text.length;
        bigResult.pointer = /Tessera artifact/i.test(text);
        bigResult.spill = /dsh-spill|output truncated|Omitted \d+/i.test(text);
        bigResult.targetPresent = a.targetRow ? text.includes(a.targetRow) : false;
        bigResult.preview = text.slice(0, 160).replace(/\n/g, ' ');
      }
    }
  }
  usage.cost = byClass.offPeak.cost + byClass.peak.cost;
  const bigCalls = toolCalls.filter((c) => c.name === 'pwsh' && /Get-Content\s+-Raw\s+\.exp\/big-/.test(c.command));
  const recovCalls = toolCalls.filter((c) => !c.command && c.name !== 'pwsh');
  const fillers = toolCalls.filter((c) => c.name === 'pwsh' && /Write-Output\s+'ack-[1-4]'/.test(c.command));
  const directReReads = toolCalls.filter((c, idx) => idx > 0 && c.name === 'pwsh' && /\.exp\/big-/.test(c.command) && !/Get-Content\s+-Raw/.test(c.command));
  const expectedCommands = new Set();
  for (const f of fillers) expectedCommands.add(f.command.trim());
  const extraCalls = toolCalls.filter((c) => {
    if (c.name === 'pwsh' && /Get-Content\s+-Raw\s+\.exp\/big-/.test(c.command)) return false;
    if (c.name === 'pwsh' && /Write-Output\s+'ack-[1-4]'/.test(c.command)) return false;
    return true;
  });
  let ledger = null;
  const dbPath = path.join(TEST_HOME, 'data', 'tessera-dsh', 'tessera.sqlite');
  if (a.profile === 'exp-on' && fs.existsSync(dbPath)) {
    try {
      const db = new DatabaseSync(dbPath);
      const rows = db.prepare("SELECT action, COUNT(*) n, COALESCE(SUM(original_bytes),0) orig, COALESCE(SUM(displayed_bytes),0) disp, COALESCE(SUM(avoided_tokens_estimate),0) avoided, COALESCE(SUM(retrieval_tokens_estimate),0) retrieval FROM ledger_entries WHERE session_id = ? GROUP BY action").all(a.sessionId);
      const artifacts = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(byte_size),0) bytes, COALESCE(SUM(estimated_tokens),0) est FROM artifacts WHERE workspace_id IN (SELECT DISTINCT workspace_id FROM ledger_entries WHERE session_id = ?)').get(a.sessionId);
      ledger = { rows, artifacts };
      db.close();
    } catch (e) { ledger = { error: String(e) }; }
  }
  return {
    arm,
    sessionId: a.sessionId,
    log,
    answerOk: a.answerOk,
    finalReason: a.finalReason,
    finalText: a.finalText,
    durationMs: a.durationMs,
    exitStatus: a.exitStatus,
    usage,
    byClass,
    toolCalls,
    bigResult,
    extraCalls,
    counts: { ...usage, bigCalls: bigCalls.length, fillers: fillers.length, recoveryCalls: recovCalls.length, directReReads: directReReads.length, pointerNotice: bigResult.pointer, spillNotice: bigResult.spill, extraCalls: extraCalls.length },
    validity: {
      bigCommandOnce: bigCalls.length === 1,
      fillersAll: fillers.length >= 4,
      answerOk: a.answerOk,
      noDirectReRead: directReReads.length === 0,
      cleanExit: a.exitStatus === 0 && a.finalReason === 'completed',
      noPointer: a.profile === 'exp-off' ? !bigResult.pointer : bigResult.pointer,
    },
    ledger,
  };
}

const out = { pair: pairArg, size: result.size, scenario: result.scenario, rep: result.rep, startedAt: result.startedAt, endedAt: result.endedAt, arms: {} };
for (const arm of Object.keys(result.arms)) out.arms[arm] = parseArm(arm, result.arms[arm]);
out.savings = null;
const off = out.arms.off, on = out.arms.on;
if (off && on) {
  out.savings = {
    offCost: off.usage.cost, onCost: on.usage.cost,
    savedUsd: off.usage.cost - on.usage.cost,
    savedPct: off.usage.cost ? ((off.usage.cost - on.usage.cost) / off.usage.cost) * 100 : null,
    offTokens: off.usage.total, onTokens: on.usage.total,
    tokenSaved: off.usage.total - on.usage.total,
    offInput: off.usage.input, onInput: on.usage.input,
    offCacheRead: off.usage.cacheRead, onCacheRead: on.usage.cacheRead,
    offOutput: off.usage.output, onOutput: on.usage.output,
  };
}
const f = path.join(RUNS, `${pairArg}-analysis.json`);
fs.writeFileSync(f, JSON.stringify(out, null, 2), 'utf8');
const brief = (x) => ({
  arm: x.arm, usage: { input: x.usage.input, cacheRead: x.usage.cacheRead, output: x.usage.output, costUsd: Number(x.usage.cost.toFixed(6)) },
  toolCalls: x.toolCalls.length, big: x.counts.bigCalls, fillers: x.counts.fillers, recovery: x.counts.recoveryCalls,
  bigResult: { chars: x.bigResult.chars, pointer: x.bigResult.pointer, spill: x.bigResult.spill, targetPresent: x.bigResult.targetPresent },
  extraCalls: x.extraCalls.map((c) => ({ name: c.name, command: (c.command || '').slice(0, 100), description: c.description })),
  validity: x.validity,
  ledger: x.ledger?.rows, artifacts: x.ledger?.artifacts,
});
console.log(JSON.stringify({ pair: pairArg, off: brief(off), on: brief(on), savings: out.savings }, null, 2));
console.log('ANALYSIS', f);
