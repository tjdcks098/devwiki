import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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

test('아직 구현되지 않은 명령은 예정 단계를 알려준다', () => {
  const r = runCli(['update']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /not implemented yet \(planned for M1 P2\)/);
});
