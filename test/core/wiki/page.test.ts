import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getCodeEntryStats, getCodeGaps, getCodeView, getIntentDoc, getOverview, listDecisions, refreshWiki, writeIntentDoc } from '../../../src/core/api.ts';
import { setupFixtureWiki } from '../../helpers.ts';

async function wikiWithTopics() {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Tokens are checked', body: '## Decision\n\nEvery call checks the token.', covers: ['src/auth/**'] });
  acceptIntentDoc(wiki, dec.id);
  const util = writeIntentDoc(wiki, { type: 'decision', title: 'Helpers stay pure', body: '## Decision\n\nNo I/O in helpers.', covers: ['src/util/helpers.ts'] });
  acceptIntentDoc(wiki, util.id);
  const newer = writeIntentDoc(wiki, { type: 'decision', title: 'Tokens are checked twice', body: '## Decision\n\nTwice.', covers: ['src/auth/**'], supersedes: dec.id });
  acceptIntentDoc(wiki, newer.id);
  const dir = join(root, '.devwiki', 'docs', 'topics');
  mkdirSync(dir, { recursive: true });
  const topic = (id: string, title: string, parent: string | null, body: string) =>
    writeFileSync(join(dir, `${id}.md`), ['---', `id: ${id}`, 'type: topic', `title: ${title}`, ...(parent ? [`parent: ${parent}`] : []), '---', '', body].join('\n'));
  topic('TOPIC-001', '인증', null, `## 정한 것\n\n- [[${dec.id}]]\n\n서비스는 \`src/auth/service.ts\`, 보조는 \`src/util/helpers.ts\`. 화면은 [[TOPIC-002]].`);
  topic('TOPIC-002', '로그인 화면', 'TOPIC-001', '[[인증]] 아래 화면.');
  await refreshWiki(wiki);
  return { root, wiki, dec: dec.id, util: util.id, newer: newer.id };
}

test('주제 페이지 상세: 상위·하위, 펼칠 결정, 역링크, 같은 코드를 다루는 결정, 본문 링크 출처', async () => {
  const { wiki, dec, util, newer } = await wikiWithTopics();
  const page = await getIntentDoc(wiki, 'TOPIC-001');
  assert.equal(page.wiki.parent, null);
  assert.deepEqual(page.wiki.children.map(c => c.id), ['TOPIC-002']);
  assert.deepEqual(page.wiki.refs.map(r => [r.target, r.doc?.id ?? null, r.doc?.status ?? null]), [[dec, dec, 'superseded'], ['TOPIC-002', 'TOPIC-002', 'accepted']]);
  assert.match(page.wiki.refs[0]!.doc!.summary, /Every call checks/);
  assert.deepEqual(page.wiki.backlinks.map(b => b.id), ['TOPIC-002']);
  assert.deepEqual(page.wiki.related.map(r => r.id).sort(), [newer, util].sort(), '링크하지 않은 결정 중 같은 코드를 다루는 것');
  assert.deepEqual(page.links.map(l => [l.target, l.source]), [['src/auth/service.ts', 'body'], ['src/util/helpers.ts', 'body']]);
  assert.match(page.wiki ? page.bodyHash : '', /^[0-9a-f]{40}$/);
  assert.equal((await getIntentDoc(wiki, 'TOPIC-002')).wiki.parent?.id, 'TOPIC-001');
});

test('홈은 주제 목차와 최근 바뀐 서술 페이지를 준다', async () => {
  const { wiki } = await wikiWithTopics();
  const overview = await getOverview(wiki);
  assert.deepEqual(overview.topics.map(n => [n.title, n.children.map(c => c.title)]), [['인증', ['로그인 화면']]]);
  assert.deepEqual(overview.recent.map(p => p.id).sort(), ['TOPIC-001', 'TOPIC-002']);
  assert.ok(overview.recent.every(p => !p.uncommitted && p.author === null && p.changedAt), 'git 저장소가 아니면 커밋 정보 없이 파일 시각만');
});

