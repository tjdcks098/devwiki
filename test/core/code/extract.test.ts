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

test('Java: 타입(enum·record·애너테이션·중첩)·메서드·생성자·상수를 뽑고, public과 interface 안으로 공개를 가리며 Javadoc을 붙인다', async () => {
  const { symbols, hasError } = await extract(`package com.ex;

/** Order states. */
public enum Status {
  NEW { @Override boolean open() { return true; } }, PAID;
  /** May cancel. */
  boolean open() { return false; }
}

public record Line(int n) {
  public static final int MAX_LINE = 9;
  public Line { if (n > MAX_LINE) throw new IllegalArgumentException(); }
}

@interface Mark { String value() default ""; }

public class A {
  private static final Logger log = null;
  private int field;
  private final Runnable r = new Runnable() { public void run() {} };
  public A() {}
  public void f() { class Local { void g() {} } }
  public interface Inner { int LIMIT = 3; void i(); }
}
`, 'java');
  assert.equal(hasError, false);
  assert.deepEqual(
    symbols.map(s => [s.qualifiedName, s.kind, s.exported]),
    [
      ['com.ex', 'module', false],
      ['Status', 'enum', true],
      ['Status.open', 'method', false],
      ['Line', 'class', true],
      ['Line.MAX_LINE', 'variable', true],
      ['Line.constructor', 'method', true],
      ['Mark', 'interface', false],
      ['A', 'class', true],
      ['A.constructor', 'method', true],
      ['A.f', 'method', true],
      ['A.Inner', 'interface', true],
      ['Inner.LIMIT', 'variable', true],
      ['Inner.i', 'method', true],
    ],
    '필드·enum 값·지역 클래스·익명 클래스의 멤버는 뽑지 않는다',
  );
  assert.equal(byName(symbols, 'Status').doc, 'Order states.');
  assert.equal(byName(symbols, 'Status.open').doc, 'May cancel.');
  assert.equal(byName(symbols, 'Line.MAX_LINE').signature, 'public static final int MAX_LINE = 9');
  assert.equal(byName(symbols, 'A.f').signature, 'public void f()');
});

test('기본 지원 언어(C#·C++)는 패키지 tags로 이름과 종류를 뽑고, 공개 여부를 모르는 언어는 모두 비공개로 둔다', async () => {
  const cs = (await extract('/** doc */\nnamespace N { public class A { public void F() {} } }', 'csharp')).symbols;
  assert.deepEqual(cs.map(s => s.qualifiedName), ['N', 'A', 'A.F'], 'namespace는 소속 이름에 넣지 않는다');
  assert.deepEqual(cs.map(s => [s.exported, s.doc]), [[false, 'doc'], [true, null], [true, null]]);
  assert.equal(byName(cs, 'A.F').signature, 'public void F()');

  const cpp = (await extract('class A { public: int g() { return 1; } };\nint top() { return 0; }\n', 'cpp')).symbols;
  assert.deepEqual(cpp.map(s => [s.qualifiedName, s.kind]), [['A', 'class'], ['A.g', 'function'], ['top', 'function']]);
  assert.ok(cpp.every(s => !s.exported && s.doc === null));
});

test('Go: 최상위 선언과 리시버 메서드를 Type.Method로 뽑고, 첫 글자 대문자로 공개를 가리며 // 주석을 문서로 붙인다', async () => {
  const { symbols, hasError } = await extract(`// Package demo does things.
package demo

import "fmt"

// Max is the limit.
const Max = 3

var count, other int

// Store keeps items.
type Store struct{ items []int }

type (
	// Reader reads.
	Reader interface{ Read() int }
	id = string
)

// Add puts one.
func (s *Store) Add(x int) error { return nil }

func (s store[T]) Len() int { return 0 }

func helper[T any](v T) string {
	type local struct{}
	return fmt.Sprint(v)
}
`, 'go');
  assert.equal(hasError, false);
  assert.deepEqual(
    symbols.map(s => [s.qualifiedName, s.kind, s.exported]),
    [
      ['Max', 'variable', true],
      ['count', 'variable', false],
      ['other', 'variable', false],
      ['Store', 'struct', true],
      ['Reader', 'interface', true],
      ['Reader.Read', 'method', true],
      ['id', 'type', false],
      ['Store.Add', 'method', true],
      ['store.Len', 'method', false],
      ['helper', 'function', false],
    ],
    '함수 안의 지역 타입은 뽑지 않고, 소문자 타입의 대문자 메서드는 비공개다',
  );
  assert.equal(byName(symbols, 'Store.Add').signature, 'func (s *Store) Add(x int) error');
  assert.equal(byName(symbols, 'Store.Add').doc, 'Add puts one.');
  assert.equal(byName(symbols, 'Store').signature, 'type Store struct');
  assert.equal(byName(symbols, 'Store').doc, 'Store keeps items.');
  assert.equal(byName(symbols, 'Reader').doc, 'Reader reads.', '묶음 안 항목은 자기 위 주석을 쓴다');
  assert.equal(byName(symbols, 'Max').signature, 'Max = 3');
});

