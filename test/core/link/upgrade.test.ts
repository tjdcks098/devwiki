// 판이 올라 추출 규칙(EXTRACTOR_VERSION)이 바뀐 뒤와, 업데이트 전부터 떠 있던 옛 판이 같은 색인을 쓰는 동안
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import { acceptIntentDoc, getIntentStatus, listUnreviewedExplanations, movedTargets, openWiki, pushAfterEdit, pushAfterShell, pushSessionStart, refreshWiki, syncFallbackFiles, syncIntentDocs, writeIntentDoc, type Wiki } from '../../../src/core/api.ts';
import { sha1 } from '../../../src/core/code/extract.ts';
import { FORMAT } from '../../../src/core/format.ts';
import { saveGlossary } from '../../../src/core/glossary/glossary.ts';
import type { CoverTarget } from '../../../src/core/intent/model.ts';
import { targetHash } from '../../../src/core/link/links.ts';
import { loadReviews, saveReviews } from '../../../src/core/link/reviews.ts';
import { loadExplanations, saveExplanations, staleExplainTargets } from '../../../src/core/tasks/explain.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const NOW = new Date(2026, 11, 23, 10, 0, 0);
const RING = 'const int kMaxFires = 40;\nint ring_push(int v) {\n  return v;\n}\n';

/** C++ 파일과, 줄 끝이 다른 두 파일과, 한 파일에 두 줄 끝이 섞인 파일에 결정을 건다 */
async function seeded() {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, 'src/ring.cpp'), RING);
  writeFileSync(join(root, 'src/crlf.txt'), 'a\r\nb\r\n');
  writeFileSync(join(root, 'src/mixed.txt'), 'a\r\nb\n');
  await refreshWiki(wiki, { now: NOW });
  const input = { type: 'decision' as const, title: '규칙', body: '많아야 40개(`kMaxFires`)', covers: ['src/ring.cpp#ring_push', 'src/ring.cpp', 'src/crlf.txt', 'src/mixed.txt', 'src/**', 'structure:src/**'] };
  const id = acceptIntentDoc(wiki, writeIntentDoc(wiki, input, NOW).id, NOW).id;
  await refreshWiki(wiki, { now: NOW });
  assert.equal(getIntentStatus(wiki).stale.length, 0);
  return { root, wiki, id };
}

/** 옛 판이 파일을 다시 읽어 쓴 것처럼 고친다: 파일은 디스크의 바이트를 그대로, 심볼은 본문을 뺀 선언만 해시하고, 상수는 뽑지 않는다 */
function writeAsOlder({ wiki, root }: { wiki: Wiki; root: string }, only?: string): void {
  for (const { path } of wiki.db.all<{ path: string }>('SELECT path FROM files')) {
    if (only !== undefined && path !== only) continue;
    wiki.db.run('UPDATE files SET hash = ? WHERE path = ?', sha1(readFileSync(join(root, path))), path);
    wiki.db.all<{ id: number; name: string }>('SELECT id, name FROM symbols WHERE file = ?', path).forEach(s => wiki.db.run('UPDATE symbols SET hash = ?, crlf_hash = NULL WHERE id = ?', sha1(`선언 한 줄 ${s.name}`), s.id));
  }
  wiki.db.run("DELETE FROM symbols WHERE name = 'kMaxFires'");
  wiki.db.run("UPDATE meta SET value = '옛 판이 쓴 시각' WHERE key = 'last_update'");
  if (only === undefined) wiki.db.run("UPDATE meta SET value = '5' WHERE key = 'extractor_version'");
}