test('결정 섹션은 대체 관계와 링크한 주제를 함께 준다', async () => {
  const { wiki, dec, newer } = await wikiWithTopics();
  const rows = await listDecisions(wiki);
  const old = rows.find(r => r.id === dec)!;
  assert.equal(old.status, 'superseded');
  assert.equal(old.supersededBy, newer);
  assert.deepEqual(old.topics.map(t => t.id), ['TOPIC-001']);
  assert.equal(rows.find(r => r.id === newer)!.supersedes, dec);
});

test('코드 페이지: 디렉터리는 바로 아래 항목과 걸린 문서 수, 파일은 심볼과 걸린 문서', async () => {
  const { wiki, newer } = await wikiWithTopics();
  const rootView = await getCodeView(wiki, '');
  assert.equal(rootView.kind, 'dir');
  const src = rootView.kind === 'dir' ? rootView.entries.find(e => e.name === 'src') : undefined;
  assert.equal(src?.kind, 'dir');

  const dir = await getCodeView(wiki, 'src/auth');
  assert.deepEqual(dir.kind === 'dir' ? dir.entries.map(e => [e.name, e.docs]) : [], [['service.ts', 2]], '결정 1개 + 주제 1개');

  const file = await getCodeView(wiki, 'src/auth/service.ts');
  assert.equal(file.kind, 'file');
  if (file.kind !== 'file') return;
  assert.ok(file.symbols.some(s => s.qualifiedName === 'AuthService'));
  assert.equal(file.symbols.find(s => s.qualifiedName === 'AuthService')?.doc, '로그인과 세션을 담당한다.', '심볼의 문서 주석을 함께 준다');
  assert.deepEqual(file.docs.map(d => [d.id, d.source]).sort(), [[newer, 'covers'], ['TOPIC-001', 'body']].sort());
  await assert.rejects(getCodeView(wiki, 'src/nope'), (e: Error & { key?: string }) => e.key === 'code.notFound');
});

test('코드 페이지 얕게 읽기: 하위 디렉터리는 파일 수만 세어 두고, 항목별 수는 따로 받아 전체 읽기와 같다', async () => {
  const { wiki } = await wikiWithTopics();
  const full = await getCodeView(wiki, 'src');
  const shallow = await getCodeView(wiki, 'src', { shallow: true });
  assert.ok(full.kind === 'dir' && shallow.kind === 'dir');
  if (full.kind !== 'dir' || shallow.kind !== 'dir') return;
  assert.deepEqual(shallow.entries.map(e => [e.kind, e.name, e.files]), full.entries.map(e => [e.kind, e.name, e.files]), '항목과 파일 수는 같다');
  const dirs = shallow.entries.filter(e => e.kind === 'dir');
  assert.ok(dirs.length > 0 && dirs.every(e => e.pending && e.docs === 0), '하위 디렉터리는 아직 세지 않음');
  for (const e of shallow.entries.filter(e => e.kind === 'file')) {
    const { pending, ...same } = e;
    assert.equal(pending, undefined, '바로 아래 파일은 바로 센다');
    assert.deepEqual(same, full.entries.find(f => f.path === e.path));
  }
  for (const d of dirs) {
    const { kind, name, ...counts } = full.entries.find(f => f.path === d.path)!;
    assert.deepEqual(await getCodeEntryStats(wiki, d.path), counts, `${d.path}의 수는 전체 읽기와 같다`);
  }
  await assert.rejects(getCodeEntryStats(wiki, 'src/nope'), (e: Error & { key?: string }) => e.key === 'code.notFound');
  await assert.rejects(getCodeEntryStats(wiki, ''), (e: Error & { key?: string }) => e.key === 'code.notFound', '루트는 항목이 아니다');
});

