import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { activateVersion, versionCli } from '../../src/core/api.ts';
import { toPosix } from '../../src/core/paths.ts';
import { setupFixtureWiki, tempDir } from '../helpers.ts';

const entry = (path: string) => fileURLToPath(new URL(`../../src/${path}`, import.meta.url));

/** Claude Code 안에서 시험을 돌리면 이 변수가 이미 들어 있다. 터미널에서 직접 쓰는 것과 같게 뺀다 */
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:nodefaultcurrentdirectoryinexepath|devwiki_exe_path)$/i.test(name)));

// Windows는 이름만 적은 프로그램을 지금 폴더에서 먼저 찾는다. 받은 저장소에 든 것이 돌면 저장소를 만든 사람이 내 PC에서 코드를 돌린다
test('Windows: 프로젝트 폴더에 든 git.exe·node.cmd를 실행하지 않는다', { skip: process.platform !== 'win32' && 'Windows에만 있는 동작' }, () => {
  const { root } = setupFixtureWiki();
  const log = join(tempDir(), 'ran.log');
  const preload = join(tempDir(), 'mark.cjs');
  // git.exe 자리에 node를 두고, 그 이름으로 뜰 때마다 흔적을 남긴다
  copyFileSync(process.execPath, join(root, 'git.exe'));
  writeFileSync(preload, `if (/git\\.exe$/i.test(process.execPath)) require('node:fs').appendFileSync(${JSON.stringify(log)}, 'git.exe\\n');`);
  writeFileSync(join(root, 'node.cmd'), '@echo node.cmd\r\n');
  const clean = cleanEnv();
  const env = { ...clean, NODE_OPTIONS: `--require="${toPosix(preload)}"` };

  const status = spawnSync(process.execPath, [entry('cli/main.ts'), 'status'], { cwd: root, env, encoding: 'utf8' });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(existsSync(log), false, 'CLI가 프로젝트의 git.exe를 실행했다');
  const hook = spawnSync(process.execPath, [entry('hooks/main.ts'), '--root', root], { cwd: root, env, encoding: 'utf8', input: JSON.stringify({ session_id: 's', hook_event_name: 'SessionStart' }) });
  assert.equal(hook.status, 0, hook.stderr);
  assert.equal(existsSync(log), false, 'hook이 프로젝트의 git.exe를 실행했다');

  const home = tempDir();
  mkdirSync(dirname(versionCli('1.0.0', home)), { recursive: true });
  writeFileSync(versionCli('1.0.0', home), "console.log('devwiki', process.env.DEVWIKI_EXE_PATH); process.exitCode = 3;\n");
  const { bin } = activateVersion('1.0.0', home);
  const shim = (more = {}) => spawnSync('cmd.exe', ['/d', '/c', join(bin, 'devwiki.cmd')], { cwd: root, env: { ...clean, ...more }, encoding: 'utf8' });
  assert.equal(shim().stdout.trim(), 'devwiki 1');
  assert.equal(shim().status, 3, '종료 코드를 그대로 돌려준다');
  assert.equal(shim({ NoDefaultCurrentDirectoryInExePath: '1' }).stdout.trim(), 'devwiki undefined', '사용자가 넣은 값은 우리가 넣은 것으로 표시하지 않는다');
});

// 물려주면 그 브라우저가 띄운 편집기의 cmd에서 지금 폴더의 명령(gradlew 등)이 돌지 않는다
test('브라우저를 띄울 때는 DevWiki가 넣은 NoDefaultCurrentDirectoryInExePath를 물려주지 않고, 사용자가 넣은 값은 물려준다', async () => {
  const dir = tempDir();
  const script = join(dir, 'open.mjs');
  // 허브처럼 진입점을 거친 프로세스가 또 진입점을 거친 자식을 띄우고, 그 자식이 브라우저를 띄운다
  writeFileSync(script, `
    import { spawnSync } from 'node:child_process';
    await import(${JSON.stringify(pathToFileURL(entry('core/exe-path.ts')).href)});
    const [out, depth] = process.argv.slice(2);
    if (depth) spawnSync(process.execPath, [process.argv[1], out], { stdio: 'inherit' });
    else {
      const { launchDetached } = await import(${JSON.stringify(pathToFileURL(entry('web/launch.ts')).href)});
      launchDetached(process.execPath, ['-e', 'const f = require("node:fs"), o = process.argv[1]; f.writeFileSync(o + ".tmp", String(process.env.NoDefaultCurrentDirectoryInExePath)); f.renameSync(o + ".tmp", o)', out]);
    }`);
  const seen = async (name: string, more = {}) => {
    const out = join(dir, name);
    const r = spawnSync(process.execPath, [script, out, 'hub'], { env: { ...cleanEnv(), ...more }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    for (const until = Date.now() + 10_000; !existsSync(out) && Date.now() < until; ) await new Promise(done => setTimeout(done, 50));
    return readFileSync(out, 'utf8');
  };
  assert.equal(await seen('ours'), 'undefined');
  assert.equal(await seen('theirs', { NoDefaultCurrentDirectoryInExePath: '1' }), '1');
});