test('Go: 이름 없는 _는 심볼로 담지 않는다', async () => {
  const { symbols } = await extract(`package demo

type Store struct{}

var _ Reader = (*Store)(nil)

var _, count = pair()

var (
	_ Reader = Store{}
	open = 1
)

const (
	_ = iota
	One
)
`, 'go');
  assert.deepEqual(symbols.map(s => s.qualifiedName), ['Store', 'count', 'open', 'One']);
});

test('Kotlin: 최상위 선언과 클래스·object·companion 함수를 뽑고, private·internal로 공개를 가리며 KDoc을 붙인다', async () => {
  const { symbols, hasError } = await extract(`package com.example.demo

import com.example.util.Helper

/** Keeps items. */
class Store(private val size: Int) : Base(), Reader {
    /** Adds one. */
    fun add(x: Int): Boolean {
        return true
    }

    private fun hidden() {}

    companion object {
        fun create(): Store = Store(1)
    }
}

interface Reader {
    fun read(): Int
}

enum class Color {
    RED, GREEN;
    fun lower() = name

    companion object {
        fun of(): Color = RED
    }
}

private object Registry {
    fun get(): Int = 1
}

typealias Id = String

internal val VERSION = "1"
`, 'kotlin');
  assert.equal(hasError, false);
  assert.deepEqual(
    symbols.map(s => [s.qualifiedName, s.kind, s.exported]),
    [
      ['com.example.demo', 'module', false],
      ['Store', 'class', true],
      ['Store.add', 'method', true],
      ['Store.hidden', 'method', false],
      ['Store.create', 'method', true],
      ['Reader', 'interface', true],
      ['Reader.read', 'method', true],
      ['Color', 'enum', true],
      ['Color.lower', 'method', true],
      ['Color.of', 'method', true],
      ['Registry', 'class', false],
      ['Registry.get', 'method', false],
      ['Id', 'type', true],
      ['VERSION', 'variable', false],
    ],
    'package는 module 심볼로 남기고 공개로 보지 않는다',
  );
  assert.equal(byName(symbols, 'Store').signature, 'class Store(private val size: Int) : Base(), Reader');
  assert.equal(byName(symbols, 'Store').doc, 'Keeps items.');
  assert.equal(byName(symbols, 'Store.add').doc, 'Adds one.');
  assert.equal(byName(symbols, 'Store.add').signature, 'fun add(x: Int): Boolean');
});

test('Kotlin: 중첩 타입과 그 멤버는 품은 타입 전부를 소속으로, companion·object의 const와 @file:JvmName도 뽑는다', async () => {
  const { symbols, hasError } = await extract(`@file:JvmName("States")
package m

sealed interface Home {
    data class Success(val n: Int) : Home {
        fun render() = n
    }
    data object Empty : Home
}

sealed interface Detail {
    data class Success(val t: String) : Detail {
        fun render() = t
    }
}

class Vm {
    private companion object {
        const val MAX_ROWS = 40
        val other = 1
    }

    private class Hidden {
        fun x() = object : Runnable {
            override fun run() {}
        }
    }

    fun local() {
        class Inner {
            fun y() = 1
        }
    }
}
`, 'kotlin');
  assert.equal(hasError, false);
  assert.deepEqual(
    symbols.map(s => [s.qualifiedName, s.kind, s.exported]),
    [
      ['m.States', 'module', false],
      ['m', 'module', false],
      ['Home', 'interface', true],
      ['Home.Success', 'class', true],
      ['Home.Success.render', 'method', true],
      ['Home.Empty', 'class', true],
      ['Detail', 'interface', true],
      ['Detail.Success', 'class', true],
      ['Detail.Success.render', 'method', true],
      ['Vm', 'class', true],
      ['Vm.MAX_ROWS', 'variable', false],
      ['Vm.Hidden', 'class', false],
      ['Vm.Hidden.x', 'method', false],
      ['Vm.local', 'method', true],
    ],
    '이름이 같은 중첩 타입의 함수가 한 심볼이 되지 않고, 지역·익명 선언은 뽑지 않는다',
  );
});

