import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  acceptIntentDoc,
  confirmAiResolutions,
  getCodeView,
  listDecisions,
  getDocTable,
  getIntentDoc,
  getOverview,
  getRecentFeed,
  getTodo,
  getWikiGraph,
  refreshWiki,
  rejectIntentDoc,
  reopenAiResolutions,
  resolveStaleLinks,
  setReviewWatch,
  writeIntentDoc,
} from '../../../src/core/api.ts';
import { loadConfig } from '../../../src/core/config/index.ts';
import { inWatch } from '../../../src/core/link/links.ts';
import { extractDocRefs } from '../../../src/core/wiki/refs.ts';
import { setupFixtureWiki } from '../../helpers.ts';

function writeTopic(root: string, id: string, title: string, body: string, parent?: string): void {
  const dir = join(root, '.devwiki', 'docs', 'topics');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.md`), ['---', `id: ${id}`, 'type: topic', `title: ${title}`, ...(parent ? [`parent: ${parent}`] : []), '---', '', body].join('\n'));
}

test('본문 맨 앞 # 제목 줄의 [[..]]는 문서 링크로 보지 않는다', () => {
  assert.deepEqual(extractDocRefs('# [[DEC-009]] 같은 제목\n\n본문은 [[DEC-001]]'), ['DEC-001']);
  assert.deepEqual(extractDocRefs('본문 [[DEC-001]]\n# [[DEC-002]]'), ['DEC-001', 'DEC-002'], '맨 앞이 아닌 제목은 그대로 읽는다');
});

test('AI가 해소한 stale은 할 일에 메모와 함께 보이고, 확인하면 빠지며, 되돌리면 다시 stale이 된다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Helpers stay pure', body: '## Decision\n\nNo IO.', covers: ['src/util/**'] });
  acceptIntentDoc(wiki, dec.id);
  const helpers = join(root, 'src', 'util', 'helpers.ts');

  appendFileSync(helpers, '\nexport const a = 1;\n');
  await refreshWiki(wiki);
  assert.equal(resolveStaleLinks(wiki, dec.id, { reviewer: 'ai', note: '순수 함수만 더함' }), 1);
  let todo = await getTodo(wiki);
  assert.deepEqual(todo.ai.map(r => [r.docId, r.target, r.note, r.state, r.title]), [[dec.id, 'src/util/**', '순수 함수만 더함', 'ok', 'Helpers stay pure']]);
  assert.equal((await getOverview(wiki)).aiUnconfirmed, 1);

  assert.equal(confirmAiResolutions(wiki, [{ docId: dec.id, target: 'src/util/**' }], new Date('2026-12-18T03:00:00Z')), 1);
  todo = await getTodo(wiki);
  assert.deepEqual(todo.ai, [], '확인한 것은 할 일에서 빠진다');
  const reviews = readFileSync(join(root, '.devwiki', 'reviews.yaml'), 'utf8');
  assert.match(reviews, /confirmed_at: ['"]?2026-12-18/);
  assert.match(reviews, /note: 순수 함수만 더함/, 'AI 메모는 남는다');

  appendFileSync(helpers, '\nexport const b = 2;\n');
  await refreshWiki(wiki);
  resolveStaleLinks(wiki, dec.id, { reviewer: 'ai', note: '또 순수 함수' });
  assert.equal((await getTodo(wiki)).ai.length, 1, '다시 해소하면 새 기록이라 다시 확인해야 한다');
  reopenAiResolutions(wiki, [{ docId: dec.id, target: 'src/util/**' }]);
  todo = await getTodo(wiki);
  assert.deepEqual(todo.ai, []);
  assert.deepEqual(todo.stale.map(s => `${s.docId}:${s.target}`), [`${dec.id}:src/util/**`], '되돌리면 stale');
  assert.equal(wiki.db.get<{ state: string }>('SELECT state FROM links WHERE doc_id = ?', dec.id)?.state, 'stale');

  // 사람이 해소한 기록은 확인·되돌리기 대상이 아니다
  resolveStaleLinks(wiki, dec.id, { reviewer: 'human' });
  assert.throws(() => confirmAiResolutions(wiki, [{ docId: dec.id, target: 'src/util/**' }]), /reviews\.notAiResolved/);
  assert.throws(() => reopenAiResolutions(wiki, [{ docId: dec.id, target: 'src/util/**' }]), /reviews\.notAiResolved/);
});

test('홈은 하위 주제까지 세고, 활동·지표를 주며, 그래프는 목차·링크·같은 코드를 선으로 잇는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Auth is required', body: '## Decision\n\nCheck tokens.', covers: ['src/auth/service.ts'] });
  acceptIntentDoc(wiki, dec.id);
  const other = writeIntentDoc(wiki, { type: 'decision', title: 'Utils', body: 'x', covers: ['src/util/**'] });
  acceptIntentDoc(wiki, other.id);
  writeTopic(root, 'TOPIC-001', '인증', '서비스는 `src/auth/service.ts`.');
  writeTopic(root, 'TOPIC-002', '토큰', `규칙은 [[${other.id}]].`, 'TOPIC-001');
  await refreshWiki(wiki);

  const ov = await getOverview(wiki);
  assert.equal(ov.topics.length, 1, '목차 맨 위는 하나');
  assert.equal(ov.topicCount, 2, '하위 주제까지 센다');
  assert.deepEqual(ov.health.decisions, { total: 2, linked: 2 });
  assert.equal(ov.health.links.broken, 0);
  writeFileSync(join(root, 'src/util/helpers.ts'), 'export const changed = 1;\n');
  await refreshWiki(wiki);
  const stale = (await getOverview(wiki)).stale;
  assert.ok(stale.length > 0 && stale.every(l => l.title && l.title !== l.docId), '홈의 검토 목록은 번호와 함께 제목을 준다');
  assert.ok(ov.activity.some(e => e.kind === 'doc' && e.change === 'accepted' && e.doc.id === dec.id));

  const graph = await getWikiGraph(wiki);
  const edges = graph.edges.map(e => `${e.kind}:${[e.from, e.to].sort().join('-')}`).sort();
  assert.deepEqual(edges, [
    `code:${[dec.id, 'TOPIC-001'].sort().join('-')}`,
    'parent:TOPIC-001-TOPIC-002',
    `ref:${[other.id, 'TOPIC-002'].sort().join('-')}`,
  ]);
  assert.deepEqual(graph.nodes.map(n => n.id).sort(), [dec.id, other.id, 'TOPIC-001', 'TOPIC-002'].sort());
});

test('관계 그래프는 두 문서가 서로 링크하면 선 하나에 두 방향을 남긴다', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeTopic(root, 'TOPIC-001', '인증', '[[TOPIC-002]]와 [[TOPIC-003]]을 본다.');
  writeTopic(root, 'TOPIC-002', '토큰', '[[TOPIC-001]]을 본다. 다시 [[TOPIC-001]].');
  writeTopic(root, 'TOPIC-003', '세션', '링크 없음.');
  await refreshWiki(wiki);
  const { edges } = await getWikiGraph(wiki);
  assert.deepEqual(edges.map(e => [e.from, e.to, e.both ?? false].join(' ')).sort(), ['TOPIC-001 TOPIC-002 true', 'TOPIC-001 TOPIC-003 false']);
});

test('홈은 활동을 3개까지만 주고, 최근 탭은 페이지 수정과 문서 변화를 한 줄로 주며, 결정·문서 표는 상위 주제와 연결 수를 준다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const ids = ['A', 'B', 'C', 'D'].map(x => {
    const d = writeIntentDoc(wiki, { type: 'decision', title: `Rule ${x}`, body: 'x', covers: ['src/util/**'] });
    acceptIntentDoc(wiki, d.id);
    return d.id;
  });
  writeTopic(root, 'TOPIC-001', '인증', '서비스는 `src/auth/service.ts`.');
  writeTopic(root, 'TOPIC-002', '토큰', '토큰 규칙.', 'TOPIC-001');
  appendFileSync(join(root, 'src', 'util', 'helpers.ts'), '\nexport const z = 1;\n');
  await refreshWiki(wiki);

  assert.equal((await getOverview(wiki)).activity.length, 3, '홈은 3개까지');

  const feed = await getRecentFeed(wiki);
  assert.ok(feed.length > 3, '최근 탭은 전부');
  assert.deepEqual(feed.filter(e => e.kind === 'page').map(e => (e.kind === 'page' ? e.page.id : '')).sort(), ['TOPIC-001', 'TOPIC-002']);
  const firstDoc = feed.findIndex(e => e.kind !== 'page');
  assert.ok(feed.slice(firstDoc).every(e => e.kind !== 'page' || e.day < feed[firstDoc]!.day), '같은 날에는 페이지 수정이 먼저');

  const decisions = await listDecisions(wiki);
  const a = decisions.find(d => d.id === ids[0])!;
  assert.deepEqual([a.links, a.stale, a.broken], [1, 1, 0], '바뀐 코드의 연결은 stale로 센다');

  const table = await getDocTable(wiki);
  assert.deepEqual(table.map(r => r.id).sort(), [...ids, 'TOPIC-001', 'TOPIC-002'].sort(), '표는 종류와 상관없이 모든 문서');
  const child = table.find(r => r.id === 'TOPIC-002')!;
  assert.equal(child.parent?.id, 'TOPIC-001');
  assert.equal(child.parent?.title, '인증');
  assert.equal(table.find(r => r.id === 'TOPIC-001')!.links, 1, '본문 코드 링크도 연결로 센다');
  assert.ok(table.every(r => r.changedAt), '마지막 수정 시각');
});

test('할 일은 문서 경고를 파일과 메시지 키로 준다 (번역은 보여주는 쪽에서)', async () => {
  const { root, wiki } = setupFixtureWiki();
  mkdirSync(join(root, '.devwiki', 'docs'), { recursive: true });
  writeFileSync(join(root, '.devwiki', 'docs', 'broken.md'), '---\nid: DEC-900\ntype: nonsense\n---\n');
  await refreshWiki(wiki);
  const { warnings } = await getTodo(wiki);
  assert.ok(warnings.length > 0);
  assert.ok(warnings.every(w => w.path && w.key), '키와 파일');
  assert.ok(warnings.some(w => w.path.endsWith('broken.md')));
});

test('문서 파일이 그대로여도 예전 규칙으로 만든 문서 링크 인덱스는 다시 만든다', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeTopic(root, 'TOPIC-001', '[[NOPE]] 제목', '# [[NOPE]] 제목\n\n본문');
  await refreshWiki(wiki);
  // 예전 규칙(제목 줄도 링크로 읽음)으로 만든 인덱스와 지문을 흉내 낸다
  wiki.db.run("INSERT INTO doc_refs (from_id, target, resolved_id) VALUES ('TOPIC-001', 'NOPE', NULL)");
  const cache = JSON.parse(wiki.db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'intent_cache'")!.value) as { fingerprint: string };
  wiki.db.run("UPDATE meta SET value = ? WHERE key = 'intent_cache'", JSON.stringify({ ...cache, fingerprint: cache.fingerprint.replace(/^r\d+:/, 'r1:') }));
  await refreshWiki(wiki);
  assert.deepEqual(wiki.db.all("SELECT target FROM doc_refs WHERE from_id = 'TOPIC-001'"), []);
});

test('한번에 확인은 넘긴 항목을 한 번에 기록하고, 하나라도 AI 해소가 아니면 아무것도 기록하지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const a = writeIntentDoc(wiki, { type: 'decision', title: 'A', body: 'x', covers: ['src/util/**'] });
  acceptIntentDoc(wiki, a.id);
  const b = writeIntentDoc(wiki, { type: 'decision', title: 'B', body: 'y', covers: ['src/auth/**'] });
  acceptIntentDoc(wiki, b.id);
  appendFileSync(join(root, 'src', 'util', 'helpers.ts'), '\nexport const a = 1;\n');
  appendFileSync(join(root, 'src', 'auth', 'service.ts'), '\nexport const b = 1;\n');
  await refreshWiki(wiki);
  resolveStaleLinks(wiki, a.id, { reviewer: 'ai', note: 'ok a' });
  resolveStaleLinks(wiki, b.id, { reviewer: 'ai', note: 'ok b' });
  const both = [{ docId: a.id, target: 'src/util/**' }, { docId: b.id, target: 'src/auth/**' }];

  assert.throws(() => confirmAiResolutions(wiki, [...both, { docId: a.id, target: 'src/nope/**' }]), /reviews\.notAiResolved/);
  assert.equal((await getTodo(wiki)).ai.length, 2, '실패하면 하나도 기록하지 않는다');

  assert.equal(confirmAiResolutions(wiki, both), 2);
  assert.deepEqual((await getTodo(wiki)).ai, []);
  assert.equal(confirmAiResolutions(wiki, both), 0, '이미 확인한 것은 다시 세지 않는다');
});

test('주요 코드 겹침: 파일·심볼은 경로로, glob 대상은 고정 앞부분 디렉터리가 위아래로 겹치면 겹친다', () => {
  const watch = ['src/auth/**', 'src/util/helpers.ts'];
  assert.equal(inWatch('src/auth/service.ts', watch), true);
  assert.equal(inWatch('src/auth/service.ts#AuthService.login', watch), true, '심볼은 그 파일로 본다');
  assert.equal(inWatch('src/util/helpers.ts#pure', watch), true);
  assert.equal(inWatch('src/util/other.ts', watch), false);
  assert.equal(inWatch('src/auth/**', watch), true);
  assert.equal(inWatch('src/auth/deep/**', watch), true, '주요 코드 안쪽 glob');
  assert.equal(inWatch('src/**', watch), true, '주요 코드를 품는 glob');
  assert.equal(inWatch('src/util/**', watch), true, '주요 파일을 품는 glob');
  assert.equal(inWatch('docs/**', watch), false);
  assert.equal(inWatch('**/*.md', watch), true, '고정 앞부분이 없는 glob은 어디든 걸칠 수 있다');
  assert.equal(inWatch('src/authz/x.ts', watch), false, '이름 앞부분만 같은 디렉터리는 겹치지 않는다');
});

