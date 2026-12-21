import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getFileContext, getIntentStatus, getTodo, openWiki, pushBeforeEdit, refreshWiki, writeIntentDoc } from '../../../src/core/api.ts';
import { DEFAULT_CONFIG, writeConfigSection } from '../../../src/core/config/index.ts';
import { loadReviews } from '../../../src/core/link/reviews.ts';
import type { IntentDoc } from '../../../src/core/intent/model.ts';
import { parseIntentDoc } from '../../../src/core/intent/parse.ts';
import { extractCodeMentions, extractDocRefs, resolveRef } from '../../../src/core/wiki/refs.ts';
import { checkTree, topicTree } from '../../../src/core/wiki/tree.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const doc = (id: string, type: IntentDoc['type'], title: string, extra: Partial<IntentDoc> = {}): IntentDoc => ({
  id, type, status: 'accepted', title, body: '', covers: [], supersedes: null, decidedAt: null, lastConfirmed: null,
  strength: null, rejectedReason: null, parent: null, aliases: [], implementation: null, milestone: null, applicability: [], codelessConfirmed: null, path: `.devwiki/docs/${id}.md`, fileHash: '', ...extra,
});

test('[[링크]]는 코드 블록 밖에서만 읽고, 보이는 글자(|)는 떼고, 중복 없이 순서대로 준다', () => {
  const body = ['[[DEC-001]]과 [[가족|가족 페이지]], 다시 [[DEC-001]]', '`[[인라인]]`', '```', '[[펜스 안]]', '```', '[[TOPIC-002]]'].join('\n');
  assert.deepEqual(extractDocRefs(body), ['DEC-001', '가족', 'TOPIC-002']);
});

test('[[대상]]은 ID(대소문자 무시)를 먼저, 그다음 제목으로 찾고, 제목이 여럿과 맞으면 승인된 하나로 좁힌다', () => {
  const docs = [
    doc('DEC-001', 'decision', 'Auth'),
    doc('TOPIC-001', 'topic', '가족'),
    doc('DEC-002', 'decision', 'Same'),
    doc('DEC-003', 'decision', 'same', { status: 'superseded' }),
    doc('DEC-004', 'decision', 'Twin'),
    doc('DEC-005', 'decision', 'Twin'),
  ];
  assert.equal(resolveRef('dec-001', docs), 'DEC-001');
  assert.equal(resolveRef(' 가족 ', docs), 'TOPIC-001');
  assert.equal(resolveRef('Same', docs), 'DEC-002', '대체된 문서보다 승인된 문서');
  assert.equal(resolveRef('Twin', docs), null, '승인된 문서가 둘이면 찾지 못함');
  assert.equal(resolveRef('없음', docs), null);
});

test('본문 코드 경로: 인라인 코드는 루트 기준, Markdown 링크는 문서 위치 기준이고, URL·앵커·저장소 밖은 뺀다', () => {
  const body = [
    '`src/a.ts`와 `src/a.ts#Foo.bar`, `./src/b.ts`, `npm test`',
    '[b](../../../src/c.ts#L10) [root](/src/d.ts) [web](https://x.dev/src/e.ts) [here](#top) [out](../../../../f.ts)',
    '```',
    '`src/fenced.ts`',
    '```',
  ].join('\n');
  const found = extractCodeMentions(body, '.devwiki/docs/topics/TOPIC-001.md').map(m => `${m.path}#${m.fragment ?? ''}`);
  assert.deepEqual(found, ['src/a.ts#', 'src/a.ts#Foo.bar', 'src/b.ts#', 'src/c.ts#L10', 'src/d.ts#']);
  assert.ok(!found.some(f => f.includes('e.ts') || f.includes('f.ts') || f.includes('fenced')));
});

