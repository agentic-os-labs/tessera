import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const exp = 'C:\\Workspace\\agenticos\\.dsh\\experiments\\2026-12-19-tessera-ab';
const root = path.join(exp, 'home', 'sessions');
function find(d, sid) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { const r = find(p, sid); if (r) return r; }
    else if (e.name === 'session.v4.jsonl.zstd' && p.includes(sid)) return p;
  }
}
const sid = process.argv[2];
const file = find(root, sid);
const dec = spawnSync('zstd', ['-dc', file], { encoding: 'utf8', maxBuffer: 200e6 });
for (const l of dec.stdout.split('\n').filter(Boolean)) {
  let o; try { o = JSON.parse(l); } catch { continue; }
  if (o.type === 'tool/call') {
    console.log(JSON.stringify({ step: o.data?.step, name: o.data?.name, args: o.data?.arguments }));
  }
}
