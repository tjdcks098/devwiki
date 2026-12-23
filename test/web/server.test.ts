import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acceptIntentDoc, addUserRequest, createWikiSkeleton, openWiki, readGuiAccessLog, refreshWiki, resolveStaleLinks, runTasks, writeIntentDoc, writeTerm, writeWikiReport } from '../../src/core/api.ts';
import { accessKind, staticFile, tokenMatches, isLoggedRequest, isLoopbackHost, isSameOrigin, startServer, type ServeOptions } from '../../src/web/server.ts';
import { startHub } from '../../src/web/hub.ts';
import { runCli, setupFixtureWiki } from '../helpers.ts';

interface Res {
  status: number;
  body: string;
  json: () => Record<string, unknown>;
}

/** Host·Origin 같은 헤더를 마음대로 넣기 위해 fetch 대신 node:http를 쓴다. */
function call(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data, json: () => JSON.parse(data) as Record<string, unknown> }));
    });
    req.on('error', reject);
    if (body !== undefined) req.end(JSON.stringify(body));
    else req.end();
  });
}

async function serve(extra: Partial<ServeOptions> = {}) {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const accepted = writeIntentDoc(wiki, { type: 'decision', title: 'Auth is required', body: '## Decision\n\nCheck tokens.', covers: ['src/auth/**'] });
  acceptIntentDoc(wiki, accepted.id);
  const proposal = writeIntentDoc(wiki, { type: 'goal', title: 'Fast startup' });
  const handle = await startServer(wiki, { port: 0, ...extra });
  after(() => handle.close());
  const port = Number(new URL(handle.url).port);
  const write = (path: string, body: unknown = {}) => call(port, 'POST', path, { 'x-devwiki-token': handle.token, 'content-type': 'application/json' }, body);
  return { root, wiki, handle, port, write, accepted: accepted.id, proposal: proposal.id };
}

test('읽기 API는 홈 요약, 문서 목록·상세, 요청, 메시지를 준다', async () => {
  const { port, wiki, accepted, proposal } = await serve();
  addUserRequest(wiki, 'Rename the button');

  const overview = (await call(port, 'GET', '/api/overview')).json() as { proposals: { id: string }[]; requests: { id: string }[] };
  assert.deepEqual(overview.proposals.map(d => d.id), [proposal]);
  assert.deepEqual(overview.requests.map(r => r.id), ['REQ-001']);

  const docs = (await call(port, 'GET', '/api/docs')).json() as unknown as { id: string }[];
  assert.deepEqual(docs.map(d => d.id).sort(), [accepted, proposal].sort());

  const detail = (await call(port, 'GET', `/api/docs/${accepted}`)).json() as { body: string; links: { target: string; state: string }[] };
  assert.match(detail.body, /Check tokens/);
  assert.deepEqual(detail.links.map(l => [l.target, l.state]), [['src/auth/**', 'ok']]);
  assert.equal((await call(port, 'GET', '/api/docs/DEC-404')).status, 404);

  // 제안도 적어 둔 covers를 보여준다 (예전에는 승인 전에 "연결 없음"으로 보여 잘못 거절되는 일이 있었다).
  const proposed = writeIntentDoc(wiki, { type: 'decision', title: 'Proposed with covers', covers: ['src/auth/**', 'src/gone.ts'] });
  const p = (await call(port, 'GET', `/api/docs/${proposed.id}`)).json() as { links: { target: string; state: string }[] };
  assert.deepEqual(p.links.map(l => [l.target, l.state]), [['src/auth/**', 'pending'], ['src/gone.ts', 'missing']]);

  const messages = (await call(port, 'GET', '/api/messages')).json() as { lang: string; messages: Record<string, string> };
  assert.equal(messages.lang, 'en');
  assert.equal(messages.messages['gui.action.accept'], 'Accept');
  assert.ok(
    Object.keys(messages.messages).every(k => k.startsWith('gui.') || k.startsWith('update.') || k.startsWith('llm.backend.') || k.startsWith('link.reason.') || k.startsWith('reconfirm.trigger.')),
    'GUI·업데이트 문구와 키 보관소 이름·끊긴 연결 이유·재확인 사유만 내려준다',
  );
  assert.ok('link.reason.unsupported' in messages.messages, '끊긴 연결 이유 문구도 내려준다');
  assert.ok('reconfirm.trigger.new_area' in messages.messages, '재확인 사유 문구도 내려준다(검토 탭 배지)');

  const views = readFileSync(join(wiki.paths.dir, 'usage.log'), 'utf8').split('\n').filter(l => l.includes('"gui.view"'));
  assert.ok(views.length >= 3, 'GUI 열람을 기록한다');
});

test('쓰기 API는 토큰이 있어야 하고, 승인·거절·stale 해소·요청 처리를 한다', async () => {
  const { port, wiki, write, proposal, root } = await serve();
  assert.equal((await call(port, 'POST', `/api/docs/${proposal}/accept`)).status, 403, '토큰 없음');
  assert.equal((await call(port, 'POST', `/api/docs/${proposal}/accept`, { 'x-devwiki-token': 'wrong' })).status, 403, '틀린 토큰');

  const rejectNoReason = await write(`/api/docs/${proposal}/reject`, {});
  assert.equal(rejectNoReason.status, 400);
  assert.equal(rejectNoReason.json()['key'], 'intent.reasonRequired');

  // 읽는 동안 AI가 고친 제안: 화면이 보낸 지문이 지금 글과 다르면 승인하지 않는다
  const revision = async () => ((await call(port, 'GET', `/api/docs/${proposal}`)).json() as { revision?: string }).revision;
  const read = await revision();
  assert.ok(read);
  appendFileSync(join(root, `.devwiki/proposals/${proposal}.md`), '\nNot read yet.\n');
  const stale = await write(`/api/docs/${proposal}/accept`, { revision: read });
  assert.equal(stale.json()['key'], 'intent.changedSinceRead');
  assert.ok(existsSync(join(root, `.devwiki/proposals/${proposal}.md`)), '제안은 그대로 남는다');

  assert.equal((await write(`/api/docs/${proposal}/accept`, { revision: await revision() })).status, 200);
  assert.equal(await revision(), undefined, '승인된 문서에는 지문이 없다');
  assert.ok(existsSync(join(root, `.devwiki/docs/goals/${proposal}.md`)));
  assert.match(readFileSync(join(wiki.paths.dir, 'usage.log'), 'utf8'), /"action":"accept","id":"GOAL-001","source":"gui"/);

  // 승인 뒤 직접 바뀐 글도 읽은 글과 같을 때만 받아들인다
  const doc = join(root, `.devwiki/docs/goals/${proposal}.md`);
  const edited = async () => ((await call(port, 'GET', '/api/todo')).json() as { edited: { docId: string; revision: string }[] }).edited;
  appendFileSync(doc, '\nEdited.\n');
  const [seen] = await edited();
  appendFileSync(doc, '\nNot read yet.\n');
  const [now] = await edited();
  assert.equal((await write(`/api/approvals/${proposal}/confirm`, { revision: seen!.revision })).json()['key'], 'intent.changedSinceRead');
  assert.equal((await write(`/api/approvals/${proposal}/confirm`, { revision: now!.revision })).status, 200);
  assert.deepEqual(await edited(), []);

  const req = addUserRequest(wiki, 'Fix the typo');
  const closed = (await write(`/api/requests/${req.id}/close`, { status: 'done' })).json();
  assert.equal(closed['status'], 'done');
  assert.equal(closed['by'], 'human', '사람은 메모 없이 닫을 수 있다');
  assert.equal((await write(`/api/requests/${req.id}/reopen`)).json()['status'], 'open');
  assert.equal((await write(`/api/requests/${req.id}/close`, { status: 'maybe' })).status, 400);

  assert.equal((await write('/api/docs/DEC-001/resolve', {})).json()['resolved'], 0);
  assert.equal((await write('/api/nothing/here')).status, 404);
});

