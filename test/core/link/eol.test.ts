import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getIntentStatus, getReviewDiff, openWiki, pushAfterEdit, refreshWiki, writeIntentDoc } from '../../../src/core/api.ts';
import { sha1 } from '../../../src/core/code/extract.ts';
import { loadReviews, saveReviews } from '../../../src/core/link/reviews.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const NOW = new Date(2026, 11, 18, 10, 0, 0);
const lf = (s: string) => s.replace(/\r\n/g, '\n');
const crlf = (s: string) => lf(s).replace(/\n/g, '\r\n');

test('줄 끝(CRLF/LF)만 바뀌면 파일·심볼·glob 연결이 stale이 되지 않는다 (git core.autocrlf)', async () => {
  const { root, wiki } = setupFixtureWiki();
  const file = join(root, 'src/types.ts');
  writeFileSync(file, lf(readFileSync(file, 'utf8')));
  await refreshWiki(wiki, { now: NOW });
  const doc = writeIntentDoc(wiki, { type: 'decision', title: '결정', body: '본문', covers: ['src/types.ts', 'src/types.ts#User', 'src/types*.ts'] }, NOW);
  acceptIntentDoc(wiki, doc.id, NOW);
  assert.equal((await refreshWiki(wiki, { now: NOW })).intent.stale, 0);
  writeFileSync(file, crlf(readFileSync(file, 'utf8')));
  assert.equal((await refreshWiki(wiki, { now: NOW })).intent.stale, 0, 'CRLF로 풀려도 그대로다');
  writeFileSync(file, readFileSync(file, 'utf8').replace('name: string', 'name: number'));
  assert.equal((await refreshWiki(wiki, { now: NOW })).intent.stale, 3, '내용이 바뀌면 stale이다');
});

test('줄 끝을 맞추지 않던 판의 색인을 올린 직후 승인해도 맞는 기준점을 적고, CRLF로 적힌 기록은 옮긴다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const file = join(root, 'src/types.ts');
  writeFileSync(file, crlf(readFileSync(file, 'utf8')));
  writeFileSync(join(root, 'notes.txt'), 'a\r\nb\r\n');
  await refreshWiki(wiki, { now: NOW });
  const kept = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: '먼저', body: '본문', covers: ['src/types.ts', 'src/types.ts#User', 'notes.txt'] }, NOW).id, NOW);
  const late = writeIntentDoc(wiki, { type: 'decision', title: '나중', body: '본문', covers: ['src/types.ts', 'src/types*.ts'] }, NOW);
  // v11로 되돌린다: 파일 해시와 검토 기록이 CRLF 바이트의 것
  const old = (path: string) => sha1(readFileSync(join(root, path)));
  const reviews = loadReviews(wiki.paths.reviews);
  const symbol = wiki.db.get<{ h: string }>("SELECT crlf_hash AS h FROM symbols WHERE file = 'src/types.ts' AND qualified_name = 'User'")!.h;
  Object.assign(reviews[kept.id]!['src/types.ts']!, { hash: old('src/types.ts') });
  Object.assign(reviews[kept.id]!['notes.txt']!, { hash: old('notes.txt') });
  Object.assign(reviews[kept.id]!['src/types.ts#User']!, { hash: sha1(symbol) });
  saveReviews(wiki.paths.reviews, reviews, '');
  for (const path of ['src/types.ts', 'notes.txt']) wiki.db.run('UPDATE files SET hash = ? WHERE path = ?', old(path), path);
  wiki.db.run("UPDATE symbols SET hash = crlf_hash WHERE file = 'src/types.ts'");
  wiki.db.exec("DROP VIEW link_names; DROP TABLE json_keys; ALTER TABLE files DROP COLUMN crlf_hash; ALTER TABLE symbols DROP COLUMN crlf_hash; UPDATE meta SET value = '5' WHERE key = 'extractor_version'; PRAGMA user_version = 11");
  wiki.close();

  const next = openWiki(root);
  acceptIntentDoc(next, late.id, NOW);
  assert.ok(Object.values(loadReviews(next.paths.reviews)[late.id]!).every(e => /^[0-9a-f]{40}$/.test(e.hash)), '색인을 갱신하기 전에도 빈 기준점을 적지 않는다');
  assert.equal((await refreshWiki(next, { now: NOW })).intent.stale, 0);
  assert.equal(loadReviews(next.paths.reviews)[kept.id]!['notes.txt']!.hash, sha1(Buffer.from('a\nb\n')), '파싱하지 않는 파일도 옮긴다');
  writeFileSync(file, readFileSync(file, 'utf8').replace('name: string', 'name: number'));
  assert.equal((await refreshWiki(next, { now: NOW })).intent.stale, 4, '진짜 변경은 그대로 잡는다');
  next.close();
});