/** 옛 판이 검토까지 마친 위키: 검토 기록과 연결 표도 옛 색인의 해시다 */
async function reviewedByOlder() {
  const s = await seeded();
  const { wiki, id } = s;
  writeAsOlder(s);
  wiki.db.run('UPDATE files SET crlf_hash = NULL');
  wiki.db.run("DELETE FROM meta WHERE key IN ('rules_stamp', 'same_content')");
  const reviews = loadReviews(wiki.paths.reviews);
  for (const l of wiki.db.all<{ target_kind: CoverTarget['kind']; target: string }>('SELECT target_kind, target FROM links WHERE doc_id = ?', id)) {
    const hash = targetHash(wiki.db, { kind: l.target_kind, key: l.target } as CoverTarget);
    if (hash === null) {
      delete reviews[id]![l.target];
      wiki.db.run('DELETE FROM links WHERE target = ?', l.target);
      continue;
    }
    reviews[id]![l.target]!.hash = hash;
    wiki.db.run('UPDATE links SET reviewed_hash = ? WHERE target = ?', hash, l.target);
  }
  saveReviews(wiki.paths.reviews, reviews, '');
  const stale = async (paths?: string[]) => {
    await refreshWiki(wiki, { now: NOW, ...(paths && { paths }) });
    return getIntentStatus(wiki).stale.map(l => l.target).sort();
  };
  const reviewsText = () => readFileSync(wiki.paths.reviews, 'utf8');
  return { ...s, stale, reviewsText };
}

/** Date.now를 부를 때마다 10초씩 앞서가게 하고 돌린다 */
async function whileSlow<T>(fn: () => Promise<T>): Promise<T> {
  let clock = Date.now();
  const slow = mock.method(Date, 'now', () => (clock += 10_000));
  try {
    return await fn();
  } finally {
    slow.mock.restore();
  }
}

test('추출 규칙만 바뀌고 내용이 그대로면 연결은 stale이 되지 않는다: 심볼 범위, 줄 끝이 섞인 폴더와 파일', async () => {
  const { stale } = await reviewedByOlder();
  assert.deepEqual(await stale(), []);
});

test('세션 도중에 판이 올라 파일 하나씩 먼저 읽혀도 stale이 되지 않고, 규칙이 섞인 동안의 해시를 검토 기록에 적지 않는다', async () => {
  const { wiki, id, stale } = await reviewedByOlder();
  const hashes = () => ['src/**', 'src/crlf.txt', 'src/ring.cpp#ring_push'].map(k => loadReviews(wiki.paths.reviews)[id]![k]!.hash);
  const before = hashes();
  assert.deepEqual(await stale(['src/ring.cpp']), []);
  assert.deepEqual(await stale(['src/crlf.txt']), []);
  assert.deepEqual(hashes(), before);
  assert.deepEqual(await stale(), []);
  assert.ok(hashes().every((h, i) => h !== before[i]), '다 읽으면 기준점을 옮긴다');
});

test('올리기 전에 바뀐 파일과, 올린 뒤 다 읽기 전에 바뀐 파일의 연결은 stale이다', async () => {
  const { root, stale } = await reviewedByOlder();
  writeFileSync(join(root, 'src/ring.cpp'), RING.replace('return v', 'return v + 1'));
  assert.deepEqual(await stale(['src/ring.cpp']), ['src/**', 'src/ring.cpp', 'src/ring.cpp#ring_push']);
  assert.deepEqual(await stale(), ['src/**', 'src/ring.cpp', 'src/ring.cpp#ring_push']);
});

test('색인을 새 규칙으로 쓴 뒤 검토 기록의 병합 충돌로 동기화가 실패해도, 충돌을 풀면 stale이 없다', async () => {
  const { wiki, stale, reviewsText } = await reviewedByOlder();
  const good = reviewsText();
  writeFileSync(wiki.paths.reviews, `<<<<<<< HEAD\n${good}=======\n>>>>>>> x\n`);
  await stale().catch(() => undefined);
  writeFileSync(wiki.paths.reviews, good);
  assert.deepEqual(await stale(), []);
});

test('올린 뒤 옛 판의 검토 기록이 든 브랜치로 옮겨도, 내용이 그대로인 연결은 stale이 아니다', async () => {
  const { root, wiki, stale, reviewsText } = await reviewedByOlder();
  const older = reviewsText();
  await stale();
  assert.notEqual(reviewsText(), older);
  writeFileSync(wiki.paths.reviews, older);
  assert.deepEqual(await stale(), []);
  writeFileSync(wiki.paths.reviews, older);
  writeFileSync(join(root, 'src/ring.cpp'), RING.replace('return v', 'return v + 1'));
  assert.deepEqual(await stale(), ['src/**', 'src/ring.cpp', 'src/ring.cpp#ring_push']);
});

