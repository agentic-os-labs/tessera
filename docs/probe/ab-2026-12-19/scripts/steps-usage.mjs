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
for (const sid of process.argv.slice(2)) {
  const file = find(root, sid);
  const dec = spawnSync('zstd', ['-dc', file], { encoding: 'utf8', maxBuffer: 200 * 1024 * 1024 });
  const lines = dec.stdout.split('\n').filter(Boolean);
  console.log('===', sid);
  let step = 0;
  for (const l of lines) {
    let o; try { o = JSON.parse(l); } catch { continue; }
    if (o.type === 'assistant/message') {
      step++;
      const u = o.data?.usage || {};
      console.log(JSON.stringify({ step, at: new Date(o.time).toISOString(), input: u.inputTokens, cacheRead: u.cacheReadTokens, output: u.outputTokens, total: u.totalTokens, durMs: o.time }));
    }
    if (o.type === 'tool/call') {
      let a = {}; try { a = JSON.parse(o.data?.arguments || '{}'); } catch {}
      console.log('  call', o.data?.name, (a.command || a.query || '').slice(0, 80));
    }
    if (o.type === 'tool/result') {
      const d = o.data || {};
      const s = JSON.stringify(d);
      console.log('  result', s.length, s.includes('Tessera artifact') ? 'POINTER' : s.includes('spill') ? 'SPILL' : s.slice(0, 120));
    }
  }
}