test('Kotlin: 문법이 못 읽는 구문(when 가드·context·$$ 문자열·한 줄 몸체)이 뒤 선언을 삼키지 않고, 해시·시그니처·문서는 원문이다', async () => {
  const source = (type: string) => `package m

class Vm {
    fun label(s: State) = when (s) {
        is Loaded if s.n > 1 -> "many"
        is Listed
            if s.items.any { it.open } && s.n < 9 ->
            "open"
        is Paged if s.n > 1 &&
            s.n < 9 -> if (s.ok) "a" else "b"
        else if s.n == 0 -> "none"
        else -> "one"
    }

    fun after() = $$"cost $$x"

    fun run(block: context(Logger) () -> Unit) {}

    interface Cb { fun on() }
}

enum class Op {
    ADD { override fun apply(n: Int): Int { return add(n) } },
    SUB { override fun apply(n: Int) = n - 1 };

    abstract fun apply(n: Int): Int
}

/** Traces. */
context(tx: ${type})
fun traced(): Int = tx.count()

fun last() = 1
`;
  const { symbols, hasError } = await extract(source('ReadTx'), 'kotlin');
  assert.equal(hasError, false);
  assert.deepEqual(symbols.map(s => s.qualifiedName), ['m', 'Vm', 'Vm.label', 'Vm.after', 'Vm.run', 'Vm.Cb', 'Vm.Cb.on', 'Op', 'Op.apply', 'traced', 'last']);
  const traced = byName(symbols, 'traced');
  assert.equal(traced.signature, 'context(tx: ReadTx) fun traced(): Int');
  assert.equal(traced.doc, 'Traces.');
  assert.deepEqual([traced.startLine, traced.endLine, byName(symbols, 'last').startLine], [30, 31, 33], '줄이 원문과 같다');
  const edited = (await extract(source('WriteTx'), 'kotlin')).symbols;
  assert.notEqual(byName(edited, 'traced').hash, traced.hash, '고쳐 읽은 구문이 바뀌어도 해시가 바뀐다');
  assert.equal(byName(edited, 'Vm.label').hash, byName(symbols, 'Vm.label').hash);
  const crlf = await extract(source('ReadTx').replaceAll('\n', '\r\n'), 'kotlin');
  assert.equal(crlf.hasError, false, '쓰인 곳·부르는 것은 디스크의 글(CRLF일 수 있다)을 그대로 파싱한다');
  assert.equal(crlf.symbols.length, symbols.length);
});

test('Kotlin: 가드가 아닌 if는 건드리지 않아 같은 파일의 가드를 되살리고, 가드처럼 보이는 긴 글에서도 멈추지 않는다', async () => {
  const guard = 'fun label(s: State) = when (s) {\n    is Loaded if s.note == "a -> {b}" -> 1\n    in listOf(f(1)) if s.ok -> 2\n    else -> 3\n}\n';
  const plain = 'fun plain(a: Any): Any {\n    if (a is Int) println("x -> y")\n    else if (a is Long) go() // a -> b\n    show(if (a is Byte) "p -> q" else "r")\n    return if (a is String) a as (Int) -> Int else 1\n}\n';
  const { symbols, hasError } = await extract(`${guard}\n${plain}\nfun last() = 1\n`, 'kotlin');
  assert.equal(hasError, false);
  assert.deepEqual(symbols.map(s => s.qualifiedName), ['label', 'plain', 'last']);

  const started = performance.now();
  const table = '    || a || b ||\n'.repeat(26);
  const { symbols: rest } = await extract(`${guard}\nval doc = """\n    if this\n${table}"""\n\nfun last() = "${'if a '.repeat(20000)}"\n`, 'kotlin');
  assert.deepEqual(rest.map(s => s.qualifiedName), ['label', 'doc', 'last']);
  assert.ok(performance.now() - started < 2000, '줄마다 두 배로 되짚지 않는다');
});

test('Java·Kotlin: 못 읽은 자리에서 품은 타입을 모르는 멤버는 최상위 이름으로 담지 않는다', async () => {
  // 닫지 않은 따옴표에 클래스가 깨져 멤버만 ERROR 아래에 남는다
  const kt = await extract('package m\n\nclass Vm {\n    fun pay(): Int {\n        return 1\n    }\n\n    fun refund() {}\n    val s = "\n}\n', 'kotlin');
  assert.deepEqual([kt.hasError, kt.symbols.map(s => s.qualifiedName)], [true, ['m']]);
  const java = await extract('package m;\n\npublic class Vm {\n  public static final int MAX_N = 1;\n  public int pay() { return 1; }\n  void refund() {}\n  String s = "\n}\n', 'java');
  assert.deepEqual([java.hasError, java.symbols.map(s => s.qualifiedName)], [true, ['m']]);
});

