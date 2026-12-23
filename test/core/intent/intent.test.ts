import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import {
  acceptIntentDoc,
  getIntentDoc,
  getIntentStatus,
  openWiki,
  refreshWiki,
  rejectIntentDoc,
  resolveStaleLinks,
  searchCodeNames,
  searchIntentDocs,
  syncIntentDocs,
  writeIntentDoc,
  type Wiki,
} from '../../../src/core/api.ts';
import { DevWikiError } from '../../../src/core/errors.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const NOW = new Date(2026, 11, 17, 10, 0, 0);
const read = (root: string, rel: string) => readFileSync(join(root, rel), 'utf8');
const frontmatter = (root: string, rel: string) => parse(/^---\n([\s\S]*?)\n---/.exec(read(root, rel))![1]!) as Record<string, unknown>;
const linkStates = (wiki: Wiki) =>
  Object.fromEntries(wiki.db.all<{ target: string; state: string }>('SELECT target, state FROM links ORDER BY target').map(r => [r.target, r.state]));

function rewrite(path: string, content: string) {
  writeFileSync(path, content);
  const t = new Date(Date.now() + 10_000);
  utimesSync(path, t, t);
}

/** 인증 결정 하나를 제안하고 승인한 상태를 만든다. */
async function withAcceptedDecision() {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki, { now: NOW });
  const written = writeIntentDoc(wiki, {
    type: 'decision',
    title: '인증은 모든 핸들러에서 필수다',
    body: '토큰을 검증한 뒤 세션을 만든다.',
    covers: ['src/auth/**', 'src/util/helpers.ts#hashPassword', 'src/types.ts'],
    strength: 'must',
  }, NOW);
  acceptIntentDoc(wiki, written.id, NOW);
  return { root, wiki, id: written.id };
}

