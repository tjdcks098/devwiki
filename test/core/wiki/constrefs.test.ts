import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getIntentDoc, getIntentStatus, pushAfterEdit, refreshWiki, resolveStaleLinks, writeIntentDoc } from '../../../src/core/api.ts';
import { extractConstMentions } from '../../../src/core/wiki/refs.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const S = 'session-const';

function put(root: string, rel: string, text: string) {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), text);
}

const LIMITS = 'src/sim/limits.ts';
const limits = (range: number) => `export const CAMP_RANGE = ${range};\nconst TIGHT_GAP = 2;\nexport const COOKED_BITE_RESTORE = 0.4;\n`;

async function withLimits() {
  const { root, wiki } = setupFixtureWiki();
  put(root, LIMITS, limits(40));
  await refreshWiki(wiki);
  return { root, wiki };
}

const valueLinks = async (wiki: Parameters<typeof getIntentDoc>[0], id: string) =>
  (await getIntentDoc(wiki, id)).links.filter(l => l.source === 'value').map(l => [l.target, l.state]);

test('본문의 상수 이름: 밑줄 있는 대문자 이름과 mod:: 단서만 읽고, 펜스 안과 약어는 뺀다', () => {
  const body = 'Range `CAMP_RANGE`, gap `life::TIGHT_GAP`, acronym `API`, call `run()`.\n\n```\nconst X = `FENCED_NAME`;\n```\n';
  assert.deepEqual(extractConstMentions(body), [
    { name: 'CAMP_RANGE', scope: null },
    { name: 'TIGHT_GAP', scope: 'life' },
  ]);
});

test('값 인용: 색인 상수로 연결하고(비공개 포함), 없는 이름은 비슷한 이름과 함께 경고한다. 코드가 쓰는 이름(환경 변수)은 경고하지 않는다', async () => {
  const { root, wiki } = await withLimits();
  put(root, 'src/sim/env.ts', 'export const fast = process.env.SIM_FAST_MODE;\n');
  await refreshWiki(wiki);
  const w = writeIntentDoc(wiki, {
    type: 'topic',
    title: 'Camp',
    body: 'Reach is 40 tiles (`CAMP_RANGE`), gap 2 (`limits::TIGHT_GAP`), bite 0.4 days (`COOK_BITE_RESTORE`), unrelated `ZZQ_NOTHING_LIKE`, env `SIM_FAST_MODE`.',
  });
  assert.deepEqual(await valueLinks(wiki, w.id), [[`${LIMITS}#CAMP_RANGE`, 'ok'], [`${LIMITS}#TIGHT_GAP`, 'ok']]);
  assert.deepEqual(w.warnings.map(x => [x.key, x.params['name'], x.params['similar']]), [
    ['intent.warn.unknownConstSimilar', 'COOK_BITE_RESTORE', 'COOKED_BITE_RESTORE'],
    ['intent.warn.unknownConst', 'ZZQ_NOTHING_LIKE', ''],
  ]);
  assert.equal(getIntentStatus(wiki).warnings.filter(x => x.path === w.path).length, 2, '현황 경고에도 남는다');
});

test('값이 바뀌면 stale이 아니라 값 바뀜으로 알리고(막지 않음), AI가 해소하면 사람 확인 목록에 남는다', async () => {
  const { root, wiki } = await withLimits();
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Camp reach', body: '## Decision\n\nCamps reach 40 tiles (`CAMP_RANGE`).', covers: ['src/auth/**'] }).id;
  acceptIntentDoc(wiki, dec);
  await refreshWiki(wiki);
  put(root, LIMITS, limits(45));
  const notice = await pushAfterEdit(wiki, S, join(root, LIMITS));
  assert.equal(notice.kind, 'notice');
  assert.match(notice.text!, new RegExp(`${dec} \\(Camp reach\\) → ${LIMITS}#CAMP_RANGE`));
  assert.deepEqual(await valueLinks(wiki, dec), [[`${LIMITS}#CAMP_RANGE`, 'drift']]);
  assert.equal(getIntentStatus(wiki).stale.length, 0, 'stale로 세지 않는다');
  assert.equal(resolveStaleLinks(wiki, dec, { reviewer: 'ai', note: '본문의 40을 45로 고침' }), 1);
  assert.deepEqual(await valueLinks(wiki, dec), [[`${LIMITS}#CAMP_RANGE`, 'ok']]);
});

test('같은 이름이 여럿이면 전에 연결한 것을 지키고, 새 문서는 경고한다. 이름이 사라지면 전에 연결한 것은 끊김이 된다', async () => {
  const { root, wiki } = await withLimits();
  const first = writeIntentDoc(wiki, { type: 'topic', title: 'Camp', body: 'Reach (`CAMP_RANGE`).' }).id;
  put(root, 'src/other/limits.ts', 'export const CAMP_RANGE = 10;\n');
  await refreshWiki(wiki);
  assert.deepEqual(await valueLinks(wiki, first), [[`${LIMITS}#CAMP_RANGE`, 'ok']], '전에 연결한 쪽');
  const second = writeIntentDoc(wiki, { type: 'topic', title: 'Other', body: 'Reach (`CAMP_RANGE`).' });
  assert.deepEqual(second.warnings.map(x => x.key), ['intent.warn.ambiguousConst']);
  const scoped = writeIntentDoc(wiki, { type: 'topic', title: 'Scoped', body: 'Reach (`other::CAMP_RANGE`).' });
  assert.deepEqual(scoped.warnings, []);
  assert.deepEqual(await valueLinks(wiki, scoped.id), [['src/other/limits.ts#CAMP_RANGE', 'ok']], 'mod:: 단서로 고른다');

  put(root, LIMITS, 'export const CAMP_REACH = 40;\n');
  put(root, 'src/other/limits.ts', 'export const OTHER = 1;\n');
  await refreshWiki(wiki);
  assert.deepEqual(await valueLinks(wiki, first), [[`${LIMITS}#CAMP_RANGE`, 'broken']]);
});

test('문서를 직접 고치면 그 문서의 경고를 바로 알린다', async () => {
  const { root, wiki } = await withLimits();
  const w = writeIntentDoc(wiki, { type: 'topic', title: 'Camp', body: 'Reach (`CAMP_RANGE`).' });
  writeFileSync(join(root, w.path), readText(root, w.path).replace('CAMP_RANGE', 'CAMP_RANGES'));
  const notice = await pushAfterEdit(wiki, S, join(root, w.path));
  assert.equal(notice.kind, 'notice');
  assert.match(notice.text!, /CAMP_RANGES/);
  assert.match(notice.text!, /CAMP_RANGE\b/);
});

function readText(root: string, rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}