test('C·C++ 기본 지원: 함수는 반환 타입부터 본문 끝까지가 선언이고, 클래스 밖 정의는 Class.method다', async () => {
  const range = (s: ExtractedSymbol) => [s.qualifiedName, s.kind, s.startLine, s.endLine, s.signature];
  const src = `static size_t advance(size_t i);

struct ring *ring_create(enum ring_mode mode)
{
    struct tally { int n; } t;
    return new_ring(mode, t.n);
}

int (*ring_hook(void))(int)
{
    return 0;
}

int each(int visit(int), void *ctx) { return visit(1); }
`;
  const c = (await extract(src, 'c')).symbols;
  assert.deepEqual(c.map(range), [
    ['advance', 'function', 1, 1, 'static size_t advance(size_t i)'],
    ['ring_create', 'function', 3, 7, 'struct ring *ring_create(enum ring_mode mode)'],
    ['ring_hook', 'function', 9, 12, 'int (*ring_hook(void))(int)'],
    ['each', 'function', 14, 14, 'int each(int visit(int), void *ctx)'],
  ], '이름만 쓴 enum·struct, 함수 안 타입, 인자로 받는 함수는 심볼이 아니다');
  const hashOf = (symbols: ExtractedSymbol[], name: string) => byName(symbols, name).hash;
  const edited = (await extract(src.replace('t.n', '0'), 'c')).symbols;
  assert.notEqual(hashOf(edited, 'ring_create'), hashOf(c, 'ring_create'), '본문을 고치면 해시가 바뀐다');
  assert.equal(hashOf(edited, 'ring_hook'), hashOf(c, 'ring_hook'));

  const cpp = (await extract(`class World;
template <typename T>
class Pool {
public:
  T *acquire();
  template <typename F>
  void each(F &&fn) { fn(); }
};
template <typename T>
T *Pool<T>::acquire() {
  return nullptr;
}
Agent::Agent(int id, std::string name)
    : id_(id), name_(name) {
  ++count;
}
Vec2 &sim::Agent::position() const {
  Vec2 v(1, 2);
  return pos_;
}
Agent::~Agent() {
  --count;
}
bool operator==(const Vec2 &a, const Vec2 &b) {
  return a.x == b.x;
}
`, 'cpp')).symbols;
  assert.deepEqual(cpp.map(range), [
    ['Pool', 'class', 2, 8, 'template <typename T> class Pool'],
    ['Pool.acquire', 'function', 5, 5, 'T *acquire()'],
    ['Pool.each', 'function', 6, 7, 'template <typename F> void each(F &&fn)'],
    ['Pool.acquire', 'method', 9, 12, 'template <typename T> T *Pool<T>::acquire()'],
    ['Agent.Agent', 'method', 13, 16, 'Agent::Agent(int id, std::string name)'],
    ['Agent.position', 'method', 17, 20, 'Vec2 &sim::Agent::position() const'],
    ['Agent.~Agent', 'method', 21, 23, 'Agent::~Agent()'],
    ['operator==', 'function', 24, 26, 'bool operator==(const Vec2 &a, const Vec2 &b)'],
  ]);
});

test('C++: 매크로로 시작하는 블록의 지역 변수는 원형이 아니고, 이름 공간을 앞에 적은 자유 함수는 멤버가 아니다', async () => {
  const names = async (source: string) => (await extract(source, 'cpp')).symbols.map(s => [s.qualifiedName, s.kind]);
  assert.deepEqual(await names(`TEST_CASE("step") {
  Foo x(y);
  for (int i = 0; i < 2; ++i) { std::vector<int> v(i); }
}
int after(int a);
`), [['after', 'function']]);
  assert.deepEqual(await names('class lib_api World {\npublic:\n  void tick(double dt);\n};\n').then(all => all.at(-1)), ['tick', 'function'], '함수로 잘못 읽은 클래스의 멤버는 버리지 않는다');

  assert.deepEqual(await names(`#include "sim.h"
using namespace core::util;
namespace sim::net { class Peer; }
void sim::step() {}
void net::send() {}
int util::hash(int v) { return v; }
void sim::World::tick() {}
void Clock::beat() {}
`), [['step', 'function'], ['send', 'function'], ['hash', 'function'], ['World.tick', 'method'], ['Clock.beat', 'method']], '파일이 이름 공간으로 쓰는 이름만 소속에서 뺀다');
});

test('C++: 내보내기·호출 규약 매크로를 소속으로 읽지 않고, 이름 공간과 이름이 같은 클래스의 멤버는 소속을 지킨다', async () => {
  const names = async (source: string) => (await extract(source, 'cpp')).symbols.map(s => [s.qualifiedName, s.kind]);
  assert.deepEqual(await names(`LIB_API lib_result lib_start(int a);
void WINAPI entry(int a);
int CALLBACK WinMain(int a) { return 1; }
HRESULT STDMETHODCALLTYPE Store::put(int a) { return 0; }
`), [['lib_start', 'function'], ['entry', 'function'], ['WinMain', 'function'], ['Store.put', 'method']]);
  assert.deepEqual(await names(`namespace Engine {
void Engine::run() {}
}
void Engine::Engine::halt() {}
void Engine::boot() {}
`), [['Engine.run', 'method'], ['Engine.halt', 'method'], ['boot', 'function']]);
});

