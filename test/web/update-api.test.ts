import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname } from 'node:path';
import test, { after } from 'node:test';
import { activateVersion, currentVersion, setAutoCheck, versionCli } from '../../src/core/api.ts';
import { startHub } from '../../src/web/hub.ts';
import { PACKAGE_VERSION, startServer, type ServeOptions } from '../../src/web/server.ts';
import type { UpdateStatus } from '../../src/web/update-api.ts';
import { setupFixtureWiki, tempDir } from '../helpers.ts';

const NEW = '99.0.0';

/** 업데이트 확인이 물을 가짜 Release 목록과, 이 시험만의 사용자 전체 폴더 */
async function releaseApi(): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([{ tag_name: `v${NEW}`, html_url: `https://example.test/v${NEW}`, assets: [{ name: `devwiki-${NEW}.tgz` }, { name: `devwiki-${NEW}.tgz.sha256` }] }]));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  after(() => server.close());
  const home = tempDir();
  const saved = { api: process.env['DEVWIKI_RELEASE_API'], home: process.env['DEVWIKI_HOME'] };
  process.env['DEVWIKI_RELEASE_API'] = `http://127.0.0.1:${(server.address() as AddressInfo).port}/releases`;
  process.env['DEVWIKI_HOME'] = home;
  after(() => {
    process.env['DEVWIKI_HOME'] = saved.home;
    if (saved.api === undefined) delete process.env['DEVWIKI_RELEASE_API'];
    else process.env['DEVWIKI_RELEASE_API'] = saved.api;
  });
  return home;
}

async function serve(extra: Partial<ServeOptions> = {}) {
  const { wiki } = setupFixtureWiki();
  const handle = await startServer(wiki, { port: 0, ...extra });
  after(() => handle.close());
  const base = handle.url.replace(/\/$/, '');
  const get = async (path: string) => (await fetch(`${base}/api/${path}`)).json() as Promise<Record<string, unknown>>;
  const post = async (path: string, body: unknown = {}) => {
    const res = await fetch(`${base}/api/${path}`, { method: 'POST', headers: { 'x-devwiki-token': handle.token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as UpdateStatus & { error?: string } };
  };
  return { get, post };
}

test('업데이트 API (판별 설치가 아님): 판을 알리고, 확인하면 새 판과 설치 명령을 주며, 버튼 동작은 거절한다', async () => {
  await releaseApi();
  const { get, post } = await serve();
  assert.equal((await get('hello'))['version'], PACKAGE_VERSION);

  const checked = await post('update/check');
  assert.equal(checked.status, 200);
  assert.equal(checked.json.running, PACKAGE_VERSION);
  assert.equal(checked.json.managed, false);
  assert.equal(checked.json.latest?.version, NEW);
  assert.equal(checked.json.newer, true);
  assert.match(checked.json.installCommand ?? '', new RegExp(`releases/download/v${NEW}/devwiki-${NEW}\\.tgz -- devwiki install$`));

  assert.equal((await post('update/settings', { autoCheck: false })).json.autoCheck, false);
  assert.equal((await post('update/settings', { autoCheck: 'no' })).status, 400);
  assert.equal((await post('update/install', { version: NEW })).status, 409);
  assert.equal((await post('update/restart')).status, 409);
});

test('업데이트 API (판별 설치): 설치된 판으로 바꾸면 current를 바꾸고 서버를 다시 띄우며, 확인에서 찾지 않은 판은 받지 않는다', async () => {
  const home = await releaseApi();
  for (const v of [PACKAGE_VERSION, '0.0.1']) {
    mkdirSync(dirname(versionCli(v, home)), { recursive: true });
    writeFileSync(versionCli(v, home), '');
  }
  activateVersion(PACKAGE_VERSION, home);
  // 화면을 열면 도는 자동 확인이 끼어들지 않게 끈다
  setAutoCheck(false, home);
  const g = globalThis as { __devwikiLauncher?: string };
  g.__devwikiLauncher = 'launcher.mjs';
  after(() => delete g.__devwikiLauncher);
  let restarted = 0;
  const { get, post } = await serve({ restart: () => restarted++ });

  const status = (await get('update')) as unknown as UpdateStatus;
  assert.equal(status.managed, true);
  assert.equal(status.restartable, true);
  assert.equal(status.current, PACKAGE_VERSION);
  assert.deepEqual(status.installed, [PACKAGE_VERSION, '0.0.1']);

  // 아직 확인하지 않았으니 새 판을 받을 수 없다
  assert.equal((await post('update/install', { version: NEW })).status, 409);
  assert.equal((await post('update/activate', { version: '5.5.5' })).status, 400);

  const switched = await post('update/activate', { version: '0.0.1' });
  assert.equal(switched.status, 200);
  assert.equal(currentVersion(home), '0.0.1');
  assert.equal(switched.json.current, '0.0.1');
  assert.equal(switched.json.running, PACKAGE_VERSION);
  // 응답을 보낸 뒤에 다시 띄운다
  assert.equal(restarted, 0);
  await new Promise(r => setTimeout(r, 600));
  assert.equal(restarted, 1);
});

test('허브도 같은 업데이트 API를 쓴다: 상태를 주고, 쓰기는 토큰이 있어야 한다', async () => {
  await releaseApi();
  const handle = await startHub({ port: 0, selfCli: 'devwiki.mjs' });
  after(() => handle.close());
  const base = handle.url.replace(/\/$/, '');
  const status = (await (await fetch(`${base}/api/update`)).json()) as UpdateStatus;
  assert.equal(status.running, PACKAGE_VERSION);
  assert.equal(((await (await fetch(`${base}/api/hello`)).json()) as { version: string }).version, PACKAGE_VERSION);
  const noToken = await fetch(`${base}/api/update/settings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ autoCheck: false }) });
  assert.equal(noToken.status, 403);
  const res = await fetch(`${base}/api/update/settings`, { method: 'POST', headers: { 'x-devwiki-token': handle.token, 'content-type': 'application/json' }, body: JSON.stringify({ autoCheck: false }) });
  assert.equal(((await res.json()) as UpdateStatus).autoCheck, false);
  const messages = ((await (await fetch(`${base}/api/messages`)).json()) as { messages: Record<string, string> }).messages;
  assert.ok(messages['update.title']);
});

test('허브가 띄운 원격 서버는 화면에서 판을 바꾸거나 다시 띄우지 않는다: 다시 뜨면 포트가 바뀌어 터널이 끊긴다 (RPT-004 C4)', async () => {
  await releaseApi();
  let restarted = false;
  const { get, post } = await serve({ hubUrl: 'http://127.0.0.1:7810/', restart: () => (restarted = true) });
  const status = (await get('update')) as unknown as UpdateStatus;
  assert.deepEqual([status.remote, status.restartable, status.managed], [true, false, false]);
  for (const [action, body] of [['restart', {}], ['activate', { version: PACKAGE_VERSION }], ['install', { version: NEW }]] as const) {
    assert.equal((await post(`update/${action}`, body)).status, 409, action);
  }
  assert.equal(restarted, false);
});
