import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findProject, GUI_PORT_MAX, GUI_PORT_MIN, HUB_PORT, listProjects, portForKey, registerProject, REMOTE_PORT_MAX, REMOTE_PORT_MIN } from '../../src/core/api.ts';
import { DevWikiError } from '../../src/core/errors.ts';
import { startHub } from '../../src/web/hub.ts';
import { probe } from '../../src/web/launch.ts';
import { addRemote, cleanRemotePath, parseProbe, probeScript, shellQuote, validHost } from '../../src/web/remote.ts';
import { PACKAGE_VERSION, REQUIRED_NODE } from '../../src/web/server.ts';
import { setupFixtureWiki, tempDir } from '../helpers.ts';

const FAKE_SSH = fileURLToPath(new URL('./fake-ssh.ts', import.meta.url));
const REMOTE_PATH = '/srv/project';
const LOCAL = { version: PACKAGE_VERSION, requiredNode: REQUIRED_NODE };

/** 원격 로그인 셸이 찾은 결과처럼 찍을 글. .bashrc가 찍는 줄이 앞뒤에 섞여도 표시 줄 사이만 읽어야 한다 */
const probeOutput = (o: { node?: string; nodeVersion?: string; cli?: string; version?: string; wiki?: boolean } = {}) =>
  ['welcome from .bashrc', '__DEVWIKI_BEGIN__', o.node ?? '/opt/node/bin/node', `v${o.nodeVersion ?? '24.1.0'}`, o.cli ?? '/home/u/.devwiki-hub/bin/devwiki.mjs', o.version ?? PACKAGE_VERSION, o.wiki === false ? 'no' : 'yes', '__DEVWIKI_END__', ''].join('\n');

/** 이 시험만의 사용자 전체 폴더와 가짜 ssh. 바꾼 환경 변수는 끝나면 되돌린다 */
function fakeSsh(env: Record<string, string> = {}) {
  const home = tempDir();
  const log = join(home, 'ssh.log');
  const values: Record<string, string> = { DEVWIKI_HOME: home, DEVWIKI_SSH: JSON.stringify([process.execPath, FAKE_SSH]), FAKE_SSH_LOG: log, FAKE_SSH_PROBE: probeOutput(), FAKE_SSH_BAD_NODE: "", FAKE_SSH_UNREACHABLE: "", FAKE_SSH_POUR: "", ...env };
  const saved = Object.fromEntries(Object.keys(values).map(k => [k, process.env[k]]));
  Object.assign(process.env, values);
  after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as string[]) : []);
  return { home, calls };
}

test('ssh 대상은 host·user@host만 받고, 어느 부분이든 -로 시작하면 옵션으로 읽히니 거절한다', () => {
  for (const ok of ['server', 'asc@neouly-R740', 'user.name@10.0.0.5', 'my_host-1']) assert.equal(validHost(ok), true, ok);
  for (const bad of ['-oProxyCommand=calc', 'u@-oProxyCommand=x', '-u@host', 'a b', 'host;rm', 'user@host:22', '', 'a@b@c']) assert.equal(validHost(bad), false, bad);
  assert.equal(cleanRemotePath('/raid/data/dart/'), '/raid/data/dart');
  assert.equal(cleanRemotePath('/'), '/');
  assert.equal(cleanRemotePath('raid/data'), undefined);
  assert.equal(cleanRemotePath('~/proj'), undefined);
  assert.equal(cleanRemotePath('/a\nb'), undefined);
});

