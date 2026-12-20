import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';
import { activateVersion, currentVersion, versionCli } from '../../src/core/api.ts';
import { PACKAGE_VERSION } from '../../src/web/server.ts';
import { watchActiveVersion } from '../../src/web/supervise.ts';
import { tempDir } from '../helpers.ts';

const CLI = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
const NEW = '99.0.0';
const OLD = '0.0.1';

/** 설치된 것처럼 판 폴더에 CLI 파일만 둔다 (installVersion은 이미 설치된 판을 내려받지 않는다) */
function fakeInstall(home: string, versions: string[]): void {
  for (const v of versions) {
    mkdirSync(dirname(versionCli(v, home)), { recursive: true });
    writeFileSync(versionCli(v, home), '');
  }
}

/** 가짜 Release 목록. 같은 프로세스의 서버가 답해야 해서 CLI는 spawnSync가 아니라 비동기로 띄운다 */
async function releaseApi(): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([{ tag_name: `v${NEW}`, html_url: `https://example.test/v${NEW}`, assets: [{ name: `devwiki-${NEW}.tgz` }, { name: `devwiki-${NEW}.tgz.sha256` }] }]));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/releases`;
}

function cli(args: string[], env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise(done => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, DEVWIKI_LANG: 'en', ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => (stdout += d));
    child.stderr.on('data', d => (stderr += d));
    child.on('close', code => done({ code, stdout, stderr }));
  });
}

test('upgrade: --check는 지금·새·설치된 판을 보이고, 판 지정·--latest는 current를 바꾸며, 옛 판으로 내리면 경고한다', async () => {
  const home = tempDir();
  fakeInstall(home, [PACKAGE_VERSION, OLD, NEW]);
  activateVersion(PACKAGE_VERSION, home);
  const env = { DEVWIKI_HOME: home, DEVWIKI_RELEASE_API: await releaseApi() };

  const check = await cli(['upgrade', '-c'], env);
  assert.equal(check.code, 0, check.stderr);
  assert.match(check.stdout, new RegExp(`Current version: ${PACKAGE_VERSION.replace(/\./g, '\\.')}`));
  assert.match(check.stdout, /Newer version available: 99\.0\.0/);
  assert.match(check.stdout, new RegExp(`Installed versions \\(\\* current\\): .*${PACKAGE_VERSION.replace(/\./g, '\\.')} \\*`));
  // 옵션 없이도 확인이다
  assert.match((await cli(['upgrade'], env)).stdout, /Newer version available: 99\.0\.0/);
  assert.equal((await cli(['upgrade', '-c', '-l'], env)).code, 2);
  assert.equal((await cli(['upgrade', OLD, NEW], env)).code, 2);

  const down = await cli(['upgrade', OLD], env);
  assert.equal(down.code, 0, down.stderr);
  assert.equal(currentVersion(home), OLD);
  assert.match(down.stderr, /older than the current version/);
  assert.match(down.stdout, /restarts on the new version/);
  assert.match((await cli(['upgrade', OLD], env)).stdout, /Already using 0\.0\.1/);

  const up = await cli(['upgrade', '--latest'], env);
  assert.equal(up.code, 0, up.stderr);
  assert.equal(currentVersion(home), NEW);
  assert.doesNotMatch(up.stderr, /older/);
  assert.match((await cli(['upgrade', '-l'], env)).stdout, /Already on the newest version \(99\.0\.0\)/);

  const bad = await cli(['upgrade', '1.2'], env);
  assert.equal(bad.code, 1);
  assert.equal(currentVersion(home), NEW);
});

test('upgrade --check: 확인이 실패하면 이유를 알리고 실패로 끝나며, 설치된 판은 그대로 보인다', async () => {
  const home = tempDir();
  fakeInstall(home, [PACKAGE_VERSION]);
  activateVersion(PACKAGE_VERSION, home);
  const r = await cli(['upgrade', '--check'], { DEVWIKI_HOME: home, DEVWIKI_RELEASE_API: 'http://127.0.0.1:1/releases' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Could not check/);
  assert.doesNotMatch(r.stdout, /No newer version/);
  assert.match(r.stdout, /Installed versions/);
});

test('watchActiveVersion: 시작 뒤 current가 바뀌면 한 번만 알리고, 멈추면 알리지 않는다', async () => {
  const home = tempDir();
  fakeInstall(home, [PACKAGE_VERSION, NEW, OLD]);
  activateVersion(PACKAGE_VERSION, home);
  const seen: string[] = [];
  const stop = watchActiveVersion(v => seen.push(v), 10, home);
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(seen, []);
  activateVersion(NEW, home);
  await new Promise(r => setTimeout(r, 60));
  activateVersion(OLD, home);
  await new Promise(r => setTimeout(r, 60));
  stop();
  assert.deepEqual(seen, [NEW]);

  const seen2: string[] = [];
  const stop2 = watchActiveVersion(v => seen2.push(v), 10, home);
  stop2();
  activateVersion(PACKAGE_VERSION, home);
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual(seen2, []);
});
