import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { activateVersion, currentVersion, installVersion, nodeBelowRequired, versionCli, versionPaths } from '../../src/core/api.ts';
import { DevWikiError } from '../../src/core/errors.ts';
import { postCommitBlock } from '../../src/git/install.ts';
import { hookCommand } from '../../src/hooks/install.ts';
import { tempDir } from '../helpers.ts';

/** 판 폴더에 진짜 묶음 대신 받은 인자와 런처 경로를 출력하는 진입 파일을 둔다 */
function fakeVersion(home: string, version: string): void {
  const cli = versionCli(version, home);
  const dist = dirname(dirname(cli));
  const body = (kind: string) =>
    `process.stdout.write(JSON.stringify({ kind: '${kind}', version: '${version}', argv: process.argv.slice(2), launcher: globalThis.__devwikiLauncher }));\n`;
  mkdirSync(join(dist, 'cli'), { recursive: true });
  mkdirSync(join(dist, 'hooks'), { recursive: true });
  writeFileSync(cli, body('cli'));
  writeFileSync(join(dist, 'hooks', 'main.js'), body('hook'));
}

function runLauncher(launcher: string, args: string[]): Record<string, unknown> {
  const r = spawnSync(process.execPath, [launcher, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

const errorKey = (key: string) => (e: unknown) => e instanceof DevWikiError && e.key === key;

test('판 바꾸기: 런처가 current의 판을 불러오고, --hook이면 hook 진입점을 부르며, 자기 경로를 남긴다', () => {
  const home = tempDir();
  fakeVersion(home, '1.0.0');
  fakeVersion(home, '1.1.0-alpha.2');
  assert.equal(currentVersion(home), undefined);

  const paths = activateVersion('1.0.0', home);
  assert.equal(currentVersion(home), '1.0.0');
  assert.ok(existsSync(join(paths.bin, 'devwiki.cmd')) && existsSync(join(paths.bin, 'devwiki')));
  // Node는 실행한 파일 경로를 실제 경로로 푼다 (macOS의 임시 폴더 /var는 /private/var로 가는 링크다)
  const launcher = realpathSync(paths.launcher);
  assert.deepEqual(runLauncher(paths.launcher, ['status', '--root', 'R']), { kind: 'cli', version: '1.0.0', argv: ['status', '--root', 'R'], launcher });
  assert.deepEqual(runLauncher(paths.launcher, ['--hook', '--root', 'R', '--devwiki']), { kind: 'hook', version: '1.0.0', argv: ['--root', 'R', '--devwiki'], launcher });

  // 판을 바꾸면 같은 런처가 새 판을 부른다 (hook·MCP 설정은 그대로)
  activateVersion('1.1.0-alpha.2', home);
  assert.equal(runLauncher(paths.launcher, ['x'])['version'], '1.1.0-alpha.2');

  assert.throws(() => activateVersion('2.0.0', home), errorKey('install.notInstalled'));
  assert.equal(currentVersion(home), '1.1.0-alpha.2', '없는 판으로는 바꾸지 않는다');
  writeFileSync(paths.current, 'garbage\n');
  assert.equal(currentVersion(home), undefined, '판 번호 모양이 아니면 없는 것으로 본다');
});

test('판 설치: 버전 모양·이미 설치·없는 묶음·체크섬이 틀리면 내려받거나 npm을 부르기 전에 멈추고 아무것도 남기지 않는다', async () => {
  const home = tempDir();
  await assert.rejects(installVersion('1.0', { home }), errorKey('install.badVersion'));
  await assert.rejects(installVersion('1.0.0 && echo', { home }), errorKey('install.badVersion'));

  fakeVersion(home, '1.0.0');
  assert.deepEqual(await installVersion('1.0.0', { home, from: join(home, 'none.tgz') }), { version: '1.0.0', dir: join(versionPaths(home).versions, '1.0.0'), already: true, checked: false });

  await assert.rejects(installVersion('2.0.0', { home, from: join(home, 'none.tgz') }), errorKey('install.fromMissing'));
  const tgz = join(tempDir(), 'devwiki-2.0.0.tgz');
  writeFileSync(tgz, 'not really a package');
  writeFileSync(`${tgz}.sha256`, `${'0'.repeat(64)}  devwiki-2.0.0.tgz\n`);
  await assert.rejects(installVersion('2.0.0', { home, from: tgz }), errorKey('install.checksumMismatch'));
  assert.deepEqual(readdirSync(versionPaths(home).versions), ['1.0.0'], '실패한 판의 폴더나 임시 폴더를 남기지 않는다');
});

test('런처로 실행 중이면 hook·post-commit 명령이 판 폴더 대신 런처를 가리킨다', () => {
  const launcher = join(tempDir(), 'bin', 'devwiki.mjs');
  const g = globalThis as { __devwikiLauncher?: string };
  assert.ok(!hookCommand('/p').includes('--hook'), '런처 밖에서는 지금 진입 파일을 적는다');
  g.__devwikiLauncher = launcher;
  try {
    const posix = launcher.replace(/\\/g, '/');
    assert.ok(hookCommand('/p').includes(`"${posix}" --hook --root "/p"`));
    assert.ok(postCommitBlock('/p').includes(`"${posix}" update --root "/p"`));
  } finally {
    delete g.__devwikiLauncher;
  }
});

test('런처: current 파일이 없으면 다시 설치하라고 알리고 실패한다', () => {
  const home = tempDir();
  fakeVersion(home, '1.0.0');
  const { launcher, current } = activateVersion('1.0.0', home);
  writeFileSync(current, '');
  const empty = spawnSync(process.execPath, [launcher], { encoding: 'utf8' });
  assert.notEqual(empty.status, 0, '빈 current는 판 폴더를 찾지 못해 실패한다');
  rmSync(current);
  const r = spawnSync(process.execPath, [launcher], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /devwiki install/);
  assert.ok(readFileSync(launcher, 'utf8').includes('고치지 마세요'));
});

test('Node 판 하한: engines의 >=N[.N.N]보다 낮을 때만 경고 대상이고, 읽지 못하는 범위는 경고하지 않는다', () => {
  assert.equal(nodeBelowRequired('>=24', '22.11.0'), true);
  assert.equal(nodeBelowRequired('>=24', '24.0.0'), false);
  assert.equal(nodeBelowRequired('>=24', '26.15.0'), false);
  assert.equal(nodeBelowRequired('>=24.2', '24.1.9'), true);
  assert.equal(nodeBelowRequired('>= 24.2.1', 'v24.2.1'), false);
  assert.equal(nodeBelowRequired('^24 || ^26', '22.0.0'), false);
  assert.equal(nodeBelowRequired('>=24', 'abc'), false);
});
