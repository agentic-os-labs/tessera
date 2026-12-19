import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ev = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function findZstd() {
  const candidates = [
    process.env.ZSTD_PATH,
    'zstd',
    'zstd.exe',
    'C:\\ProgramData\\miniconda3\\Library\\bin\\zstd.exe',
    'C:\\Program Files\\zstd\\zstd.exe',
  ].filter(Boolean);
  for (const c of candidates) {
    const r = spawnSync(c, ['--version'], { encoding: 'utf8' });
    if (r.status === 0) return c;
  }
  throw new Error('zstd not found; set ZSTD_PATH to the zstd executable');
}
const zstd = findZstd();
const PRICE = {
  offPeak: { miss: 0.15, hit: 0.003, out: 0.6 },
  peak: { miss: 0.3, hit: 0.006, out: 1.2 },
};
function isPeak(ms) {
  const d = new Date(ms); const day = d.getUTCDay(); const h = d.getUTCHours();
  return day >= 1 && day <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10));
}
const index = JSON.parse(fs.readFileSync(path.join(ev, 'session-index.json'), 'utf8'));
let offCost = 0, onCost = 0, offTokens = 0, onTokens = 0, peakMsgs = 0, offMsgs = 0, mismatches = 0;
const lines = [];
for (const pair of index.pairs) {
  const inFinalMatrix = pair.includedInFinalMatrix !== false;
  const analysisPath = path.join(ev, 'runs', `${pair.pair}-analysis.json`);
  const analysis = fs.existsSync(analysisPath) ? JSON.parse(fs.readFileSync(analysisPath, 'utf8')) : null;
  const pairOut = { pair: pair.pair, inFinalMatrix, arms: {} };
  for (const [arm, a] of Object.entries(pair.arms)) {
    if (!a.sessionLog) { pairOut.arms[arm] = { skipped: true }; continue; }
    const log = path.join(ev, a.sessionLog);
    const d = spawnSync(zstd, ['-dc', log], { encoding: 'utf8', maxBuffer: 200 * 1024 * 1024 });
    if (d.status !== 0) throw new Error('zstd failed: ' + log);
    let cost = 0, tokens = 0, input = 0, cacheRead = 0, output = 0, count = 0, peak = 0, off = 0;
    for (const l of d.stdout.split('\n')) {
      if (!l.includes('"assistant/message"')) continue;
      let e; try { e = JSON.parse(l); } catch { continue; }
      const u = e.data?.usage; if (!u) continue;
      const i = u.inputTokens || 0, c = u.cacheReadTokens || 0, o = u.outputTokens || 0;
      const cls = isPeak(e.time) ? 'peak' : 'offPeak';
      if (cls === 'peak') peak++; else off++;
      const p = PRICE[cls];
      cost += (i * p.miss + c * p.hit + o * p.out) / 1e6;
      input += i; cacheRead += c; output += o; tokens += (u.totalTokens ?? i + c + o); count++;
    }
    const expected = analysis?.arms?.[arm]?.usage?.cost;
    const diff = expected == null ? null : Math.abs(expected - cost);
    const ok = expected == null || diff < 1e-9;
    if (!ok) mismatches++;
    const answerOk = a.finalText.toLowerCase().includes(String(a.expectedAnswer).toLowerCase());
    pairOut.arms[arm] = { cost: Number(cost.toFixed(6)), tokens, input, cacheRead, output, count, peak, off, answerOk, analysisCost: expected, matchesAnalysis: ok };
    if (inFinalMatrix) {
      if (arm === 'off') { offCost += cost; offTokens += tokens; } else { onCost += cost; onTokens += tokens; }
      peakMsgs += peak; offMsgs += off;
    }
  }
  lines.push(JSON.stringify(pairOut));
}
const includedPairs = index.pairs.filter((p) => p.includedInFinalMatrix !== false).map((p) => p.pair);
const excludedPairs = index.pairs.filter((p) => p.includedInFinalMatrix === false).map((p) => p.pair);
const summary = { generatedAt: new Date().toISOString(), pairsInIndex: index.pairs.length, finalMatrixPairs: includedPairs.length, finalMatrixRuns: includedPairs.length * 2, excludedPilotPairs: excludedPairs, note: 'Recomputed from committed session logs using official deepseek-flash prices; peak/off-peak classified per assistant-message UTC timestamp. Totals cover the 16-pair/32-run final matrix; the excluded pilot pair is recomputed per pair for provenance but excluded from totals.', totals: { offCost: Number(offCost.toFixed(6)), onCost: Number(onCost.toFixed(6)), savedCost: Number((offCost - onCost).toFixed(6)), savedPct: Number(((offCost - onCost) / offCost * 100).toFixed(1)), offTokens, onTokens, savedTokens: offTokens - onTokens }, assistantMessages: { offPeak: offMsgs, peak: peakMsgs }, mismatchesWithAnalysisJson: mismatches };
const out = path.join(ev, 'verification', 'recompute-from-session-logs.txt');
fs.writeFileSync(out, ['Tessera A/B — independent recomputation from committed session logs', JSON.stringify(summary, null, 2), '', 'Per-pair/arm recomputation:', ...lines, ''].join('\n'), 'utf8');
console.log(JSON.stringify(summary, null, 2));
process.exit(mismatches ? 1 : 0);
