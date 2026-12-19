import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const exp = 'C:\\Workspace\\agenticos\\.dsh\\experiments\\2026-12-19-tessera-ab';
const sid = process.argv[2];
const root = path.join(exp, 'home', 'sessions');
function find(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { const r = find(p); if (r) return r; }
    else if (e.name === 'session.v4.jsonl.zstd' && p.includes(sid)) return p;
  }
}
const f = find(root);
const t = spawnSync('zstd', ['-dc', f], { encoding: 'utf8', maxBuffer: 200e6 }).stdout;
for (const l of t.split('\n')) {
  if (!l.includes('"tool/result"')) continue;
  const o = JSON.parse(l);
  const s = JSON.stringify(o.data);
  if (s.length < 5000) continue;
  const msg = o.data.message || {};
  let text = '';
  if (Array.isArray(msg.content)) text = msg.content.map((c) => c.text || c.content || JSON.stringify(c)).join('\n');
  else text = String(msg.content || '');
  console.log('len', text.length);
  for (const row of [1, 600, 1000, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 2000, 2585]) {
    const key = 'ROW-' + String(row).padStart(4, '0');
    console.log(key, text.indexOf(key));
  }
  const mi = text.indexOf('Omitted');
  console.log('omittedIdx', mi);
  console.log('BEFORE:', text.slice(Math.max(0, mi - 500), mi).replace(/\n/g, '|'));
  console.log('AFTER:', text.slice(mi, mi + 300).replace(/\n/g, '|'));
  break;
}
