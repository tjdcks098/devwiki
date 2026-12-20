import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import {
  activateVersion,
  checkForUpdate,
  compareVersions,
  installedVersions,
  pickLatest,
  pruneVersions,
  readUpdateState,
  setAutoCheck,
  UPDATE_CHECK_INTERVAL_MS,
  updateCheckDue,
  versionCli,
} from '../../src/core/api.ts';
import { tempDir } from '../helpers.ts';

/** 판 폴더에 설치를 마친 것처럼 CLI 진입 파일만 만든다 */
function fakeInstall(home: string, version: string): void {
  const cli = versionCli(version, home);
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(cli, '');
}

const release = (version: string, extra: Record<string, unknown> = {}) => ({
  tag_name: `v${version}`,
  draft: false,
  prerelease: version.includes('-'),
  html_url: `https://example.test/releases/v${version}`,
  assets: [{ name: `devwiki-${version}.tgz` }, { name: `devwiki-${version}.tgz.sha256` }],
  ...extra,
});

test('판 비교는 semver 우선순위를 따른다: 숫자 조각은 숫자로, 프리릴리스는 정식 판보다 낮다', () => {
  assert.ok(compareVersions('0.1.0-alpha.10', '0.1.0-alpha.9') > 0);
  assert.ok(compareVersions('0.1.0', '0.1.0-alpha.9') > 0);
  assert.ok(compareVersions('0.2.0-alpha.1', '0.1.9') > 0);
  assert.ok(compareVersions('0.1.0-alpha.1', '0.1.0-beta.1') < 0);
  assert.ok(compareVersions('0.1.0-alpha', '0.1.0-alpha.1') < 0);
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0);
});

test('새 판 고르기: 지금 판보다 새롭고 묶음·체크섬이 다 있는 Release만, 프리릴리스는 지금 판이 프리릴리스일 때만 본다', () => {
  const list = [
    release('0.1.0-alpha.5'),
    release('0.1.0-alpha.6'),
    release('0.1.0-alpha.8', { draft: true }),
    release('0.1.0-alpha.7', { assets: [{ name: 'devwiki-0.1.0-alpha.7.tgz' }] }),
    release('0.0.9'),
    { tag_name: 'nightly', assets: [] },
  ];
  assert.equal(pickLatest(list, '0.1.0-alpha.5')?.version, '0.1.0-alpha.6');
  assert.equal(pickLatest(list, '0.1.0-alpha.6'), null);
  // 정식 판을 쓰면 알파는 보지 않는다
  assert.equal(pickLatest([...list, release('1.0.0')], '0.9.0')?.version, '1.0.0');
  assert.equal(pickLatest(list, '0.0.8')?.version, '0.0.9');
});

test('자동 확인은 켜져 있고 마지막 시도에서 하루가 지났을 때만 한다. 설정은 사용자 전체 파일에 남는다', () => {
  const home = tempDir();
  assert.deepEqual(readUpdateState(home), { autoCheck: true });
  const now = Date.parse('2026-12-20T00:00:00Z');
  assert.equal(updateCheckDue({ autoCheck: true }, now), true);
  assert.equal(updateCheckDue({ autoCheck: true, checkedAt: new Date(now - UPDATE_CHECK_INTERVAL_MS + 1000).toISOString() }, now), false);
  assert.equal(updateCheckDue({ autoCheck: true, checkedAt: new Date(now - UPDATE_CHECK_INTERVAL_MS).toISOString() }, now), true);
  assert.equal(updateCheckDue({ autoCheck: false }, now), false);
  setAutoCheck(false, home);
  assert.equal(readUpdateState(home).autoCheck, false);
  assert.equal(JSON.parse(readFileSync(join(home, 'update.json'), 'utf8')).autoCheck, false);
});

test('확인: Release 목록에서 새 판을 찾아 남기고, 실패하면 이유를 남기되 전에 찾은 판은 그대로 둔다', async () => {
  const home = tempDir();
  let reply: { status: number; body: unknown } = { status: 200, body: [release('0.1.0-alpha.6'), release('0.1.0-alpha.5')] };
  const server = createServer((_req, res) => {
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  after(() => server.close());
  process.env['DEVWIKI_RELEASE_API'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}/releases`;
  after(() => delete process.env['DEVWIKI_RELEASE_API']);

  const found = await checkForUpdate('0.1.0-alpha.5', home);
  assert.equal(found.latest?.version, '0.1.0-alpha.6');
  assert.equal(found.error, undefined);
  assert.ok(found.checkedAt);

  reply = { status: 503, body: {} };
  const failed = await checkForUpdate('0.1.0-alpha.5', home);
  assert.equal(failed.latest?.version, '0.1.0-alpha.6');
  assert.match(failed.error ?? '', /503/);
  assert.deepEqual(readUpdateState(home).latest, failed.latest);
});

test('옛 판 정리: 새것부터 3개와 지금 판, 이 프로세스가 도는 판은 남기고 나머지만 지운다', () => {
  const home = tempDir();
  for (const v of ['0.1.0-alpha.1', '0.1.0-alpha.2', '0.1.0-alpha.3', '0.1.0-alpha.4', '0.1.0-alpha.5', '0.1.0-alpha.6']) fakeInstall(home, v);
  // 설치 중인 임시 폴더는 판으로 세지 않는다
  mkdirSync(join(home, 'versions', '.0.1.0-alpha.7.123.partial'), { recursive: true });
  activateVersion('0.1.0-alpha.1', home);
  assert.deepEqual(installedVersions(home), ['0.1.0-alpha.6', '0.1.0-alpha.5', '0.1.0-alpha.4', '0.1.0-alpha.3', '0.1.0-alpha.2', '0.1.0-alpha.1']);
  const removed = pruneVersions(['0.1.0-alpha.2'], home);
  assert.deepEqual(removed.sort(), ['0.1.0-alpha.3']);
  assert.deepEqual(installedVersions(home), ['0.1.0-alpha.6', '0.1.0-alpha.5', '0.1.0-alpha.4', '0.1.0-alpha.2', '0.1.0-alpha.1']);
});

test('사용자 전체 폴더가 아직 없어도 업데이트 상태를 쓴다 (처음 띄운 허브의 자동 확인)', () => {
  const home = join(tempDir(), 'not-yet');
  assert.equal(setAutoCheck(false, home).autoCheck, false);
  assert.equal(readUpdateState(home).autoCheck, false);
});