test('줄 끝을 맞추지 않던 판이 CRLF로 담아 둔 검토 당시 글과 견줘도, 바뀌지 않은 파일과 이름은 바뀐 것으로 나오지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const file = join(root, 'src/util/helpers.ts');
  for (const path of ['src/util/helpers.ts', 'src/util/other.ts']) writeFileSync(join(root, path), crlf('export function one() {\n  return 1;\n}\n\nexport function two() {\n  return 2;\n}\n'));
  await refreshWiki(wiki, { now: NOW });
  const doc = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: '결정', body: '본문', covers: ['src/util/**'] }, NOW).id, NOW);
  writeFileSync(file, readFileSync(file, 'utf8').replace('return 1', 'return 10'));
  assert.equal((await refreshWiki(wiki, { now: NOW })).intent.stale, 1);
  // 옛 판이 담은 꼴로 되돌린다
  for (const { hash, text } of wiki.db.all<{ hash: string; text: string }>('SELECT hash, text FROM snapshot_texts')) {
    wiki.db.run('UPDATE snapshot_texts SET hash = ?, text = ? WHERE hash = ?', sha1(crlf(text)), crlf(text), hash);
    wiki.db.run('UPDATE review_snapshots SET file_hash = ? WHERE file_hash = ?', sha1(crlf(text)), hash);
  }
  wiki.db.run("DELETE FROM meta WHERE key = 'snapshot_eol'");

  await refreshWiki(wiki, { now: NOW });
  const diff = await getReviewDiff(wiki, doc.id, 'src/util/**');
  assert.deepEqual(diff.files.map(f => [f.path, f.before?.includes('\r')]), [['src/util/helpers.ts', false]]);
  writeFileSync(file, readFileSync(file, 'utf8').replace('return 10', 'return 100'));
  assert.match((await pushAfterEdit(wiki, 's1', file, NOW)).text ?? '', /helpers\.ts: one$/m);
});

for (const [name, eol] of [['LF', '\n'], ['CRLF', '\r\n']] as const) {
  test(`C·C++ 함수를 선언자만 해시하던 판의 기준점은 조용히 옮기고, 그 뒤 본문이 바뀌면 stale이 된다 (${name} 파일)`, async () => {
    const { root, wiki } = setupFixtureWiki();
    const put = (text: string) => writeFileSync(join(root, 'src/pool.cpp'), text.replaceAll('\n', eol));
    const source = 'static int add(int a,\n               int b) {\n  return a + b;\n}\ntemplate <typename T>\nclass Pool {\n  int n;\n};\n';
    put(source);
    await refreshWiki(wiki);
    const covers = ['src/pool.cpp#add', 'src/pool.cpp#Pool'];
    const { id } = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: '묶음', body: '본문', covers }).id);
    await refreshWiki(wiki);
    const reviews = loadReviews(wiki.paths.reviews);
    const now = structuredClone(reviews[id]!);
    // 옛 판은 tags.scm이 잡은 노드만, 디스크의 줄 끝 그대로 해시했다
    const old = { [covers[0]!]: 'add(int a,\n               int b)', [covers[1]!]: 'class Pool {\n  int n;\n}' };
    for (const c of covers) reviews[id]![c] = { ...reviews[id]![c]!, hash: sha1(sha1(old[c]!.replaceAll('\n', eol))) };
    saveReviews(wiki.paths.reviews, reviews, '');
    const stale = async () => (await refreshWiki(wiki), getIntentStatus(wiki).stale.filter(s => s.docId === id).map(s => s.target).sort());
    assert.deepEqual(await stale(), []);
    assert.deepEqual(loadReviews(wiki.paths.reviews)[id], now);
    put(source.replace('a + b', 'a - b'));
    assert.deepEqual(await stale(), [covers[0]]);
  });
}
