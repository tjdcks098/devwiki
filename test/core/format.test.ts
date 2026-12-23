import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getBrief, olderVersionNotice, refreshWiki, writeIntentDoc } from '../../src/core/api.ts';
import { DevWikiError } from '../../src/core/errors.ts';
import { FORMAT, readFormat } from '../../src/core/format.ts';
import { writeFileAtomic } from '../../src/core/fsx.ts';
import { setupFixtureWiki } from '../helpers.ts';

const NOW = new Date(2026, 11, 20, 10, 0, 0);

async function seeded() {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki, { now: NOW });
  const doc = writeIntentDoc(wiki, { type: 'decision', title: '규칙', body: '본문', covers: ['src/util/helpers.ts'] }, NOW);
  acceptIntentDoc(wiki, doc.id, NOW);
  await refreshWiki(wiki, { now: NOW });
  return { root, wiki, id: doc.id };
}

/** 이 프로세스보다 새 판이 위키를 고친 것처럼 만든다 */
const makeNewer = (dir: string) => writeFileSync(join(dir, 'format.yaml'), `intent_rules: ${FORMAT.intent_rules + 1}\nextractor: ${FORMAT.extractor}\nschema: ${FORMAT.schema}\n`);

/** 새 판만 아는 연결 종류의 기준점을 흉내 낸다 */
function addFutureBaseline(file: string, id: string): void {
  writeFileSync(file, readFileSync(file, 'utf8').replace(`${id}:\n`, `${id}:\n  future:src/**:\n    hash: abc\n    reviewed_at: 2026-12-20\n`));
}

const errKey = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof DevWikiError ? e.key : String(e);
  }
  return 'no error';
};

test('위키를 고치면 이 판을 format.yaml에 적는다', async () => {
  const { wiki } = await seeded();
  assert.deepEqual(readFormat(wiki.paths.dir), { ...FORMAT });
  assert.equal(olderVersionNotice(wiki), null);
});

test('같은 판이면 모르는 기준점은 지금처럼 정리한다', async () => {
  const { wiki, id } = await seeded();
  addFutureBaseline(wiki.paths.reviews, id);
  await refreshWiki(wiki, { now: NOW });
  assert.ok(!readFileSync(wiki.paths.reviews, 'utf8').includes('future:src/**'));
});

test('더 새 판이 고친 위키에서는 쓰지 않고, 읽기는 하되 알림을 붙이며, 새 판의 기록을 지우지 않는다', async () => {
  const { wiki, id } = await seeded();
  addFutureBaseline(wiki.paths.reviews, id);
  makeNewer(wiki.paths.dir);
  const reviewsBefore = readFileSync(wiki.paths.reviews, 'utf8');
  const approvalsBefore = readFileSync(wiki.paths.approvals, 'utf8');

  await refreshWiki(wiki, { now: NOW });
  assert.equal(readFileSync(wiki.paths.reviews, 'utf8'), reviewsBefore, '모르는 기준점을 정리하지 않는다');
  assert.equal(readFileSync(wiki.paths.approvals, 'utf8'), approvalsBefore);
  assert.ok((await getBrief(wiki, { source: 'mcp' })).text.length > 0, '읽기는 된다');
  assert.match(olderVersionNotice(wiki) ?? '', new RegExp(`intent_rules ${FORMAT.intent_rules + 1}`));
  // hook은 부를 때마다 새로 뜬다. 다시 시작하라고만 하면 이 PC의 판이 옛것인 사람은 풀 길이 없다
  assert.match(olderVersionNotice(wiki) ?? '', /devwiki upgrade --latest/);

  assert.equal(errKey(() => writeIntentDoc(wiki, { type: 'note', title: '메모', body: 'x' }, NOW)), 'wiki.olderVersion');
  assert.equal(readFormat(wiki.paths.dir).intent_rules, FORMAT.intent_rules + 1, '옛 판은 판 기록을 내리지 않는다');
});

