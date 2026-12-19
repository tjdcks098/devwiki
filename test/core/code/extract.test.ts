import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExtractedSymbol } from '../../../src/core/code/extract.ts';
import { extractSymbols } from '../../../src/core/code/languages/index.ts';
import type { ParseLang } from '../../../src/core/code/lang.ts';
import { loadParsers } from '../../../src/core/code/parser.ts';

async function extract(source: string, lang: ParseLang = 'typescript'): Promise<{ symbols: ExtractedSymbol[]; hasError: boolean }> {
  const parsers = await loadParsers();
  const tree = parsers.parse(lang, source);
  try {
    return { symbols: extractSymbols(tree.rootNode, lang), hasError: tree.rootNode.hasError };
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

test('함수를 담은 변수는 함수로, 다른 변수는 export된 것과 내부 대문자 상수 const만 뽑는다', async () => {
  const { symbols } = await extract(`
export const arrow = (x: number): number => x * 2;
const localFn = function () { return 1; };
const internal = 42;
export const VERSION = '1.0.0';
const MAX_SIZE = 10;
let RETRY_COUNT = 1;
const Mixed_Case = 2;
const { a, b } = obj;
`);
  assert.deepEqual(symbols.map(s => [s.name, s.kind, s.exported]), [
    ['arrow', 'function', true],
    ['localFn', 'function', false],
    ['VERSION', 'variable', true],
    ['MAX_SIZE', 'variable', false],
  ], '내부 변수는 대문자 상수꼴 const만 (let·소문자 섞인 이름은 뺀다)');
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

test('Rust: 최상위 항목과 impl·trait 함수를 Type::fn 이름으로 뽑는다', async () => {
  const { symbols, hasError } = await extract(`
use std::fmt;
pub fn add(a: i32, b: i32) -> i32 { a + b }
fn helper() {}
pub struct Point { pub x: i32 }
pub(crate) union U { a: u32 }
pub enum Kind { A, B(u8) }
pub type Alias = Vec<u8>;
pub const MAX: u32 = 3;
const HIDDEN: u32 = 1;
static NAME: &str = "x";
pub trait Shape { fn area(&self) -> f64; }
impl<T: Clone> Point { pub fn new() -> Self { todo!() } fn hidden(&self) {} }
impl fmt::Display for Point { fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result { Ok(()) } }
impl Shape for Vec<u8> { fn area(&self) -> f64 { 0.0 } }
mod inner { pub fn deep() {} }
mod outside;
macro_rules! sq { ($x:expr) => { $x * $x }; }
`, 'rust');
  assert.equal(hasError, false);
  assert.deepEqual(symbols.map(s => [s.qualifiedName, s.kind, s.exported]), [
    ['add', 'function', true],
    ['helper', 'function', false],
    ['Point', 'struct', true],
    ['U', 'struct', true],
    ['Kind', 'enum', true],
    ['Alias', 'type', true],
    ['MAX', 'variable', true],
    ['HIDDEN', 'variable', false],
    ['NAME', 'variable', false],
    ['Shape', 'trait', true],
    ['Shape::area', 'method', true],
    ['Point::new', 'method', true],
    ['Point::hidden', 'method', false],
    ['Point::fmt', 'method', true],
    ['Vec::area', 'method', true],
    ['inner', 'module', false],
    ['sq', 'macro', false],
  ], '비공개 상수·static은 비공개로 뽑고, mod 선언과 mod 안의 함수는 뽑지 않는다');
  assert.equal(byName(symbols, 'add').signature, 'pub fn add(a: i32, b: i32) -> i32');
  assert.equal(byName(symbols, 'Alias').signature, 'pub type Alias = Vec<u8>');
  assert.equal(byName(symbols, 'MAX').signature, 'pub const MAX: u32 = 3');
  assert.equal(byName(symbols, 'sq').signature, 'macro_rules! sq');
});

test('Rust: 속성을 건너뛰고 바로 위의 /// 줄들과 /** */만 문서로 붙인다', async () => {
  const { symbols } = await extract(`
//! crate doc
/// Adds.
/// Second line.
#[inline]
#[must_use]
pub fn add() {}

/// Too far.

fn far() {}
// plain comment
fn plain() {}
/** Block doc */
struct B;
#[macro_export]
macro_rules! m { () => {} }
`, 'rust');
  assert.equal(byName(symbols, 'add').doc, 'Adds.\nSecond line.');
  assert.equal(byName(symbols, 'far').doc, null);
  assert.equal(byName(symbols, 'plain').doc, null);
  assert.equal(byName(symbols, 'B').doc, 'Block doc');
  assert.equal(byName(symbols, 'm').exported, true, '#[macro_export] 매크로는 공개');
  assert.equal(byName(symbols, 'add').startLine, 7, '위치는 속성이 아니라 항목 기준');
});

test('Python: 최상위 def·class와 메서드, 대문자 상수를 뽑고 __all__·밑줄 이름으로 공개를 가린다', async () => {
  const { symbols } = await extract(`"""모듈"""
__all__ = ['run', 'Service', 'MAX_RETRY']
MAX_RETRY: int = 3
lower = 1

@decorator
def run(a: int) -> bool:  # 주석
    """실행한다.

    둘째 줄.
    """
    def local(): pass
    return True

def helper():
    pass

class Service(Base):
    def __init__(self): pass
    @property
    def name(self) -> str: return ''
    def _internal(self): pass

if __name__ == '__main__':
    def not_top(): pass
`, 'python');
  assert.deepEqual(symbols.map(s => [s.qualifiedName, s.kind, s.exported]), [
    ['MAX_RETRY', 'variable', true],
    ['run', 'function', true],
    ['helper', 'function', false],
    ['Service', 'class', true],
    ['Service.__init__', 'method', true],
    ['Service.name', 'method', true],
    ['Service._internal', 'method', false],
  ]);
  const run = byName(symbols, 'run');
  assert.equal(run.signature, 'def run(a: int) -> bool', '데코레이터와 본문 앞 주석은 시그니처에 넣지 않는다');
  assert.equal(run.startLine, 6, '데코레이터가 선언 범위에 든다');
  assert.equal(run.doc, '실행한다.\n\n둘째 줄.');
  assert.equal(byName(symbols, 'Service').signature, 'class Service(Base)');

  const noAll = (await extract('def pub(): pass\ndef _priv(): pass\nclass _Hidden:\n    def m(self): pass\n', 'python')).symbols;
  assert.deepEqual(noAll.map(s => [s.qualifiedName, s.exported]), [['pub', true], ['_priv', false], ['_Hidden', false], ['_Hidden.m', false]]);
});

test('기본 지원 언어(Java·C#·C++)는 패키지 tags로 이름과 종류만, 모두 비공개로 뽑는다', async () => {
  const java = (await extract(`/** doc */
public class A {
  public void f() { class Local { void g() {} } }
  interface Inner { void i(); }
}
`, 'java')).symbols;
  assert.deepEqual(java.map(s => [s.qualifiedName, s.kind]), [['A', 'class'], ['A.f', 'method'], ['A.Inner', 'interface'], ['Inner.i', 'method']], '함수 안의 지역 클래스 멤버는 버린다');
  assert.ok(java.every(s => !s.exported && s.doc === null));
  assert.equal(byName(java, 'A.f').signature, 'public void f()');

  const cs = (await extract('namespace N { public class A { public void F() {} } }', 'csharp')).symbols;
  assert.deepEqual(cs.map(s => s.qualifiedName), ['N', 'A', 'A.F'], 'namespace는 소속 이름에 넣지 않는다');

  const cpp = (await extract('class A { public: int g() { return 1; } };\nint top() { return 0; }\n', 'cpp')).symbols;
  assert.deepEqual(cpp.map(s => [s.qualifiedName, s.kind]), [['A', 'class'], ['A.g', 'function'], ['top', 'function']]);
});