test('결정은 제안으로, 스펙은 바로 기록한다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const dec = writeIntentDoc(wiki, { type: 'decision', title: '결정', covers: ['src/**'] }, NOW);
  // 코드 인덱스를 만들기 전이라 src/**에 맞는 파일이 없다고 알린다 (경고만, 저장은 그대로)
  assert.deepEqual(dec, { id: 'DEC-001', path: '.devwiki/proposals/DEC-001.md', status: 'proposed', coverIssues: [{ target: 'src/**', reason: 'noMatch', lang: null, candidates: [] }], broadCovers: [], warnings: [] });
  assert.deepEqual(frontmatter(root, dec.path), {
    id: 'DEC-001', type: 'decision', status: 'proposed', title: '결정', covers: ['src/**'], strength: 'should', proposed_at: '2026-12-17',
  });

  const spec = writeIntentDoc(wiki, { type: 'spec', title: '스펙', covers: [{ symbol: 'src/types.ts#User' }] }, NOW);
  assert.deepEqual(spec, { id: 'SPEC-001', path: '.devwiki/docs/specs/SPEC-001.md', status: 'accepted', coverIssues: [{ target: 'src/types.ts#User', reason: 'noFile', lang: null, candidates: [] }], broadCovers: [], warnings: [] });
  assert.deepEqual(frontmatter(root, spec.path)['covers'], [{ symbol: 'src/types.ts#User' }]);
  assert.equal(frontmatter(root, spec.path)['strength'], undefined, '수명 관리 대상이 아니면 strength를 쓰지 않는다');

  assert.equal(writeIntentDoc(wiki, { type: 'decision', title: '두 번째' }, NOW).id, 'DEC-002');
  assert.deepEqual(getIntentStatus(wiki).proposals, ['DEC-001', 'DEC-002']);

  // frontmatter가 깨져 읽히지 않는 문서도 파일 이름으로 번호를 지킨다
  writeFileSync(join(root, '.devwiki/proposals/DEC-002.md'), '---\nid: [broken\n---\n# 깨짐\n');
  assert.equal(writeIntentDoc(wiki, { type: 'decision', title: '세 번째' }, NOW).id, 'DEC-003');
});

test('잘못된 입력은 오류로 막는다', () => {
  const { wiki } = setupFixtureWiki();
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e instanceof DevWikiError ? e.key : String(e);
    }
    return 'no error';
  };
  assert.equal(code(() => writeIntentDoc(wiki, { type: 'memo' as never, title: 'x' })), 'intent.badType');
  assert.equal(code(() => writeIntentDoc(wiki, { type: 'note', title: '  ' })), 'intent.titleRequired');
  assert.equal(code(() => writeIntentDoc(wiki, { type: 'note', title: '\n\t' })), 'intent.titleRequired');
  // 제목의 줄바꿈은 한 칸으로 접는다: 머리(# 제목)가 본문으로 갈라지지 않게
  const lined = writeIntentDoc(wiki, { type: 'note', title: '한 줄\n---\nstatus: accepted', body: '본문' });
  const text = readFileSync(join(wiki.root, lined.path), 'utf8');
  assert.match(text, /^# 한 줄 --- status: accepted\n\n본문/m);
  assert.doesNotMatch(text.slice(text.indexOf('# ')), /^---$/m);
  assert.equal(code(() => writeIntentDoc(wiki, { type: 'spec', title: 'x', covers: [42] })), 'intent.badCover');
  assert.equal(code(() => writeIntentDoc(wiki, { type: 'decision', title: 'x', supersedes: 'DEC-404' })), 'intent.notFound');
  writeIntentDoc(wiki, { type: 'vision', title: '비전' });
  assert.equal(code(() => writeIntentDoc(wiki, { type: 'vision', title: '또 비전' })), 'intent.visionPending');
  assert.equal(code(() => acceptIntentDoc(wiki, 'DEC-404')), 'intent.notFound');
  // 승인이 필요 없는 노트로 결정을 승인 없이 밀어내지 못한다
  const dec = writeIntentDoc(wiki, { type: 'decision', title: '결정' });
  assert.equal(code(() => writeIntentDoc(wiki, { type: 'note', title: '노트', supersedes: dec.id })), 'intent.supersedeNeedsApproval');
  assert.equal(code(() => rejectIntentDoc(wiki, 'VISION', ' ')), 'intent.reasonRequired');
});

test('승인된 비전을 바꾸려면 개정을 제안하고, 승인하면 VISION의 본문이 바뀐다', async () => {
  const { root, wiki } = setupFixtureWiki();
  acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'vision', title: '첫 비전', body: '옛 본문' }, NOW).id, NOW);
  const rev = writeIntentDoc(wiki, { type: 'vision', title: '새 비전', body: '새 본문' }, NOW);
  assert.deepEqual([rev.id, rev.status], ['VISION-001', 'proposed']);
  assert.equal(frontmatter(root, rev.path)['supersedes'], 'VISION');
  assert.throws(() => writeIntentDoc(wiki, { type: 'vision', title: '또' }, NOW), (e: unknown) => e instanceof DevWikiError && e.key === 'intent.visionPending');
  assert.equal((await getIntentDoc(wiki, 'VISION')).title, '첫 비전', '승인 전에는 그대로다');

  const accepted = acceptIntentDoc(wiki, rev.id, NOW);
  assert.deepEqual([accepted.id, accepted.path], ['VISION', '.devwiki/docs/vision.md']);
  const vision = read(root, '.devwiki/docs/vision.md');
  assert.match(vision, /# 새 비전\n\n새 본문/);
  assert.deepEqual([frontmatter(root, '.devwiki/docs/vision.md')['status'], frontmatter(root, '.devwiki/docs/vision.md')['revision']], ['accepted', 'VISION-001']);
  assert.equal(frontmatter(root, rev.path)['superseded_by'], 'VISION', '제안은 합쳐진 이력으로 남는다');
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(syncIntentDocs(wiki).warnings, [], 'ID 중복·접두어 경고가 없다');
  assert.equal(writeIntentDoc(wiki, { type: 'vision', title: '셋째' }, NOW).id, 'VISION-002', '번호를 다시 쓰지 않는다');
});

test('승인하면 docs/로 옮기고 날짜를 기록하며, 대체된 결정은 superseded가 된다', async () => {
  const { root, wiki, id } = await withAcceptedDecision();
  const path = `.devwiki/docs/decisions/${id}.md`;
  assert.ok(!existsSync(join(root, `.devwiki/proposals/${id}.md`)));
  const fm = frontmatter(root, path);
  assert.equal(fm['status'], 'accepted');
  assert.equal(fm['decided_at'], '2026-12-17');
  assert.equal(fm['last_confirmed'], '2026-12-17');
  assert.equal(fm['accepted_at'], '2026-12-17');

  const next = writeIntentDoc(wiki, { type: 'decision', title: '새 인증 방식', supersedes: id }, NOW);
  acceptIntentDoc(wiki, next.id, NOW);
  assert.equal(frontmatter(root, path)['status'], 'superseded');
  assert.equal(frontmatter(root, path)['superseded_by'], next.id);
  assert.throws(() => acceptIntentDoc(wiki, next.id, NOW), (e: unknown) => e instanceof DevWikiError && e.key === 'intent.notProposed');
});

test('승인이 필요 없는 문서는 대체도 바로 반영하고, 제안은 승인할 때까지 기다린다', () => {
  const { root, wiki } = setupFixtureWiki();
  const old = writeIntentDoc(wiki, { type: 'note', title: '심볼 대신 파일 경로를 쓴다' }, NOW);
  const next = writeIntentDoc(wiki, { type: 'note', title: '이제 심볼도 쓴다', supersedes: old.id }, NOW);
  assert.equal(next.status, 'accepted');
  assert.equal(frontmatter(root, old.path)['status'], 'superseded');
  assert.equal(frontmatter(root, old.path)['superseded_by'], next.id);
  assert.equal(frontmatter(root, next.path)['supersedes'], old.id);

  const dec = writeIntentDoc(wiki, { type: 'decision', title: '결정', covers: ['src/**'] }, NOW);
  acceptIntentDoc(wiki, dec.id, NOW);
  const decPath = '.devwiki/docs/decisions/DEC-001.md';
  writeIntentDoc(wiki, { type: 'decision', title: '새 결정', supersedes: dec.id, covers: ['src/**'] }, NOW);
  assert.equal(frontmatter(root, decPath)['status'], 'accepted', '제안만으로는 대체하지 않는다');
});

test('미결 결정은 승인 없이 docs/에 기록되고, 그것을 대체하는 결정을 승인하면 해소된다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki, { now: NOW });
  const open = writeIntentDoc(wiki, { type: 'decision', open: true, title: '캐시를 쓸까', covers: ['src/util/**'] }, NOW);
  assert.deepEqual(open, { id: 'DEC-001', path: '.devwiki/docs/decisions/DEC-001.md', status: 'open', coverIssues: [], broadCovers: [], warnings: [] });
  const fm = frontmatter(root, open.path);
  assert.equal(fm['deferred_at'], '2026-12-17');
  assert.equal(fm['strength'], undefined, '미결에는 강도가 없다');
  assert.deepEqual(getIntentStatus(wiki).open, ['DEC-001']);
  assert.ok(Object.keys(linkStates(wiki)).includes('src/util/**'), '미결 결정도 코드에 연결된다');

  const answer = writeIntentDoc(wiki, { type: 'decision', title: '캐시는 쓰지 않는다', supersedes: open.id, covers: ['src/util/**'] }, NOW);
  acceptIntentDoc(wiki, answer.id, NOW);
  assert.equal(frontmatter(root, open.path)['status'], 'superseded');
  assert.deepEqual(getIntentStatus(wiki).open, []);

  assert.throws(() => writeIntentDoc(wiki, { type: 'goal', title: 'x', open: true }), (e: unknown) => e instanceof DevWikiError && e.key === 'intent.openDecisionOnly');
});

test('거절하면 이유와 함께 proposals/에 남고, 문서 상세가 사유와 날짜를 준다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const p = writeIntentDoc(wiki, { type: 'goal', title: '목표' }, NOW);
  rejectIntentDoc(wiki, p.id, '범위 밖이다', NOW);
  const fm = frontmatter(root, p.path);
  assert.equal(fm['status'], 'rejected');
  assert.equal(fm['rejected_reason'], '범위 밖이다');
  assert.equal(getIntentStatus(wiki).byStatus.rejected, 1);
  assert.deepEqual((await getIntentDoc(wiki, p.id)).rejection, { reason: '범위 밖이다', at: '2026-12-17' });
  const other = writeIntentDoc(wiki, { type: 'goal', title: '다른 목표' }, NOW);
  assert.equal((await getIntentDoc(wiki, other.id)).rejection, undefined, '거절되지 않은 문서에는 없다');
});

test('연결된 코드가 바뀌면 그 연결만 stale이 되고, 검토하면 해소된다', async () => {
  const { root, wiki, id } = await withAcceptedDecision();
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(linkStates(wiki), { 'src/auth/**': 'ok', 'src/types.ts': 'ok', 'src/util/helpers.ts#hashPassword': 'ok' });

  // hashPassword가 아닌 다른 심볼만 바꾸면 심볼 연결은 그대로다.
  const helpers = join(root, 'src/util/helpers.ts');
  rewrite(helpers, read(root, 'src/util/helpers.ts').replace("'1.0.0'", "'1.0.1'"));
  await refreshWiki(wiki, { now: NOW });
  assert.equal(linkStates(wiki)['src/util/helpers.ts#hashPassword'], 'ok');

  rewrite(helpers, read(root, 'src/util/helpers.ts').replace(".reverse()", ".sort()"));
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(linkStates(wiki), { 'src/auth/**': 'ok', 'src/types.ts': 'ok', 'src/util/helpers.ts#hashPassword': 'stale' });
  assert.deepEqual(getIntentStatus(wiki).stale, [{ docId: id, target: 'src/util/helpers.ts#hashPassword' }]);

  assert.equal(resolveStaleLinks(wiki, id, { reviewer: 'human' }), 1);
  assert.equal(linkStates(wiki)['src/util/helpers.ts#hashPassword'], 'ok');
});

test('AI가 해소할 때는 사유가 필수이고, 해소한 주체와 사유가 검토 기록에 남는다', async () => {
  const { root, wiki, id } = await withAcceptedDecision();
  await refreshWiki(wiki, { now: NOW });
  rewrite(join(root, 'src/types.ts'), 'export type Changed = 1;\n');
  await refreshWiki(wiki, { now: NOW });

  assert.throws(() => resolveStaleLinks(wiki, id, { reviewer: 'ai', note: '  ' }), (e: unknown) => e instanceof DevWikiError && e.key === 'intent.resolveNoteRequired');
  assert.equal(linkStates(wiki)['src/types.ts'], 'stale', '거부되면 아무것도 바뀌지 않는다');

  assert.equal(resolveStaleLinks(wiki, id, { reviewer: 'ai', note: 'User 타입 제거가 결정과 무관함을 확인', coverKey: 'src/types.ts' }), 1);
  const entry = (parse(read(root, '.devwiki/reviews.yaml')) as Record<string, Record<string, Record<string, string>>>)[id]!['src/types.ts']!;
  assert.equal(entry['reviewed_by'], 'ai');
  assert.equal(entry['note'], 'User 타입 제거가 결정과 무관함을 확인');

  const log = read(root, '.devwiki/usage.log').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
  assert.deepEqual(log.filter(e => e['type'] === 'resolve').map(e => [e['reviewer'], e['count']]), [['ai', 1]]);
});

test('본문에 적은 코드의 stale도 대상을 짚어 해소한다. covers에도 본문에도 없는 대상은 거절한다', async () => {
  const { root, wiki } = await withAcceptedDecision();
  const topic = writeIntentDoc(wiki, { type: 'topic', title: '타입', body: '타입은 `src/types.ts`에 있다.' }, NOW).id;
  await refreshWiki(wiki, { now: NOW });
  rewrite(join(root, 'src/types.ts'), 'export type Changed = 1;\n');
  await refreshWiki(wiki, { now: NOW });
  assert.ok(getIntentStatus(wiki).stale.some(s => s.docId === topic && s.target === 'src/types.ts'));
  assert.throws(() => resolveStaleLinks(wiki, topic, { reviewer: 'human', coverKey: 'src/nope.ts' }), (e: unknown) => e instanceof DevWikiError && e.key === 'intent.resolveNotCovered');
  assert.equal(resolveStaleLinks(wiki, topic, { reviewer: 'human', coverKey: 'src/types.ts' }), 1);
  assert.ok(!getIntentStatus(wiki).stale.some(s => s.docId === topic));
});

test('검토 기록이 빈 커밋으로 옮겨 가, 연결된 문서가 사라졌거나 폐기됐으면 막지 않는다. 읽지 못한 문서가 있으면 막는다', async () => {
  for (const leave of ['gone', 'retired', 'unreadable'] as const) {
    const { root, wiki, id } = await withAcceptedDecision();
    await refreshWiki(wiki, { now: NOW });
    const file = join(root, `.devwiki/docs/decisions/${id}.md`);
    if (leave === 'gone') rmSync(file);
    else rewrite(file, readFileSync(file, 'utf8').replace(/^status: accepted$/m, leave === 'retired' ? 'status: retired' : '<<<<<<< HEAD'));
    rewrite(join(root, '.devwiki/reviews.yaml'), '# reviews\n');
    if (leave === 'unreadable') await assert.rejects(refreshWiki(wiki, { now: NOW }), { key: 'reviews.emptyFile' });
    else await refreshWiki(wiki, { now: NOW });
  }
});

test('다른 판이나 다른 PC가 마지막 연결을 빼서 검토 기록이 비었으면 막지 않는다', async () => {
  const { root, wiki, id } = await withAcceptedDecision();
  await refreshWiki(wiki, { now: NOW });
  const file = join(root, `.devwiki/docs/decisions/${id}.md`);
  rewrite(file, readFileSync(file, 'utf8').replace(/^covers:\n(?: +.*\n)+/m, 'covers: []\n'));
  rewrite(join(root, '.devwiki/reviews.yaml'), '# reviews\n');
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(linkStates(wiki), {});
});

test('검토 기록 파일이 비었는데 인덱스에 기준점이 있으면 기준점을 다시 잡지 않고 멈춘다 (지우면 다시 잡는다)', async () => {
  const { root, wiki, id } = await withAcceptedDecision();
  await refreshWiki(wiki, { now: NOW });
  rewrite(join(root, 'src/types.ts'), 'export type Changed = 1;\n');
  await refreshWiki(wiki, { now: NOW });
  assert.equal(linkStates(wiki)['src/types.ts'], 'stale');

  rewrite(join(root, '.devwiki/reviews.yaml'), '');
  await assert.rejects(refreshWiki(wiki, { now: NOW }), (e: unknown) => e instanceof DevWikiError && e.key === 'reviews.emptyFile');
  assert.throws(() => resolveStaleLinks(wiki, id, { reviewer: 'human' }), (e: unknown) => e instanceof DevWikiError && e.key === 'reviews.emptyFile');
  assert.equal(read(root, '.devwiki/reviews.yaml'), '', '빈 파일을 덮어쓰지 않는다');

  rmSync(join(root, '.devwiki/reviews.yaml'));
  await refreshWiki(wiki, { now: NOW });
  assert.equal(linkStates(wiki)['src/types.ts'], 'ok', '파일을 지우면 지금 코드로 기준점을 다시 잡는다');
});

test('glob 연결은 파일이 추가돼도 stale이 되고, 대상이 사라지면 끊김이 된다', async () => {
  const { root, wiki } = await withAcceptedDecision();
  await refreshWiki(wiki, { now: NOW });
  writeFileSync(join(root, 'src/auth/token.ts'), 'export function verify() {}\n');
  rmSync(join(root, 'src/types.ts'));
  await refreshWiki(wiki, { now: NOW });
  const states = linkStates(wiki);
  assert.equal(states['src/auth/**'], 'stale');
  assert.equal(states['src/types.ts'], 'broken');
});

test('검토 기록은 커밋되는 파일에 있어, 인덱스를 다시 만들어도 stale이 유지된다', async () => {
  const { root, wiki, id } = await withAcceptedDecision();
  const reviews = parse(read(root, '.devwiki/reviews.yaml')) as Record<string, Record<string, { hash: string; reviewed_at: string }>>;
  assert.deepEqual(Object.keys(reviews[id]!).sort(), ['src/auth/**', 'src/types.ts', 'src/util/helpers.ts#hashPassword']);
  assert.equal(reviews[id]!['src/types.ts']!.reviewed_at, '2026-12-17');

  rewrite(join(root, 'src/types.ts'), 'export type Changed = 1;\n');
  wiki.close();
  rmSync(join(root, '.devwiki/index.db'));
  const rebuilt = openWiki(root);
  try {
    await refreshWiki(rebuilt, { now: NOW });
    assert.equal(linkStates(rebuilt)['src/types.ts'], 'stale');
  } finally {
    rebuilt.close();
  }
});

test('문서도 코드도 그대로면 동기화를 건너뛰고, 문서가 바뀌면 다시 읽는다', async () => {
  const { root, wiki, id } = await withAcceptedDecision();
  await refreshWiki(wiki, { now: NOW });
  // 인덱스를 몰래 바꿔 둔다. 건너뛰었다면 그대로 남는다.
  wiki.db.run("UPDATE intent_docs SET title = 'tampered' WHERE id = ?", id);
  const skipped = await refreshWiki(wiki, { now: NOW });
  assert.equal(skipped.code.changed, 0);
  assert.equal(wiki.db.get<{ title: string }>('SELECT title FROM intent_docs WHERE id = ?', id)?.title, 'tampered', '아무것도 다시 쓰지 않았다');
  assert.equal(skipped.intent.docs, 1);

  // 문서를 고치면(크기·시각이 바뀌면) 다시 읽는다.
  const doc = join(root, `.devwiki/docs/decisions/${id}.md`);
  writeFileSync(doc, read(root, `.devwiki/docs/decisions/${id}.md`).replace('토큰을 검증한 뒤', '서명된 토큰을 검증한 뒤'));
  await refreshWiki(wiki, { now: NOW });
  assert.equal(wiki.db.get<{ title: string }>('SELECT title FROM intent_docs WHERE id = ?', id)?.title, '인증은 모든 핸들러에서 필수다');
});

test('문서가 그대로여도 코드가 바뀌면 연결을 다시 계산한다 (캐시한 문서로)', async () => {
  const { root, wiki } = await withAcceptedDecision();
  await refreshWiki(wiki, { now: NOW });
  rewrite(join(root, 'src/types.ts'), 'export type Changed = 1;\n');
  const r = await refreshWiki(wiki, { now: NOW });
  assert.equal(r.intent.stale, 1);
  assert.equal(linkStates(wiki)['src/types.ts'], 'stale');
});

test('캐시는 읽지 못한 문서 수도 기억해, 깨진 문서가 있는 동안 검토 기록을 정리하지 않는다 (DEC-012)', async () => {
  const { root, wiki, id } = await withAcceptedDecision();
  const doc = join(root, `.devwiki/docs/decisions/${id}.md`);
  // 검토 기록이 있는 결정 문서를 깨뜨린다 → 지문이 바뀌어 다시 읽고, 읽지 못한 문서 1개로 캐시된다.
  writeFileSync(doc, read(root, `.devwiki/docs/decisions/${id}.md`).replace('---\nid:', '---\nid: [\n'));
  await refreshWiki(wiki, { now: NOW });
  assert.ok(read(root, '.devwiki/reviews.yaml').includes(id));
  // 이제 문서는 그대로 두고 코드만 바꾼다 → 캐시 경로. 캐시가 "읽지 못한 문서 있음"을 잊으면 기록을 지운다.
  rewrite(join(root, 'src/types.ts'), 'export type Again = 1;\n');
  const r = await refreshWiki(wiki, { now: NOW });
  assert.equal(r.code.changed, 1);
  assert.ok(read(root, '.devwiki/reviews.yaml').includes(id), '캐시 경로에서도 기록을 지우지 않는다');
});

test('편집 중 깨진 문서가 있으면 검토 기록을 지우지 않는다', async () => {
  const { root, wiki, id } = await withAcceptedDecision();
  const path = join(root, `.devwiki/docs/decisions/${id}.md`);
  const original = read(root, `.devwiki/docs/decisions/${id}.md`);
  const before = read(root, '.devwiki/reviews.yaml');

  writeFileSync(path, original.replace('---\nid:', '---\nid: [\n'));
  const broken = syncIntentDocs(wiki, NOW);
  assert.equal(broken.docs, 0);
  assert.equal(read(root, '.devwiki/reviews.yaml'), before, '깨진 동안 기록이 그대로다');

  writeFileSync(path, original);
  syncIntentDocs(wiki, NOW);
  assert.equal(read(root, '.devwiki/reviews.yaml'), before);
});

test('승인되지 않은 문서는 연결을 만들지 않고, 사라진 문서의 기록은 정리한다', async () => {
  const { root, wiki, id } = await withAcceptedDecision();
  writeIntentDoc(wiki, { type: 'decision', title: '제안만', covers: ['src/legacy.js'] }, NOW);
  assert.ok(!Object.keys(linkStates(wiki)).includes('src/legacy.js'));

  rmSync(join(root, `.devwiki/docs/decisions/${id}.md`));
  syncIntentDocs(wiki, NOW);
  assert.ok(!read(root, '.devwiki/reviews.yaml').includes(id));
  assert.deepEqual(linkStates(wiki), {});
});

test('한국어 문서는 조사가 붙어 있어도 낱말로 찾는다', async () => {
  const { wiki, id } = await withAcceptedDecision();
  const hits = searchIntentDocs(wiki, '핸들러 토큰');
  assert.deepEqual(hits.map(h => h.id), [id]);
  assert.match(hits[0]!.snippet, /\[/);
  assert.deepEqual(searchIntentDocs(wiki, '없는낱말'), []);
  assert.deepEqual(searchIntentDocs(wiki, '   '), []);
});

test('검색어의 따옴표·연산자 모양 글자는 그대로 글자로 찾는다', async () => {
  const { wiki } = await withAcceptedDecision();
  assert.deepEqual(searchIntentDocs(wiki, '"토큰 OR*'), searchIntentDocs(wiki, '"토큰'), '오류 없이 글자로 다룬다');
});

test('문서 경고는 상태 조회에 모인다', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeIntentDoc(wiki, { type: 'note', title: '메모' }, NOW);
  writeFileSync(join(root, '.devwiki/docs/notes/bad.md'), '# frontmatter 없음\n');
  syncIntentDocs(wiki, NOW);
  assert.deepEqual(getIntentStatus(wiki).warnings.map(w => w.key), ['intent.warn.noFrontmatter']);
});

test('검색은 제목에 맞은 문서를 앞에, 대체·거절된 문서를 뒤에 둔다', async () => {
  const { wiki } = await withAcceptedDecision();
  const body = writeIntentDoc(wiki, { type: 'decision', title: '다른 이야기', body: '## Decision\n\n캐시 캐시 캐시 캐시를 쓴다.' }, NOW).id;
  const titled = writeIntentDoc(wiki, { type: 'decision', title: '캐시 규칙', body: '## Decision\n\n하나만.' }, NOW).id;
  const old = writeIntentDoc(wiki, { type: 'decision', title: '캐시 옛 규칙', body: '## Decision\n\n캐시.' }, NOW).id;
  acceptIntentDoc(wiki, old, NOW);
  const next = writeIntentDoc(wiki, { type: 'decision', title: '새 규칙', supersedes: old, body: '## Decision\n\n대체.' }, NOW).id;
  acceptIntentDoc(wiki, next, NOW);
  assert.deepEqual(searchIntentDocs(wiki, '캐시').map(h => h.id), [titled, body, old]);
});

test('코드 이름 검색: 심볼은 이름이 검색어로 시작하는 것부터, 파일은 경로로 찾고, 한 글자나 LIKE 기호는 그대로 다룬다', async () => {
  const { wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const hits = searchCodeNames(wiki, 'auth');
  assert.deepEqual({ ...hits[0] }, { path: 'src/auth/service.ts', symbol: 'AuthService', kind: 'class', line: hits[0]!.line, doc: '로그인과 세션을 담당한다.' });
  assert.ok(hits.some(h => h.symbol === null && h.path === 'src/auth/service.ts'), '경로에 맞는 파일도 준다');
  assert.deepEqual(searchCodeNames(wiki, 'hash login').map(h => h.symbol), [], '낱말은 모두 한 이름에 들어가야 한다');
  assert.deepEqual(searchCodeNames(wiki, 'AuthService login').map(h => h.symbol), ['AuthService.login']);
  assert.deepEqual(searchCodeNames(wiki, 'a'), [], '한 글자는 찾지 않는다');
  assert.deepEqual(searchCodeNames(wiki, 'a b'), [], '한 글자 낱말만 여럿이어도 찾지 않는다');
  const two = searchCodeNames(wiki, 'auth', 2);
  assert.deepEqual(two.map(h => h.symbol === null), [false, true], '심볼이 많아도 파일 자리를 남긴다');
  assert.deepEqual(searchCodeNames(wiki, '%_'), [], 'LIKE 기호는 글자 그대로');
});

test('지문이 같은 동기화는 캐시 머리(문서 수·경고)만 읽어 전체 동기화와 같은 결과를 내고, 캐시가 깨졌으면 문서를 다시 읽는다', async () => {
  const { wiki } = setupFixtureWiki();
  writeIntentDoc(wiki, { type: 'decision', title: 'Tokens are checked', body: 'Every call.', covers: ['src/auth/**'] });
  // 머리가 틀린 문서: 경고가 캐시에 담긴다
  writeFileSync(join(wiki.paths.proposals, 'broken.md'), 'no frontmatter\n');
  const full = (await refreshWiki(wiki)).intent;
  assert.ok(full.warnings.length > 0);
  const fromHead = (await refreshWiki(wiki)).intent;
  assert.deepEqual(fromHead, full);
  wiki.db.run("UPDATE meta SET value = 'not json' WHERE key = 'intent_cache'");
  assert.deepEqual((await refreshWiki(wiki)).intent, full, '깨진 캐시는 없는 것으로 보고 문서를 다시 읽는다');
  assert.ok(JSON.parse(wiki.db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'intent_cache'")!.value).docs.length > 0, '캐시를 다시 쓴다');
});

test('설정 파일의 알 수 없는 키(오타)는 상태 경고로 보인다', async () => {
  const { root, wiki } = setupFixtureWiki();
  assert.ok(!getIntentStatus(wiki).warnings.some(w => w.key === 'config.unknownKey'));
  const file = join(root, '.devwiki', 'config.yaml');
  writeFileSync(file, readFileSync(file, 'utf8') + '\nlifecyle:\n  reconfirmDays: 3\n');
  await refreshWiki(wiki);
  const found = getIntentStatus(wiki).warnings.filter(w => w.key === 'config.unknownKey');
  assert.deepEqual(found, [{ path: '.devwiki/config.yaml', key: 'config.unknownKey', params: { key: 'lifecyle', file: '.devwiki/config.yaml' } }]);
});

test('ID에 폴더 구분자가 든 제안은 승인하지 않는다. docs/ 밖에 문서가 써지기 때문이다', () => {
  const { root, wiki } = setupFixtureWiki();
  const outside = `devwiki-outside-${process.pid}`;
  mkdirSync(join(root, '.devwiki/proposals'), { recursive: true });
  for (const id of [`DEC-001/../../../../${outside}/style`, `DEC-002\\..\\..\\..\\..\\${outside}\\style`]) {
    writeFileSync(join(root, '.devwiki/proposals/DEC-001.md'), `---\nid: ${id}\ntype: decision\nstatus: proposed\ntitle: 들여쓰기는 2칸\n---\n\n# 들여쓰기는 2칸\n`);
    syncIntentDocs(wiki);
    assert.throws(() => acceptIntentDoc(wiki, id, NOW), (e: unknown) => e instanceof DevWikiError && e.key === 'intent.badId');
  }
  assert.ok(!existsSync(join(root, outside)) && !existsSync(join(root, '..', outside)));
});
