import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getCallNeighbors, updateCodeIndex, writeIntentDoc, writeTerm } from '../../../src/core/api.ts';
import { CALL_GRAPH_SIDE_LIMIT } from '../../../src/core/code/callGraph.ts';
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

test('호출 그래프는 시험 코드를 뒤에 둔다: 시험이 한도를 채워도 제품 코드의 부르는 쪽은 남는다', async () => {
  const { root, wiki } = setup();
  const uses = Array.from({ length: CALL_GRAPH_SIDE_LIMIT + 5 }, (_, i) => `export function t${i}() {\n  return hashPassword('x') + hashPassword(\n    hashPassword('y'));\n}\n`).join('');
  writeFileSync(join(root, 'src/helpers.test.ts'), `import { hashPassword } from './util/helpers.ts';\n${uses}`);
  await updateCodeIndex(wiki);
  const r = await getCallNeighbors(wiki, 'src/util/helpers.ts', 'hashPassword');
  assert.equal(r.callers[0]!.node.symbol, 'AuthService.login', '쓰인 줄이 더 많은 시험보다 앞');
  assert.equal(r.callers.length, CALL_GRAPH_SIDE_LIMIT);
  assert.equal(r.callersMore.callable, 6);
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

test('호출 그래프의 실선은 부르는 꼴이 있는 연결만이다: 넘기기만 한 함수와 같은 이름의 필드·변수는 이름만 같음이다 (DEC-188)', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src/util/kit.tsx'), `export function plain() { return 1; }
export function typed<T>(x: T) { return x; }
export function optional() { return 1; }
export function Button() { return null; }
export function mark(c: unknown) { return c; }
export function passed() { return 1; }
export function size() { return 1; }
export class Holder {}
`);
  writeFileSync(join(root, 'src/util/useKit.tsx'), `import { Button, Holder, mark, optional, passed, plain, size, typed } from './kit.tsx';
export function user(box: { size: number }, h: Map<string, Holder>) {
  plain();
  typed<{ a: string; f: () => void }>({ a: '', f: () => undefined });
  optional?.();
  [1].map(passed);
  if (box.size < 3 && box.size > (1)) return h;
  return <Button />;
}
export @mark class Marked {}
`);
  writeFileSync(join(root, 'src/calls.kt'), `package app

fun block(f: () -> Unit) { f() }
class Box
fun start(): Box {
  block { }
  return Box()
}
fun empty(): Box? {
  return null
}
`);
  writeFileSync(join(root, 'src/calls.rs'), `macro_rules! shout { () => {}; }
fn turbo<T>() {}
fn count() {}
struct Bag { count: usize }
fn run(bag: Bag) -> bool {
  shout!();
  turbo::<Vec<u8>>();
  bag.count != 0
}
`);
  await updateCodeIndex(wiki);
  const callees = async (path: string, symbol: string) => Object.fromEntries((await getCallNeighbors(wiki, path, symbol)).callees.map(l => [l.node.symbol, l.confirmed]));
  assert.deepEqual(await callees('src/util/useKit.tsx', 'user'), { plain: true, typed: true, optional: true, Button: true, passed: false, size: false, Holder: false });
  assert.deepEqual(await callees('src/calls.kt', 'start'), { block: true, Box: true });
  assert.deepEqual(await callees('src/calls.kt', 'empty'), { Box: false }, '돌려주는 타입 뒤의 중괄호는 함수 본문이다');
  const run = await callees('src/calls.rs', 'run');
  assert.deepEqual([run['turbo'], run['count']], [true, false]);
  if ('shout' in run) assert.equal(run['shout'], true);

  // 부르는 쪽도 같은 기준이다
  const callers = async (symbol: string) => ids((await getCallNeighbors(wiki, 'src/util/kit.tsx', symbol)).callers).filter(([id]) => id === 'src/util/useKit.tsx#user');
  assert.deepEqual(await callers('plain'), [['src/util/useKit.tsx#user', true]]);
  assert.deepEqual(await callers('passed'), [['src/util/useKit.tsx#user', false]]);
  assert.deepEqual(await callers('size'), [['src/util/useKit.tsx#user', false]]);
});