test('떠 있던 옛 판이 색인을 통째로 옛 규칙으로 되돌려도, 새 hook이 거짓 stale을 알리거나 검토 기록을 지우지 않는다', async () => {
  const { stale, reviewsText, ...s } = await reviewedByOlder();
  const { wiki, id } = s;
  await stale();
  const before = reviewsText();
  assert.ok(loadReviews(wiki.paths.reviews)[id]!['src/ring.cpp#kMaxFires'], '숫자 상수가 값 인용으로 이어져 있다');
  writeAsOlder(s);
  syncIntentDocs(wiki, NOW);
  assert.equal(reviewsText(), before, '되돌려진 색인으로 동기화해도 기록을 지우지 않는다');
  assert.equal((await pushAfterEdit(wiki, 's', 'src/ring.cpp', NOW)).kind, 'none');
  assert.deepEqual([getIntentStatus(wiki).stale, getIntentStatus(wiki).broken], [[], []]);
  assert.deepEqual(await stale(), []);
  assert.equal(reviewsText(), before);
});

test('옛 MCP의 wiki_context_for가 파일 하나만 옛 규칙으로 고쳐 써도, 다음 갱신이 그 파일을 다시 읽는다', async () => {
  const { stale, reviewsText, ...s } = await reviewedByOlder();
  const { wiki } = s;
  await stale();
  const before = reviewsText();
  const names = () => wiki.db.all<{ name: string }>("SELECT name FROM symbols WHERE file = 'src/ring.cpp' ORDER BY name").map(r => r.name);
  for (const paths of [undefined, ['src/crlf.txt']]) {
    writeAsOlder(s, 'src/ring.cpp');
    syncIntentDocs(wiki, NOW);
    assert.equal(reviewsText(), before, '사라져 보이는 상수의 기록을 지우지 않는다');
    assert.deepEqual(await stale(paths), []);
    assert.deepEqual(names(), ['kMaxFires', 'ring_push']);
    assert.equal(reviewsText(), before);
  }
});

test('옛 규칙의 해시가 바뀐 곳을 보지 못하는 심볼도, 올린 뒤 고친 본문은 옛 판이 다시 읽은 뒤까지 stale이다', async () => {
  const { stale, ...s } = await reviewedByOlder();
  await stale();
  writeFileSync(join(s.root, 'src/ring.cpp'), RING.replace('return v', 'return v + 1'));
  const changed = ['src/**', 'src/ring.cpp', 'src/ring.cpp#ring_push'];
  assert.deepEqual(await stale(), changed);
  for (const only of ['src/ring.cpp', undefined]) {
    writeAsOlder(s, only);
    assert.deepEqual(await stale(), changed);
  }
});

test('더 새 판이 고친 위키에서는 색인과 AI 지시 파일도 고치지 않고, 일부러 되돌린 위키면 색인을 다시 만들되 새 판의 표시는 남긴다', async () => {
  const { root, wiki } = await seeded();
  const meta = (key: string) => wiki.db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)!.value;
  const newer = String(FORMAT.extractor + 1);
  wiki.db.run("UPDATE meta SET value = ? WHERE key = 'extractor_version'", newer);
  wiki.db.run("UPDATE meta SET value = ? WHERE key = 'rules_stamp'", `${newer} t`);
  const format = join(wiki.paths.dir, 'format.yaml');
  const mine = readFileSync(format, 'utf8');
  writeFileSync(format, `intent_rules: ${FORMAT.intent_rules}\nextractor: ${newer}\nschema: ${FORMAT.schema}\n`);
  const hash = () => wiki.db.get<{ hash: string }>("SELECT hash FROM files WHERE path = 'src/ring.cpp'")!.hash;
  const before = hash();
  writeFileSync(join(root, 'src/ring.cpp'), '// 바뀜\n');
  assert.equal((await refreshWiki(wiki, { now: NOW })).code.changed, 0);
  assert.equal(hash(), before);
  assert.deepEqual(syncFallbackFiles(wiki), []);
  writeFileSync(format, mine);
  await refreshWiki(wiki, { now: NOW });
  assert.notEqual(hash(), before);
  assert.deepEqual([meta('extractor_version'), meta('rules_stamp')], [String(FORMAT.extractor), `${newer} t`]);
});

