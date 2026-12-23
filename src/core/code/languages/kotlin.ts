// Kotlin: 심볼 규칙은 queries/kotlin.scm. 쿼리로 못 하는 소속·지역 선언 버리기·공개 여부, 맨 이름의 자리 규칙과 import 풀이만 여기 있다.
// import는 경로가 아니라 파일이 선언한 package로 푼다 (declared.ts). Java와 서로 import하므로 같은 묶음(jvm)이다.
import type { Node } from 'web-tree-sitter';
import { declaredMates, JVM_GROUP, jvmPackageOf, resolveDeclared } from './declared.ts';
import { jsdocBefore } from './docs.ts';
import { ownFirst, type BareUse, type NameUse } from './own.ts';
import { stemOf } from './paths.ts';
import { queryImports, querySymbols, type Found } from './query.ts';
import { outOfTime } from '../treesitter.ts';
import type { DepsSupport, LanguageModule } from './types.ts';

const QUERIES = ['kotlin'];

/** private·internal·protected가 붙으면 모듈 밖에서 쓰지 못한다. 아무것도 없거나 public이면 공개다 */
function visible(node: Node): boolean {
  const modifiers = node.namedChildren.find(c => c?.type === 'modifiers');
  const vis = modifiers?.namedChildren.find(c => c?.type === 'visibility_modifier')?.text;
  return vis === undefined || vis === 'public';
}

const TYPES = new Set(['class_declaration', 'object_declaration']);
/** 타입과 그 멤버 사이에 끼는 노드. 이 밖의 것이 끼면(함수 본문, object 식, enum 항목의 몸체) 지역 선언이다 */
const BODIES = new Set(['class_body', 'enum_class_body', 'companion_object']);

const nameOf = (n: Node) => n.childForFieldName('name')?.text ?? '';

/** 이 노드를 품은 타입들(바깥부터)과 companion object. 지역 선언이면 null */
function enclosing(n: Node): { types: Node[]; companions: Node[] } | null {
  const types: Node[] = [];
  const companions: Node[] = [];
  for (let p = n.parent; p && p.type !== 'source_file' && !outOfTime(n.tree); p = p.parent) {
    if (TYPES.has(p.type)) types.unshift(p);
    else if (p.type === 'companion_object') companions.push(p);
    // 파서가 못 읽은 자리(ERROR)는 지역 선언이라는 뜻이 아니다
    else if (!BODIES.has(p.type) && p.type !== 'ERROR') return null;
  }
  return { types, companions };
}

/**
 * 소속을 붙이고 지역 선언을 버린다. 소속은 품은 타입 전부다('HomeState.Success.render'): 화면 상태마다 두는 Success·Error처럼
 * 한 파일에 같은 이름의 중첩 타입이 흔해, 가까운 타입만 붙이면 서로 다른 함수가 한 심볼이 된다. companion object의 것은 바깥 클래스의 것이다.
 * 자기와 소속이 모두 공개일 때 공개다. package 선언은 코드가 아니라 비공개로 둔다 (설명 작업이 고르지 않게)
 */
function finish(found: Found[]): void {
  const pkg = found.find(f => f.node.type === 'package_header')?.symbol.name;
  const kept = found.filter(({ symbol, node }) => {
    if (symbol.kind === 'module') {
      if (node.type === 'file_annotation' && pkg) symbol.qualifiedName = `${pkg}.${symbol.name}`;
      return true;
    }
    // 품은 타입을 찾는 값은 깊이의 제곱이다
    if (outOfTime(node.tree)) return false;
    const outer = enclosing(node);
    // 못 읽은 자리(ERROR)에서 품은 타입을 모르는 함수·상수는 버린다: 클래스 머리를 못 읽은 멤버가 최상위 함수로 들어간다
    if (!outer || (!outer.types.length && node.parent!.type !== 'source_file' && !TYPES.has(node.type))) return false;
    symbol.exported = [node, ...outer.types, ...outer.companions].every(visible);
    symbol.qualifiedName = [...outer.types.map(nameOf), symbol.name].join('.');
    return true;
  });
  found.splice(0, found.length, ...kept);
}

function useOf(n: Node): NameUse | null {
  const p = n.parent;
  if (!p) return null;
  const first = p.firstChild?.id === n.id;
  if (p.type === 'call_expression') return first ? 'call' : null;
  if (p.type === 'navigation_expression') {
    if (first) return 'value';
    if (p.firstChild?.type !== 'this_expression') return null;
    return p.parent?.type === 'call_expression' && p.parent.firstChild?.id === p.id ? 'call' : 'value';
  }
  if (p.type === 'user_type' || p.type === 'qualified_identifier' || p.type === 'callable_reference') return null;
  // 중위 호출 a to b의 가운데 이름은 함수다. 누구의 것인지는 왼쪽 값이 정한다
  if (p.type === 'infix_expression' && !first && n.nextSibling) return null;
  const declares = p.childForFieldName('name')?.id === n.id || (/^(variable_declaration|(class_)?parameter|enum_entry)$/.test(p.type) && p.namedChildren.find(c => c?.type === 'identifier')?.id === n.id);
  return declares || (p.type === 'value_argument' && n.nextSibling?.type === '=') ? 'naming' : 'value';
}

