import assert from 'node:assert/strict';
import test from 'node:test';
import { extractSymbols, type ExtractedSymbol } from '../../../src/core/code/extract.ts';
import type { ParseLang } from '../../../src/core/code/lang.ts';
import { loadParsers } from '../../../src/core/code/parser.ts';

async function extract(source: string, lang: ParseLang = 'typescript'): Promise<{ symbols: ExtractedSymbol[]; hasError: boolean }> {
  const parsers = await loadParsers();
  const tree = parsers.parse(lang, source);
  try {
    return { symbols: extractSymbols(tree.rootNode), hasError: tree.rootNode.hasError };
  } finally {
    tree.delete();
  }
}

const byName = (symbols: ExtractedSymbol[], qualifiedName: string) => {
  const s = symbols.find(x => x.qualifiedName === qualifiedName);
  assert.ok(s, `${qualifiedName} not found in ${symbols.map(x => x.qualifiedName).join(', ')}`);
  return s;
};

test('함수·클래스·메서드를 이름과 종류로 뽑는다', async () => {
  const { symbols } = await extract(`
export function top(a: number): number { return a; }
class Service {
  run(x: string): void {}
}
`);
  assert.deepEqual(symbols.map(s => [s.qualifiedName, s.kind, s.exported]), [
    ['top', 'function', true],
    ['Service', 'class', false],
    ['Service.run', 'method', false],
  ]);
  assert.equal(byName(symbols, 'top').signature, 'function top(a: number): number');
  assert.equal(byName(symbols, 'Service.run').signature, 'run(x: string): void');
});

test('바로 위의 /** */ 주석만 문서로 붙인다', async () => {
  const { symbols } = await extract(`
/** 위에 붙은 설명 */
export function documented() {}

/** 떨어진 주석 */

function detached() {}

// 한 줄 주석
function lineComment() {}
`);
  assert.equal(byName(symbols, 'documented').doc, '위에 붙은 설명');
  assert.equal(byName(symbols, 'detached').doc, null);
  assert.equal(byName(symbols, 'lineComment').doc, null);
});

test('함수를 담은 변수는 함수로, 다른 변수는 export된 것만 뽑는다', async () => {
  const { symbols } = await extract(`
export const arrow = (x: number): number => x * 2;
const localFn = function () { return 1; };
const internal = 42;
export const VERSION = '1.0.0';
const { a, b } = obj;
`);
  assert.deepEqual(symbols.map(s => [s.name, s.kind]), [
    ['arrow', 'function'],
    ['localFn', 'function'],
    ['VERSION', 'variable'],
  ]);
  assert.equal(byName(symbols, 'arrow').signature, 'arrow = (x: number): number');
});

test('인터페이스·타입·enum·ambient 선언을 뽑는다', async () => {
  const { symbols } = await extract(`
export interface User { id: string }
export type Id = User['id'];
export enum Role { A, B }
declare function globalHelper(x: number): string;
`);
  assert.deepEqual(symbols.map(s => [s.name, s.kind]), [
    ['User', 'interface'],
    ['Id', 'type'],
    ['Role', 'enum'],
    ['globalHelper', 'function'],
  ]);
  assert.equal(byName(symbols, 'Id').signature, "type Id = User['id'];");
  assert.equal(byName(symbols, 'globalHelper').signature, 'function globalHelper(x: number): string');
});

test('private·protected·# 멤버는 export된 클래스 안에서도 export로 보지 않는다', async () => {
  const { symbols } = await extract(`
export class C {
  pub(): void {}
  private priv(): void {}
  protected prot(): void {}
  #hidden(): void {}
}
`);
  assert.deepEqual(symbols.filter(s => s.kind === 'method').map(s => [s.name, s.exported]), [
    ['pub', true],
    ['priv', false],
    ['prot', false],
    ['#hidden', false],
  ]);
});

test('위치는 export 문 기준이고, 해시는 내용이 바뀔 때만 바뀐다', async () => {
  const a = (await extract('\n\nexport function f() { return 1; }\n')).symbols[0]!;
  const b = (await extract('export function f() { return 1; }')).symbols[0]!;
  const c = (await extract('export function f() { return 2; }')).symbols[0]!;
  assert.equal(a.startLine, 3);
  assert.equal(a.hash, b.hash, '위치만 다르면 해시가 같다');
  assert.notEqual(b.hash, c.hash);
});

test('지원하지 않는 구문이 있어도 나머지 선언은 뽑는다', async () => {
  const { symbols, hasError } = await extract(`
export type * from './types';
export function stillFound(): number { return 1; }
`);
  assert.equal(hasError, true);
  assert.ok(symbols.some(s => s.name === 'stillFound'));
});

test('JavaScript와 TSX도 처리한다', async () => {
  const js = await extract('function legacy(a, b) { return a + b; }\nmodule.exports = { legacy };', 'javascript');
  assert.deepEqual(js.symbols.map(s => s.name), ['legacy']);
  const tsx = await extract('export const Greeting = ({ name }: { name: string }) => <p>Hello {name}</p>;', 'tsx');
  assert.equal(tsx.hasError, false);
  assert.deepEqual(tsx.symbols.map(s => [s.name, s.kind]), [['Greeting', 'function']]);
});