test('C·C++ 보충: 상수·매크로·별칭·union·함수 포인터 typedef를 뽑고 지역 상수와 include guard는 뺀다', async () => {
  const row = (s: ExtractedSymbol) => [s.qualifiedName, s.kind, s.startLine, s.endLine, s.signature];
  const c = (await extract(`#ifndef RING_H
#define RING_H
#define RING_CAP 256
#define RING_NEXT(i) \\
    (((i) + 1) % RING_CAP)
static const int k_retry = 3;
static const char *const k_names[] = { "a", "b" };
static int s_count;
union value { int i; double f; };
union value g_value;
typedef int (*visit_fn)(int, void *);
typedef struct node *node_ptr;
int f(void) { const int local = 1; return local; }
#endif
`, 'c')).symbols;
  assert.deepEqual(c.map(row), [
    ['RING_CAP', 'variable', 3, 3, '#define RING_CAP 256'],
    ['RING_NEXT', 'macro', 4, 5, '#define RING_NEXT(i) \\'],
    ['k_retry', 'variable', 6, 6, 'static const int k_retry = 3'],
    ['k_names', 'variable', 7, 7, 'static const char *const k_names[] = { "a", "b" }'],
    ['value', 'class', 9, 9, 'union value'],
    ['visit_fn', 'type', 11, 11, 'typedef int (*visit_fn)(int, void *)'],
    ['node_ptr', 'type', 12, 12, 'typedef struct node *node_ptr'],
    ['f', 'function', 13, 13, 'int f(void)'],
  ]);

  const cpp = (await extract(`namespace sim {
constexpr int kMax = 128;
using Id = unsigned;
template <typename T> using Ref = std::shared_ptr<T>;
struct Limits { static constexpr int kDepth = 4; int now = 0; };
}
template <> struct std::hash<sim::Vec2> { int operator()(int v) const { return v; } };
`, 'cpp')).symbols;
  assert.deepEqual(cpp.map(row).map(r => [r[0], r[1], r[4]]), [
    ['kMax', 'variable', 'constexpr int kMax = 128'],
    ['Id', 'type', 'using Id = unsigned'],
    ['Ref', 'type', 'template <typename T> using Ref = std::shared_ptr<T>'],
    ['Limits', 'class', 'struct Limits'],
    ['Limits.kDepth', 'variable', 'static constexpr int kDepth = 4'],
    ['hash', 'class', 'template <> struct std::hash<sim::Vec2>'],
    ['hash.operator()', 'function', 'int operator()(int v) const'],
  ]);
});

test('C++: 내보내기 매크로가 붙은 클래스도 제 이름과 멤버로 읽고, 세미콜론 없는 매크로 줄은 심볼이 아니다', async () => {
  const { symbols, hasError } = await extract(`class SIM_API World final {
public:
  void tick(double dt);
};
struct LIB_EXPORT(1) Point : Base {
  int len() const;
};
POINT origin(0, 0);
struct POINT p;
`, 'cpp');
  assert.equal(hasError, false);
  assert.deepEqual(symbols.map(s => [s.qualifiedName, s.startLine, s.endLine, s.signature]), [
    ['World', 1, 4, 'class SIM_API World final'],
    ['World.tick', 3, 3, 'void tick(double dt)'],
    ['Point', 5, 7, 'struct LIB_EXPORT(1) Point : Base'],
    ['Point.len', 6, 6, 'int len() const'],
  ]);

  const unreal = (await extract('UCLASS()\nclass GAME_API AHero : public AActor\n{\n  GENERATED_BODY()\npublic:\n  AHero();\n  virtual void Tick(float dt) override;\n};\nclass IO final { IO(); };\n', 'cpp')).symbols;
  assert.deepEqual(unreal.map(s => s.qualifiedName), ['AHero', 'AHero.AHero', 'AHero.Tick', 'IO', 'IO.IO'], '대문자 이름의 클래스는 매크로가 아니다');

  const hashOf = async (source: string) => byName((await extract(source, 'cpp')).symbols, 'World').hash;
  assert.notEqual(await hashOf('class A_API World {\n  int n;\n};\n'), await hashOf('class B_API World {\n  int n;\n};\n'), '가린 매크로도 해시에는 남는다');
});

test('C++: 비트 필드·구조체 변수·두 매크로를 바로 읽고, 매크로로 시작하는 블록과 변환 연산자 안의 상수는 뽑지 않는다', async () => {
  const { symbols, hasError } = await extract(`struct FLAGS {
  enum COLOR kind : 8;
  struct INNER *next;
  unsigned on : 1;
};
struct POINT origin {0, 0};
struct POINT list[2] = { {0, 0}, {1, 1} };
class DEPRECATED(1, "x") SIM_API Pump { public: void run(); };
enum class SIM_API Mode : int { On, Off };
struct SIM_API Empty {};
`, 'cpp');
  assert.equal(hasError, false);
  assert.deepEqual(symbols.map(s => s.qualifiedName), ['FLAGS', 'Pump', 'Pump.run', 'Mode', 'Empty']);

  const local = (await extract(`TEST_CASE("x") {
  const double peak = 1.0;
  using Id = int;
  if (peak > 0) { static const int k = 2; }
}
struct Gate { operator bool() const { const int z = 1; return z; } };
const int kReal = 3;
`, 'cpp')).symbols;
  assert.deepEqual(local.map(s => s.qualifiedName), ['Gate', 'kReal']);
});