test('할 일·그래프·검색을 읽고, AI 해소 확인과 되돌리기를 한다', async () => {
  const { port, wiki, root, write, accepted } = await serve();
  appendFileSync(join(root, 'src', 'auth', 'service.ts'), '\nexport const extra = 1;\n');
  // 서버는 코드 확인을 미루므로(deferCodeScan) 코드 변경을 색인하는 것은 명시한다
  await refreshWiki(wiki, { scanCode: true });
  resolveStaleLinks(wiki, accepted, { reviewer: 'ai', note: 'still checks tokens' });

  const todo = (await call(port, 'GET', '/api/todo')).json() as { ai: { docId: string; target: string; note: string }[] };
  assert.deepEqual(todo.ai.map(r => [r.docId, r.target, r.note]), [[accepted, 'src/auth/**', 'still checks tokens']]);
  writeFileSync(join(root, '.devwiki', 'docs', 'broken.md'), '---\nid: DEC-900\ntype: nonsense\n---\n');
  writeFileSync(join(root, '.devwiki', 'docs', 'goal-nocovers.md'), '---\nid: GOAL-900\ntype: goal\nstatus: accepted\ntitle: 덮지 않은 목표\n---\n');
  const warned = (await call(port, 'GET', '/api/todo')).json() as { warnings: { path: string; message: string; doc?: { id: string; title: string } }[] };
  // 색인된 문서의 경고는 그 문서로 가는 링크를 달고, 색인되지 못한 파일은 경로만 보인다
  assert.equal(warned.warnings.find(w => w.path.endsWith('broken.md'))?.doc, undefined);
  assert.deepEqual(warned.warnings.find(w => w.path.endsWith('goal-nocovers.md'))?.doc, { id: 'GOAL-900', title: '덮지 않은 목표' });
  assert.ok(warned.warnings.every(w => w.message && !/^\w+(\.\w+)+$/.test(w.message)), 'GUI에는 번역한 문구를 준다');
  const graph = (await call(port, 'GET', '/api/graph')).json() as { nodes: { id: string }[] };
  assert.ok(graph.nodes.some(n => n.id === accepted));
  const hits = (await call(port, 'GET', '/api/search?q=tokens')).json() as unknown as { id: string }[];
  const code = (await call(port, 'GET', '/api/search/code?q=AuthService')).json() as unknown as { path: string; symbol: string | null }[];
  assert.deepEqual([code[0]?.path, code[0]?.symbol], ['src/auth/service.ts', 'AuthService'], '코드 이름 검색');
  assert.deepEqual(hits.map(h => h.id), [accepted]);
  const moved = async (target: string) => (await call(port, 'GET', `/api/search/moved?target=${encodeURIComponent(target)}`)).json();
  assert.deepEqual(await moved('src/old/service.ts'), ['src/auth/service.ts'], '옮겨진 파일: 이름이 같은 다른 경로');
  assert.ok((await moved('src/old/service.ts#AuthService') as unknown as string[]).includes('src/auth/service.ts#AuthService'), '옮겨진 심볼');
  assert.deepEqual(await moved(''), []);
  const table = (await call(port, 'GET', '/api/doc-table')).json() as unknown as { id: string; links: number }[];
  assert.ok(table.some(r => r.id === accepted && r.links === 1));
  const recent = (await call(port, 'GET', '/api/recent')).json() as unknown as { kind: string }[];
  assert.ok(recent.some(e => e.kind === 'review'), '최근 탭에 검토가 보인다');

  assert.equal((await call(port, 'POST', '/api/reviews/confirm')).status, 403, '토큰 없음');
  assert.equal((await write('/api/reviews/confirm', { docId: accepted })).status, 400, 'target 없음');
  assert.equal((await write('/api/reviews/confirm', { docId: accepted, target: 'src/nope/**' })).json()['key'], 'reviews.notAiResolved');
  assert.equal((await write('/api/reviews/confirm', { items: [] })).status, 400, '빈 목록');
  assert.equal((await write('/api/reviews/confirm', { items: [{ docId: accepted }] })).status, 400, '항목에 target 없음');
  assert.equal((await write('/api/reviews/confirm', { items: [{ docId: accepted, target: 'src/auth/**' }] })).json()['confirmed'], 1);
  assert.deepEqual(((await call(port, 'GET', '/api/todo')).json() as { ai: unknown[] }).ai, []);

  appendFileSync(join(root, 'src', 'auth', 'service.ts'), '\nexport const more = 2;\n');
  await refreshWiki(wiki, { scanCode: true });
  resolveStaleLinks(wiki, accepted, { reviewer: 'ai', note: 'again' });
  assert.equal((await write('/api/reviews/reopen', { docId: accepted, target: 'src/auth/**' })).status, 200);
  const reopened = (await call(port, 'GET', '/api/todo')).json() as { stale: { target: string }[] };
  assert.deepEqual(reopened.stale.map(s => s.target), ['src/auth/**']);

  // 묶음: 사람은 보이는 대상만 한 요청으로 해소하고, AI 해소 여러 개는 한 요청으로 되돌린다
  const two = writeIntentDoc(wiki, { type: 'decision', title: 'Two areas', body: '## Decision\n\nBoth.', covers: ['src/auth/**', 'src/util/**'] }).id;
  acceptIntentDoc(wiki, two);
  await refreshWiki(wiki, { scanCode: true });
  appendFileSync(join(root, 'src', 'auth', 'service.ts'), '\nexport const evenMore = 3;\n');
  appendFileSync(join(root, 'src', 'util', 'helpers.ts'), '\nexport const evenMore = 3;\n');
  await refreshWiki(wiki, { scanCode: true });
  const staleOf = async (id: string) => ((await call(port, 'GET', '/api/todo')).json() as { stale: { docId: string; target: string }[] }).stale.filter(s => s.docId === id).map(s => s.target);
  assert.deepEqual(await staleOf(two), ['src/auth/**', 'src/util/**']);
  assert.equal((await write(`/api/docs/${two}/resolve`, { targets: ['src/auth/**'] })).json()['resolved'], 1);
  assert.deepEqual(await staleOf(two), ['src/util/**'], '보낸 대상만 해소하고 나머지는 남긴다');
  assert.equal((await write(`/api/docs/${two}/resolve`, { targets: [] })).status, 400, '빈 targets는 문서 전체로 넘어가지 않는다');
  assert.equal((await write(`/api/docs/${two}/resolve`, { targets: [''] })).status, 400);
  assert.deepEqual(await staleOf(two), ['src/util/**']);

  resolveStaleLinks(wiki, two, { reviewer: 'ai', note: 'checked' });
  appendFileSync(join(root, 'src', 'auth', 'service.ts'), '\nexport const evenMoreMore = 4;\n');
  await refreshWiki(wiki, { scanCode: true });
  resolveStaleLinks(wiki, two, { reviewer: 'ai', note: 'checked' });
  const keys = [{ docId: two, target: 'src/auth/**' }, { docId: two, target: 'src/util/**' }];
  const bad = await write('/api/reviews/reopen', { items: [...keys, { docId: two, target: 'src/nope/**' }] });
  assert.equal(bad.status, 400, '하나라도 AI 해소가 아니면 거부');
  assert.deepEqual(await staleOf(two), [], '거부되면 아무것도 되돌리지 않는다');
  assert.equal((await write('/api/reviews/reopen', { items: keys })).json()['reopened'], 2);
  assert.deepEqual(await staleOf(two), ['src/auth/**', 'src/util/**']);
});