/** 부르는 자리의 인자 수 (끝 람다 포함) */
function argsAt(name: Node): number {
  const p = name.parent!;
  const call = p.type === 'navigation_expression' ? p.parent! : p;
  const inside = (n: Node | null, type: string) => n?.namedChildren.find(c => c?.type === type);
  // f(1) { … }은 f(1)을 부르는 식을 한 겹 더 감싼다
  const block = inside(call, 'annotated_lambda') ?? (call.parent?.type === 'call_expression' ? inside(call.parent, 'annotated_lambda') : undefined);
  return (inside(call, 'value_arguments')?.namedChildren.filter(c => c?.type === 'value_argument').length ?? 0) + (block ? 1 : 0);
}

/** 이 멤버를 인자 args개로 부를 수 있는가. Kotlin은 자기 멤버여도 인자가 맞지 않으면 바깥 함수를 부른다 (fun load(id) = load(id, cache)) */
function takes(member: Node, args: number): boolean {
  if (member.type !== 'function_declaration') return true;
  let min = 0;
  let max = 0;
  for (const c of member.namedChildren.find(c => c?.type === 'function_value_parameters')?.namedChildren ?? []) {
    if (c?.type !== 'parameter') continue;
    const before = c.previousNamedSibling;
    max += before?.type === 'parameter_modifiers' && /\bvararg\b/.test(before.text) ? Infinity : 1;
    if (max !== Infinity && c.nextSibling?.type !== '=') min++;
  }
  return min <= args && args <= max;
}

/** 타입 선언이나 파일이 스스로 둔 것을 이름으로 묶는다. 부르는 것은 함수와 중첩 클래스(생성), 값은 프로퍼티·enum 항목·object다 */
function membersOf(scope: Node, use: BareUse): Map<string, Node[]> {
  const names = new Map<string, Node[]>();
  const put = (name: string, n: Node) => names.set(name, [...(names.get(name) ?? []), n]);
  const add = (n: Node | null): void => {
    if (!n) return;
    if (BODIES.has(n.type)) n.namedChildren.forEach(add);
    else if (n.type === 'primary_constructor') n.descendantsOfType('class_parameter').forEach(add);
    else if (n.type === (use === 'call' ? 'function_declaration' : 'object_declaration') || (use === 'call' && n.type === 'class_declaration')) put(nameOf(n), n);
    else if (use === 'value' && (n.type === 'property_declaration' || n.type === 'enum_entry' || (n.type === 'class_parameter' && /\bva[lr]\b/.test(n.text)))) {
      const name = (n.type === 'property_declaration' ? n.namedChildren.find(c => c?.type === 'variable_declaration') : n)?.namedChildren.find(c => c?.type === 'identifier');
      if (name) put(name.text, n);
    }
  };
  scope.namedChildren.forEach(add);
  return names;
}

function scopeOf(n: Node, use: BareUse): { prefix: string; has: (name: Node) => boolean } | null {
  // 파일마다 둔 private const val TAG도 자기 것이 먼저다. 파일의 함수는 같은 package의 다른 파일에 오버로드가 있을 수 있어 가리지 않는다
  if (!TYPES.has(n.type) && !(n.type === 'source_file' && use === 'value')) return null;
  const members = membersOf(n, use);
  const has = (name: Node) => (members.get(name.text) ?? []).some(m => use === 'value' || takes(m, argsAt(name)));
  return { prefix: n.type === 'source_file' ? '' : [...(enclosing(n)?.types ?? []), n].map(t => `${nameOf(t)}.`).join(''), has };
}

/** 람다(apply { … }), object 식, 확장 함수 안에서는 그 대상의 메서드가 자기 클래스의 것보다 먼저일 수 있다 */
const hasReceiver = (n: Node) => n.type === 'lambda_literal' || n.type === 'object_literal' || (n.type === 'function_declaration' && n.children.some(c => c?.type === '.'));

/** 'import a.b.C' → 'a.b.C', 'import a.b.*' → 'a.b.*', 'import a.b.C as D' → 'a.b.C' */
function kotlinSpecs(n: Node): string[] {
  const name = n.namedChildren.find(c => c?.type === 'qualified_identifier' || c?.type === 'identifier');
  if (!name) return [];
  return [/\.\s*\*\s*$/.test(n.text) ? `${name.text}.*` : name.text];
}

const blank = (s: string) => s.replace(/[^\n]/g, ' ');