test("C·C++: '#if' 갈래마다 괄호를 따로 연 함수도 읽고, 그 뒤의 함수를 그 본문으로 읽지 않는다", async () => {
  const src = `int
main(int argc, char **argv)
{
#ifdef WIN32
    if (argc > 1 && argv[1][0] == '{') { // {
#elif defined(MAC) && \\
      defined(NEW)
    if (argc > 3) {
#else
    if (argc > 2) {
#endif
        run();
    }
#ifdef DEBUG
    else {
        log();
    }
#endif
    return 0;
}
static int open_it(int a)
{
#if A
    if (a) {
        a++;
    } else
#endif
    {
        a--;
    }
    return a;
}
#if A
int both(void) { return 1; }
#else
int both(void) { return 2; }
#endif
int last(void) { return 3; }
`;
  for (const lang of ['c', 'cpp'] as const) {
    const { symbols } = await extract(src, lang);
    assert.deepEqual(symbols.map(s => [s.qualifiedName, s.startLine, s.endLine]), [['main', 1, 20], ['open_it', 21, 32], ['both', 34, 34], ['both', 36, 36], ['last', 38, 38]], lang);
  }
  const deep = await extract(`${src}void deep(void) { ${'if (a) { '.repeat(6000)} x = = 1; ${'}'.repeat(6000)} }\n`, 'c');
  assert.deepEqual(deep.symbols.map(s => s.qualifiedName), ['main', 'open_it', 'both', 'both', 'last', 'deep'], '수천 겹 겹친 오류가 있어도 견주다 멎지 않는다');
  const main = (text: string) => extract(text, 'c').then(r => byName(r.symbols, 'main').hash);
  assert.notEqual(await main(src), await main(src.replace('argc > 2', 'argc > 4')), '가린 갈래도 해시에는 남는다');
});

test('C·C++: 괄호를 닫는 매크로 때문에 앞 함수가 뒤를 삼켜도 그 뒤의 함수를 잃지 않는다', async () => {
  const src = `#define END }
void lock_and_go(void)
{
    if (ready) {
        go();
        END
}
static int after(int a)
{
    each(a) {
        a++;
    }
    CHECK(last(a)) {
        a--;
    }
    return a;
}
int last(void) { return 3; }
`;
  for (const lang of ['c', 'cpp'] as const) {
    const { symbols } = await extract(src, lang);
    assert.deepEqual(symbols.filter(s => s.kind === 'function').map(s => [s.qualifiedName, s.startLine]), [['lock_and_go', 2], ['after', 8], ['last', 18]], lang);
  }
  const local = (await extract('int run() {\n  struct Local { int go() { return 1; } };\n  auto f = [](int x) { return x; };\n  return Local().go();\n}\n', 'cpp')).symbols;
  assert.deepEqual(local.map(s => s.qualifiedName), ['run'], '지역 클래스의 멤버는 그대로 지역 선언이다');
});

test('C·C++: 앞뒤에 매크로가 붙은 원형과 정의는 제 이름과 선언 전체로 읽고, 그 매크로를 함수로 읽지 않는다', async () => {
  const { symbols } = await extract(`LIB_API void lib_stop(lib_t *lib, int mode) LIB_NOEXCEPT;
extern LIB_API void LIB_CALL lib_unlock(void) RELEASES(lib_lock);
LIB_API int  lib_format(char *buf, const char *fmt, ...) FMT_ARGS(2);
class Pool {
public:
  LIB_API void put(int a) NOEXCEPT;
  void lock() LOCKS(mu_);
  int size();
};
`, 'cpp');
  assert.deepEqual(symbols.map(s => [s.qualifiedName, s.startLine, s.signature]), [
    ['lib_stop', 1, 'LIB_API void lib_stop(lib_t *lib, int mode) LIB_NOEXCEPT'],
    ['lib_unlock', 2, 'extern LIB_API void LIB_CALL lib_unlock(void) RELEASES(lib_lock)'],
    ['lib_format', 3, 'LIB_API int lib_format(char *buf, const char *fmt, ...) FMT_ARGS(2)'],
    ['Pool', 4, 'class Pool'],
    ['Pool.put', 6, 'LIB_API void put(int a) NOEXCEPT'],
    ['Pool.lock', 7, 'void lock()'],
    ['Pool.size', 8, 'int size()'],
  ]);
  for (const lang of ['c', 'cpp'] as const) {
    const defined = (await extract('LIB_API int lib_get(lib_t *lib) LIB_NOEXCEPT\n{\n  return lib->n;\n}\nLIB_API void lib_free(lib_t *lib) LIB_NOEXCEPT {\n}\n', lang)).symbols;
    assert.deepEqual(defined.map(s => [s.qualifiedName, s.startLine, s.endLine]), [['lib_get', 1, 4], ['lib_free', 5, 6]], lang);
  }
});