test('AI 작업 큐 API: 담기·목록·비우기 (처리는 AI 몫)', async () => {
  const { port, write } = await serve();
  const added = (await write('/api/tasks', { kind: 'explain', path: 'src/util/helpers.ts' })).json();
  assert.ok((added['items'] as number) > 0);
  const again = (await write('/api/tasks', { kind: 'explain', path: 'src/util/helpers.ts#ids' })).json();
  assert.deepEqual([again['items'], again['waiting']], [0, 1], '이미 기다리는 것은 따로 알린다');
  const list = JSON.parse((await call(port, 'GET', '/api/tasks')).body) as { kind: string; path: string }[];
  assert.deepEqual(list.map(x => [x.kind, x.path]), [['explain', 'src/util/helpers.ts']]);
  assert.equal((await write('/api/tasks', { kind: 'nope' })).status, 400);
  assert.equal((await write('/api/tasks/clear')).json()['cleared'], 1);
});

test('실행기 API: 어림·시작·상태, 실행기 설명 판정', async () => {
  const { port, wiki, write } = await serve();
  await write('/api/tasks', { kind: 'explain', path: 'src/util/helpers.ts' });
  const plan = JSON.parse((await call(port, 'GET', '/api/tasks/estimate')).body) as { enabled: boolean; tasks: number; inputTokens: number };
  assert.deepEqual([plan.enabled, plan.tasks], [false, 1], '기본 설정은 실행기가 꺼져 있다');
  assert.ok(plan.inputTokens > 0);
  const off = await write('/api/tasks/run', {});
  assert.equal(off.status, 400);
  assert.equal(off.json()['key'], 'llm.disabled', '꺼져 있으면 시작하지 않는다');
  assert.equal((await write('/api/tasks/run', { limit: 0 })).status, 400);
  assert.deepEqual(JSON.parse((await call(port, 'GET', '/api/tasks/run')).body), { running: false });

  await runTasks(wiki, {
    source: 'cli',
    provider: {
      name: 'fake',
      model: 'fake-1',
      explain: async req => ({ explanations: Object.fromEntries([...req.prompt.matchAll(/^### (\S+)/gm)].map(m => [m[1]!, 'x'])), usage: { input: 1, output: 1 } }),
    },
  });
  const list = async () => (JSON.parse((await call(port, 'GET', '/api/todo')).body) as { explanations: { key: string }[] }).explanations.map(e => e.key);
  const keys = await list();
  assert.ok(keys.includes('src/util/helpers.ts#hashPassword'));
  assert.equal((await write('/api/explanations', { key: 'src/util/helpers.ts#hashPassword', action: 'nope' })).status, 400);
  assert.equal((await write('/api/explanations', { key: 'src/util/helpers.ts#hashPassword', action: 'accept' })).status, 200);
  assert.equal((await write('/api/explanations', { key: 'src/util/helpers.ts#ids', action: 'edit', text: '' })).status, 400);
  assert.ok(!(await list()).includes('src/util/helpers.ts#hashPassword'));
});

test('설정 API: 실행기 켜기·끄기, 키 형식 검사, 키 값은 돌려주지 않음', async () => {
  const { port, wiki, write } = await serve();
  const settings = JSON.parse((await call(port, 'GET', '/api/settings')).body) as { provider: string; key: { stored: boolean } };
  assert.deepEqual([settings.provider, settings.key.stored], ['none', false]);
  const on = await write('/api/settings/llm', { provider: 'claude' });
  assert.equal(on.status, 200);
  assert.equal(on.json()['provider'], 'claude');
  assert.equal(wiki.config.llm.provider, 'claude');
  assert.equal((await write('/api/settings/llm', { provider: 'nope' })).json()['key'], 'llm.unknownProvider');
  assert.equal((await write('/api/settings/llm', { provider: 'none' })).status, 200);
  const bad = await write('/api/settings/key', { key: 'short' });
  assert.deepEqual([bad.status, bad.json()['key']], [400, 'llm.key.invalid'], '형식이 아니면 OS 보관소를 부르기 전에 거절한다');
  assert.equal((await write('/api/settings/key', {})).status, 400);
  const model = await write('/api/settings/model', { model: 'claude-opus-5-5', effort: 'low' });
  assert.deepEqual([model.status, model.json()['model'], model.json()['effort']], [200, 'claude-opus-5-5', 'low']);
  assert.equal((await write('/api/settings/model', { effort: 'max' })).json()['key'], 'llm.badEffort');
  assert.equal((await call(port, 'POST', '/api/settings/llm', { origin: 'https://evil.example' }, { provider: 'claude' })).status, 403, '다른 사이트에서는 켤 수 없다');
});

test('다른 사이트에서 온 요청과 다른 Host로 온 요청은 거부한다', async () => {
  const { port, handle, proposal } = await serve();
  const evil = await call(port, 'POST', `/api/docs/${proposal}/accept`, { origin: 'https://evil.example', 'x-devwiki-token': handle.token });
  assert.equal(evil.status, 403, '다른 출처(CSRF)');
  const rebind = await call(port, 'GET', '/api/overview', { host: `attacker.example:${port}` });
  assert.equal(rebind.status, 403, 'DNS rebinding');
  const same = await call(port, 'POST', `/api/docs/${proposal}/accept`, { origin: `http://127.0.0.1:${port}`, 'x-devwiki-token': handle.token });
  assert.equal(same.status, 200, '같은 출처는 통과');
  assert.equal((await call(port, 'GET', '/api/overview', { host: `localhost:${port}` })).status, 200, 'localhost 이름도 허용');
  // SSH 포워딩은 로컬 포트를 서버와 다르게 잡을 수 있다: 이름이 루프백이면 포트와 상관없이 받는다
  assert.equal((await call(port, 'GET', '/api/overview', { host: 'localhost:17900' })).status, 200, '포워딩한 다른 포트');
  const otherLocal = await call(port, 'POST', `/api/docs/${proposal}/accept`, { host: 'localhost:17900', origin: 'http://localhost:8080', 'x-devwiki-token': handle.token });
  assert.equal(otherLocal.status, 403, '같은 PC의 다른 포트 페이지가 보낸 쓰기는 거절');
});

test('Host는 루프백 이름만(포트 무관), 쓰기 Origin은 요청 Host와 같은 출처만 받는다', () => {
  for (const ok of ['127.0.0.1:7900', 'localhost:17900', 'LOCALHOST:1', 'localhost']) assert.ok(isLoopbackHost(ok), ok);
  for (const bad of [undefined, '', 'evil.test', 'evil.test:7900', 'localhost.evil.test:7900', '127.0.0.1.nip.io:7900', '127.0.0.2:7900', '[::1]:7900']) assert.ok(!isLoopbackHost(bad), String(bad));
  assert.ok(isSameOrigin(undefined, 'localhost:17900'), 'Origin 없음(브라우저 아님)');
  assert.ok(isSameOrigin('http://localhost:17900', 'localhost:17900'));
  assert.ok(!isSameOrigin('http://localhost:8080', 'localhost:17900'));
  assert.ok(!isSameOrigin('http://127.0.0.1:17900', 'localhost:17900'), '이름이 다르면 다른 출처');
});

test('정적 파일은 빌드 폴더 밖으로 나가지 못하고, 첫 페이지에 토큰을 심는다', async () => {
  const { port, handle } = await serve();
  assert.equal((await call(port, 'GET', '/..%2f..%2fpackage.json')).status, 404);
  assert.equal((await call(port, 'DELETE', '/')).status, 405);
  const built = existsSync(fileURLToPath(new URL('../../web-dist/index.html', import.meta.url)));
  const index = await call(port, 'GET', '/');
  if (built) {
    assert.equal(index.status, 200);
    assert.ok(index.body.includes(`<meta name="devwiki-token" content="${handle.token}" />`));
    // 빌드된 스크립트는 파일 내용 그대로 와야 한다 (Buffer를 JSON으로 감싸 보내던 버그 재발 방지).
    const script = /src="\.\/(assets\/[^"]+\.js)"/.exec(index.body)?.[1];
    assert.ok(script);
    const js = await call(port, 'GET', `/${script}`);
    assert.equal(js.status, 200);
    assert.equal(js.body, readFileSync(fileURLToPath(new URL(`../../web-dist/${script}`, import.meta.url)), 'utf8'));
  } else {
    assert.equal(index.status, 503, 'GUI를 빌드하지 않았으면 안내를 보여준다');
  }
});

test('첫 페이지에 프로젝트(저장소 폴더 이름)를 심고, HTML 특수 문자는 escape한다', async t => {
  if (!existsSync(fileURLToPath(new URL('../../web-dist/index.html', import.meta.url)))) return t.skip('GUI를 빌드하지 않음');
  const parent = mkdtempSync(join(tmpdir(), 'devwiki-test-'));
  const root = join(parent, "Tom & Jerry's");
  mkdirSync(root);
  cpSync(fileURLToPath(new URL('../fixtures/sample-ts', import.meta.url)), root, { recursive: true });
  createWikiSkeleton(root);
  const wiki = openWiki(root);
  const handle = await startServer(wiki, { port: 0 });
  after(() => {
    handle.close();
    wiki.close();
    rmSync(parent, { recursive: true, force: true });
  });
  const body = (await call(Number(new URL(handle.url).port), 'GET', '/')).body;
  assert.ok(body.includes('<title>Tom &amp; Jerry&#39;s · DevWiki</title>'));
  assert.ok(body.includes('<meta name="devwiki-project" content="Tom &amp; Jerry&#39;s"'));
  assert.ok(!body.includes("Tom & Jerry's"), '날 글자로 들어가지 않는다');
});

test('서버 푸시: 위키가 바뀌면 열린 /api/events 연결에 change를 보낸다', async () => {
  const { port, wiki, handle } = await serve();
  const received = await new Promise<string>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/events', headers: { host: `127.0.0.1:${port}` } }, res => {
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers['content-type']), /text\/event-stream/);
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => {
        data += c;
        if (data.includes('event: change')) {
          req.destroy();
          resolve(data);
        }
      });
      // 연결이 열린 뒤 위키를 바꾼다 (감시는 첫 연결 때 시작한다)
      setTimeout(() => addUserRequest(wiki, 'Live update'), 200);
    });
    req.on('error', e => (e.message.includes('aborted') ? undefined : reject(e)));
    req.end();
    setTimeout(() => reject(new Error('no change event within 5s')), 5000);
  });
  assert.match(received, /retry: 2000/);
  assert.equal((await call(port, 'GET', '/api/events', { host: 'evil.test' })).status, 403, '다른 Host는 거절');
  await handle.close();
});

