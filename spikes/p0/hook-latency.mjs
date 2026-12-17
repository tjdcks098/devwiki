// P0 실측: hook 진입점을 매번 새 프로세스로 띄웠을 때의 지연.
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dbPath = join(mkdtempSync(join(tmpdir(), 'p0-')), 'index.db');
const db = new DatabaseSync(dbPath);
db.exec('CREATE TABLE links (doc_id TEXT, target TEXT, summary TEXT)');
const ins = db.prepare('INSERT INTO links VALUES (?, ?, ?)');
for (let i = 0; i < 2000; i++) ins.run(`DEC-${i}`, `*/src/mod${i}/*`, `결정 ${i}의 요약`);
ins.run('DEC-AUTH', '*/src/auth/*', '모든 API 핸들러는 인증 필수 (must, 2026-12-17)');
db.close();

const input = JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: 'D:/proj/src/auth/service.ts' } });
function measure(args, n = 15) {
  const times = [];
  let out = '';
  for (let i = 0; i < n; i++) {
    const s = performance.now();
    const r = spawnSync(process.execPath, args, { input, env: { ...process.env, P0_DB: dbPath }, encoding: 'utf8' });
    times.push(performance.now() - s);
    out = r.stdout || r.stderr;
  }
  times.sort((a, b) => a - b);
  return { medianMs: Math.round(times[n >> 1]), p90Ms: Math.round(times[Math.floor(n * 0.9)]), sample: out.slice(0, 120) };
}
console.log(JSON.stringify({
  node: process.version,
  baseline_node_e0: measure(['-e', '0']),
  hookProbe: measure(['hook-probe.mjs']),
}, null, 1));
