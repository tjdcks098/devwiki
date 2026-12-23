import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer, request, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { addLocalProject, createWikiSkeleton, findProject, initWiki, isWikiRoot, GUI_PORT_MAX, GUI_PORT_MIN, hubCli, listProjects, markProjectUsed, projectGuiPort, registerProject, setHubCli, unregisterProject } from '../../src/core/api.ts';
import { startHub } from '../../src/web/hub.ts';
import { describeProjects, ensureProjectServer, hasDisplay, isDevCli, launchDetached, probe } from '../../src/web/launch.ts';
import { startServer } from '../../src/web/server.ts';
import { runCli, setupFixtureWiki, tempDir } from '../helpers.ts';

function call(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<{ status: number; json: () => Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, agent: false, headers: { host: `127.0.0.1:${port}`, ...headers } }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: () => JSON.parse(data) as Record<string, unknown> }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** 지금 비어 있는 포트 하나 */
function freePort(): Promise<number> {
  return new Promise(resolve => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

function wikiDir(): string {
  const root = tempDir();
  createWikiSkeleton(root);
  return root;
}

test('프로젝트 목록: 넣기·찾기·빼기, 같은 경로는 한 번만, cli는 줄 때만 바꾼다', () => {
  const a = wikiDir();
  assert.equal(registerProject(a), true);
  assert.equal(registerProject(a), false);
  if (process.platform === 'win32') assert.equal(registerProject(a.toUpperCase()), false, 'Windows 경로는 대소문자를 가리지 않는다');
  assert.equal(findProject(a)?.cli, undefined);
  assert.equal(registerProject(a, { cli: join(a, 'frozen.js') }), true);
  assert.equal(findProject(a)?.cli, join(a, 'frozen.js'));
  assert.equal(registerProject(a), false, 'cli를 주지 않으면 그대로 둔다');
  assert.equal(registerProject(a, { cli: null }), true);
  assert.equal(findProject(a)?.cli, undefined);
  assert.ok(listProjects().some(p => p.root === a));
  assert.equal(unregisterProject(a), true);
  assert.equal(unregisterProject(a), false);
  assert.equal(findProject(a), undefined);
});

test('앱 CLI 기록: 목록과 함께 남고, 파일이 없어지면 없는 것으로 본다', () => {
  const cli = join(tempDir(), 'main.js');
  writeFileSync(cli, '');
  setHubCli(cli);
  assert.equal(hubCli(), cli);
  // 프로젝트를 넣고 빼도 기록은 남는다
  const root = wikiDir();
  registerProject(root);
  unregisterProject(root);
  assert.equal(hubCli(), cli);
  setHubCli(join(tempDir(), 'gone', 'main.js'));
  assert.equal(hubCli(), undefined);
});

test('GUI 포트: auto면 경로로 정한 범위 안의 같은 포트, 설정하면 그 포트', () => {
  const a = wikiDir();
  const first = projectGuiPort(a);
  assert.equal(first.fixed, false);
  assert.ok(first.port >= GUI_PORT_MIN && first.port <= GUI_PORT_MAX);
  assert.deepEqual(projectGuiPort(a), first);
  writeFileSync(join(a, '.devwiki', 'config.yaml'), 'gui:\n  port: 7950\n');
  assert.deepEqual(projectGuiPort(a), { port: 7950, fixed: true });
});

test('포트 조사: 답을 쓰다 끊거나, 조금씩 끝없이 흘리거나, 너무 많이 쏟는 프로그램은 다른 프로그램으로 보고 끝낸다', async () => {
  const odd: Record<string, (res: ServerResponse) => void> = {
    끊김: res => {
      res.writeHead(200, { 'content-length': '100' });
      res.write('{"app":');
      setTimeout(() => res.destroy(), 30);
    },
    흘림: res => {
      res.writeHead(200);
      const drip = setInterval(() => res.write(' '), 50);
      res.on('close', () => clearInterval(drip));
    },
    쏟음: res => void res.end(JSON.stringify({ app: 'devwiki', root: '/x', pad: 'a'.repeat(3 * 1024 * 1024) })),
  };
  for (const [name, answer] of Object.entries(odd)) {
    const server = createServer((_, res) => answer(res));
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const late = new Promise(r => setTimeout(r, 5000, 'late').unref());
    const found = await Promise.race([probe((server.address() as AddressInfo).port, 300), late]);
    server.closeAllConnections();
    server.close();
    assert.deepEqual(found, { kind: 'other' }, name);
  }
});

test('GUI 서버: hello로 자기 프로젝트를 밝히고, 보는 화면이 없으면 유휴 종료를 부른다', async () => {
  const { root, wiki } = setupFixtureWiki();
  let idled = 0;
  const handle = await startServer(wiki, { port: 0, idleExitMs: 150, onIdle: () => idled++ });
  after(() => handle.close());
  const port = Number(new URL(handle.url).port);
  const hello = (await call(port, 'GET', '/api/hello')).json();
  assert.equal(hello['app'], 'devwiki');
  assert.equal(hello['root'], root);
  assert.equal((await call(port, 'GET', '/api/messages')).json()['hub'], false, 'selfCli가 없으면 허브 링크를 숨긴다');
  assert.equal((await call(port, 'GET', '/api/projects')).status, 404, 'selfCli가 없으면 프로젝트 메뉴도 없다');
  assert.deepEqual(await probe(port), { kind: 'project', root });

  // 화면(SSE)이 붙어 있는 동안은 끝나지 않는다
  const events = request({ host: '127.0.0.1', port, path: '/api/events', headers: { host: `127.0.0.1:${port}` } });
  events.end();
  const res = await new Promise<import('node:http').IncomingMessage>(r => events.on('response', r));
  // 컴퓨터가 바쁘면 위 요청들만으로 150ms가 지나 이미 한 번 불렸을 수 있다. 화면이 붙은 때부터 센다
  const before = idled;
  await new Promise(r => setTimeout(r, 300));
  assert.equal(idled, before, '화면이 붙어 있으면 부르지 않는다');
  res.destroy();
  await new Promise(r => setTimeout(r, 400));
  assert.equal(idled, before + 1, '화면이 떠나면 한 번 부른다');
});

test('프로젝트 메뉴: 프로젝트 서버가 목록을 주고, 등록된 다른 프로젝트로 넘기며, 다른 서버는 앱을 띄운 CLI로 띄운다', async () => {
  const { root, wiki } = setupFixtureWiki();
  registerProject(root);
  const other = wikiDir();
  const otherPort = await freePort();
  writeFileSync(join(other, '.devwiki', 'config.yaml'), `gui:\n  port: ${otherPort}\n`);
  registerProject(other);
  const cli = decodeURIComponent(new URL('../../src/cli/main.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const windows: string[] = [];
  // 고정본 서버처럼 자기 CLI가 앱의 CLI와 다르다: 다른 서버는 기록된 앱 CLI로 띄운다 (자기 CLI는 없는 파일이라 쓰면 실패한다)
  setHubCli(cli);
  const handle = await startServer(wiki, { port: 0, selfCli: join(tempDir(), 'old-build', 'main.js'), openWindow: url => windows.push(url) });
  after(() => handle.close());
  const port = Number(new URL(handle.url).port);

  const listed = (await call(port, 'GET', '/api/projects')).json() as { current: string; projects: { root: string }[] };
  assert.equal(listed.current, root);
  const roots = listed.projects.map(p => p.root);
  assert.ok(roots.includes(root) && roots.includes(other));

  const write = (body: unknown, token = handle.token) => call(port, 'POST', '/api/switch', { 'x-devwiki-token': token, 'content-type': 'application/json' }, body);
  assert.equal((await write({ root: other }, 'wrong')).status, 403);
  assert.equal((await write({ root: tempDir() })).status, 404, '등록되지 않은 경로로는 가지 않는다');
  const url = `http://127.0.0.1:${otherPort}/`;
  assert.deepEqual((await write({ root: other })).json(), { url, newWindow: false });
  const hello = (await call(otherPort, 'GET', '/api/hello')).json();
  try {
    assert.equal(hello['root'], other);
    assert.deepEqual(windows, []);
    // 고정본 프로젝트도 현재 창으로 간다 (고정본 화면에도 프로젝트 메뉴가 있다). 새 창은 고를 때만
    registerProject(other, { cli });
    assert.deepEqual((await write({ root: other, newWindow: false })).json(), { url, newWindow: false });
    assert.deepEqual(windows, []);
    assert.deepEqual((await write({ root: other, newWindow: true })).json(), { url, newWindow: true });
    assert.deepEqual(windows, [url]);
  } finally {
    process.kill(hello['pid'] as number);
    // 서버가 실제로 끝나 위키 파일(index.db)을 놓을 때까지 기다린다. 기다리지 않으면 Windows에서 임시 폴더를 지우지 못한다
    for (let i = 0; i < 50 && (await probe(otherPort, 200)).kind !== 'free'; i++) await new Promise(r => setTimeout(r, 100));
  }
});

test('probe: 빈 포트, 다른 프로그램, hello가 없는 옛 판(첫 페이지의 data-root)을 가린다', async () => {
  assert.deepEqual(await probe(await freePort()), { kind: 'free' });
  const other = createServer((_req, res) => res.end('hello')).listen(0, '127.0.0.1');
  await new Promise(r => other.once('listening', r));
  const old = createServer((req, res) => {
    if (req.url === '/') res.end('<head><meta name="devwiki-project" content="x" data-root="D:\\old &amp; root" /></head>');
    else res.writeHead(404).end('{}');
  }).listen(0, '127.0.0.1');
  await new Promise(r => old.once('listening', r));
  after(() => {
    other.close();
    old.close();
  });
  assert.deepEqual(await probe((other.address() as AddressInfo).port), { kind: 'other' });
  assert.deepEqual(await probe((old.address() as AddressInfo).port), { kind: 'project', root: 'D:\\old & root' });
});

test('허브: 등록된 프로젝트만 보이고 열며, 쓰기는 토큰이 있어야 한다. 열면 그 프로젝트의 GUI 서버를 띄운다', async () => {
  const root = wikiDir();
  const port = await freePort();
  writeFileSync(join(root, '.devwiki', 'config.yaml'), `gui:\n  port: ${port}\n`);
  registerProject(root);
  const missing = tempDir();
  mkdirSync(join(missing, 'gone'));
  registerProject(join(missing, 'gone'));
  const cli = new URL('../../src/cli/main.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const windows: string[] = [];
  const hub = await startHub({ port: 0, selfCli: decodeURIComponent(cli), openWindow: url => windows.push(url) });
  after(() => hub.close());
  const hubPort = Number(new URL(hub.url).port);
  assert.deepEqual(await probe(hubPort), { kind: 'hub' });
  // 다른 사이트의 페이지는 허브 API를 읽지 못하고, 허브 화면으로 옮겨 오는 이동만 받는다
  assert.equal((await call(hubPort, 'GET', '/api/projects', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' })).status, 403);
  assert.equal((await call(hubPort, 'GET', '/api/events', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' })).status, 403);
  assert.notEqual((await call(hubPort, 'GET', '/', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' })).status, 403);
  assert.equal((await call(hubPort, 'GET', '/api/hello', { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors' })).status, 200, '프로젝트 GUI(같은 사이트의 다른 포트)는 받는다');

  const list = (await call(hubPort, 'GET', '/api/projects')).json()['projects'] as { root: string; exists: boolean; running: boolean; port: number }[];
  const mine = list.find(p => p.root === root)!;
  assert.deepEqual({ exists: mine.exists, running: mine.running, port: mine.port }, { exists: true, running: false, port });
  assert.equal(list.find(p => p.root === join(missing, 'gone'))?.exists, false);

  const write = (path: string, body: unknown, token = hub.token) => call(hubPort, 'POST', `/api/${path}`, { 'x-devwiki-token': token, 'content-type': 'application/json' }, body);
  assert.equal((await write('open', { root }, 'wrong')).status, 403);
  assert.equal((await write('open', { root: tempDir() })).status, 404, '등록되지 않은 경로는 띄우지 않는다');

  const opened = await write('open', { root });
  assert.equal(opened.status, 200);
  assert.deepEqual(opened.json(), { url: `http://127.0.0.1:${port}/`, newWindow: false });
  assert.deepEqual(windows, [], '보통 프로젝트는 허브 창에서 넘어간다');
  assert.deepEqual((await write('open', { root, newWindow: true })).json(), { url: `http://127.0.0.1:${port}/`, newWindow: true }, '새 창을 고를 수 있다');
  assert.deepEqual(windows, [`http://127.0.0.1:${port}/`]);
  windows.length = 0;
  const hello = (await call(port, 'GET', '/api/hello')).json();
  try {
    assert.equal(hello['root'], root);
    // 이미 떠 있으면 다시 띄우지 않는다
    assert.deepEqual(await ensureProjectServer(findProject(root)!, decodeURIComponent(cli)), { url: `http://127.0.0.1:${port}/`, started: false });
    // 고정본 프로젝트도 고르지 않으면 현재 창으로 연다
    registerProject(root, { cli: decodeURIComponent(cli) });
    assert.deepEqual((await write('open', { root })).json(), { url: `http://127.0.0.1:${port}/`, newWindow: false });
    assert.deepEqual(windows, []);
  } finally {
    // 띄운 서버는 유휴 종료(5분)를 기다리지 않고 끈다. 임시 폴더를 지우기 전에 끈다
    process.kill(hello['pid'] as number);
  }

  assert.equal((await write('remove', { root })).json()['removed'], true);
  assert.equal(findProject(root), undefined);
});

test('로컬 프로젝트 추가: 절대 경로의 폴더만 받고, 위키가 아니면 알리며, init을 주면 만들고 넣는다 (REQ-113)', async () => {
  const keyIs = (key: string) => (e: Error & { key?: string }) => e.key === key;
  await assert.rejects(addLocalProject('relative/path'), keyIs('hub.pathNotAbsolute'));
  await assert.rejects(addLocalProject(join(tempDir(), 'nope')), keyIs('hub.pathNotFolder'));
  const wiki = wikiDir();
  assert.deepEqual(await addLocalProject(`  ${wiki}  `), { root: wiki, name: findProject(wiki)!.name, initialized: false, added: true });
  assert.equal((await addLocalProject(wiki)).added, false, '이미 있으면 그대로');

  const plain = tempDir();
  writeFileSync(join(plain, 'main.py'), 'def run():\n    return 1\n');
  await assert.rejects(addLocalProject(plain), keyIs('hub.notWiki'));
  assert.equal(isWikiRoot(plain), false, '묻기만 하고 만들지 않는다');
  const made = await addLocalProject(plain, { init: true });
  assert.deepEqual([made.initialized, made.added, isWikiRoot(plain)], [true, true, true]);
  assert.ok(findProject(plain));

  // 문서가 이미 든 위키를 받은 폴더면 초기 적재를 처음부터 다시 담지 않는다 (CLI init과 같다, DEC-209)
  const received = tempDir();
  mkdirSync(join(received, '.devwiki', 'docs', 'decisions'), { recursive: true });
  writeFileSync(join(received, '.devwiki', 'docs', 'decisions', 'DEC-001.md'), '---\nid: DEC-001\ntype: decision\nstatus: accepted\ntitle: Kept\ncovers: []\n---\n\n# Kept\n');
  await addLocalProject(received, { init: true });
  assert.equal(existsSync(join(received, '.devwiki', 'tasks.yaml')), false);
  assert.ok(existsSync(join(plain, '.devwiki', 'tasks.yaml')), '새 위키는 담는다');

  // 위키가 있는 폴더의 하위 폴더는 만들지 묻기 전에 알린다 (CLI init과 같다). --nested로 만든 위키는 그대로 넣는다
  const pkg = join(plain, 'pkg');
  mkdirSync(pkg);
  for (const options of [{}, { init: true }]) await assert.rejects(addLocalProject(pkg, options), keyIs('init.parentExists'));
  assert.equal(isWikiRoot(pkg), false);
  await initWiki(pkg, { nested: true });
  assert.equal((await addLocalProject(pkg)).added, true);
});

test('허브: 로컬 추가와 사용자 전체 언어 설정 API, 언어를 바꾸면 허브 문구가 바로 바뀐다 (REQ-113)', async () => {
  const hub = await startHub({ port: 0, selfCli: 'unused' });
  after(() => hub.close());
  const hubPort = Number(new URL(hub.url).port);
  const write = (path: string, body: unknown, token = hub.token) => call(hubPort, 'POST', `/api/${path}`, { 'x-devwiki-token': token, 'content-type': 'application/json' }, body);
  const root = wikiDir();
  assert.equal((await write('projects/add', { path: root }, 'wrong')).status, 403, '토큰 없이는 넣지 않는다');
  const added = await write('projects/add', { path: root });
  assert.deepEqual([added.status, added.json()['added']], [200, true]);
  const plain = tempDir();
  const notWiki = await write('projects/add', { path: plain });
  assert.deepEqual([notWiki.status, notWiki.json()['key']], [400, 'hub.notWiki'], '화면이 키로 init을 묻는다');

  const fixed = process.env['DEVWIKI_LANG'];
  delete process.env['DEVWIKI_LANG'];
  try {
    assert.equal((await write('settings/language', { language: 'fr' })).status, 400);
    assert.deepEqual((await write('settings/language', { language: 'ko' })).json(), { setting: 'ko', lang: 'ko' });
    assert.deepEqual((await call(hubPort, 'GET', '/api/settings/language')).json(), { setting: 'ko', lang: 'ko' });
    const msgs = (await call(hubPort, 'GET', '/api/messages')).json() as { lang: string; messages: Record<string, string> };
    assert.deepEqual([msgs.lang, msgs.messages['hub.addLocal']], ['ko', '로컬 프로젝트 추가']);
    await write('settings/language', { language: 'en' });
    assert.equal(((await call(hubPort, 'GET', '/api/messages')).json() as { messages: Record<string, string> }).messages['hub.addLocal'], 'Add local project');
  } finally {
    await write('settings/language', { language: 'auto' });
    process.env['DEVWIKI_LANG'] = fixed;
  }
});

test('CLI: projects add·list·remove, init은 목록에 넣고, 잘못된 --idle-exit는 거부한다', () => {
  const root = wikiDir();
  const added = runCli(['projects', 'add', root]);
  assert.equal(added.code, 0);
  assert.match(added.stdout, /Added to the project list/);
  assert.match(runCli(['projects']).stdout, new RegExp(root.replace(/[\\.]/g, m => `\\${m}`)));
  assert.equal(runCli(['projects', 'add', tempDir()]).code, 1, '.devwiki가 없으면 넣지 않는다');
  // 설정 파일 없는 .devwiki(예: 홈의 사용자 전체 폴더)는 프로젝트가 아니다
  const bare = tempDir();
  mkdirSync(join(bare, '.devwiki'));
  assert.equal(runCli(['projects', 'add', bare]).code, 1, '설정 파일 없는 .devwiki는 넣지 않는다');
  assert.match(runCli(['projects', 'remove', root]).stdout, /Removed from the list/);
  assert.equal(runCli(['projects', 'frob']).code, 2);

  const fresh = tempDir();
  assert.equal(runCli(['init', '--root', fresh]).code, 0);
  assert.ok(findProject(fresh), 'init은 목록에 넣는다');
  assert.equal(runCli(['serve', '--idle-exit', 'soon', '--root', fresh]).code, 2);
  const help = runCli(['--help']).stdout;
  for (const name of ['app', 'hub', 'projects']) assert.match(help, new RegExp(`\\b${name}\\b`));
});

test('dev 판정: 띄울 CLI 옆에 감시 스크립트가 있는 소스 CLI만 dev다 (띄우는 쪽이 고정본이어도)', () => {
  const before = process.env['DEVWIKI_DEVWATCH'];
  delete process.env['DEVWIKI_DEVWATCH'];
  try {
    assert.equal(isDevCli(join(import.meta.dirname, '../../src/cli/main.ts')), true, '이 저장소의 소스 CLI');
    const frozen = tempDir();
    mkdirSync(join(frozen, 'cli'), { recursive: true });
    assert.equal(isDevCli(join(frozen, 'cli/main.ts')), false, '옆에 web/devwatch.ts가 없으면 감시하지 않는다');
    assert.equal(isDevCli(join(frozen, 'cli/main.js')), false, '빌드한 CLI');
  } finally {
    if (before === undefined) delete process.env['DEVWIKI_DEVWATCH'];
    else process.env['DEVWIKI_DEVWATCH'] = before;
  }
});

test('화면 없는 Linux(SSH로 붙은 서버)에서는 창을 열지 않고, 띄우지 못한 명령은 프로세스를 끝내지 않는다', async () => {
  assert.equal(hasDisplay('linux', {}), false);
  assert.equal(hasDisplay('linux', { DISPLAY: ':0' }), true);
  assert.equal(hasDisplay('linux', { WAYLAND_DISPLAY: 'wayland-0' }), true);
  assert.equal(hasDisplay('win32', {}), true);
  assert.equal(hasDisplay('darwin', {}), true);
  // 처리하지 않은 'error'는 이 시험 프로세스를 끝내 실패로 보인다
  launchDetached('devwiki-no-such-command-for-test', ['x']);
  await new Promise(r => setTimeout(r, 300));
});

test('프로젝트 목록은 최근에 연 순이다: 연 때를 적고(1분 안에 다시 열면 적지 않음), 열어 본 적 없으면 넣은 때로 센다 (REQ-129)', async t => {
  const [a, b, c] = [wikiDir(), wikiDir(), wikiDir()];
  // 빠른 PC에서는 같은 밀리초에 넣어 넣은 때가 같다(CI Linux·macOS에서 순서가 뒤집혔다). 그때도 나중에 넣은 것이 위다
  const sameMs = t.mock.method(Date.prototype, 'toISOString', () => '2026-01-01T00:00:00.000Z');
  for (const root of [a, b, c]) registerProject(root);
  sameMs.mock.restore();
  const order = async () => {
    const mine = new Set([a, b, c]);
    return (await describeProjects()).map(p => p.root).filter(r => mine.has(r));
  };
  assert.deepEqual(await order(), [c, b, a], '열어 본 적 없으면 나중에 넣은 것이 위다');
  const t0 = new Date(Date.now() + 3_600_000);
  markProjectUsed(a, t0);
  assert.deepEqual(await order(), [a, c, b]);
  markProjectUsed(b, new Date(t0.getTime() + 120_000));
  assert.deepEqual(await order(), [b, a, c]);
  markProjectUsed(a, new Date(t0.getTime() + 30_000));
  assert.deepEqual(await order(), [b, a, c], '1분 안에 다시 열면 적지 않는다');
  assert.equal(findProject(a)?.usedAt, t0.toISOString());
  const listed = await describeProjects();
  assert.deepEqual([listed.find(p => p.root === a)?.usedAt, listed.find(p => p.root === c)?.usedAt], [t0.toISOString(), undefined], '목록은 연 때를 함께 준다');
  // 화면을 열면(첫 페이지) 그 프로젝트를 연 것으로 적는다
  const { root, wiki } = setupFixtureWiki();
  registerProject(root);
  const handle = await startServer(wiki, { port: 0, selfCli: 'x' });
  try {
    await call(Number(new URL(handle.url).port), 'GET', '/');
    assert.ok(findProject(root)?.usedAt, '첫 페이지를 열면 적는다');
  } finally {
    await handle.close();
  }
  for (const r of [a, b, c, root]) unregisterProject(r);
});