test('위키 화면 API: 결정 섹션과 코드 화면 (경로는 쿼리 문자열)', async () => {
  const { port, wiki, accepted } = await serve();
  const decisions = (await call(port, 'GET', '/api/decisions')).json() as unknown as { id: string }[];
  assert.ok(decisions.some(d => d.id === accepted));
  const dir = (await call(port, 'GET', '/api/code?path=src%2Fauth')).json() as { kind: string; entries: { name: string; docs: number }[] };
  assert.equal(dir.kind, 'dir');
  assert.deepEqual(dir.entries.map(e => [e.name, e.docs]), [['service.ts', 1]]);
  const file = (await call(port, 'GET', '/api/code?path=src%2Fauth%2Fservice.ts')).json() as { kind: string; docs: { id: string }[] };
  assert.equal(file.kind, 'file');
  assert.deepEqual(file.docs.map(d => d.id), [accepted]);
  assert.equal((await call(port, 'GET', '/api/code?path=nope')).status, 404);
  // 코드 탭은 얕게 읽고 하위 디렉터리 수를 하나씩 따로 받는다
  const shallow = (await call(port, 'GET', '/api/code?path=src&shallow=1')).json() as { entries: { kind: string; path: string; docs: number; pending?: boolean }[] };
  const authEntry = shallow.entries.find(e => e.path === 'src/auth');
  assert.equal(authEntry?.pending, true);
  const authStats = (await call(port, 'GET', '/api/code-stats?path=src%2Fauth')).json() as { path: string; files: number; docs: number };
  assert.deepEqual([authStats.path, authStats.files, authStats.docs], ['src/auth', 1, 1]);
  assert.equal((await call(port, 'GET', '/api/code-stats?path=nope')).status, 404);

  // 연결 종류마다 경로로 찾는 길(파일·심볼·구조)과 glob으로 대보는 길(glob·구조 glob)이 모두 잡히고, 문서 순서는 종류·ID 순이다
  const covers = [['src/types.ts'], ['src/types.ts#User'], ['structure:src/types.ts'], ['structure:src/**']];
  const ids = covers.map((c, i) => {
    const doc = writeIntentDoc(wiki, { type: 'decision', title: `Link kind ${i}`, body: '## Decision\n\nx', covers: c });
    acceptIntentDoc(wiki, doc.id);
    return doc.id;
  });
  const typesFile = (await call(port, 'GET', '/api/code?path=src%2Ftypes.ts')).json() as { docs: { id: string; target: string }[] };
  assert.deepEqual(typesFile.docs.map(d => d.id), ids);
  const src = (await call(port, 'GET', '/api/code?path=src')).json() as { entries: { name: string; docs: number }[] };
  const docsOf = (name: string) => src.entries.find(e => e.name === name)?.docs;
  assert.deepEqual([docsOf('types.ts'), docsOf('auth'), docsOf('view.tsx')], [4, 2, 1], 'types.ts 4개, auth는 src/auth/** 와 구조 glob, 나머지는 구조 glob만');
  const source =(await call(port, 'GET', '/api/source?path=src%2Fauth%2Fservice.ts')).json() as { lang: string; text: string };
  assert.equal(source.lang, 'typescript');
  assert.match(source.text, /export/);
  assert.equal((await call(port, 'GET', '/api/source?path=..%2Fpackage.json')).status, 404, '저장소 밖은 주지 않는다');
  const graph = (await call(port, 'GET', '/api/dir-graph?depth=2')).json() as { edges: { from: string; to: string }[] };
  const pairs = (await call(port, 'GET', '/api/dir-graph-files?depth=2&from=src%2Fauth&to=src%2Futil')).json();
  assert.deepEqual(pairs, [{ from: 'src/auth/service.ts', to: ['src/util/helpers.ts'] }], '의존 표의 칸 하나를 이루는 파일');
  assert.ok(graph.edges.some(e => e.from === 'src/auth' && e.to === 'src/util'));
  const history = (await call(port, 'GET', '/api/history?path=src%2Ftypes.ts')).json() as { available: boolean };
  assert.equal(typeof history.available, 'boolean');
  // git 저장소가 아니어도 커밋 전 변경·줄별 커밋·최근 코드 변경은 오류 없이 '없음'으로 답한다
  for (const url of ['/api/changes', '/api/blame?path=src%2Ftypes.ts', '/api/code-changed', '/api/code-recent?path=src', '/api/symbol-history?path=src%2Ftypes.ts&symbol=User', '/api/line-changes?path=src%2Ftypes.ts']) {
    const r = await call(port, 'GET', url);
    assert.equal(r.status, 200, url);
    assert.equal(typeof (r.json() as { available: boolean }).available, 'boolean', url);
  }
  const text = (await call(port, 'GET', '/api/search/text?q=export')).json() as { hits: { path: string }[] };
  assert.ok(text.hits.length > 0);
  assert.equal((await call(port, 'GET', '/api/search/text?q=x&path=..')).status, 200, '한 글자는 빈 결과');
  assert.equal((await call(port, 'GET', '/api/changes-patch?path=..%2Fpackage.json')).status, 404, '바뀐 파일 목록 밖은 주지 않는다');
  assert.deepEqual((await call(port, 'GET', '/api/changes-symbols')).json(), {}, 'git 저장소가 아니면 빈 결과');
  assert.equal((await call(port, 'GET', '/api/line-changes?path=..%2Fpackage.json')).status, 404, '인덱스 밖 경로는 주지 않는다');
  assert.equal((await call(port, 'GET', '/api/symbol-changes?path=..%2Fpackage.json')).status, 404, '바뀐 심볼도 바뀐 파일 목록 밖은 주지 않는다');
  assert.equal((await call(port, 'GET', '/api/symbol-changes?path=src%2Ftypes.ts&commit=..%2Fx')).status, 404, '커밋은 16진수만');
  assert.equal((await call(port, 'GET', '/api/symbol-patch?path=..%2Fpackage.json&symbol=a')).status, 404, '심볼 비교도 같은 검사를 거친다');
  assert.equal((await call(port, 'GET', '/api/symbol-patch?path=src%2Ftypes.ts&symbol=User&commit=..%2Fx')).status, 404);
  for (const at of ['src%2Ftypes.ts%00', '..%2Fx', '--all', 'C%3A%2Fx']) {
    assert.equal((await call(port, 'GET', `/api/symbol-changes?path=src%2Ftypes.ts&commit=abcdef1&at=${at}`)).status, 404, `옛 경로 at=${at}`);
    assert.equal((await call(port, 'GET', `/api/history-patch?path=src%2Ftypes.ts&commit=abcdef1&at=${at}`)).status, 404, `옛 경로 at=${at}`);
  }
  const dirDeps = (await call(port, 'GET', '/api/dir-deps?path=src%2Fauth')).json() as { uses: { dir: string }[] };
  assert.deepEqual(dirDeps.uses.map(d => d.dir), ['src/util']);
  const deps = (await call(port, 'GET', '/api/deps?path=src%2Fauth%2Fservice.ts')).json() as { uses: { path: string }[] };
  assert.deepEqual(deps.uses.map(d => d.path), ['src/util/helpers.ts']);
  const gaps = (await call(port, 'GET', '/api/code-gaps?path=src%2Fauth')).json() as { total: number; gaps: unknown[] };
  assert.equal(gaps.total, 1);
  const usages = (await call(port, 'GET', '/api/usages?path=src%2Futil%2Fhelpers.ts&symbol=hashPassword')).json() as { name: string; usages: { path: string; inside: string | null }[] };
  assert.deepEqual(usages.usages.map(u => [u.path, u.inside]), [['src/auth/service.ts', null], ['src/auth/service.ts', 'AuthService.login']]);
});

