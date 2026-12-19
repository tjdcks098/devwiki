import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getCallNeighbors, updateCodeIndex, writeIntentDoc, writeTerm } from '../../../src/core/api.ts';
import { setupFixtureWiki as setup } from '../../helpers.ts';

const ids = (links: { node: { path: string; symbol: string }; confirmed: boolean }[]) => links.map(l => [`${l.node.path}#${l.node.symbol}`, l.confirmed]);

test('호출 그래프 부르는 쪽: 쓰인 줄을 품은 심볼로 묶고, import한 파일만 확인되며, 함수 밖(import 줄)은 세기만 한다', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src/use.js'), "export function go() {\n  return hashPassword('x') + hashPassword('y');\n}\n");
  await updateCodeIndex(wiki);
  const r = await getCallNeighbors(wiki, 'src/util/helpers.ts', 'hashPassword');
  assert.equal(r.supported, true);
  assert.deepEqual(ids(r.callers), [
    ['src/auth/service.ts#AuthService.login', true],
    ['src/use.js#go', false],
  ]);
  assert.deepEqual(r.callers[1]!.lines, [2], '한 줄에 두 번 써도 줄은 하나');
  assert.equal(r.topLevel, 1, 'service.ts의 import 줄');
  assert.deepEqual(r.callersMore, { callable: 0, other: 0 });
  assert.equal(r.truncated, false);
});

test('호출 그래프 불리는 쪽: 후보가 하나면 확인되고 여럿이면 이름만 같음이며, 재귀·자기 멤버는 빼고, 타입 선언은 함수가 아닌 노드로 표시한다', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src/util/rec.ts'), 'export function walk(n: number): number {\n  return n ? walk(n - 1) : 0;\n}\nexport function start() {\n  return walk(3);\n}\n');
  writeFileSync(join(root, 'src/util/shape.ts'), 'export interface Shape {\n  w: number;\n}\nexport function area(s: Shape) {\n  return s.w;\n}\n');
  writeFileSync(join(root, 'src/util/pick.ts'), 'export function pick() {\n  return 1;\n}\nexport class Box {\n  pick() {\n    return 2;\n  }\n}\nexport function use() {\n  return pick();\n}\n');
  await updateCodeIndex(wiki);

  const walk = await getCallNeighbors(wiki, 'src/util/rec.ts', 'walk');
  assert.deepEqual(ids(walk.callers), [['src/util/rec.ts#start', true]], '자기 안의 재귀 호출은 부르는 쪽이 아니다');
  assert.deepEqual(ids(walk.callees), [], '자기 자신은 불리는 쪽이 아니다');

  const create = await getCallNeighbors(wiki, 'src/auth/service.ts', 'createAuth');
  assert.deepEqual(create.callees.map(l => [l.node.symbol, l.node.kind, l.node.callable, l.confirmed]), [['AuthService', 'class', true, true]], '클래스는 생성 호출로 불린다');

  const area = await getCallNeighbors(wiki, 'src/util/shape.ts', 'area');
  assert.deepEqual(area.callees.map(l => [l.node.symbol, l.node.callable]), [['Shape', false]], '타입 선언은 함수가 아닌 노드(스위치로만 보임)');

  const use = await getCallNeighbors(wiki, 'src/util/pick.ts', 'use');
  assert.deepEqual(ids(use.callees).sort(), [['src/util/pick.ts#Box.pick', false], ['src/util/pick.ts#pick', false]], '이름이 맞는 후보가 둘이면 어느 쪽도 확인되지 않는다');
});

test('호출 그래프 노드는 용어집 말과 걸린 결정을 함께 준다', async () => {
  const { wiki } = setup();
  await updateCodeIndex(wiki);
  writeTerm(wiki, { code: 'hashPassword', term: '비밀번호 해시', def: '비밀번호를 저장용 해시로 바꾼다' });
  acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: 'Hash', body: '## 결정\n\n비밀번호는 해시로만 저장한다.', covers: ['src/util/helpers.ts#hashPassword'] }).id);
  const r = await getCallNeighbors(wiki, 'src/auth/service.ts', 'AuthService.login');
  const hash = r.callees.find(l => l.node.symbol === 'hashPassword')!;
  assert.equal(hash.node.term, '비밀번호 해시');
  assert.equal(hash.node.docs.length, 1);
  assert.equal(r.center.term, null);
});
