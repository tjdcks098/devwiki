// 원격 프로젝트 피드백 (REQ-115·116·117·118): 출처로 적은 비코드 파일, 생성물 사본의 용어 자리, describe.exclude 권유, 잠금 실패 뒤 중복 기록,
// 추적 해제로 색인에서만 빠진 파일
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, indexedDescribeExcludes, pushAfterShell, pushStop, refreshWiki, syncIntentDocs, UNTRACK_HINT_FILES, writeIntentDoc, writeTerm } from '../../../src/core/api.ts';
import { isNonCodeFile } from '../../../src/core/code/languages/index.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const NOW = new Date(2026, 11, 20, 10, 0, 0);
const linkStates = (wiki: ReturnType<typeof setupFixtureWiki>['wiki'], id: string) =>
  wiki.db.all<{ target: string; state: string }>('SELECT target, state FROM links WHERE doc_id = ? ORDER BY target', id).map(r => ({ ...r }));

test('isNonCodeFile: 심볼 추출기 없는 언어와 흔한 비코드 확장자만 비코드이고, 모르는 확장자는 코드로 본다', () => {
  assert.equal(isNonCodeFile('CLAUDE.md', 'markdown'), true);
  assert.equal(isNonCodeFile('package.json', 'json'), true);
  assert.equal(isNonCodeFile('src/a.ts', 'typescript'), false);
  assert.equal(isNonCodeFile('data/rows.csv', null), true);
  assert.equal(isNonCodeFile('lib/main.dart', null), false, '지원하지 않는 언어의 코드일 수 있다');
  assert.equal(isNonCodeFile('Makefile', null), false);
});

test('주제 본문이 적은 비코드 파일은 내용이 바뀌어도 stale이 되지 않고, 지우면 끊김이다. 코드 파일은 그대로 stale이다 (REQ-116)', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki, { now: NOW });
  const topic = writeIntentDoc(wiki, { type: 'topic', title: '출처', body: '규칙은 `README.md`에서 왔다. 구현은 `src/util/helpers.ts`.' }, NOW).id;
  assert.deepEqual(linkStates(wiki, topic), [
    { target: 'README.md', state: 'ok' },
    { target: 'src/util/helpers.ts', state: 'ok' },
  ]);
  appendFileSync(join(root, 'README.md'), '\n더한 줄\n');
  appendFileSync(join(root, 'src', 'util', 'helpers.ts'), '\nexport const added = 1;\n');
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(linkStates(wiki, topic), [
    { target: 'README.md', state: 'ok' },
    { target: 'src/util/helpers.ts', state: 'stale' },
  ]);
  rmSync(join(root, 'README.md'));
  await refreshWiki(wiki, { now: NOW });
  assert.equal(linkStates(wiki, topic).find(l => l.target === 'README.md')?.state, 'broken', '지워지면 끊김으로 드러난다');
});

test('용어의 자리는 describe.exclude(생성된 사본)를 빼고 세어 "여러 곳에 맞음"이 나지 않는다. 사본에만 있으면 그대로 둔다 (REQ-116)', async () => {
  const { root, wiki } = setupFixtureWiki();
  mkdirSync(join(root, 'releases', 'rc1'), { recursive: true });
  writeFileSync(join(root, 'releases', 'rc1', 'copy.ts'), 'export function hashPassword(p: string) { return p; }\nexport function onlyCopied() {}\n');
  await refreshWiki(wiki, { now: NOW });
  assert.equal(writeTerm(wiki, { code: 'hashPassword', term: '비밀번호 해시', def: '정의' }).locations.length, 2);
  wiki.config.describe.exclude = ['releases/*/**'];
  assert.deepEqual(writeTerm(wiki, { code: 'hashPassword', term: '비밀번호 해시', def: '정의' }).locations.map(l => l.path), ['src/util/helpers.ts']);
  assert.deepEqual(writeTerm(wiki, { code: 'onlyCopied', term: '사본만', def: '정의' }).locations.map(l => l.path), ['releases/rc1/copy.ts']);
});