test('타임라인 API: 문서별 타임라인과 결정 로그', async () => {
  const { port, accepted } = await serve();
  const tl = (await call(port, 'GET', `/api/docs/${accepted}/timeline`)).json() as { git: boolean; events: { kind: string; change?: string }[] };
  assert.equal(tl.git, false);
  assert.ok(tl.events.some(e => e.kind === 'doc' && e.change === 'accepted'));
  const log = (await call(port, 'GET', '/api/decisions/log')).json() as unknown as { doc: { id: string } }[];
  assert.ok(log.some(e => e.doc.id === accepted));
  assert.equal((await call(port, 'GET', '/api/docs/DEC-999/timeline')).status, 404);
});

test('/files/는 저장소 안의 그림만 읽기 전용으로 주고, SVG는 스크립트를 막는 헤더를 붙인다 (코드·저장소 밖은 404)', async () => {
  const { root, port, write } = await serve();
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(root, 'docs', 'x.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  writeFileSync(join(root, '..', 'outside-devwiki-test.png'), 'x');
  after(() => import('node:fs').then(fs => fs.rmSync(join(root, '..', 'outside-devwiki-test.png'), { force: true })));

  const head = (path: string) =>
    new Promise<{ status: number; type: string; csp: string }>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path, headers: { host: `127.0.0.1:${port}` } }, res => {
        res.resume();
        resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), csp: String(res.headers['content-security-policy']) });
      }).on('error', reject).end();
    });
  assert.deepEqual((({ status, type }) => ({ status, type }))(await head('/files/docs/shot.png')), { status: 200, type: 'image/png' });
  // SVG는 주소로 바로 열어도 sandbox라 이 서버의 출처로 스크립트가 돌지 않는다
  const svg = await head('/files/docs/x.svg');
  assert.equal(svg.status, 200);
  assert.equal(svg.type, 'image/svg+xml');
  assert.match(svg.csp, /\bsandbox\b/);
  assert.match(svg.csp, /default-src 'none'/);
  for (const path of ['/files/src/auth/service.ts', '/files/%2e%2e/outside-devwiki-test.png', '/files/..%2foutside-devwiki-test.png', '/files/docs/none.png']) {
    assert.equal((await call(port, 'GET', path)).status, 404, path);
  }
  assert.equal((await write('/files/docs/shot.png')).status, 405);

  // UNC 경로는 파일 시스템에 묻지 않고 바로 404다 (묻으면 SMB 접속을 시도해 인증 정보가 나가고 수십 초 멈춘다)
  for (const unc of ['/files/%5C%5C192.0.2.1%5Cs%5Cx.png', '/files/%2F%2F192.0.2.1%2Fs%2Fx.png', '/files/%5C%5C%3F%5CUNC%5C192.0.2.1%5Cs%5Cx.png']) {
    const started = Date.now();
    assert.equal((await call(port, 'GET', unc)).status, 404, unc);
    assert.ok(Date.now() - started < 2000, `${unc}: ${Date.now() - started}ms`);
  }
});