test('목차는 parent로 만들고, 없는 부모·주제가 아닌 부모·순환은 맨 위에 두고 경고한다', () => {
  const docs = [
    doc('TOPIC-001', 'topic', '사람'),
    doc('TOPIC-002', 'topic', '가족', { parent: 'TOPIC-001' }),
    doc('TOPIC-003', 'topic', '갈래', { parent: 'TOPIC-001' }),
    doc('TOPIC-004', 'topic', '고아', { parent: 'TOPIC-404' }),
    doc('TOPIC-005', 'topic', '결정 밑', { parent: 'DEC-001' }),
    doc('TOPIC-006', 'topic', '가', { parent: 'TOPIC-007' }),
    doc('TOPIC-007', 'topic', '나', { parent: 'TOPIC-006' }),
    doc('DEC-001', 'decision', 'Auth'),
  ];
  const tree = topicTree(docs.filter(d => d.type === 'topic'));
  const flat = (nodes: ReturnType<typeof topicTree>): unknown[] => nodes.map(n => (n.children.length ? [n.title, flat(n.children)] : n.title));
  assert.deepEqual(flat(tree), [['사람', ['가족', '갈래']], '고아', '결정 밑', '가', '나'], '같은 단계는 ID 순');
  assert.deepEqual(
    checkTree(docs).map(w => `${w.key}:${w.params['id']}`),
    ['intent.warn.unknownRef:TOPIC-404', 'intent.warn.parentNotTopic:DEC-001', 'intent.warn.parentCycle:TOPIC-006', 'intent.warn.parentCycle:TOPIC-007'],
  );
});

test('parent는 주제에만, implementation은 결정에만 읽고, 승인이 필요 없는 문서는 status가 없어도 경고하지 않는다', () => {
  const fm = (lines: string) => `---\n${lines}\n---\n\n본문`;
  const topic = parseIntentDoc('t.md', fm('id: TOPIC-001\ntype: topic\ntitle: 가족\nparent: TOPIC-002\nimplementation: done'));
  assert.equal(topic.doc?.parent, 'TOPIC-002');
  assert.equal(topic.doc?.implementation, null);
  assert.equal(topic.doc?.status, 'accepted');
  assert.deepEqual(topic.warnings.map(w => `${w.key}:${w.params['field']}`), ['intent.warn.notForType:implementation']);

  const dec = parseIntentDoc('d.md', fm('id: DEC-001\ntype: decision\nstatus: accepted\ncovers: []\nimplementation: done\nparent: TOPIC-001'));
  assert.equal(dec.doc?.implementation, 'done');
  assert.equal(dec.doc?.parent, null);
  assert.deepEqual(dec.warnings.map(w => `${w.key}:${w.params['field']}`), ['intent.warn.notForType:parent']);

  const bad = parseIntentDoc('d.md', fm('id: DEC-002\ntype: decision\nstatus: accepted\ncovers: []\nimplementation: half'));
  assert.equal(bad.doc?.implementation, null);
  assert.deepEqual(bad.warnings.map(w => w.key), ['intent.warn.badValue']);
});

test('주제 페이지 본문의 코드 링크는 있는 파일만 연결되고 stale이 되며, 편집 전 차단과 결정 주입에는 들어가지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Auth is required', body: '## Decision\n\nCheck tokens.', covers: ['src/util/**'] });
  acceptIntentDoc(wiki, dec.id);
  const dir = join(root, '.devwiki', 'docs', 'topics');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'TOPIC-001.md'),
    [
      '---', 'id: TOPIC-001', 'type: topic', 'title: 인증', '---', '',
      `인증 규칙은 [[${dec.id}]], 화면은 [[없는 페이지]].`,
      '서비스는 `src/auth/service.ts#AuthService`, 시작은 [만들기](../../../src/auth/service.ts#L17), 옛 파일 `src/gone.ts`.',
      '보조 함수 `src/util/helpers.ts`.',
    ].join('\n'),
  );
  await refreshWiki(wiki);

  const links = wiki.db.all<{ target: string; source: string; state: string }>("SELECT target, source, state FROM links WHERE doc_id = 'TOPIC-001' ORDER BY target").map(r => ({ ...r }));
  assert.deepEqual(links, [
    { target: 'src/auth/service.ts', source: 'body', state: 'ok' },
    { target: 'src/auth/service.ts#AuthService', source: 'body', state: 'ok' },
    { target: 'src/util/helpers.ts', source: 'body', state: 'ok' },
  ]);
  const refs = wiki.db.all<{ target: string; resolved_id: string | null }>("SELECT target, resolved_id FROM doc_refs WHERE from_id = 'TOPIC-001' ORDER BY target").map(r => ({ ...r }));
  assert.deepEqual(refs, [{ target: dec.id, resolved_id: dec.id }, { target: '없는 페이지', resolved_id: null }]);

  appendFileSync(join(root, 'src', 'util', 'helpers.ts'), '\nexport const added = 1;\n');
  await refreshWiki(wiki);
  const stale = getIntentStatus(wiki).stale.map(s => `${s.docId}:${s.target}`);
  assert.ok(stale.includes('TOPIC-001:src/util/helpers.ts'), '주제 페이지도 stale');
  assert.ok(stale.includes(`${dec.id}:src/util/**`));

  // 한 번 연결된 대상이 지워지면 본문에 남아 있는 동안 broken이다. 연결된 적 없는 없는 경로(src/gone.ts)는 여전히 연결이 아니다.
  rmSync(join(root, 'src', 'util', 'helpers.ts'));
  writeFileSync(join(root, 'src', 'auth', 'service.ts'), readFileSync(join(root, 'src', 'auth', 'service.ts'), 'utf8').replaceAll('AuthService', 'AuthCore'));
  await refreshWiki(wiki);
  const after = wiki.db.all<{ target: string; state: string }>("SELECT target, state FROM links WHERE doc_id = 'TOPIC-001' ORDER BY target").map(r => ({ ...r }));
  assert.deepEqual(after, [
    { target: 'src/auth/service.ts', state: 'stale' },
    { target: 'src/auth/service.ts#AuthService', state: 'broken' },
    { target: 'src/util/helpers.ts', state: 'broken' },
  ]);

  const context = await getFileContext(wiki, ['src/auth/service.ts'], { source: 'test' });
  // W4(PLAN.md §13.6): 주제 요약은 붙지만 결정으로는 세지 않는다
  assert.deepEqual(context.docIds, [], '주제 페이지만 걸린 파일에는 결정 주입이 없다');
  assert.match(context.text ?? '', /TOPIC-001/);
  assert.doesNotMatch(context.text ?? '', /decisions that apply/);
  assert.equal(pushBeforeEdit(wiki, 'S1', join(root, 'src', 'auth', 'service.ts')).kind, 'none', '주제 페이지만 걸린 파일은 막지 않는다');
});