test('커밋하지 않는 그 PC의 상태 파일은 판과 상관없이 쓴다', async () => {
  const { wiki } = await seeded();
  makeNewer(wiki.paths.dir);
  const sessions = join(wiki.paths.dir, 'sessions');
  mkdirSync(sessions, { recursive: true });
  writeFileAtomic(join(sessions, 's.json'), '{}');
  assert.ok(existsSync(join(sessions, 's.json')));
  assert.equal(errKey(() => writeFileAtomic(join(wiki.paths.dir, 'glossary.yaml'), '')), 'wiki.olderVersion');
});

test('format.yaml을 읽지 못하면 지금 판으로 다시 적는다', async () => {
  const { wiki } = await seeded();
  writeFileSync(join(wiki.paths.dir, 'format.yaml'), '<<<<<<< HEAD\n: :\n');
  writeFileAtomic(join(wiki.paths.dir, 'glossary.yaml'), '');
  assert.deepEqual(readFormat(wiki.paths.dir), { ...FORMAT });
});

test('format.yaml에 병합 충돌 표시가 있으면 적힌 판 가운데 가장 큰 것을 따라 옛 판의 쓰기를 막는다', async () => {
  const { wiki, id } = await seeded();
  addFutureBaseline(wiki.paths.reviews, id);
  const file = join(wiki.paths.dir, 'format.yaml');
  const [a, b] = [FORMAT.intent_rules + 1, FORMAT.intent_rules + 2];
  const conflicted = `<<<<<<< HEAD\nintent_rules: ${a}\n=======\nintent_rules: ${b}\n>>>>>>> bob\nextractor: ${FORMAT.extractor}\nschema: ${FORMAT.schema}\n`;
  writeFileSync(file, conflicted);
  await refreshWiki(wiki, { now: NOW });
  assert.match(readFileSync(wiki.paths.reviews, 'utf8'), /future:src/, '새 판의 기록을 지우지 않는다');
  assert.equal(errKey(() => writeFileAtomic(join(wiki.paths.dir, 'glossary.yaml'), '')), 'wiki.olderVersion');
  assert.match(olderVersionNotice(wiki) ?? '', new RegExp(`intent_rules ${b}`));
  assert.equal(readFileSync(file, 'utf8'), conflicted, '판 기록을 낮춰 적지 않는다');
});

test('format.yaml이 충돌해도 이 프로세스가 가장 새 판이면 깨끗하게 다시 적고, 값 뒤에 주석이 있어도 읽는다', async () => {
  const { wiki } = await seeded();
  const file = join(wiki.paths.dir, 'format.yaml');
  writeFileSync(file, `<<<<<<< HEAD\nintent_rules: ${FORMAT.intent_rules - 1}\n=======\nintent_rules: ${FORMAT.intent_rules}\n>>>>>>> bob\nextractor: ${FORMAT.extractor}\nschema: ${FORMAT.schema}\n`);
  writeFileAtomic(join(wiki.paths.dir, 'glossary.yaml'), '');
  assert.doesNotMatch(readFileSync(file, 'utf8'), /<<<<<<<|>>>>>>>/);
  assert.deepEqual(readFormat(wiki.paths.dir), { ...FORMAT });

  writeFileSync(file, `<<<<<<< HEAD\nintent_rules: ${FORMAT.intent_rules + 1} # 메모\n=======\nintent_rules: 1\n>>>>>>> bob\n`);
  assert.equal(readFormat(wiki.paths.dir).intent_rules, FORMAT.intent_rules + 1);
});

test('쓰기를 미루면(outdated) 옛 판 기록도 새 판으로 고치지 않는다: 그 파일만 바뀌면 사용자의 git stash pop이 거절된다', () => {
  const { wiki } = setupFixtureWiki();
  const format = join(wiki.paths.dir, 'format.yaml');
  const old = 'intent_rules: 1\nextractor: 1\nschema: 1\n';
  writeFileSync(format, old);
  assert.equal(writeFileAtomic(wiki.paths.reviews, 'x: {}\n', { outdated: () => true }), false);
  assert.equal(readFileSync(format, 'utf8'), old);
  assert.equal(writeFileAtomic(wiki.paths.reviews, 'x: {}\n', { outdated: () => false }), true);
  assert.notEqual(readFileSync(format, 'utf8'), old);
});