test('주요 코드를 고르면 거기에 걸린 AI 해소만 확인을 기다리고, 나머지는 기록만 남는다 (DEC-091)', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const a = writeIntentDoc(wiki, { type: 'decision', title: 'A', body: 'x', covers: ['src/util/**'] });
  acceptIntentDoc(wiki, a.id);
  const b = writeIntentDoc(wiki, { type: 'decision', title: 'B', body: 'y', covers: ['src/auth/**'] });
  acceptIntentDoc(wiki, b.id);
  appendFileSync(join(root, 'src', 'util', 'helpers.ts'), '\nexport const a = 1;\n');
  appendFileSync(join(root, 'src', 'auth', 'service.ts'), '\nexport const b = 1;\n');
  await refreshWiki(wiki);
  resolveStaleLinks(wiki, a.id, { reviewer: 'ai', note: 'ok a' });
  resolveStaleLinks(wiki, b.id, { reviewer: 'ai', note: 'ok b' });
  const shown = async () => (await getTodo(wiki)).ai.map(r => r.docId).sort();

  let todo = await getTodo(wiki);
  assert.deepEqual([todo.ai.length, todo.aiWatch, todo.aiOutside], [2, [], 0], '고른 것이 없으면 모두 확인받는다');

  assert.deepEqual(setReviewWatch(wiki, 'src/auth', true), ['src/auth/**']);
  todo = await getTodo(wiki);
  assert.deepEqual([todo.ai.map(r => r.docId), todo.aiWatch, todo.aiOutside], [[b.id], ['src/auth/**'], 1]);
  assert.equal((await getOverview(wiki)).aiUnconfirmed, 1, '홈 건수도 주요 코드만 센다');
  const saved = readFileSync(join(root, '.devwiki', 'config.yaml'), 'utf8');
  assert.deepEqual(loadConfig(join(root, '.devwiki', 'config.yaml')).config.review.watch, ['src/auth/**'], '설정 파일에 저장한다');
  assert.match(saved, /^# /m, '설정 파일의 주석은 그대로 둔다');

  assert.deepEqual(setReviewWatch(wiki, 'src/util/helpers.ts', true), ['src/auth/**', 'src/util/helpers.ts']);
  assert.deepEqual(await shown(), [a.id, b.id].sort(), '주요 파일을 품는 glob 연결도 확인받는다');
  // 추적 해제 폴더 화면(untracked)에는 주요 코드 표시가 없다
  const watchedOf = async (path: string) => {
    const view = await getCodeView(wiki, path);
    return view.kind === 'untracked' ? undefined : view.watched;
  };
  assert.equal(await watchedOf('src/util/helpers.ts'), 'self');
  assert.equal(await watchedOf('src/auth/service.ts'), 'ancestor');
  assert.equal(await watchedOf('src/auth'), 'self');
  assert.equal(await watchedOf('src'), undefined);

  assert.deepEqual(setReviewWatch(wiki, 'src', true), ['src/**'], '디렉터리를 켜면 그 아래 항목은 지운다');
  assert.deepEqual(setReviewWatch(wiki, 'src', false), []);
  assert.deepEqual(await shown(), [a.id, b.id].sort(), '모두 끄면 다시 모두 확인받는다');
  assert.throws(() => setReviewWatch(wiki, 'src/nope', true), /code\.notFound/);
  assert.throws(() => setReviewWatch(wiki, '', true), /code\.notFound/, '저장소 루트는 고를 수 없다');
});