test('설명 없는 파일: 주제·자료 페이지가 설명하지 않는 파일만, 결정만 걸린 파일은 다른 문서 수와 함께', async () => {
  const { wiki } = await wikiWithTopics();
  acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: 'Types stay flat', body: '## Decision\n\nFlat.', covers: ['src/types.ts'] }).id);
  const src = await getCodeGaps(wiki, 'src');
  const dir = await getCodeView(wiki, 'src');
  const undescribed = dir.kind === 'dir' ? dir.entries.reduce((n, e) => n + e.describable - e.described, 0) : -1;
  assert.equal(src.gaps.length, undescribed, '디렉터리 막대와 같은 기준');
  assert.equal(src.total, dir.kind === 'dir' ? dir.entries.reduce((n, e) => n + e.describable, 0) : -1);
  assert.ok(!src.gaps.some(g => g.path === 'src/auth/service.ts' || g.path === 'src/util/helpers.ts'), '주제 페이지가 설명하는 파일은 빠진다');
  const types = src.gaps.find(g => g.path === 'src/types.ts');
  assert.equal(types?.otherDocs, 1, '결정만 걸린 파일');
  assert.ok((types?.symbols ?? 0) > 0);
  assert.deepEqual((await getCodeGaps(wiki, 'src/auth')).gaps, []);
  await assert.rejects(getCodeGaps(wiki, 'src/nope'), (e: Error & { key?: string }) => e.key === 'code.notFound');
});

test('주제 설명 비율: 이진 파일과 describe.exclude는 분모에서 빠지고, 문서·테스트 같은 글자 파일은 센다', async () => {
  const { root, wiki } = setupFixtureWiki();
  mkdirSync(join(root, 'extra'), { recursive: true });
  writeFileSync(join(root, 'extra/logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0x0d]));
  writeFileSync(join(root, 'extra/yarn.lock'), '# generated\n');
  writeFileSync(join(root, 'extra/notes.md'), '# Notes\n');
  writeFileSync(join(root, 'extra/run.test.ts'), 'export {};\n');
  await refreshWiki(wiki);
  const extra = async () => {
    const root = await getCodeView(wiki, '');
    return root.kind === 'dir' ? root.entries.find(e => e.name === 'extra') : undefined;
  };
  assert.deepEqual([(await extra())?.files, (await extra())?.describable], [4, 2], '그림과 lock 파일은 빼고 문서·테스트는 센다');
  const gaps = await getCodeGaps(wiki, 'extra');
  assert.deepEqual([gaps.total, gaps.gaps.map(g => g.path)], [2, ['extra/notes.md', 'extra/run.test.ts']]);
  const png = await getCodeView(wiki, 'extra');
  assert.equal(png.kind === 'dir' ? png.entries.find(e => e.name === 'logo.png')?.describable : -1, 0, '파일 행도 설명 대상이 아님을 안다');

  wiki.config.describe.exclude = ['extra/*.md'];
  assert.deepEqual((await getCodeGaps(wiki, 'extra')).gaps.map(g => g.path), ['extra/run.test.ts', 'extra/yarn.lock'], '설정을 바꾸면 lock 파일은 다시 세고 문서는 뺀다');

  // v7 이전 인덱스: 글자 여부를 모르는 행은 다음 갱신이 내용을 읽어 채운다
  wiki.db.run("UPDATE files SET text = NULL WHERE path LIKE 'extra/%'");
  await refreshWiki(wiki);
  assert.deepEqual(wiki.db.all<{ path: string; text: number }>("SELECT path, text FROM files WHERE path LIKE 'extra/%' ORDER BY path").map(r => [r.path, r.text]), [
    ['extra/logo.png', 0], ['extra/notes.md', 1], ['extra/run.test.ts', 1], ['extra/yarn.lock', 1],
  ]);
});

test('승인처럼 frontmatter만 바뀌면 본문 해시("본 뒤 바뀜" 기준)는 그대로다', async () => {
  const { wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const id = writeIntentDoc(wiki, { type: 'decision', title: 'A', body: '## Decision\n\nB.', covers: ['src/auth/**'] }).id;
  const before = (await getIntentDoc(wiki, id)).bodyHash;
  acceptIntentDoc(wiki, id);
  const after = await getIntentDoc(wiki, id);
  assert.equal(after.status, 'accepted');
  assert.equal(after.bodyHash, before);
});
