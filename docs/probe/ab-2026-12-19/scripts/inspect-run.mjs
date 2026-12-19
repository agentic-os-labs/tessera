import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const exp = 'C:\\Workspace\\agenticos\\.dsh\\experiments\\2026-12-19-tessera-ab';
const sid = process.argv[2];
const root = path.join(exp, 'home', 'sessions');
function find(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const r = find(p); if (r) return r; }
    else if (e.name === 'session.v4.jsonl.zstd' && p.includes(sid)) return p;
  }
  return null;
}
const file = find(root);
console.log('file', file);
const dec = spawnSync('zstd', ['-dc', file], { encoding: 'utf8', maxBuffer: 200 * 1024 * 1024 });
if (dec.status !== 0) { console.log('zstd error', dec.stderr); process.exit(1); }
const lines = dec.stdout.split('\n').filter(Boolean);
console.log('lines', lines.length);
let tc = 0;
for (const l of lines) {
  if (!l.includes('"tool/call"')) continue;
  tc++;
  if (tc <= 3) {
    const o = JSON.parse(l);
    console.log('tool/call', JSON.stringify(o).slice(0, 1200));
  }
}
console.log('toolCalls', tc);
