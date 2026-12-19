import fs from 'node:fs';
import path from 'node:path';
const RUNS = 'C:\\Workspace\\agenticos\\.dsh\\experiments\\2026-12-19-tessera-ab\\runs';

const cells = [
  { name: 'medium-noretrieval', pairs: ['pair-medium-noretrieval-r1', 'pair-medium-noretrieval-r2', 'pair-medium-noretrieval-r3', 'pair-medium-noretrieval-r4'] },
  { name: 'medium-targeted', pairs: ['pair-medium-targeted-r1', 'pair-medium-targeted-r2', 'pair-medium-targeted-r3', 'pair-medium-targeted-r4'] },
  { name: 'large-noretrieval', pairs: ['pair-large-noretrieval-r1', 'pair-large-noretrieval-r2', 'pair-large-noretrieval-r3', 'pair-large-noretrieval-r4'] },
  { name: 'large-targeted', pairs: ['pair-large-targeted-r1b', 'pair-large-targeted-r2', 'pair-large-targeted-r3', 'pair-large-targeted-r4'] },
];
const excluded = ['pair-large-targeted-r1'];

const rows = [];
const aggregate = [];
let allValid = true;
let totalOff = 0, totalOn = 0;

for (const cell of cells) {
  const cellRows = [];
  for (const pair of cell.pairs) {
    const a = JSON.parse(fs.readFileSync(path.join(RUNS, `${pair}-analysis.json`), 'utf8'));
    const off = a.arms.off, on = a.arms.on;
    const valid = (arm) => Object.values(arm.validity).every(Boolean);
    if (!valid(off) || !valid(on)) allValid = false;
    const row = {
      cell: cell.name, pair, rep: a.rep, order: Object.keys(a.arms).join('->'),
      offCost: off.usage.cost, onCost: on.usage.cost, savedUsd: a.savings.savedUsd, savedPct: a.savings.savedPct,
      offTokens: off.usage.total, onTokens: on.usage.total, tokenSaved: a.savings.tokenSaved,
      offInput: off.usage.input, onInput: on.usage.input,
      offCacheRead: off.usage.cacheRead, onCacheRead: on.usage.cacheRead,
      offOutput: off.usage.output, onOutput: on.usage.output,
      offBig: off.bigResult, onBig: on.bigResult,
      offExtra: off.extraCalls, onExtra: on.extraCalls,
      offValidity: off.validity, onValidity: on.validity,
      offToolCalls: off.toolCalls.length, onToolCalls: on.toolCalls.length,
      offLedger: off.ledger, onLedger: on.ledger,
    };
    rows.push(row);
    cellRows.push(row);
    totalOff += off.usage.cost; totalOn += on.usage.cost;
  }
  const mean = (f) => cellRows.reduce((s, r) => s + f(r), 0) / cellRows.length;
  const forward = cellRows.filter((r) => r.order === 'off->on');
  const reverse = cellRows.filter((r) => r.order === 'on->off');
  const meanOf = (arr, f) => arr.length ? arr.reduce((s, r) => s + f(r), 0) / arr.length : null;
  aggregate.push({
    cell: cell.name, n: cellRows.length,
    offCostMean: mean((r) => r.offCost), onCostMean: mean((r) => r.onCost),
    savedUsdMean: mean((r) => r.savedUsd), savedPctMean: mean((r) => r.savedPct),
    offTokensMean: mean((r) => r.offTokens), onTokensMean: mean((r) => r.onTokens),
    tokenSavedMean: mean((r) => r.tokenSaved),
    offInputMean: mean((r) => r.offInput), onInputMean: mean((r) => r.onInput),
    offCacheMean: mean((r) => r.offCacheRead), onCacheMean: mean((r) => r.onCacheRead),
    offOutMean: mean((r) => r.offOutput), onOutMean: mean((r) => r.onOutput),
    forward: forward.map((r) => ({ pair: r.pair, savedUsd: r.savedUsd, savedPct: r.savedPct })),
    reverse: reverse.map((r) => ({ pair: r.pair, savedUsd: r.savedUsd, savedPct: r.savedPct })),
    forwardUsdMean: meanOf(forward, (r) => r.savedUsd), reverseUsdMean: meanOf(reverse, (r) => r.savedUsd),
    offBigChars: cellRows.map((r) => r.offBig.chars), onPointer: cellRows.map((r) => r.onBig.pointer),
    offSpill: cellRows.map((r) => r.offBig.spill), offTargetPresent: cellRows.map((r) => r.offBig.targetPresent),
    onTargetPresent: cellRows.map((r) => r.onBig.targetPresent),
    onExtra: cellRows.map((r) => r.onExtra.map((c) => c.name + (c.command ? ':' + c.command.slice(0, 40) : ''))),
    offExtra: cellRows.map((r) => r.offExtra.map((c) => c.name + (c.command ? ':' + c.command.slice(0, 40) : ''))),
  });
}

const summary = { generatedAt: new Date().toISOString(), allValid, totalPairs: rows.length, totalRuns: rows.length * 2, totalOffCost: totalOff, totalOnCost: totalOn, totalSaved: totalOff - totalOn, totalSavedPct: (totalOff - totalOn) / totalOff * 100, excludedPilotPairs: excluded, rows, aggregate };
fs.writeFileSync(path.join(RUNS, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8');

console.log('allValid', allValid, 'pairs', rows.length, 'runs', rows.length * 2);
console.log('TOTAL off $' + totalOff.toFixed(6) + ' on $' + totalOn.toFixed(6) + ' saved $' + (totalOff - totalOn).toFixed(6) + ' (' + summary.totalSavedPct.toFixed(1) + '%)');
for (const a of aggregate) {
  console.log(`${a.cell}: n=${a.n} off=$${a.offCostMean.toFixed(6)} on=$${a.onCostMean.toFixed(6)} saved=$${a.savedUsdMean.toFixed(6)} (${a.savedPctMean.toFixed(1)}%) tokens off=${a.offTokensMean.toFixed(0)} on=${a.onTokensMean.toFixed(0)} saved=${a.tokenSavedMean.toFixed(0)} forwardSaved=$${a.forwardUsdMean?.toFixed(6)} reverseSaved=$${a.reverseUsdMean?.toFixed(6)} bigOffChars=${a.offBigChars.join('/')} offSpill=${a.offSpill.join('/')} offTargetPresent=${a.offTargetPresent.join('/')} onPointer=${a.onPointer.join('/')} onExtra=${JSON.stringify(a.onExtra)} offExtra=${JSON.stringify(a.offExtra)}`);
}
for (const r of rows) {
  const bad = Object.entries({ ...r.offValidity }).filter(([, v]) => !v).map(([k]) => 'off:' + k).concat(Object.entries({ ...r.onValidity }).filter(([, v]) => !v).map(([k]) => 'on:' + k));
  console.log(`${r.pair} [${r.order}]: saved=$${r.savedUsd.toFixed(6)} ${r.savedPct.toFixed(1)}% tokens ${r.tokenSaved} offBig=${r.offBig.chars} onBig=${r.onBig.chars} invalid=${bad.join(',') || 'none'}`);
}
