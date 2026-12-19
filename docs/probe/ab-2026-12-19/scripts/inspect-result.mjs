import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const exp = 'C:\\Workspace\\agenticos\\.dsh\\experiments\\2026-12-19-tessera-ab';
const root = path.join(exp, 'home', 'sessions');
function find(dir, sid) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const r = find(p, sid); if (r) return r; }
    else if (e.name === 'session.v4.jsonl.zstd' && p.includes(sid)) return p;
  }
  return null;
}
const sid = process.argv[2];
const file = find(root, sid);
const dec = spawnSync('zstd', ['-dc', file], { encoding: 'utf8', maxBuffer: 200 * 1024 * 1024 });
const lines = dec.stdout.split('\n').filter(Boolean);
for (const l of lines) {
  let o; try { o = JSON.parse(l); } catch { continue; }
  if (o.type !== 'tool/result') continue;
  const s = JSON.stringify(o.data);
  if (s.length < 5000) continue;
  console.log('tool/result length', s.length);
  const msg = o.data?.message;
  const content = msg?.content;
  let text = '';
  if (Array.isArray(content)) text = content.map((c) => c.text || c.content || JSON.stringify(c)).join('\n');
  else if (typeof content === 'string') text = content;
  console.log('text length', text.length);
  console.log('has ROW-1300', text.includes('ROW-1300'));
  console.log('first 600:', text.slice(0, 600).replace(/\n/g, '\\n'));
  console.log('last 900:', text.slice(-900).replace(/\n/g, '\\n'));
  const spillIdx = text.toLowerCase().indexOf('spill');
  console.log('spill index', spillIdx, 'around:', spillIdx >= 0 ? text.slice(Math.max(0, spillIdx - 300), spillIdx + 500).replace(/\n/g, '\\n') : '');
  break;
}
