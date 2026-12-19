import fs from 'node:fs';
const s = JSON.parse(fs.readFileSync('C:\\Workspace\\agenticos\\.dsh\\experiments\\2026-12-19-tessera-ab\\runs\\summary.json', 'utf8'));
for (const r of s.rows) {
  console.log([r.pair, 'off', r.offInput, r.offCacheRead, r.offOutput, r.offCost.toFixed(6), 'on', r.onInput, r.onCacheRead, r.onOutput, r.onCost.toFixed(6), 'saved', r.savedUsd.toFixed(6), r.savedPct.toFixed(1) + '%'].join(' '));
}
const sums = s.rows.reduce((a, r) => ({ offInput: a.offInput + r.offInput, onInput: a.onInput + r.onInput, offCache: a.offCache + r.offCacheRead, onCache: a.onCache + r.onCacheRead, offOut: a.offOut + r.offOutput, onOut: a.onOut + r.onOutput, offTok: a.offTok + r.offTokens, onTok: a.onTok + r.onTokens }), { offInput: 0, onInput: 0, offCache: 0, onCache: 0, offOut: 0, onOut: 0, offTok: 0, onTok: 0 });
console.log('SUM', JSON.stringify(sums));
