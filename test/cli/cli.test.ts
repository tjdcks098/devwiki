import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runCli, tempDir } from '../helpers.ts';

test('--help는 명령 목록을 보여준다', () => {
  const r = runCli(['--help']);
  assert.equal(r.code, 0);
  for (const name of ['init', 'update', 'status', 'mcp', 'hooks', 'serve']) assert.match(r.stdout, new RegExp(`\\b${name}\\b`));
});

test('명령 없이 실행하면 도움말을 보여준다', () => {
  assert.match(runCli([]).stdout, /Usage: devwiki/);
});

test('명령별 도움말은 그 명령의 옵션을 보여준다', () => {
  const r = runCli(['init', '--help']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /--mode <full\|light\|code-only>/);
});

test('--version은 package.json 버전을 출력한다', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(runCli(['--version']).stdout.trim(), pkg.version);
});

test('한국어 출력', () => {
  assert.match(runCli(['--help'], 'ko').stdout, /사용법: devwiki/);
});

test('init은 .devwiki 골격을 만든다', () => {
  const root = tempDir();
  const r = runCli(['init', '--root', root]);
  assert.equal(r.code, 0, r.stderr);
  for (const f of ['config.yaml', '.gitignore', 'index.db']) assert.ok(existsSync(join(root, '.devwiki', f)), f);
  assert.match(readFileSync(join(root, '.devwiki', '.gitignore'), 'utf8'), /^index\.db$/m);
});

test('init을 다시 실행해도 기존 설정을 덮어쓰지 않는다', () => {
  const root = tempDir();
  runCli(['init', '--root', root]);
  const config = join(root, '.devwiki', 'config.yaml');
  writeFileSync(config, 'brief:\n  tokens: 1234\n');
  const r = runCli(['init', '--root', root]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Kept existing/);
  assert.equal(readFileSync(config, 'utf8'), 'brief:\n  tokens: 1234\n');
});

test('잘못된 설정이면 init이 오류 코드 1과 이유를 낸다', () => {
  const root = tempDir();
  runCli(['init', '--root', root]);
  writeFileSync(join(root, '.devwiki', 'config.yaml'), 'brief:\n  tokens: zero\n');
  const r = runCli(['init', '--root', root]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /brief\.tokens.*positive integer/);
});

test('사용법 오류는 종료 코드 2를 낸다', () => {
  const root = tempDir();
  assert.equal(runCli(['init', '--root', root, '--mode', 'nope']).code, 2);
  assert.equal(runCli(['init', '--nope']).code, 2);
  assert.equal(runCli(['foo']).code, 2);
});