test('describe.exclude에 색인된 파일이 많이 걸리면 brief·status에서 추적 해제를 권한다 (REQ-115)', async () => {
  const { root, wiki } = setupFixtureWiki();
  mkdirSync(join(root, 'share'), { recursive: true });
  for (let i = 0; i < UNTRACK_HINT_FILES; i++) writeFileSync(join(root, 'share', `row${i}.txt`), `${i}\n`);
  await refreshWiki(wiki, { now: NOW });
  wiki.config.describe.exclude = ['share/**', 'src/legacy.js'];
  assert.deepEqual(indexedDescribeExcludes(wiki), [{ pattern: 'share/**', n: UNTRACK_HINT_FILES }], '파일이 적은 규칙은 그대로 둔다');
});

test('추적 해제로 색인에서만 빠진 파일은 지운 파일로 세지 않아, 회고가 "바꾼 파일"로 올리지 않는다 (REQ-118)', async () => {
  const { root, wiki } = setupFixtureWiki();
  mkdirSync(join(root, 'share'), { recursive: true });
  for (let i = 0; i < 5; i++) writeFileSync(join(root, 'share', `row${i}.txt`), `${i}\n`);
  await refreshWiki(wiki, { now: NOW });
  pushStop(wiki, 's1', false, NOW);
  wiki.config.exclude.push('share/**');
  rmSync(join(root, 'README.md'));
  const after = await pushAfterShell(wiki, 's1', NOW);
  assert.equal(wiki.db.get<{ n: number }>("SELECT count(*) AS n FROM files WHERE path LIKE 'share/%'")?.n, 0, '색인에서는 빠진다');
  const stop = pushStop(wiki, 's1', false, NOW);
  assert.equal(stop.kind, 'block');
  const text = JSON.stringify(stop) + JSON.stringify(after);
  assert.match(text, /README\.md/, '디스크에서 지운 파일은 그대로 센다');
  assert.doesNotMatch(text, /share\/row/, '추적 해제한 파일은 바뀐 파일이 아니다');
});

test('AI 지시 파일을 못 써도 이미 쓴 문서를 실패로 답하지 않고, 다음 동기화가 지시 파일을 맞춘다', async () => {
  const { wiki } = setupFixtureWiki();
  await refreshWiki(wiki, { now: NOW });
  const agents = join(wiki.paths.root, 'AGENTS.md');
  rmSync(agents, { force: true });
  mkdirSync(join(agents, 'taken'), { recursive: true });
  const { id } = writeIntentDoc(wiki, { type: 'decision', title: 'Keep it small', body: '## Decision\n\nSmall.', covers: ['src/types.ts'], strength: 'must' }, NOW);
  assert.equal(acceptIntentDoc(wiki, id, NOW).id, id);
  assert.equal(wiki.db.get<{ status: string }>('SELECT status FROM intent_docs WHERE id = ?', id)?.status, 'accepted');
  assert.throws(() => syncIntentDocs(wiki, NOW), 'update처럼 직접 맞추는 자리는 오류를 보인다');
  rmSync(agents, { recursive: true });
  syncIntentDocs(wiki, NOW);
  assert.match(readFileSync(agents, 'utf8'), /Keep it small/);
});

test('문서를 쓴 뒤 검토 기록 잠금을 못 얻어도 기록은 성공으로 돌려주고, 다음 동기화가 반영한다 (REQ-117)', async () => {
  const { wiki } = setupFixtureWiki();
  await refreshWiki(wiki, { now: NOW });
  const lock = `${wiki.paths.reviews}.lock`;
  writeFileSync(lock, '');
  const now = new Date();
  utimesSync(lock, now, now);
  try {
    const written = writeIntentDoc(wiki, { type: 'topic', title: '잠금 중에 쓴 주제', body: '내용.' }, NOW);
    assert.equal(written.syncDeferred, true);
    assert.ok(existsSync(join(wiki.paths.root, written.path)), '기록은 됐다');
  } finally {
    rmSync(lock, { force: true });
  }
  syncIntentDocs(wiki, NOW);
  assert.equal(wiki.db.all<{ id: string }>("SELECT id FROM intent_docs WHERE title = '잠금 중에 쓴 주제'").length, 1, '다음 동기화가 색인에 넣는다');
});