test('색인에서 뺀 경로는 지워진 것이 아니다: 본문 연결은 끊김 없이 빠지고, covers에 적은 연결은 제외라는 이유로 끊긴다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const topic = writeIntentDoc(wiki, { type: 'topic', title: '도움 함수', body: '보조 함수 `src/util/helpers.ts`와 `src/auth/service.ts`.' });
  const dec = writeIntentDoc(wiki, { type: 'decision', title: '해시', body: '## 결정\n\n해시만 저장한다.', covers: ['src/util/helpers.ts#hashPassword'] });
  acceptIntentDoc(wiki, dec.id);
  await refreshWiki(wiki);
  assert.ok(loadReviews(wiki.paths.reviews)[topic.id]?.['src/util/helpers.ts'], '처음에는 연결되어 기준점이 생긴다');

  // 지시 파일(파일 폴백)이나 exclude에 더한 경로는 색인에서 빠진다. 파일은 디스크에 그대로 있다
  writeConfigSection(wiki.paths.config, 'exclude', [...DEFAULT_CONFIG.exclude, 'src/util/**'], wiki.t);
  const again = openWiki(root);
  try {
    await refreshWiki(again);
    const rows = again.db.all<{ doc_id: string; target: string; state: string }>('SELECT doc_id, target, state FROM links WHERE doc_id IN (?, ?) ORDER BY doc_id, target', topic.id, dec.id).map(r => ({ ...r }));
    assert.deepEqual(rows, [
      { doc_id: dec.id, target: 'src/util/helpers.ts#hashPassword', state: 'broken' },
      { doc_id: topic.id, target: 'src/auth/service.ts', state: 'ok' },
    ], '본문의 제외 경로는 연결에서 빠진다');
    assert.equal(loadReviews(again.paths.reviews)[topic.id]?.['src/util/helpers.ts'], undefined, '빠진 연결의 기준점도 지운다');
    const broken = (await getTodo(again)).broken.find(b => b.docId === dec.id);
    assert.deepEqual([broken?.reason, broken?.candidates], ['excluded', []], 'covers에 적은 제외 경로는 이유를 알린다');
  } finally {
    again.close();
  }
});

test('주제 목차는 ID 번호를 수로 견주어 늘어놓는다 (TOPIC-9 < TOPIC-10 < TOPIC-1000)', () => {
  const ids = ['TOPIC-1000', 'TOPIC-10', 'TOPIC-009', 'TOPIC-9', 'TOPIC-2', 'REF-1'];
  const order = topicTree(ids.map(id => ({ id, title: id, parent: null }))).map(n => n.id);
  assert.deepEqual(order, ['REF-1', 'TOPIC-2', 'TOPIC-009', 'TOPIC-9', 'TOPIC-10', 'TOPIC-1000']);
});