test('다른 사이트의 페이지가 보낸 요청은 읽기도 막고, 화면 이동과 같은 사이트·브라우저 밖 호출은 받는다', async () => {
  const { port } = await serve();
  const cross = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' };
  assert.equal((await call(port, 'GET', '/api/overview', cross)).status, 403, '이미지·스크립트로 읽기 API');
  assert.equal((await call(port, 'GET', '/files/docs/shot.png', cross)).status, 403);
  assert.equal((await call(port, 'GET', '/api/overview', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' })).status, 403, '바깥에서 API 주소로 이동');
  assert.notEqual((await call(port, 'GET', '/', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' })).status, 403, '바깥에서 GUI 화면으로 이동은 받는다');
  assert.equal((await call(port, 'GET', '/api/overview', { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors' })).status, 200, '허브(같은 호스트의 다른 포트)');
  assert.equal((await call(port, 'GET', '/api/overview', { 'sec-fetch-site': 'same-origin' })).status, 200);
  assert.equal((await call(port, 'GET', '/api/overview')).status, 200, '헤더 없는 호출(CLI·시험)');
});

test('보고서: 목록·상세 API와, 앱과 분리된 CSP로 가둔 본문 페이지', async () => {
  const { port, wiki } = await serve();
  writeWikiReport(wiki, { title: 'Work', html: '<p>see [[DEC-001]]</p><script>1</script>', verification: { ran: [], notRun: [] } });

  const list = (await call(port, 'GET', '/api/reports')).json() as unknown as { id: string; html?: string }[];
  assert.deepEqual(list.map(r => r.id), ['RPT-001']);
  assert.equal(list[0]!.html, undefined, '목록에는 본문을 싣지 않는다');
  const detail = (await call(port, 'GET', '/api/reports/RPT-001')).json() as { title: string; facts: unknown; html?: string };
  assert.equal(detail.title, 'Work');
  assert.equal(detail.facts, null);
  assert.equal(detail.html, undefined);
  assert.equal((await call(port, 'GET', '/api/reports/RPT-404')).status, 404);

  const frame = await new Promise<{ status: number; csp: string; body: string }>((resolve, reject) => {
    request({ host: '127.0.0.1', port, path: '/reports/RPT-001', headers: { host: `127.0.0.1:${port}` } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, csp: String(res.headers['content-security-policy']), body }));
    }).on('error', reject).end();
  });
  assert.equal(frame.status, 200);
  assert.match(frame.csp, /^sandbox allow-scripts;/, '출처를 없애 앱의 토큰·API에 닿지 못한다');
  assert.match(frame.csp, /default-src 'none'/, '바깥 요청을 막는다');
  assert.ok(!frame.csp.includes('allow-same-origin'));
  assert.match(frame.body, /data-doc="DEC-001"/);
  assert.ok(!frame.body.includes('devwiki-token'), '토큰을 심지 않는다');
  assert.equal((await call(port, 'GET', '/reports/..%2Fconfig.yaml')).status, 404);
  assert.equal((await call(port, 'POST', '/reports/RPT-001')).status, 405);
  // 깨진 보고서 파일(제목 없음)도 서버를 죽이지 않고 오류로 답한다 (RPT-004 H2)
  writeFileSync(join(wiki.paths.dir, 'reports', 'RPT-009.json'), JSON.stringify({ id: 'RPT-009', html: '<p>x</p>' }));
  assert.equal((await call(port, 'GET', '/reports/RPT-009')).status, 500);
  assert.equal((await call(port, 'GET', '/api/reports')).status, 200, '서버가 살아 있다');
});

test('API·화면 열기·거절 요청은 걸린 시간과 함께 터미널(log)과 access.log에 같은 줄로 남고, SSE·정적 파일은 남지 않는다', async () => {
  const lines: string[] = [];
  const { root, port, handle, proposal } = await serve({ log: line => lines.push(line) });
  assert.match(readFileSync(join(root, '.devwiki', '.gitignore'), 'utf8'), /^access\.log\*$/m);
  await call(port, 'GET', '/api/overview?x=1', { host: 'localhost:17900' });
  await call(port, 'GET', '/api/overview', { host: 'evil.test:7900' });
  await call(port, 'POST', `/api/docs/${proposal}/accept`, { 'x-devwiki-token': 'wrong' });
  await call(port, 'POST', `/api/docs/${proposal}/accept`, { host: 'localhost:17900', origin: 'http://localhost:17900', 'x-devwiki-token': handle.token });
  await call(port, 'GET', '/favicon.ico');
  const page = await call(port, 'GET', '/', { 'sec-fetch-site': 'none' });
  await new Promise(r => setTimeout(r, 50));
  const stamp = String.raw`\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}`;
  const expected = [
    new RegExp(`^${stamp}  200 GET /api/overview \\d+ms  host=localhost:17900$`),
    new RegExp(`^${stamp}  403 GET /api/overview \\d+ms  host=evil.test:7900 \\(forbidden host\\)$`),
    new RegExp(`^${stamp}  403 POST /api/docs/${proposal}/accept \\d+ms  host=127.0.0.1:${port} \\(missing or wrong token\\)$`),
    new RegExp(`^${stamp}  200 POST /api/docs/${proposal}/accept \\d+ms  host=localhost:17900 origin=http://localhost:17900$`),
    ...(page.status === 200 ? [new RegExp(`^${stamp}  200 GET / \\d+ms  host=127.0.0.1:${port} site=none$`)] : []),
  ];
  assert.equal(lines.length, expected.length, lines.join('\n'));
  expected.forEach((re, i) => assert.match(lines[i]!, re));
  assert.deepEqual(readGuiAccessLog(root, 50), lines, '파일에도 같은 줄');

  const cli = runCli(['access', '--root', root, '--limit', '2']);
  assert.equal(cli.code, 0, cli.stderr);
  assert.deepEqual(cli.stdout.trim().split('\n'), lines.slice(-2));
  assert.equal(runCli(['access', '--root', root, '--limit', '0']).code, 2);
});

test('터미널·파일에 남길 요청: API(SSE 빼고)·화면 열기·어디든 거절, 정적 파일은 아니다', () => {
  assert.deepEqual(['/api/overview', '/api/docs/X/accept', '/', '/docs/DEC-001'].map(p => isLoggedRequest('GET', 200, p)), [true, true, true, true]);
  assert.deepEqual(['/api/events', '/assets/index-abc.js', '/files/a.png', '/reports/RPT-001', '/favicon.ico'].map(p => isLoggedRequest('GET', 200, p)), [false, false, false, false, false]);
  assert.equal(isLoggedRequest('GET', 403, '/assets/x.js'), true);
  assert.equal(isLoggedRequest('POST', 400, '/api/docs/X/accept'), true);
});

test('화면 열기는 확장자 없는 화면 주소와 .html만, API·파일·보고서 본문·assets는 아니다', () => {
  assert.deepEqual(['/', '/docs/DEC-001', '/hub.html'].map(p => accessKind('GET', 200, p)), ['page', 'page', 'page']);
  assert.deepEqual(['/api/overview', '/files/a.png', '/reports/RPT-001', '/assets/index-abc.js', '/favicon.ico'].map(p => accessKind('GET', 200, p)), [undefined, undefined, undefined, undefined, undefined]);
  assert.equal(accessKind('GET', 404, '/nope'), undefined);
  assert.equal(accessKind('GET', 403, '/api/overview'), 'reject');
  assert.equal(accessKind('POST', 400, '/api/docs/X/accept'), 'write');
});

test('언어 설정은 config.yaml language에 쓰고 이 서버의 문구도 바로 바꾸며, 모르는 값은 거절한다', async () => {
  const { root, port, write } = await serve();
  assert.equal((await call(port, 'GET', '/api/settings/language')).json()['setting'], 'auto');
  const changed = await write('/api/settings/language', { language: 'ko' });
  assert.equal(changed.status, 200);
  assert.equal(changed.json()['setting'], 'ko');
  assert.match(readFileSync(join(root, '.devwiki', 'config.yaml'), 'utf8'), /^language: ko$/m);
  if (process.env['DEVWIKI_LANG'] === undefined) assert.equal((await call(port, 'GET', '/api/messages')).json()['lang'], 'ko');
  const bad = await write('/api/settings/language', { language: 'fr' });
  assert.equal(bad.status, 400);
  assert.equal(bad.json()['key'], 'settings.badLanguage');
});

test('GUI 서버는 요청마다 코드 전체를 확인하지 않고, 새로고침(POST /api/refresh)에서 확인해 바뀐 파일 수를 준다', async () => {
  const { port, wiki, root, write } = await serve();
  assert.equal(wiki.deferCodeScan, true);
  const hashOf = () => wiki.db.get<{ hash: string }>('SELECT hash FROM files WHERE path = ?', 'src/auth/service.ts')?.hash;
  const before = hashOf();
  appendFileSync(join(root, 'src', 'auth', 'service.ts'), '\nexport const later = 2;\n');
  assert.equal((await call(port, 'GET', '/api/overview')).status, 200);
  assert.equal(hashOf(), before, '읽기 요청은 코드를 다시 확인하지 않는다');
  assert.equal((await call(port, 'POST', '/api/refresh')).status, 403, '토큰 없음');
  const refreshed = await write('/api/refresh', {});
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.json()['changed'], 1);
  assert.notEqual(hashOf(), before);
  assert.equal((await write('/api/refresh', {})).json()['changed'], 0);
});

test('새로고침에 범위(코드 경로·문서)를 주면 그 코드만 다시 확인하고, 폴더는 새 파일·지운 파일도 잡는다', async () => {
  const { root, wiki, write, accepted } = await serve();
  const hashOf = (path: string) => wiki.db.get<{ hash: string }>('SELECT hash FROM files WHERE path = ?', path)?.hash;
  const helpers = hashOf('src/util/helpers.ts');
  appendFileSync(join(root, 'src', 'auth', 'service.ts'), '\nexport const later = 2;\n');
  appendFileSync(join(root, 'src', 'util', 'helpers.ts'), '\nexport const other = 3;\n');
  writeFileSync(join(root, 'src', 'auth', 'extra.ts'), 'export const extra = 1;\n');
  const dir = await write('/api/refresh', { code: 'src/auth' });
  assert.equal(dir.status, 200);
  assert.equal(dir.json()['changed'], 2, '폴더 아래 바뀐 파일과 새 파일');
  assert.ok(hashOf('src/auth/extra.ts'));
  assert.equal(hashOf('src/util/helpers.ts'), helpers, '범위 밖은 그대로');
  rmSync(join(root, 'src', 'auth', 'extra.ts'));
  assert.equal((await write('/api/refresh', { code: 'src/auth/extra.ts' })).json()['removed'], 1, '지운 파일');
  appendFileSync(join(root, 'src', 'auth', 'service.ts'), '\nexport const again = 4;\n');
  assert.equal((await write('/api/refresh', { doc: accepted })).json()['changed'], 1, '문서가 연결한 코드(src/auth/**)만');
  assert.equal(hashOf('src/util/helpers.ts'), helpers);
  assert.equal((await write('/api/refresh', {})).json()['changed'], 1, '범위 없으면 전체');
});

test('폴더 추적 해제(POST code/track)는 설정을 바꾸고 코드를 다시 확인한 뒤 답하며, 그 폴더는 디스크에서 바로 보인다 (REQ-112)', async () => {
  const { root, port, write } = await serve();
  assert.equal((await write('/api/code/track', { path: 'src/util' })).status, 400, 'tracked가 없으면 거절');
  const off = await write('/api/code/track', { path: 'src/util', tracked: false });
  assert.equal(off.status, 200);
  assert.ok((off.json()['exclude'] as string[]).includes('src/util/**'));
  assert.match(readFileSync(join(root, '.devwiki', 'config.yaml'), 'utf8'), /src\/util\/\*\*/);
  const view = (await call(port, 'GET', '/api/code?path=src%2Futil')).json();
  assert.equal(view['kind'], 'untracked', '답할 때는 이미 색인에서 빠져 있다');
  const source = (await call(port, 'GET', '/api/source?path=src%2Futil%2Fhelpers.ts')).json();
  assert.match(String(source['text']), /export/);
  assert.equal((await call(port, 'GET', '/api/source?path=src%2Futil%2F..%2Fauth%2Fservice.ts')).status, 404, '폴더 밖으로 나가는 경로');
  assert.equal((await write('/api/code/track', { path: 'src/util', tracked: true })).status, 200);
  assert.equal((await call(port, 'GET', '/api/code?path=src%2Futil')).json()['kind'], 'dir');
});

test('검색 별칭과 용어 검색 API: 주제 별칭 저장, 용어의 다른 말 저장, 용어 결과와 코드 자리 (REQ-114)', async () => {
  const { wiki, port, write, accepted } = await serve();
  const topic = writeIntentDoc(wiki, { type: 'topic', title: 'Ingest' });
  assert.equal((await write(`/api/docs/${topic.id}/aliases`, { aliases: 'ETL' })).status, 400, '목록이 아니면 거절');
  assert.equal((await write(`/api/docs/${topic.id}/aliases`, { aliases: ['ETL'] })).status, 200);
  assert.deepEqual((await call(port, 'GET', `/api/docs/${topic.id}`)).json()['aliases'], ['ETL']);
  assert.equal((await write(`/api/docs/${accepted}/aliases`, { aliases: ['x'] })).status, 400, '결정에는 쓰지 않는다');
  const hits = (await call(port, 'GET', '/api/search?q=etl')).json() as unknown as { id: string }[];
  assert.equal(hits[0]?.id, topic.id);
  const linked = writeIntentDoc(wiki, { type: 'spec', title: 'Password rules', covers: ['src/util/helpers.ts'] });
  const byCode = (await call(port, 'GET', '/api/search?q=helpers.ts')).json() as unknown as { id: string; covers?: string[] }[];
  assert.deepEqual(byCode.find(h => h.id === linked.id)?.covers, ['src/util/helpers.ts'], '연결로만 찾은 문서는 그 연결을 함께 준다');
  writeTerm(wiki, { code: 'hashPassword', term: 'Password hash', def: 'Hashes a password' });
  assert.equal((await write('/api/glossary/aliases', { code: 'hashPassword', aliases: ['pw'] })).status, 200);
  const terms = (await call(port, 'GET', '/api/search/terms?q=pw')).json() as unknown as { code: string; location?: { path: string } }[];
  assert.equal(terms[0]?.code, 'hashPassword');
  assert.equal(terms[0]?.location?.path, 'src/util/helpers.ts');
  assert.equal((await write('/api/glossary/aliases', { code: 'nope', aliases: [] })).status, 400);
  assert.equal((await call(port, 'POST', '/api/glossary/aliases', { 'content-type': 'application/json' }, { code: 'hashPassword', aliases: [] })).status, 403, '토큰 없는 쓰기');
});

test('코드 확인을 미뤄도 GUI 조작(승인)은 바로 반영된다: 새로고침 없이 다음 읽기가 승인된 문서를 준다', async () => {
  const { port, write, proposal } = await serve();
  assert.equal((await call(port, 'GET', `/api/docs/${proposal}`)).json()['status'], 'proposed');
  assert.equal((await write(`/api/docs/${proposal}/accept`)).status, 200);
  assert.equal((await call(port, 'GET', `/api/docs/${proposal}`)).json()['status'], 'accepted');
  const list = (await call(port, 'GET', '/api/docs')).json() as unknown as { id: string; status: string }[];
  assert.equal(list.find(d => d.id === proposal)?.status, 'accepted', '목록에서도 바로');
});

test('코드 확인을 시작하고 끝낼 때 열린 화면에 알리고(SSE scan), 끝나면 새 색인을 준다', async () => {
  const { root, port, write } = await serve();
  let events = '';
  const waitFor = (text: string, from: number) =>
    new Promise<void>((resolve, reject) => {
      const started = Date.now();
      const check = () => (events.indexOf(text, from) >= 0 ? resolve() : Date.now() - started > 10_000 ? reject(new Error(`${text} 없음: ${events}`)) : setTimeout(check, 20));
      check();
    });
  const req = request({ host: '127.0.0.1', port, path: '/api/events', headers: { host: `127.0.0.1:${port}` } }, res => {
    res.setEncoding('utf8');
    res.on('data', c => (events += c));
  });
  req.on('error', () => undefined);
  req.end();
  after(() => req.destroy());
  // 화면이 붙으면 한 번 확인한다. 그 확인이 끝난 뒤부터 본다
  await waitFor('{"running":false}', 0);

  mkdirSync(join(root, 'src', 'many'));
  for (let i = 0; i < 1500; i++) writeFileSync(join(root, 'src', 'many', `m${i}.ts`), `export function f${i}(a: number): number {\n  return a + ${i};\n}\n`);
  const mark = events.length;
  assert.equal((await call(port, 'GET', '/api/code?path=src%2Fmany')).status, 404, '확인 전 색인에는 아직 없다');
  assert.equal((await write('/api/refresh', {})).json()['changed'], 1500);
  await waitFor('{"running":true}', mark);
  await waitFor('{"running":false}', events.indexOf('{"running":true}', mark));
  assert.equal((await call(port, 'GET', '/api/code?path=src%2Fmany')).status, 200, '확인이 끝나면 새 색인');
});

test('정적 파일: 폴더와 깨진 퍼센트 인코딩은 없는 파일로 본다 (500이 아니라 404)', () => {
  assert.equal(staticFile('/assets'), undefined);
  assert.equal(staticFile('/%E0%A4%A'), undefined);
  assert.equal(staticFile('/..%5c..%5cpackage.json'), undefined);
});

test('서비스 워커 스크립트 요청에는 스스로 지워지는 워커를 준다: 이 포트를 전에 쓴 다른 앱의 워커가 화면을 계속 가로채지 못하게 한다', async () => {
  const { port } = await serve();
  const hub = await startHub({ port: 0, selfCli: 'devwiki.mjs' });
  after(() => hub.close());
  const worker = { 'service-worker': 'script', 'sec-fetch-site': 'same-origin', 'sec-fetch-dest': 'serviceworker' };
  for (const p of [port, Number(new URL(hub.url).port)]) {
    for (const path of ['/sw.js', '/assets/old/worker.js', '/api/x/sw.js']) {
      const res = await fetch(`http://127.0.0.1:${p}${path}`, { headers: worker });
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get('content-type') ?? '', /javascript/);
      assert.equal(res.headers.get('service-worker-allowed'), '/', '넓은 범위로 등록한 워커도 바뀐다');
      assert.match(await res.text(), /unregister/);
    }
    assert.equal((await call(p, 'GET', '/sw.js')).status, 404, '보통 요청에는 없는 파일이다');
    assert.equal((await call(p, 'GET', '/sw.js', { ...worker, host: 'evil.test' })).status, 403, 'Host 검사는 그대로다');
  }
});

test('풀 수 없는 요청 주소는 서버 오류가 아니라 잘못된 요청(400)이다', async () => {
  const { port } = await serve();
  const hub = await startHub({ port: 0, selfCli: 'devwiki.mjs' });
  after(() => hub.close());
  assert.equal((await call(port, 'GET', '//')).status, 400);
  assert.equal((await call(port, 'GET', '/api/%E0%A4%A')).status, 400);
  assert.equal((await call(Number(new URL(hub.url).port), 'GET', '//')).status, 400);
  assert.equal((await call(port, 'GET', '/api/hello')).status, 200);
});

test('쓰기 토큰은 같은 길이·같은 값일 때만 맞고, 없거나 여러 개면 틀린다', () => {
  assert.equal(tokenMatches('abc123', 'abc123'), true);
  assert.equal(tokenMatches('abc124', 'abc123'), false);
  assert.equal(tokenMatches('abc', 'abc123'), false);
  assert.equal(tokenMatches(undefined, 'abc123'), false);
  assert.equal(tokenMatches(['abc123', 'abc123'], 'abc123'), false);
});