/** &&·||에서 바꾼 줄. 두 갈래가 함께 맞으면 줄마다 두 배로 되짚으므로 겹치지 않게 둔다 */
const JOINED_LINE = String.raw`\n(?:(?<=(?:&&|\|\|)[ \t]*\r?\n)|(?<!(?:&&|\|\|)[ \t]*\r?\n)(?=[ \t]*(?:&&|\|\|)))`;
/**
 * when 가드의 조건부터 '->'까지. 람다 하나 깊이와 이어진 줄을 본다. 글자와 주석 안의 '->'는 세지 않는다: if (a) log("x -> y")를 바꾸면 멀쩡한 줄이 깨진다.
 * 길이 상한은 가드가 아닌 긴 줄에서 색인이 멈추지 않게 하려는 것이다
 */
const GUARD = String.raw`(?=(?:"(?:[^"\\\n]|\\.)*"|(?!//)[^{}"\n]|\{[^{}\n]*\}|${JOINED_LINE}){0,500}?->)`;
const ELSE_GUARD = new RegExp(String.raw`^([ \t]*)else[ \t]([ \t]*)if\b${GUARD}`, 'gm');
/** 가지의 조건 뒤에 온 if. 괄호 안의 if(인자)와 return if는 가드가 아니다 */
const WHEN_GUARD = new RegExp(String.raw`^(?![ \t]*(?:return|else)\b)((?:(?!->)(?:[^{}()\n\r\u2028\u2029=]|\((?:[^()\n]|\([^()\n]*\))*\)))*?[ \t)])if\b${GUARD}`, 'gm');
const CONTEXT_CLAUSE = /^([ \t]*)context\(((?:[^()]|\([^()]*\))*\))(?=\s*(?:@|(?:public|private|internal|protected|override|suspend|inline|operator|infix|open|abstract|final|tailrec|fun|val|var)\b))/gm;
/** 여닫는 괄호가 다 든 줄. 그 안에 선언이 있으면 한 줄로 쓴 몸체다 (interface Cb { fun on() }) */
const ONE_LINE_BLOCK = /(?<=^[^{\n]*)\{.*\S \}.*$/gm;
const CONTEXT_TYPE = /(?<=[:(,<>][ \t]*)context\([^()]*\)(?=[ \t]*\()/g;

/**
 * tree-sitter-kotlin 1.1.0이 못 읽는 구문을 읽히는 꼴로 바꾼다. 이런 구문 하나가 그 뒤 선언을 모두 삼켜, 고치지 않은 함수의 연결까지 끊긴다.
 * - when 가드('is A if cond ->')는 조건을 쉼표로 늘어놓은 것으로, 'else if cond ->'는 'true, cond ->'로
 * - context(x: T) fun …은 길이가 같은 애너테이션으로 (선언 안에 들어 해시와 시그니처에 남는다), context(T) () -> R 타입은 빈칸으로
 * - $$"…"는 앞의 $를 빈칸으로
 * - 한 줄 몸체는 닫는 괄호 앞 빈칸을 ';'로 (문법이 마지막 선언 뒤에 줄바꿈이나 ';'을 바란다)
 */
function repairKotlin(source: string): string {
  return source
    .replace(ELSE_GUARD, '$1true,$2  ')
    .replace(WHEN_GUARD, '$1, ')
    .replace(CONTEXT_CLAUSE, (_, indent: string, args: string) => `${indent}@context${blank(args)}`)
    .replace(CONTEXT_TYPE, blank)
    .replace(/(?<!\$)\$\$+(?=")/g, blank)
    .replace(ONE_LINE_BLOCK, block => (/\b(?:fun|val|var)\b/.test(block.slice(0, block.lastIndexOf(' }'))) ? block.replace(/(?<=[^\s{;,]) \}/g, ';}') : block));
}

export const kotlin: LanguageModule = {
  id: 'kotlin',
  extensions: ['.kt', '.kts'],
  parse: {
    package: '@tree-sitter-grammars/tree-sitter-kotlin',
    wasm: 'tree-sitter-kotlin.wasm',
    repair: repairKotlin,
    extract: querySymbols({ queries: QUERIES, separator: '.', doc: jsdocBefore, finish }),
    // 타입 이름도 identifier다 (user_type 안)
    usage: { group: JVM_GROUP, identifierTypes: ['identifier'], sites: ownFirst({ use: useOf, scope: scopeOf, receiver: hasReceiver }) },
    deps: {
      imports: queryImports(QUERIES, kotlinSpecs),
      moduleOf: jvmPackageOf,
      resolve: (_from, spec, ctx) => resolveDeclared(JVM_GROUP, spec, ctx),
      needles: target => [stemOf(target)],
      packageMates: declaredMates(JVM_GROUP),
    } satisfies DepsSupport,
  },
};