test('log는 사건을 기록하고 report가 그것을 집계해 보여준다', () => {
  const root = tempDir();
  runCli(['init', '--root', root, '--mode', 'code-only']);
  const logged = runCli(['log', 'useless-block', 'blocked', 'for', 'nothing', '--root', root]);
  assert.equal(logged.code, 0, logged.stderr);
  assert.match(logged.stdout, /Logged useless-block \(push mode: inject\)/);
  assert.match(readFileSync(join(root, '.devwiki', 'usage.log'), 'utf8'), /"note":"blocked for nothing"/);
  assert.equal(runCli(['log', 'oops', 'x', '--root', root]).code, 1);
  assert.equal(runCli(['log', '--root', root]).code, 2);
  const late = runCli(['log', 'requery', 'asked again', '--at', '2026-12-20T12:00:00+09:00', '--mode', 'observe', '--ref', 'S-001', '--root', root]);
  assert.equal(late.code, 0, late.stderr);
  assert.match(late.stdout, /push mode: observe/);
  assert.match(readFileSync(join(root, '.devwiki', 'usage.log'), 'utf8'), /"ts":"2026-12-20T03:00:00.000Z","type":"incident","kind":"requery","note":"asked again","mode":"observe","ref":"S-001"/);
  assert.equal(runCli(['log', 'requery', 'x', '--at', 'yesterday', '--root', root]).code, 2, '잘못된 시각');
  assert.equal(runCli(['log', 'requery', 'x', '--mode', 'push', '--root', root]).code, 2, '잘못된 모드');

  const report = runCli(['report', '--since', '2026-01-01', '--root', root]);
  assert.equal(report.code, 0, report.stderr);
  assert.match(report.stdout, /DevWiki effectiveness report \(2026-01-01 to now/);
  assert.match(report.stdout, /## Link rate/);
  assert.equal(runCli(['report', '--since', '2026-13-01', '--root', root]).code, 2, '잘못된 날짜');
  const timed = runCli(['report', '--since', '2026-01-01T09:30', '--until', '2026-12-31T18:00', '--root', root]);
  assert.equal(timed.code, 0, timed.stderr);
  assert.match(timed.stdout, /\(2026-01-01T09:30 to 2026-12-31T18:00/);
});

test('accept·reject·resolve로 제안과 stale을 처리한다', () => {
  const root = tempDir();
  writeFileSync(join(root, 'a.ts'), 'export function a() {}\n');
  runCli(['init', '--root', root, '--mode', 'code-only']);
  const write = (id: string, type: string, title: string, covers = '') =>
    writeFileSync(join(root, '.devwiki', 'proposals', `${id}.md`), `---\nid: ${id}\ntype: ${type}\nstatus: proposed\ntitle: ${title}\n${covers}---\n\n# ${title}\n`);
  mkdirSync(join(root, '.devwiki', 'proposals'), { recursive: true });
  write('DEC-001', 'decision', 'Keep a', 'covers:\n  - a.ts\n');
  write('GOAL-001', 'goal', 'Ship it');
  write('GOAL-002', 'goal', 'Maybe later');

  const accepted = runCli(['accept', 'DEC-001', 'GOAL-001', '--root', root]);
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.match(accepted.stdout, /Accepted DEC-001 → \.devwiki\/docs\/decisions\/DEC-001\.md/);
  assert.match(accepted.stdout, /Accepted GOAL-001/);

  const noReason = runCli(['reject', 'GOAL-002', '--root', root]);
  assert.equal(noReason.code, 1);
  assert.match(noReason.stderr, /reason is required/);
  assert.equal(runCli(['reject', 'GOAL-002', '--reason', 'out of scope', '--root', root]).code, 0);
  assert.match(readFileSync(join(root, '.devwiki', 'proposals', 'GOAL-002.md'), 'utf8'), /rejected_reason: out of scope/);

  writeFileSync(join(root, 'a.ts'), 'export function a() { return 1; }\n');
  runCli(['update', '--root', root]);
  const resolved = runCli(['resolve', 'DEC-001', '--note', 'checked by hand', '--root', root]);
  assert.match(resolved.stdout, /Resolved 1 stale link\(s\) of DEC-001/);
  assert.match(readFileSync(join(root, '.devwiki', 'reviews.yaml'), 'utf8'), /reviewed_by: human/);
  assert.equal(runCli(['accept', '--root', root]).code, 2, 'ID가 없으면 사용법 오류');
});

test('serve는 잘못된 포트를 거부한다', () => {
  const root = tempDir();
  runCli(['init', '--root', root, '--mode', 'code-only']);
  assert.equal(runCli(['serve', '--port', 'abc', '--root', root]).code, 2);
});

test('init은 첫 스캔을 하고, code-only가 아니면 초기 적재와 설명을 AI 작업 큐에 담는다', () => {
  const root = tempDir();
  writeFileSync(join(root, 'a.ts'), 'export function a() {}\n');
  const r = runCli(['init', '--root', root]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Checked 1 files .*1 changed.*1 symbols/);
  assert.match(r.stdout, /Mode "full": queued 3 bootstrap tasks and 1 symbols to explain/);
  assert.match(r.stdout, /process the DevWiki task queue/);
  assert.doesNotMatch(runCli(['init', '--root', root, '--mode', 'code-only']).stdout, /queued/);
  const empty = tempDir();
  assert.equal(runCli(['init', '--root', empty]).code, 0, '심볼이 없는 프로젝트도 full로 시작한다');
  assert.match(runCli(['tasks', 'list', '--root', root]).stdout, /TASK-1  bootstrap:intent/);
});

test('update와 status는 인덱스를 갱신하고 보여준다', () => {
  const root = tempDir();
  runCli(['init', '--root', root, '--mode', 'code-only']);
  writeFileSync(join(root, 'b.ts'), 'export class B { m() {} }\n');
  const u = runCli(['update', '--root', root]);
  assert.equal(u.code, 0, u.stderr);
  assert.match(u.stdout, /1 changed.*2 symbols/);

  const one = runCli(['update', 'b.ts', '--root', root]);
  assert.match(one.stdout, /Checked 1 files .*0 changed/);

  const s = runCli(['status', '--root', root]);
  assert.match(s.stdout, /Files: 1 \(1 code, 0 partly parsed\)/);
  assert.match(s.stdout, /Symbols: 2/);
  assert.match(s.stdout, /Last full scan: \d{4}-/);
});

test('init 전에 update하면 오류 코드 1과 안내를 낸다', () => {
  const r = runCli(['update', '--root', tempDir()]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Run "devwiki init" first/);
});
