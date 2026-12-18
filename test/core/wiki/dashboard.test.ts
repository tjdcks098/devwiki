import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  acceptIntentDoc,
  confirmAiResolutions,
  listDecisions,
  getDocTable,
  getOverview,
  getRecentFeed,
  getTodo,
  getWikiGraph,
  refreshWiki,
  reopenAiResolution,
  resolveStaleLinks,
  writeIntentDoc,
} from '../../../src/core/api.ts';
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
  reopenAiResolution(wiki, dec.id, 'src/util/**');
  todo = await getTodo(wiki);
  assert.deepEqual(todo.ai, []);
  assert.deepEqual(todo.stale.map(s => `${s.docId}:${s.target}`), [`${dec.id}:src/util/**`], '되돌리면 stale');
  assert.equal(wiki.db.get<{ state: string }>('SELECT state FROM links WHERE doc_id = ?', dec.id)?.state, 'stale');

  // 사람이 해소한 기록은 확인·되돌리기 대상이 아니다
  resolveStaleLinks(wiki, dec.id, { reviewer: 'human' });
  assert.throws(() => confirmAiResolutions(wiki, [{ docId: dec.id, target: 'src/util/**' }]), /reviews\.notAiResolved/);
  assert.throws(() => reopenAiResolution(wiki, dec.id, 'src/util/**'), /reviews\.notAiResolved/);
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
