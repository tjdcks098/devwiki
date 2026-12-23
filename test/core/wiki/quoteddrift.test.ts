// 본문에 숫자까지 적은 상수의 값이 바뀐 것만 현황·검토 탭·세션 시작 요약에 보인다
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getBrief, getIntentStatus, getTodo, refreshWiki, resolveStaleLinks, writeIntentDoc } from '../../../src/core/api.ts';
import { quotesNumber } from '../../../src/core/wiki/refs.ts';
import { runCli, setupFixtureWiki } from '../../helpers.ts';

test('상수 이름 바로 옆에 숫자를 적은 본문만 가린다', () => {
  const yes = ['둘레 40칸(`CAMP_RANGE`)이다', '30 몸 해(`life::CAMP_RANGE`) 동안', '3초 `CAMP_RANGE` 기다린다', '`CAMP_RANGE`(40 m) 안', '`CAMP_RANGE` = 6', '지금 `CAMP_RANGE`는 6판이다', '**1.5배**(`CAMP_RANGE`)', '0.2(`CAMP_RANGE`)를 더한다'];
  const no = ['`CAMP_RANGE`를 올렸다', '규칙(`CAMP_RANGE`, [[DEC-011]])', 'DEC-081(`CAMP_RANGE`)', '2026-12-19 `CAMP_RANGE`', '하루(`CAMP_RANGE`)에 한 번', '10개씩 나누고 `CAMP_RANGE`를 본다', '40칸(`OTHER_RANGE`), 이름은 `CAMP_RANGE`', '```\n40(`CAMP_RANGE`)\n```'];
  assert.deepEqual(yes.filter(b => !quotesNumber(b, 'CAMP_RANGE')), []);
  assert.deepEqual(no.filter(b => quotesNumber(b, 'CAMP_RANGE')), []);
  // 대문자가 아닌 상수(C++의 kMaxFires, C#의 Order.MaxLines)도 값 인용으로 이으므로 여기서도 본다
  assert.equal(quotesNumber('불은 200개(`kMaxFires`)까지다', 'kMaxFires'), true);
  assert.equal(quotesNumber('`Order.MaxLines` = 100', 'MaxLines'), true);
  assert.equal(quotesNumber('`kMaxFires`를 올렸다', 'kMaxFires'), false);
});

test('값 바뀜은 숫자를 적은 문서만 현황·검토 탭·요약에 따로 보이고, stale 수에는 들지 않으며, 검토하면 사라진다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const put = (n: number) => writeFileSync(join(root, 'src/limits.ts'), `export const CAMP_RANGE = ${n};\n`);
  put(40);
  await refreshWiki(wiki);
  const add = (title: string, body: string) => acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title, body, covers: ['src/types.ts'] }).id).id;
  const quoted = add('Camps stay close', 'Camps lie within 40 tiles(`CAMP_RANGE`).');
  add('Range is one constant', 'Only `CAMP_RANGE` holds it.');
  const topic = writeIntentDoc(wiki, { type: 'topic', title: 'Camps', body: 'Camps lie within 40 tiles(`CAMP_RANGE`).', covers: [] }).id;
  await refreshWiki(wiki);
  put(60);
  await refreshWiki(wiki);

  const target = 'src/limits.ts#CAMP_RANGE';
  const status = getIntentStatus(wiki);
  assert.deepEqual(status.drift, [{ docId: quoted, target }, { docId: topic, target }]);
  assert.deepEqual(status.stale, []);
  assert.deepEqual((await getTodo(wiki)).drift, [{ docId: quoted, target, title: 'Camps stay close' }, { docId: topic, target, title: 'Camps' }]);
  const brief = (await getBrief(wiki, { source: 'test' })).text;
  assert.doesNotMatch(brief, new RegExp(`- ${topic} →`), '요약에는 주제의 목차만 싣는다 (DEC-041)');
  assert.match(brief, new RegExp(`\\n- ${quoted} → ${target} \\(a value quoted in the body changed\\)`));
  const cli = runCli(['status', '--root', root]).stdout;
  assert.match(cli, new RegExp(`Values changed .*: ${quoted} → ${target}, ${topic} → ${target}\\n`));
  assert.doesNotMatch(cli, /Stale links/);

  assert.equal(resolveStaleLinks(wiki, quoted, { reviewer: 'human', coverKey: target }), 1);
  assert.deepEqual(getIntentStatus(wiki).drift, [{ docId: topic, target }]);
});