test('활동: 같은 날 같은 문서를 같은 메모로 검토한 기록은 대상들을 묶어 한 건으로 보인다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Two places', covers: ['src/auth/**', 'src/util/**'] });
  acceptIntentDoc(wiki, dec.id);
  appendFileSync(join(root, 'src/auth/service.ts'), '\n// a\n');
  appendFileSync(join(root, 'src/util/helpers.ts'), '\n// b\n');
  await refreshWiki(wiki);
  assert.equal(resolveStaleLinks(wiki, dec.id, { reviewer: 'ai', note: 'both checked' }), 2);

  const reviews = (await getRecentFeed(wiki)).filter(e => e.kind === 'review' && e.doc.id === dec.id);
  assert.equal(reviews.length, 1);
  assert.deepEqual(reviews[0]!.kind === 'review' && reviews[0]!.targets, ['src/auth/**', 'src/util/**']);
});

test('문서 페이지: 끌어온 결정이 대체됐으면 무엇이 대체했는지 함께 준다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const old = writeIntentDoc(wiki, { type: 'decision', title: 'Old rule' });
  acceptIntentDoc(wiki, old.id);
  const next = writeIntentDoc(wiki, { type: 'decision', title: 'New rule', supersedes: old.id });
  acceptIntentDoc(wiki, next.id);
  writeTopic(root, 'TOPIC-001', 'Rules', `- [[${old.id}]]\n- [[${next.id}]]\n`);
  await refreshWiki(wiki);

  const refs = (await getIntentDoc(wiki, 'TOPIC-001')).wiki.refs;
  const byId = new Map(refs.map(r => [r.doc!.id, r.doc!]));
  assert.equal(byId.get(old.id)!.status, 'superseded');
  assert.equal(byId.get(old.id)!.supersededBy?.id, next.id);
  assert.equal(byId.get(next.id)!.supersededBy, null);
});

