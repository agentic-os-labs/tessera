import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const here = path.dirname(fileURLToPath(import.meta.url));
const ev = path.resolve(here, '..');
const runsDir = path.join(ev, 'runs');
const sessionsDir = path.join(ev, 'sessions');
const dbPath = path.join(ev, 'tessera-test-store', 'tessera.sqlite');

function findLog(sessionId) {
  const stack = [sessionsDir];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name === 'session.v4.jsonl.zstd' && p.includes(sessionId)) return path.relative(ev, p).replace(/\\/g, '/');
    }
  }
  return null;
}

const pairs = [];
const files = fs.readdirSync(runsDir).filter((f) => /^pair-.*-result\.json$/.test(f)).sort();
for (const f of files) {
  const r = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
  const arms = {};
  for (const [arm, a] of Object.entries(r.arms)) {
    arms[arm] = {
      sessionId: a.sessionId,
      profile: a.profile,
      exitStatus: a.exitStatus,
      finalReason: a.finalReason,
      finalText: a.finalText,
      answerOk: a.answerOk,
      expectedAnswer: a.expectedAnswer,
      targetRow: a.targetRow,
      fileSize: a.fileSize,
      fileHash: a.fileHash,
      startedAt: a.startedAt,
      endedAt: a.endedAt,
      durationMs: a.durationMs,
      sessionLog: findLog(a.sessionId),
      stdout: path.relative(ev, a.stdoutPath).replace(/\\/g, '/'),
      prompt: path.relative(ev, a.promptPath).replace(/\\/g, '/'),
    };
  }
  pairs.push({
    pair: r.pair, size: r.size, scenario: r.scenario, rep: r.rep,
    order: Object.keys(r.arms).join('->'),
    includedInFinalMatrix: r.pair !== 'pair-large-targeted-r1',
    startedAt: r.startedAt, endedAt: r.endedAt, arms,
  });
}
const sessionIndex = {
  generatedAt: new Date().toISOString(),
  note: 'pair-large-targeted-r1 (ROW-1300) was a visible-target pilot excluded from the final 16-pair matrix; final large-targeted uses ROW-1600 (r1b, r2, r3, r4).',
  pairs,
};
fs.writeFileSync(path.join(ev, 'session-index.json'), JSON.stringify(sessionIndex, null, 2), 'utf8');

const db = new DatabaseSync(dbPath);
const artifacts = db.prepare('SELECT * FROM artifacts ORDER BY created_at, id').all();
const ledger = db.prepare('SELECT * FROM ledger_entries ORDER BY seq').all();
const contents = db.prepare('SELECT key, workspace_id, content_hash, byte_size, file_name, created_at FROM contents ORDER BY created_at').all();
const ledgerExport = {
  generatedAt: new Date().toISOString(),
  source: 'isolated test-home Tessera store (Tessera 0.1.0, default config)',
  counts: { artifacts: artifacts.length, contents: contents.length, ledgerEntries: ledger.length },
  artifacts, contents, ledgerEntries: ledger,
};
fs.writeFileSync(path.join(ev, 'tessera-test-store', 'ledger-export.json'), JSON.stringify(ledgerExport, null, 2), 'utf8');
db.close();
console.log(JSON.stringify({ pairs: pairs.length, arms: pairs.length * 2, sessionLogsFound: pairs.flatMap((p) => Object.values(p.arms)).filter((a) => a.sessionLog).length, artifacts: artifacts.length, ledgerEntries: ledger.length }));