test('C++: 매크로가 붙은 생성자의 초기화 목록에 든 멤버를 함수로 읽지 않는다', async () => {
  const { symbols } = await extract('struct Range {\n  LIB_API constexpr Range(int a, int b, int c) : lo(a), hi(b), step(c) { }\n  LIB_API int size() const;\n  unsigned a : 3, b : 4;\n};\n', 'cpp');
  assert.deepEqual(symbols.map(s => s.qualifiedName), ['Range', 'Range.Range', 'Range.size']);
});

test('C++: 홀로 선 매크로 줄이 뒤의 타입과 멤버의 소속을 지우지 않는다', async () => {
  const names = async (source: string) => (await extract(source, 'cpp')).symbols.map(s => s.qualifiedName);
  assert.deepEqual(await names(`FMT_BEGIN_NAMESPACE

// 버퍼
template <typename T>
class buffer {
 public:
  void push(T v);
};
CHECKS_RESTORE
/* 쓰는 쪽 */
struct writer { void go(); };
CHECKS_OFF
enum class mode { a, b };
FMT_END_NAMESPACE
`), ['buffer', 'buffer.push', 'writer', 'writer.go', 'mode']);
  assert.deepEqual(await names('UENUM(BlueprintType)\nenum class EState : uint8\n{\n  Idle UMETA(DisplayName = "Idle (0)"),\n  Run UMETA(DisplayName = "Run"),\n  Max\n};\nclass GAME_API AHero : public AActor\n{\n  void Go();\n};\n'), ['EState', 'AHero', 'AHero.Go']);
  const { symbols, hasError } = await extract('enum Kind {\n  FIRST,\n  LAST\n};\nstruct Box { int n; };\n', 'cpp');
  assert.equal(hasError, false);
  assert.deepEqual(symbols.map(s => s.qualifiedName), ['Kind', 'Box']);
  // 구분선 주석이 이어져도 되짚기가 불어나지 않는다
  const started = performance.now();
  await extract(`FLAG\n${'/'.repeat(4000)}\n`.repeat(50) + 'int x;\n', 'cpp');
  assert.ok(performance.now() - started < 5000);
});

test('C# 보충: enum·struct·record·delegate·생성자·상수·내용 있는 프로퍼티를 뽑고, 자동 프로퍼티와 보통 필드는 뺀다', async () => {
  const { symbols, hasError } = await extract(`namespace Shop;
public enum State { Draft, Paid }
public readonly record struct Money(decimal Amount) { public bool IsZero() => Amount == 0; }
public record Line(string Sku, int Count);
public delegate void Changed(Order o);
internal struct Point { public int X; public int Sum() => X; }
public class Order {
    public const int MaxLines = 100, SoftLines = 50;
    private static readonly TimeSpan Wait = TimeSpan.FromSeconds(3);
    private readonly List<Line> _lines = [];
    public Guid Id { get; set; }
    public int Count => _lines.Count;
    [Obsolete]
    public State State
    {
        get => _state;
        set { _state = value; }
    }
    public Order(Guid id) : base(id)
    {
        const int local = 1;
        Id = id;
    }
}
`, 'csharp');
  assert.equal(hasError, false);
  assert.deepEqual(symbols.slice(1).map(s => [s.qualifiedName, s.kind, s.startLine, s.endLine, s.signature]), [
    ['State', 'enum', 2, 2, 'public enum State'],
    ['Money', 'class', 3, 3, 'public readonly record struct Money(decimal Amount)'],
    ['Money.IsZero', 'method', 3, 3, 'public bool IsZero()'],
    ['Line', 'class', 4, 4, 'public record Line(string Sku, int Count)'],
    ['Changed', 'type', 5, 5, 'public delegate void Changed(Order o)'],
    ['Point', 'struct', 6, 6, 'internal struct Point'],
    ['Point.Sum', 'method', 6, 6, 'public int Sum()'],
    ['Order', 'class', 7, 24, 'public class Order'],
    ['Order.MaxLines', 'variable', 8, 8, 'public const int MaxLines = 100, SoftLines = 50'],
    ['Order.SoftLines', 'variable', 8, 8, 'public const int MaxLines = 100, SoftLines = 50'],
    ['Order.Wait', 'variable', 9, 9, 'private static readonly TimeSpan Wait = TimeSpan.FromSeconds(3)'],
    ['Order.Count', 'variable', 12, 12, 'public int Count'],
    ['Order.State', 'variable', 13, 18, '[Obsolete] public State State'],
    ['Order.Order', 'method', 19, 23, 'public Order(Guid id) : base(id)'],
  ]);

  const program = (await extract('var a = Run(1);\nint Run(int n)\n{\n    int Inner() => n;\n    return Inner();\n}\n', 'csharp')).symbols;
  assert.deepEqual(program.map(s => [s.qualifiedName, s.kind, s.startLine, s.endLine]), [['Run', 'function', 2, 6]], '최상위 문장 파일의 함수만 남고 그 안의 지역 함수는 버린다');
  assert.equal(program[0]!.exported, false, '최상위 문장 파일의 함수는 다른 파일이 부를 수 없다');
});

