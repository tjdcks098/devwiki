import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { refreshWiki, searchCodeLines } from '../../../src/core/api.ts';
import { setupFixtureWiki } from '../../helpers.ts';

test('코드 본문 검색: 인덱스 파일에서 대소문자 없이 줄을 찾고, 범위·한도·짧은 낱말을 지킨다', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, 'src/util/needle.ts'), `export const A = 'Hay';\n// find the NEEDLE here\nexport const n = "needle";\n${'x'.repeat(500)}needle${'y'.repeat(500)}\n`);
  await refreshWiki(wiki);

  const r = await searchCodeLines(wiki, 'needle');
  assert.deepEqual(r.hits.map(h => [h.path, h.line]), [['src/util/needle.ts', 2], ['src/util/needle.ts', 3], ['src/util/needle.ts', 4]]);
  assert.equal(r.files, 1);
  assert.equal(r.more, false);
  const long = r.hits[2]!.text;
  assert.ok(long.length < 260 && long.includes('needle') && long.startsWith('…'), '긴 줄은 찾은 곳 둘레만');

  assert.equal((await searchCodeLines(wiki, 'needle', { path: 'src/types.ts' })).hits.length, 0, '범위 밖은 찾지 않는다');
  assert.equal((await searchCodeLines(wiki, 'needle', { path: 'src/util' })).hits.length, 3);
  const at = r.hits[0]!;
  assert.equal(at.text.slice(at.at, at.at + 6), 'NEEDLE', '찾은 곳의 위치 (앞 공백을 뺀 줄 기준)');
  assert.equal(long.slice(r.hits[2]!.at, r.hits[2]!.at + 6), 'needle', '잘린 줄에서도 위치가 맞다');
  assert.deepEqual((await searchCodeLines(wiki, 'NEEDLE', { caseSensitive: true })).hits.map(h => h.line), [2], '대소문자를 가린다');
  writeFileSync(join(root, 'src/util/word.ts'), 'const needles = 1;\nconst my_needle = 2;\nconst a = needle + 1;\n');
  await refreshWiki(wiki);
  assert.deepEqual((await searchCodeLines(wiki, 'needle', { path: 'src/util/word.ts', word: true })).hits.map(h => h.line), [3], '낱말 단위: 앞뒤가 글자·숫자·_면 빼고');
  assert.equal((await searchCodeLines(wiki, 'n')).hits.length, 0, '한 글자는 찾지 않는다');
  writeFileSync(join(root, 'src/util/where.ts'), "import 'qqx';\nexport function outer() {\n  return 'qqx';\n}\n");
  await refreshWiki(wiki);
  assert.deepEqual((await searchCodeLines(wiki, 'qqx')).hits.map(h => [h.line, h.inside]), [[1, null], [3, 'outer']], '그 줄을 품은 함수를 알린다');

  writeFileSync(join(root, 'src/util/many.ts'), 'export const zzq = 1;\n'.repeat(400));
  await refreshWiki(wiki);
  const many = await searchCodeLines(wiki, 'zzq');
  assert.equal(many.hits.length, 300);
  assert.equal(many.more, true);
});