test('할 일의 검토 필요·끊긴 연결은 문서 제목을 함께 준다 (화면이 문서별로 묶어 보인다)', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Auth rule', covers: ['src/auth/**'] });
  acceptIntentDoc(wiki, dec.id);
  appendFileSync(join(root, 'src/auth/service.ts'), '\n// changed\n');
  const todo = await getTodo(wiki);
  assert.deepEqual(todo.stale, [{ docId: dec.id, title: 'Auth rule', target: 'src/auth/**' }]);
});

test('구조 목차는 주제마다 첫 문단 한 줄 요약을 준다 (제목과 같으면 뺀다)', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeTopic(root, 'TOPIC-001', 'Auth', '인증은 토큰으로 한다.\n\n## 자세히\n\n본문.');
  writeTopic(root, 'TOPIC-002', 'Same', 'Same', 'TOPIC-001');
  await refreshWiki(wiki);
  const [auth] = (await getOverview(wiki)).topics;
  assert.equal(auth!.summary, '인증은 토큰으로 한다.');
  assert.equal(auth!.children[0]!.id, 'TOPIC-002');
  assert.equal('summary' in auth!.children[0]!, false);
});

test('문서 상세: 대체 제안은 옛 결정의 요약을, 대체된 결정은 대체한 결정을 주고, 대체된 결정의 연결은 추적 안 함이다', async () => {
  const { wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const old = writeIntentDoc(wiki, { type: 'decision', title: 'Old', body: '## Decision\n\nCheck in every handler.', covers: ['src/auth/**'] }).id;
  acceptIntentDoc(wiki, old);
  const next = writeIntentDoc(wiki, { type: 'decision', title: 'New', supersedes: old, body: '## Decision\n\nCheck in middleware.' }).id;

  const proposal = await getIntentDoc(wiki, next);
  assert.deepEqual(proposal.wiki.supersedes, { id: old, title: 'Old', type: 'decision', status: 'accepted', strength: 'should', summary: 'Check in every handler.' });
  assert.equal((await getIntentDoc(wiki, old)).wiki.supersededBy?.id, next);

  acceptIntentDoc(wiki, next);
  const retired = await getIntentDoc(wiki, old);
  assert.equal(retired.status, 'superseded');
  assert.deepEqual(retired.links.map(l => l.state), ['untracked']);
  assert.equal((await getIntentDoc(wiki, next)).wiki.supersedes?.status, 'superseded');
});

test('문서 상세: 대체 문서가 여럿이면 실제로 대체한 것, 살아 있는 제안, 거절된 것 순으로 고르고, 거절된 문서의 연결도 추적 안 함이다', async () => {
  const { wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const old = writeIntentDoc(wiki, { type: 'decision', title: 'Old', body: '## Decision\n\nA.', covers: ['src/auth/**'] }).id;
  acceptIntentDoc(wiki, old);
  const live = writeIntentDoc(wiki, { type: 'decision', title: 'Live proposal', supersedes: old, body: '## Decision\n\nB.' }).id;
  const dropped = writeIntentDoc(wiki, { type: 'decision', title: 'Rejected', supersedes: old, body: '## Decision\n\nC.', covers: ['src/auth/**'] }).id;
  rejectIntentDoc(wiki, dropped, 'no');
  assert.ok(Number(dropped.split('-')[1]) > Number(live.split('-')[1]), '거절된 쪽 번호가 더 크다');

  assert.equal((await getIntentDoc(wiki, old)).wiki.supersededBy?.id, live, '거절된 것보다 살아 있는 제안');
  assert.deepEqual((await getIntentDoc(wiki, dropped)).links.map(l => l.state), ['untracked']);

  acceptIntentDoc(wiki, live);
  assert.equal((await getIntentDoc(wiki, old)).wiki.supersededBy?.id, live, '승인되면 그대로 대체한 문서');
});

test('문서 상세: 심볼 연결에는 그 심볼의 문서 주석을 붙인다', async () => {
  const { wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const id = writeIntentDoc(wiki, { type: 'decision', title: 'Auth owner', body: '## Decision\n\nOne class.', covers: ['src/auth/service.ts#AuthService', 'src/auth/**'] }).id;
  const links = (await getIntentDoc(wiki, id)).links;
  assert.deepEqual(links.map(l => [l.target, l.symbolDoc]), [
    ['src/auth/service.ts#AuthService', '로그인과 세션을 담당한다.'],
    ['src/auth/**', undefined],
  ]);
});

test('문서 상세: 실제로 대체했다가 다시 대체된 문서가, 나중에 나온 제안보다 먼저다', async () => {
  const { wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const a = writeIntentDoc(wiki, { type: 'decision', title: 'A', body: '## Decision\n\nA.' }).id;
  acceptIntentDoc(wiki, a);
  const b = writeIntentDoc(wiki, { type: 'decision', title: 'B', supersedes: a, body: '## Decision\n\nB.' }).id;
  acceptIntentDoc(wiki, b);
  const c = writeIntentDoc(wiki, { type: 'decision', title: 'C', supersedes: b, body: '## Decision\n\nC.' }).id;
  acceptIntentDoc(wiki, c);
  writeIntentDoc(wiki, { type: 'decision', title: 'Late proposal', supersedes: a, body: '## Decision\n\nP.' });
  const view = await getIntentDoc(wiki, a);
  assert.deepEqual([view.status, view.wiki.supersededBy?.id, view.wiki.supersededBy?.status], ['superseded', b, 'superseded']);
});

test('할 일: 끊긴 연결에 이름을 바꾸거나 옮긴 곳일 수 있는 후보를 붙인다', async () => {
  const { wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const covers = ['src/auth/service.ts#AuthService.loginUser', 'src/util/service.ts#createAuth', 'src/old/service.ts', 'src/nope/**'];
  const id = writeIntentDoc(wiki, { type: 'decision', title: 'Renamed things', body: '## Decision\n\nX.', covers }).id;
  acceptIntentDoc(wiki, id);
  const broken = new Map((await getTodo(wiki)).broken.filter(b => b.docId === id).map(b => [b.target, b.candidates]));
  assert.deepEqual(broken.get('src/auth/service.ts#AuthService.loginUser'), ['src/auth/service.ts#AuthService.login'], '같은 파일의 비슷한 이름');
  assert.deepEqual(broken.get('src/util/service.ts#createAuth'), ['src/auth/service.ts#createAuth'], '다른 파일로 옮긴 같은 이름');
  assert.deepEqual(broken.get('src/old/service.ts'), ['src/auth/service.ts'], '이름이 같은 다른 경로');
  assert.deepEqual(broken.get('src/nope/**'), [], 'glob은 찾지 않는다');
});

test('문서 상세: 아직 연결이 없는 제안도 적어 둔 covers로 같은 코드를 다루는 결정을 찾는다', async () => {
  const { wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const rule = writeIntentDoc(wiki, { type: 'decision', title: 'Auth rule', body: '## Decision\n\nA.', covers: ['src/auth/**'] }).id;
  acceptIntentDoc(wiki, rule);
  const other = writeIntentDoc(wiki, { type: 'decision', title: 'Util rule', body: '## Decision\n\nU.', covers: ['src/util/**'] }).id;
  acceptIntentDoc(wiki, other);
  const proposal = writeIntentDoc(wiki, { type: 'decision', title: 'Lock after 5 failures', body: '## Decision\n\nL.', covers: ['src/auth/service.ts#AuthService.login'] }).id;
  const view = await getIntentDoc(wiki, proposal);
  assert.equal(view.status, 'proposed');
  assert.deepEqual(view.wiki.related.map(r => r.id), [rule], '같은 파일을 다루는 승인 결정만');
});

test('Rust 심볼 연결: Type::fn으로 이어지고, 끊긴 연결에는 같은 파일의 비슷한 이름을 후보로 준다', async () => {
  const { root, wiki } = setupFixtureWiki();
  mkdirSync(join(root, 'src/engine'), { recursive: true });
  writeFileSync(join(root, 'src/engine/store.rs'), 'pub struct Store;\nimpl Store {\n    pub fn get(&self) -> u32 { 0 }\n}\n');
  await refreshWiki(wiki);
  const id = writeIntentDoc(wiki, { type: 'decision', title: 'Store reads', body: '## Decision\n\nS.', covers: ['src/engine/store.rs#Store::get', 'src/engine/store.rs#Store::getter'] }).id;
  acceptIntentDoc(wiki, id);
  const states = new Map((await getIntentDoc(wiki, id)).links.map(l => [l.target, l.state]));
  assert.equal(states.get('src/engine/store.rs#Store::get'), 'ok');
  assert.equal(states.get('src/engine/store.rs#Store::getter'), 'broken');
  const broken = (await getTodo(wiki)).broken.find(b => b.docId === id);
  assert.deepEqual(broken?.candidates, ['src/engine/store.rs#Store::get']);
});

test('제안할 때 지금 없는 연결 대상을 이유와 후보로 알리고, 적은 대로 저장한다', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, 'src/tool.css'), '.run { color: red; }\n');
  await refreshWiki(wiki);
  const w = writeIntentDoc(wiki, {
    type: 'decision',
    title: 'Mixed targets',
    body: '## Decision\n\nM.',
    covers: ['src/auth/service.ts', 'src/gone.ts', 'src/none/**', 'src/tool.css#run', 'src/auth/service.ts#AuthService.loginUser'],
  });
  assert.deepEqual(w.coverIssues.map(i => [i.target, i.reason, i.lang, i.candidates]), [
    ['src/gone.ts', 'noFile', null, []],
    ['src/none/**', 'noMatch', null, []],
    ['src/tool.css#run', 'unsupported', 'css', ['src/tool.css']],
    ['src/auth/service.ts#AuthService.loginUser', 'noSymbol', null, ['src/auth/service.ts#AuthService.login']],
  ], '있는 파일(src/auth/service.ts)은 알리지 않는다');
  assert.equal((await getIntentDoc(wiki, w.id)).links.length, 5, '경고만 하고 적은 대로 저장한다');

  acceptIntentDoc(wiki, w.id);
  const reasons = new Map((await getTodo(wiki)).broken.filter(b => b.docId === w.id).map(b => [b.target, b.reason]));
  assert.equal(reasons.get('src/tool.css#run'), 'unsupported', '할 일 탭의 끊긴 연결도 같은 이유를 준다');
  assert.equal(reasons.get('src/gone.ts'), 'noFile');
});

test('일부만 읽은 파일의 없는 심볼은, 그 이름이 파일에 적혀 있을 때만 파서가 못 읽은 것일 수 있다고 알린다', async () => {
  const { root, wiki } = setupFixtureWiki();
  // 닫지 않은 when이 뒤 선언까지 삼킨다
  writeFileSync(join(root, 'src/K.kt'), 'package m\n\nfun a(x: Any) = when (x) {\n    is A\n\nclass Pay {\n    fun pay() = 1\n}\n');
  await refreshWiki(wiki);
  const w = writeIntentDoc(wiki, { type: 'decision', title: 'Pay', body: '## Decision\n\nP.', covers: ['src/K.kt#Pay.pay', 'src/K.kt#Pay.refund'] });
  assert.deepEqual(w.coverIssues.map(i => [i.target, i.reason, i.lang]), [
    ['src/K.kt#Pay.pay', 'unread', 'kotlin'],
    ['src/K.kt#Pay.refund', 'noSymbol', null],
  ]);
});
