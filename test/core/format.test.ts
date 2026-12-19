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
