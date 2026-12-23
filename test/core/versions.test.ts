import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { activateVersion, currentVersion, installVersion, nodeBelowRequired, nodeEntry, versionCli, versionPaths } from '../../src/core/api.ts';
import { DevWikiError } from '../../src/core/errors.ts';
import { postCommitBlock } from '../../src/git/install.ts';
import { PACKAGE_DIR } from '../../src/core/paths.ts';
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

test('판 설치: 바로가기로 뜬 GUI 서버처럼 PATH에 npm이 없어도, 지금 node와 함께 설치된 npm으로 설치한다', async t => {
  const src = tempDir();
  mkdirSync(join(src, 'package', 'dist', 'cli'), { recursive: true });
  writeFileSync(join(src, 'package', 'package.json'), JSON.stringify({ name: 'devwiki', version: '3.0.0', type: 'module' }));
  writeFileSync(join(src, 'package', 'dist', 'cli', 'main.js'), "console.log('3.0.0');\n");
  assert.equal(spawnSync('tar', ['-czf', 'devwiki-3.0.0.tgz', 'package'], { cwd: src }).status, 0);
  const path = process.env['PATH'];
  t.after(() => (process.env['PATH'] = path));
  process.env['PATH'] = tempDir();
  const home = tempDir();
  assert.equal((await installVersion('3.0.0', { home, from: join(src, 'devwiki-3.0.0.tgz') })).already, false);
  assert.ok(existsSync(versionCli('3.0.0', home)));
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

// 묶음의 체크섬은 의존성을 덮지 않는다. 범위로 적으면 시험한 판이 아니라 설치하는 순간에 npm에 올라와 있는 새 판이 들어온다
test('직접 쓰는 실행 의존성은 package.json이 정확한 판으로 적고, 그 판은 package-lock.json과 같다', () => {
  const read = (file: string) => JSON.parse(readFileSync(join(PACKAGE_DIR, file), 'utf8')) as Record<string, Record<string, unknown>>;
  const pkg = read('package.json');
  const locked = read('package-lock.json')['packages'] as Record<string, { version: string }>;
  const direct = { ...pkg['dependencies'], ...pkg['optionalDependencies'] };
  assert.deepEqual(direct, Object.fromEntries(Object.keys(direct).map(name => [name, locked[`node_modules/${name}`]?.version])));
});

/** 설치하면 흔적을 남기려 하는 묶음을 만든다 */
function packVersion(version: string): string {
  const src = tempDir();
  mkdirSync(join(src, 'dist', 'cli'), { recursive: true });
  writeFileSync(join(src, 'dist', 'cli', 'main.js'), `console.log('${version}');\n`);
  writeFileSync(join(src, 'package.json'), JSON.stringify({ name: 'devwiki', version, scripts: { postinstall: `node -e "fs.writeFileSync('ran','')"` } }));
  const packed = spawnSync('npm pack --no-update-notifier', { cwd: src, shell: true, encoding: 'utf8' });
  assert.equal(packed.status, 0, packed.stderr);
  return join(src, `devwiki-${version}.tgz`);
}

test('판 설치: 묶음을 설치하고 판을 확인하며, 설치 스크립트는 돌리지 않는다', async () => {
  const home = tempDir();
  const r = await installVersion('3.0.0', { home, from: packVersion('3.0.0') });
  assert.deepEqual([r.already, r.checked], [false, false]);
  assert.ok(existsSync(versionCli('3.0.0', home)));
  assert.equal(existsSync(join(r.dir, 'node_modules', 'devwiki', 'ran')), false);
  assert.deepEqual(readdirSync(versionPaths(home).versions), ['3.0.0'], '임시 폴더를 남기지 않는다');
});

// 바탕화면 바로가기는 node를 절대 경로로 띄운다. fnm을 쓰는 PC의 탐색기에는 node·npm이 PATH에 없어 화면의 업데이트 버튼이 늘 실패했다
test('판 설치: PATH에 node·npm이 없어도 지금 도는 node 옆의 npm으로 설치한다', { skip: !existsSync(join(dirname(process.execPath), process.platform === 'win32' ? 'npm.cmd' : 'npm')) && 'npm이 node 옆에 없음' }, async () => {
  const home = tempDir();
  const from = packVersion('3.1.0');
  const path = process.env['PATH'];
  process.env['PATH'] = process.platform === 'win32' ? join(process.env['SystemRoot']!, 'System32') : tempDir();
  try {
    assert.equal((await installVersion('3.1.0', { home, from })).already, false);
  } finally {
    process.env['PATH'] = path;
  }
});

test('설정에 적을 node: fnm이 셸마다 만드는 임시 링크만 풀고, 판을 바꿔도 남는 링크(fnm의 기본 판, nvm-windows)는 그대로 둔다', t => {
  const dir = realpathSync(tempDir());
  const [real, alias] = [join(dir, 'node-versions', 'v24'), join(dir, 'aliases', 'default')];
  const shell = (name: string) => join(dir, 'fnm_multishells', name);
  for (const d of [real, join(dir, 'aliases'), join(dir, 'fnm_multishells')]) mkdirSync(d, { recursive: true });
  writeFileSync(join(real, 'node'), '');
  try {
    symlinkSync(real, alias, 'junction');
    symlinkSync(alias, shell('1_1'), 'junction');
    symlinkSync(real, shell('2_2'), 'junction');
  } catch {
    return t.skip('이 환경은 링크를 만들 수 없다');
  }
  assert.equal(nodeEntry(join(shell('1_1'), 'node')), join(alias, 'node'));
  assert.equal(nodeEntry(join(shell('2_2'), 'node')), join(real, 'node'));
  assert.equal(nodeEntry(join(alias, 'node')), join(alias, 'node'));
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

// 옛 판이 깐 devwiki.cmd로 devwiki install이나 upgrade를 부르면, 도는 중인 그 파일이 새 글로 바뀐다
test('Windows: 옛 devwiki.cmd가 도는 동안 그 파일을 새 것으로 바꿔도, 명령은 한 번만 돌고 종료 코드가 그대로다', { skip: process.platform !== 'win32' && 'Windows에만 있는 동작' }, () => {
  const home = tempDir();
  fakeVersion(home, '1.0.0');
  const { bin } = activateVersion('1.0.0', home);
  const cmd = join(bin, 'devwiki.cmd');
  const current = readFileSync(cmd, 'utf8');
  const versions = pathToFileURL(join(PACKAGE_DIR, 'src', 'core', 'versions.ts')).href;
  writeFileSync(versionCli('1.0.0', home), `import { activateVersion } from '${versions}';\nactivateVersion('1.0.0', ${JSON.stringify(home)});\nconsole.log('ran', ...process.argv.slice(2));\nprocess.exitCode = 3;\n`);
  for (const before of ['@node "%~dp0devwiki.mjs" %*\r\n', current]) {
    writeFileSync(cmd, before);
    const r = spawnSync('cmd.exe', ['/d', '/c', cmd, 'install'], { encoding: 'utf8' });
    assert.deepEqual([r.stdout.trim(), r.stderr, r.status], ['ran install', '', 3]);
    assert.equal(readFileSync(cmd, 'utf8'), current);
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