test('C#은 public과 XML 문서를, C·C++는 Doxygen 주석을 읽는다', async () => {
  const cs = (await extract(`namespace Shop;
/// <summary>
/// 주문. <see cref="Line"/>을 담는다.
/// </summary>
/// <param name="id">번호 &lt; 10</param>
[Serializable]
public class Order {
    // 보통 주석
    public void Add() { }
    /// <summary>줄 수.</summary>
    public int Count => 1;
    void Hidden() { }
    protected void Guarded() { }
    internal class Inner { public void Run() { } }
}
public interface IStore { void Save(); private void Log() { } }
class Quiet { public void Run() { } }
public class OrderTests {
    [Test] public void Adds() { }
    [TestCase(1), Category("slow")] public void Counts(int n) { }
    [NUnit.Framework.SetUpAttribute] public void Prepare() { }
    [Obsolete] public void Make() { }
}
`, 'csharp')).symbols;
  assert.deepEqual(cs.filter(s => s.exported).map(s => s.qualifiedName), ['Order', 'Order.Add', 'Order.Count', 'IStore', 'IStore.Save', 'OrderTests', 'OrderTests.Make'], '시험 실행기만 부르는 메서드는 공개로 치지 않는다');
  assert.deepEqual(cs.filter(s => s.doc).map(s => [s.qualifiedName, s.doc]), [['Order', '주문. Line을 담는다.\nid: 번호 < 10'], ['Order.Count', '줄 수.']]);

  const cpp = (await extract(`/// 한 줄
/// 두 줄
template <typename T>
T pick(T a);
/**
 * 묶음.
 */
struct Box {
  int n; ///< 앞 줄 설명
  int size() const;
  //! 비운다
  void clear();
};
/// C 쪽
extern "C" int c_api(void);
/// 멀다

int far(void);
`, 'cpp')).symbols;
  assert.deepEqual(cpp.map(s => [s.qualifiedName, s.doc]), [['pick', '한 줄\n두 줄'], ['Box', '묶음.'], ['Box.size', null], ['Box.clear', '비운다'], ['c_api', 'C 쪽'], ['far', null]]);

  const trailing = (await extract(`#define RING_CAP 256 /**< 칸 수 */
#define RING_MAX 3
const int kA = 1; /// A의 값
const int kB = 2;
struct Box {
  int n_; /*!< 몇 개 */
  int size() const;
};
`, 'cpp')).symbols;
  assert.deepEqual(trailing.filter(s => s.doc).map(s => [s.qualifiedName, s.doc]), [], '선언 뒤에 이어 쓴 주석은 다음 선언의 문서가 아니다');
  assert.ok(cpp.every(s => !s.exported), 'C·C++의 공개 여부는 헤더에 있는지로 갈려 파일만 보고는 모른다');
});

test('package·namespace: Java package·C# 점 이름과 중첩 namespace를 module로 남기고, C도 tags로 뽑는다', async () => {
  const java = (await extract('package com.ex.app;\nimport com.ex.util.Helper;\npublic class A {}\n', 'java')).symbols;
  assert.deepEqual(java.map(s => [s.qualifiedName, s.kind, s.signature]), [['com.ex.app', 'module', 'package com.ex.app'], ['A', 'class', 'public class A']]);

  const fileScoped = (await extract('namespace App.Core;\nclass A {}\n', 'csharp')).symbols;
  assert.deepEqual(fileScoped.map(s => [s.qualifiedName, s.signature]), [['App.Core', 'namespace App.Core'], ['A', 'class A']], '파일 범위 namespace의 시그니처는 첫 줄이다');
  const nested = (await extract('namespace X { namespace Y.Z { class C {} } }', 'csharp')).symbols;
  assert.deepEqual(nested.map(s => s.qualifiedName), ['X', 'X.Y.Z', 'C'], '안쪽 namespace는 바깥 이름을 앞에 붙인다');

  const c = (await extract('#include "a.h"\nstruct P { int x; };\ntypedef int id;\nint add(int a, int b) { return a + b; }\n', 'c')).symbols;
  assert.deepEqual(c.map(s => [s.qualifiedName, s.kind]), [['P', 'class'], ['id', 'type'], ['add', 'function']]);
});