test('세션 시작에서 코드 확인이 오래 걸리면 색인을 그대로 두고 답하며, 끝까지 읽는 법을 알린다', async () => {
  const { wiki, stale } = await reviewedByOlder();
  const action = await whileSlow(() => pushSessionStart(wiki, 's1', NOW));
  assert.match(action.text ?? '', /^This project has a lot of code[^]*devwiki update[^]*규칙/);
  assert.equal(wiki.db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'extractor_version'")!.value, '5', '반만 읽은 색인을 쓰지 않는다');
  assert.deepEqual(await stale(['src/crlf.txt']), [], '다 읽지 못한 동안에도 거짓 stale이 없다');
  assert.doesNotMatch((await pushSessionStart(wiki, 's2', NOW)).text ?? '', /a lot of code/);
  assert.equal(getIntentStatus(wiki).stale.length, 0);
});

test('git 저장소가 아닌 큰 폴더에서 세션 시작이 다 읽지 못했으면, 셸 명령마다 전체 읽기를 되풀이하지 않는다', async () => {
  const { wiki } = await reviewedByOlder();
  const extractor = () => wiki.db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'extractor_version'")!.value;
  await whileSlow(() => pushSessionStart(wiki, 's1', NOW));
  await new Promise(done => setTimeout(done, 5));
  assert.equal((await pushAfterShell(wiki, 's1', NOW)).kind, 'none');
  assert.equal(extractor(), '5');
  await refreshWiki(wiki, { now: NOW });
  assert.equal(extractor(), String(FORMAT.extractor));
});

test('색인이 없는 큰 저장소의 첫 세션이 다 읽지 못해도, 용어가 코드에 없다거나 결정이 끊겼다고 하지 않는다', async () => {
  const { root, wiki } = await seeded();
  saveGlossary(wiki.paths.glossary, { ring_push: { term: '밀어 넣기', def: '뜻' }, goneFn: { term: '없는 것', def: '뜻' } }, '');
  assert.match((await pushSessionStart(wiki, 's0', NOW)).text ?? '', /`goneFn`/, '다 만든 색인으로는 알린다');
  wiki.close();
  for (const s of ['', '-wal', '-shm']) rmSync(`${wiki.paths.db}${s}`, { force: true });
  const again = openWiki(root);
  try {
    const { text } = await whileSlow(() => pushSessionStart(again, 's1', NOW));
    assert.match(text ?? '', /^This project has a lot of code/);
    assert.doesNotMatch(text ?? '', /goneFn|ring_push|broken/);
  } finally {
    again.close();
  }
});

test('추출 규칙만 바뀌었거나 줄 끝만 다른 쉬운 말 설명은 낡은 것이 아니다', async () => {
  const s = await seeded();
  const { root, wiki } = s;
  const key = 'src/ring.cpp#ring_push';
  writeAsOlder(s);
  const hash = wiki.db.get<{ hash: string }>("SELECT hash FROM symbols WHERE name = 'ring_push'")!.hash;
  const write = (h: string) => saveExplanations(wiki.paths.explanations, { [key]: { text: '설명', hash: h, by: 'runner', reviewed: false } }, '');
  const stale = () => [staleExplainTargets(wiki.db, loadExplanations(wiki.paths.explanations), []).size, listUnreviewedExplanations(wiki)[0]!.stale];
  write(hash);
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(stale(), [0, false]);
  write(wiki.db.get<{ h: string }>("SELECT crlf_hash AS h FROM symbols WHERE name = 'ring_push'")!.h);
  assert.deepEqual(stale(), [0, false], '줄 끝을 맞추지 않던 판이 CRLF 파일에서 적은 것');
  write(hash);
  writeFileSync(join(root, 'src/ring.cpp'), RING.replace('return v', 'return v + 1'));
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(stale(), [1, true]);
});

test('이름에 소속이 붙어 끊긴 연결은 같은 파일의 그 이름을 첫 후보로 댄다', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, 'src/world.cpp'), 'struct Tick {};\nvoid World::tick(float dt) { }\nint ticks() { return 1; }\n');
  await refreshWiki(wiki, { now: NOW });
  assert.equal(movedTargets(wiki, 'src/world.cpp#tick')[0], 'src/world.cpp#World.tick');
});