test('원격 셸 낱말은 작은따옴표로 감싸 공백·따옴표·$가 풀리지 않게 한다', () => {
  assert.equal(shellQuote("it's $HOME"), `'it'\\''s $HOME'`);
  // 경로가 찾기 스크립트 안에 따옴표째 들어간다
  assert.match(probeScript("/srv/a b'c"), /\[ -f '\/srv\/a b'\\''c\/\.devwiki\/config\.yaml' \]/);
});

test('원격의 내 PC 포트는 허브·로컬 프로젝트의 포트와 겹치지 않는다: 뚫린 원격이 심은 서비스 워커가 같은 주소의 로컬 화면을 가로채지 못하게', () => {
  assert.ok(REMOTE_PORT_MIN > GUI_PORT_MAX && HUB_PORT < GUI_PORT_MIN);
  for (let i = 0; i < 500; i++) {
    const port = portForKey(`user@host:/srv/p${i}`, REMOTE_PORT_MIN, REMOTE_PORT_MAX);
    assert.ok(port >= REMOTE_PORT_MIN && port <= REMOTE_PORT_MAX, String(port));
  }
});

test('찾기 결과는 표시 줄 사이만 읽고, 줄 수가 맞지 않으면 실패로 본다', () => {
  assert.deepEqual(parseProbe(probeOutput({ nodeVersion: '22.23.2' })), { node: '/opt/node/bin/node', nodeVersion: '22.23.2', cli: '/home/u/.devwiki-hub/bin/devwiki.mjs', version: PACKAGE_VERSION, wiki: true });
  assert.equal(parseProbe('nothing here'), undefined);
  assert.equal(parseProbe('__DEVWIKI_BEGIN__\n/x\n__DEVWIKI_END__\n'), undefined);
});

test('원격 넣기: 찾은 경로·판을 목록에 저장하고, Node가 낮거나 판이 다르면 알림을 붙인다', async () => {
  fakeSsh({ FAKE_SSH_PROBE: probeOutput({ nodeVersion: '22.23.2', version: '0.0.1' }) });
  const added = await addRemote('asc@server', `${REMOTE_PATH}/`, LOCAL);
  assert.equal(added.project.root, `asc@server:${REMOTE_PATH}`);
  assert.equal(added.project.name, 'project (asc@server)');
  assert.deepEqual(added.project.remote, { host: 'asc@server', path: REMOTE_PATH, node: '/opt/node/bin/node', nodeVersion: '22.23.2', cli: '/home/u/.devwiki-hub/bin/devwiki.mjs', version: '0.0.1' });
  assert.deepEqual(added.warnings.map(w => w.key), ['remote.nodeOld', 'remote.versionDiffers']);
  assert.match(added.warnings[1]!.params['install']!, new RegExp(`/v${PACKAGE_VERSION.replace(/\./g, '\\.')}/devwiki-`));
  // 다시 넣으면 새로 찾은 것으로 바꾼다 (항목은 하나)
  process.env['FAKE_SSH_PROBE'] = probeOutput();
  assert.deepEqual((await addRemote('asc@server', REMOTE_PATH, LOCAL)).warnings, []);
  assert.equal(listProjects().length, 1);
  assert.equal(findProject(`asc@server:${REMOTE_PATH}`)?.remote?.nodeVersion, '24.1.0');
});

test('원격 넣기는 node·devwiki가 없거나 DevWiki 프로젝트가 아니면 넣지 않고, 잘못된 대상은 ssh를 부르기 전에 거절한다', async () => {
  const { calls } = fakeSsh();
  const key = async (host: string, path: string) => {
    try {
      await addRemote(host, path, LOCAL);
    } catch (e) {
      return (e as DevWikiError).key;
    }
    return 'added';
  };
  assert.equal(await key('-oProxyCommand=calc', REMOTE_PATH), 'remote.badHost');
  assert.equal(await key('server', 'relative/path'), 'remote.badPath');
  assert.equal(calls().length, 0);
  process.env['FAKE_SSH_PROBE'] = probeOutput({ node: '', nodeVersion: '' });
  assert.equal(await key('server', REMOTE_PATH), 'remote.noNode');
  process.env['FAKE_SSH_PROBE'] = probeOutput({ cli: '', version: '' });
  assert.equal(await key('server', REMOTE_PATH), 'remote.noDevwiki');
  process.env['FAKE_SSH_PROBE'] = probeOutput({ wiki: false });
  assert.equal(await key('server', REMOTE_PATH), 'remote.notWiki');
  process.env['FAKE_SSH_UNREACHABLE'] = '1';
  assert.equal(await key('server', REMOTE_PATH), 'remote.unreachable');
  process.env['FAKE_SSH_UNREACHABLE'] = '';
  assert.equal(listProjects().length, 0);
  // ssh는 비밀번호를 묻지 않게(BatchMode) 부르고, 대상 앞에 --를 둔다
  const first = calls()[0]!;
  assert.ok(first.includes('BatchMode=yes'));
  assert.ok(first.includes('-a') && first.includes('-x'), 'ssh 설정의 에이전트·X11 전달을 물려받지 않는다');
  assert.equal(first[first.indexOf('--') + 1], 'server');
});

test('원격이 글을 끝없이 쏟아도 끝부분만 들고 있는다 (다 모으면 문자열 한도를 넘겨 허브가 죽고 다른 원격까지 끊긴다)', async () => {
  fakeSsh({ FAKE_SSH_POUR: String(1024 * 1024) });
  await assert.rejects(addRemote('server', REMOTE_PATH, LOCAL), (e: unknown) => e instanceof DevWikiError && e.key === 'remote.unreachable' && String(e.params['detail']).length <= 64 * 1024);
});

/** 가짜 ssh로 원격 serve를 띄울 허브. 원격 위키는 이 PC의 시험 위키다 */
async function hubWithRemote(env: Record<string, string> = {}, idle?: { ms: number; onIdle: () => void }) {
  const { root } = setupFixtureWiki();
  const ssh = fakeSsh({ FAKE_SSH_ROOT: root, ...env });
  const opened: string[] = [];
  const handle = await startHub({ port: 0, selfCli: 'devwiki.mjs', openWindow: url => void opened.push(url), ...(idle && { idleExitMs: idle.ms, onIdle: idle.onIdle }) });
  after(() => handle.close());
  const base = handle.url.replace(/\/$/, '');
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${base}/api/${path}`, { method: 'POST', headers: { 'x-devwiki-token': handle.token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const projects = async () => ((await (await fetch(`${base}/api/projects`)).json()) as { projects: { root: string; running: boolean; port: number; remote?: string; remoteVersion?: string }[] }).projects;
  return { ...ssh, root, handle, post, projects, opened };
}

test('허브는 원격 프로젝트를 ssh 두 번으로 연다: 원격 serve를 빈 포트로 띄워 포트를 받고, 그 포트로 터널을 연다', async () => {
  const { post, projects, handle, root, calls } = await hubWithRemote();
  const added = await post('remote/add', { host: 'asc@server', path: REMOTE_PATH });
  assert.equal(added.status, 200);
  assert.deepEqual(added.json['warnings'], []);
  const id = String(added.json['root']);
  // 같은 원격을 동시에 두 번 열어도(더블클릭·두 탭) 하나만 띄우고 같은 주소를 준다
  const [opened, twin] = await Promise.all([post('open', { root: id }), post('open', { root: id })]);
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
  assert.equal(twin.json['url'], opened.json['url']);
  assert.equal(calls().filter(c => c.some(a => a.includes(' serve '))).length, 1);
  const url = String(opened.json['url']);
  assert.match(url, /^http:\/\/127\.0\.0\.1:79\d\d\/$/, '원격은 로컬 프로젝트(7811~7899)와 다른 포트를 쓴다');
  // 터널 너머는 원격 위키의 GUI이고, 프로젝트 메뉴 대신 내 PC 허브로 가는 링크를 받는다
  const hello = (await (await fetch(`${url}api/hello`)).json()) as { root: string };
  assert.equal(hello.root, root);
  const messages = (await (await fetch(`${url}api/messages`)).json()) as { hub: boolean; hubUrl?: string };
  assert.equal(messages.hubUrl, handle.url);
  assert.equal(messages.hub, false);
  const serveCall = calls().find(c => c.some(a => a.includes(' serve ')))!;
  const command = serveCall.at(-1)!;
  assert.match(command, new RegExp(`^'/opt/node/bin/node' '/home/u/\\.devwiki-hub/bin/devwiki\\.mjs' serve --root '${REMOTE_PATH}' --port 0 --idle-exit 300 --hub-url '${handle.url}'$`));
  const tunnel = calls().find(c => c.includes('-N'))!;
  assert.ok(tunnel.includes('ExitOnForwardFailure=yes'));
  assert.match(tunnel[tunnel.indexOf('-L') + 1]!, new RegExp(`^127\\.0\\.0\\.1:${new URL(url).port}:127\\.0\\.0\\.1:\\d+$`));
  const listed = (await projects()).find(p => p.root === id)!;
  assert.equal(listed.remote, 'asc@server');
  assert.equal(listed.running, true);
  assert.equal(listed.port, Number(new URL(url).port));
  // 다시 열면 이어진 연결을 그대로 쓴다
  assert.equal((await post('open', { root: id })).json['url'], url);
  assert.equal(calls().filter(c => c.includes('-N')).length, 1);
  // 목록에서 빼면 연결도 끝낸다
  assert.equal((await post('remove', { root: id })).json['removed'], true);
  const until = Date.now() + 10_000;
  while ((await probe(Number(new URL(url).port), 500)).kind !== 'free' && Date.now() < until) await new Promise(r => setTimeout(r, 100));
  assert.equal((await probe(Number(new URL(url).port), 500)).kind, 'free');
});

test('다시 띄우기: 원격 serve·터널을 끝내고 원격 판을 다시 찾아 같은 주소로 다시 띄우며, 로컬 프로젝트는 받지 않는다', async () => {
  const { post, projects, calls } = await hubWithRemote();
  const id = String((await post('remote/add', { host: 'server', path: REMOTE_PATH })).json['root']);
  const url = String((await post('open', { root: id })).json['url']);
  const serves = () => calls().filter(c => c.some(a => a.includes(' serve '))).length;
  const probes = () => calls().filter(c => c.some(a => a.startsWith('bash -lic'))).length;
  const [servesBefore, probesBefore] = [serves(), probes()];
  const firstHello = (await (await fetch(`${url}api/hello`)).json()) as { pid: number };
  // 그 사이 원격에서 판을 올렸다: 허브와 같은 판이라고 적혀 있어도 다시 찾는다
  process.env['FAKE_SSH_PROBE'] = probeOutput({ version: '9.9.9' });
  // 다시 띄우기와 열기가 겹쳐도 serve는 하나만 새로 뜬다
  const [restarted, opened] = await Promise.all([post('restart', { root: id }), post('open', { root: id })]);
  assert.equal(restarted.status, 200, JSON.stringify(restarted.json));
  assert.equal(restarted.json['url'], url, '내 PC 포트가 풀리기를 기다려 같은 주소로 연다');
  assert.equal(opened.json['url'], url);
  assert.equal(restarted.json['version'], '9.9.9');
  assert.equal(serves() - servesBefore, 1);
  assert.equal(probes() - probesBefore, 1);
  const secondHello = (await (await fetch(`${url}api/hello`)).json()) as { pid: number };
  assert.notEqual(secondHello.pid, firstHello.pid, '새 serve');
  assert.equal((await projects()).find(p => p.root === id)?.remoteVersion, '9.9.9', '목록도 원격 판을 따라간다');
  // 로컬 프로젝트는 다시 띄우기 대상이 아니다
  const { root: local } = setupFixtureWiki();
  registerProject(local);
  assert.equal((await post('restart', { root: local })).status, 404);
  await post('remove', { root: id });
});

test('여는 도중에 다시 띄우면, 먼저 끝난 열기가 다시 띄우기의 자리를 지우지 않아 그 뒤의 열기도 함께 기다린다', async () => {
  const { post, calls } = await hubWithRemote();
  const id = String((await post('remote/add', { host: 'server', path: REMOTE_PATH })).json['root']);
  const first = post('open', { root: id });
  const restarted = post('restart', { root: id });
  assert.equal((await first).status, 200);
  const third = await post('open', { root: id });
  assert.equal((await restarted).json['url'], third.json['url']);
  assert.equal(calls().filter(c => c.some(a => a.includes(' serve '))).length, 2, '첫 열기와 다시 띄우기의 것뿐이다');
  await post('remove', { root: id });
});

test('원격 판이 내 PC와 달라도 열고 목록이 판 차이를 알리며, 옛 판이라 띄우지 못하면 같은 판 설치를 안내한다', async () => {
  const { post, projects, calls } = await hubWithRemote({ FAKE_SSH_PROBE: probeOutput({ version: '0.0.1' }) });
  const added = await post('remote/add', { host: 'server', path: REMOTE_PATH });
  assert.equal((added.json['warnings'] as string[]).length, 1);
  const id = String(added.json['root']);
  assert.equal((await projects()).find(p => p.root === id)?.remoteVersion, '0.0.1');
  const before = calls().length;
  const opened = await post('open', { root: id });
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
  assert.equal(calls().length - before, 3, '다시 찾기 한 번, serve, 터널');
  await post('remove', { root: id });
  // 옛 판 serve가 실행에 실패하면(모르는 옵션 등) 설치 명령을 붙여 알린다
  process.env['FAKE_SSH_BAD_NODE'] = '/opt/node/bin/node';
  const id2 = String((await post('remote/add', { host: 'other', path: REMOTE_PATH })).json['root']);
  const failed = await post('open', { root: id2 });
  assert.equal(failed.status, 400);
  assert.equal(failed.json['key'], 'remote.versionMismatch');
  assert.match(String(failed.json['error']), /devwiki install[\s\S]*not found/);
});

test('저장한 node 경로로 실행하지 못하면 한 번 다시 찾아 새 경로를 저장하고 띄운다', async () => {
  const { post } = await hubWithRemote({ FAKE_SSH_PROBE: probeOutput({ node: '/old/node' }), FAKE_SSH_BAD_NODE: '/old/node' });
  const id = String((await post('remote/add', { host: 'server', path: REMOTE_PATH })).json['root']);
  process.env['FAKE_SSH_PROBE'] = probeOutput({ node: '/new/node' });
  const opened = await post('open', { root: id, newWindow: true });
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
  assert.equal(findProject(id)?.remote?.node, '/new/node');
  await post('remove', { root: id });
});

test('원격 연결이 있는 동안 허브는 보는 화면이 없어도 끝나지 않고, 연결이 끝나면 유휴 종료를 다시 센다', async () => {
  let idled = 0;
  const { post } = await hubWithRemote({}, { ms: 300, onIdle: () => void idled++ });
  const id = String((await post('remote/add', { host: 'server', path: REMOTE_PATH })).json['root']);
  assert.equal((await post('open', { root: id })).status, 200);
  // 넣기·열기 사이에 처음 센 유휴가 이미 지났을 수 있다(그때는 연결이 없었다). 연결이 생긴 뒤부터 센다
  const base = idled;
  await new Promise(r => setTimeout(r, 900));
  assert.equal(idled, base, '연결 중에는 끝나지 않는다');
  await post('remove', { root: id });
  const until = Date.now() + 10_000;
  while (idled === base && Date.now() < until) await new Promise(r => setTimeout(r, 100));
  assert.equal(idled, base + 1);
});
