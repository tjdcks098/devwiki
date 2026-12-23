// TypeScript·TSX·JavaScript: 규칙은 queries/typescript.scm(TS 전용)과 queries/ecmascript.scm(공통)에 있고, 문법(wasm)만 다르다.
import type { Node } from 'web-tree-sitter';
import { jsdocBefore } from './docs.ts';
import { npmPackages, resolveEcma } from './npm.ts';
import { dirOf, stemOf } from './paths.ts';
import { localNames, queryImports, querySymbols, type DecorationRule } from './query.ts';
import { outOfTime } from '../treesitter.ts';
import type { DepsSupport, LanguageModule, NameForm } from './types.ts';

/** TS·JS 문법에서 이름이 나오는 노드. 변수·함수(identifier), 멤버(property_identifier), 타입(type_identifier), 단축 속성({ a }) */
const ECMA_USAGE = {
  group: 'ecmascript',
  identifierTypes: ['identifier', 'property_identifier', 'type_identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern', 'private_property_identifier'],
  forms: { from: ['import_statement', 'variable_declarator', 'assignment_expression', 'object_pattern'], read: ecmaForms },
  unread: ['.vue', '.svelte', '.astro', '.mdx', '.html'],
};

const LITERALS = new Set(['regex', 'string', 'template_string', 'array', 'number', 'true', 'false']);
/** 언어와 실행 환경이 주는 객체. 같은 이름을 import했으면 그쪽이 먼저다 */
const GLOBALS = new Set(['Object', 'Array', 'Promise', 'JSON', 'Math', 'Number', 'String', 'Boolean', 'Symbol', 'Reflect', 'BigInt', 'Intl', 'Date', 'Buffer', 'console', 'process', 'document']);

/** 안의 값을 그대로 내주거나 거기서 이어지는 식: a.b, a!, (a as any), await a */
const WRAPS = new Set(['member_expression', 'non_null_expression', 'parenthesized_expression', 'await_expression', 'as_expression', 'satisfies_expression']);

/** import('./x').then(m => m.f())의 m인가 */
function isLoadedModule(name: string, n: Node): boolean {
  for (let p = n.parent; p && !outOfTime(n.tree); p = p.parent) {
    if (p.type !== 'arrow_function' || !(p.childForFieldName('parameter') ?? p.childForFieldName('parameters'))?.text.split(/\W+/).includes(name)) continue;
    return p.parent?.type === 'arguments' && /^import\(/.test(p.parent.parent?.childForFieldName('function')?.text ?? '');
  }
  return false;
}

const namesIn = (n: Node | null | undefined): string[] => n?.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern']).map(x => x!.text) ?? [];

/** 함수의 매개변수, 블록과 for의 변수 (localNames) */
function declaredIn(scope: Node): string[] | undefined {
  if (scope.type === 'for_in_statement') return namesIn(scope.childForFieldName('left'));
  if (scope.type === 'statement_block' || scope.type === 'program') {
    return scope.namedChildren.filter(c => /^(lexical|variable)_declaration$/.test(c!.type)).flatMap(c => c!.namedChildren.flatMap(d => namesIn(d!.childForFieldName('name'))));
  }
  const parameters = scope.childForFieldName('parameters') ?? scope.childForFieldName('parameter');
  return parameters ? namesIn(parameters) : undefined;
}

/** 있는 함수나 모듈을 담은 객체인가: const api = { run, ...ns, io: ns }. 그 뒤의 api.run()은 자유 함수를 부르는 것일 수 있다 */
function gathers(value: Node): boolean {
  let object = value;
  while (WRAPS.has(object.type) && object.type !== 'member_expression' && object.namedChildren[0]) object = object.namedChildren[0];
  return object.type === 'object' && object.namedChildren.some(c => c?.type === 'spread_element' || c?.type === 'shorthand_property_identifier' || (c?.type === 'pair' && /^(identifier|member_expression)$/.test(c.childForFieldName('value')?.type ?? '')));
}

/** npm 패키지 이름이 될 수 없는 것('./gen', '@/x', '~/x', '$lib/x', '#x'). 풀지 못했어도 저장소 안의 것이다 */
const OWN_SPEC = /^([.~$#]|@\/)/;

/** 이름이 적힌 꼴 */
function ecmaForms(nodes: readonly Node[], unresolved: (spec: string) => boolean): (n: Node) => NameForm | undefined {
  const isOutside = (spec: string) => !OWN_SPEC.test(spec) && unresolved(spec);
  const modules = new Set<string>();
  const imported = new Set<string>();
  const outside = new Set<string>();
  /** 구조 분해로 꺼낸 이름. 그 뒤의 맨 이름은 메서드일 수 있다 */
  const unpacked = new Set<string>();
  for (const n of nodes) {
    if (n.type === 'object_pattern') {
      for (const c of n.namedChildren) unpacked.add((c!.type === 'pair_pattern' ? c!.childForFieldName('key') : c!.type === 'object_assignment_pattern' ? c!.namedChildren[0] : c)!.text);
    } else if (n.type === 'variable_declarator' || n.type === 'assignment_expression') {
      // 시험은 'let m: typeof import('./x')'로 선언만 하고 나중에 불러와 담곤 한다
      const value = n.childForFieldName('value') ?? n.childForFieldName('right') ?? n.childForFieldName('type');
      const spec = value && !value.type.includes('function') ? /\b(?:require|import)\s*\(\s*(?:['"]([^'"]+)['"])?/.exec(value.text) : null;
      const to = n.childForFieldName('name') ?? n.childForFieldName('left');
      if (to?.type === 'identifier' && value && gathers(value)) imported.add(to.text);
      // const { run } = ns: 모듈에서 꺼낸 것이다
      else if (to?.type === 'object_pattern' && value?.type === 'identifier' && (modules.has(value.text) || imported.has(value.text))) namesIn(to).forEach(x => imported.add(x));
      else if (spec && to?.type !== 'member_expression') namesIn(to).forEach(x => (spec[1] !== undefined && isOutside(spec[1]) ? outside : imported).add(x));
    } else {
      const gone = isOutside(ecmaSpecs(n)[0] ?? '');
      for (const c of n.descendantsOfType(['identifier', 'import_specifier'])) {
        if (c!.parent?.type === 'import_specifier') continue;
        const name = (c!.childForFieldName('alias') ?? c!.childForFieldName('name') ?? c!).text;
        (gone ? outside : c!.parent?.type === 'namespace_import' ? modules : imported).add(name);
      }
    }
  }
  for (const name of [...modules, ...imported]) outside.delete(name);
  const isLocal = localNames(declaredIn);
  const byName = (name: string, n: Node): NameForm =>
    modules.has(name) ? { kind: 'module' }
    : imported.has(name) ? { kind: 'value', name, imported: true }
    : (outside.has(name) || GLOBALS.has(name)) && !isLocal(name, n) ? { kind: 'outside' }
    : { kind: 'value', name, imported: false };
  return n => {
    const p = n.parent;
    const is = (field: string) => p!.childForFieldName(field)?.id === n.id;
    if (p?.type === 'member_expression' && is('property')) {
      const on = p.childForFieldName('object')!;
      if (on.type === 'this') return { kind: 'own' };
      if (on.type === 'super') return { kind: 'super' };
      if (LITERALS.has(on.type)) return { kind: 'outside' };
      if (on.type === 'identifier') return isLoadedModule(on.text, n) ? { kind: 'module' } : byName(on.text, n);
      let head = on;
      while (WRAPS.has(head.type)) head = head.childForFieldName('object') ?? head.namedChildren[0]!;
      if (head.type === 'identifier' && outside.has(head.text) && !isLocal(head.text, n)) return { kind: 'outside' };
      const dynamic = head.type === 'call_expression' && /^(?:require|import)$/.test(head.childForFieldName('function')?.text ?? '');
      return { kind: 'value', name: null, imported: dynamic || (head.type === 'identifier' && (modules.has(head.text) || imported.has(head.text))) };
    }
    if ((p?.type === 'nested_type_identifier' && is('name')) || (p?.type === 'nested_identifier' && is('property'))) return byName((p.childForFieldName('module') ?? p.childForFieldName('object'))?.text ?? '', n);
    if (p?.type === 'import_specifier' || (p?.type === 'export_specifier' && p.parent?.parent?.childForFieldName('source'))) return { kind: 'module' };
    if (p?.type === 'jsx_attribute' || (p?.type === 'pair' && is('key'))) return { kind: 'label' };
    // const { pick } = box: 값에서 꺼내는 자리다
    if (n.type === 'shorthand_property_identifier_pattern' || (p?.type === 'pair_pattern' && is('key'))) return { kind: 'value', name: null, imported: imported.has(n.text) };
    return outside.has(n.text) ? { kind: 'outside' } : { kind: 'bare', imported: imported.has(n.text), unpacked: unpacked.has(n.text) };
  };
}

/** JavaScript 문법에는 TS 전용 노드가 없어 TS 쿼리가 컴파일되지 않는다. 그래서 공통 쿼리를 따로 둔다 */
const TS_QUERIES = ['typescript', 'ecmascript'];
const JS_QUERIES = ['ecmascript'];

/** TypeScript 문법은 메서드의 데코레이터만 메서드 앞의 형제로 둔다. 클래스의 것과 JavaScript 문법의 것은 선언 노드 안에 있다 */
const METHOD_DECORATORS: DecorationRule = { type: 'decorator', on: n => n.parent?.type === 'class_body' };

const symbolsOf = (queries: string[], decoration?: DecorationRule) => querySymbols({ queries, separator: '.', doc: jsdocBefore, ...(decoration && { decoration }) });

/** import 자리의 문자열 (import·export … from, import x = require(), import()·require()의 첫 인자) */
function ecmaSpecs(n: Node): string[] {
  const str = n.type === 'call_expression' ? n.childForFieldName('arguments')?.namedChildren[0] : (n.childForFieldName('source') ?? n.namedChildren.find(c => c?.type === 'import_require_clause')?.childForFieldName('source'));
  return str ? [str.text.slice(1, -1)] : [];
}

/** 상대 경로, tsconfig paths 별칭, 저장소 안 패키지(워크스페이스 멤버) 이름을 저장소 안 파일로 푼다 (npm.ts) */
const ECMA_DEPS: Omit<DepsSupport, 'imports'> = {
  resolve: resolveEcma,
  needles(target) {
    const stem = stemOf(target).replace(/\.d$/, '');
    return [stem === 'index' ? stemOf(dirOf(target)) || stem : stem];
  },
};

/** ImportRef.older: import x = require()는 담지 않았다 */
const olderEcmaSpecs = (n: Node) => (n.type === 'import_statement' && !n.childForFieldName('source') ? [] : undefined);

const depsOf = (queries: string[]): DepsSupport => ({ imports: queryImports(queries, ecmaSpecs, olderEcmaSpecs), ...ECMA_DEPS });

export const typescript: LanguageModule = {
  id: 'typescript',
  extensions: ['.ts', '.mts', '.cts'],
  parse: { package: 'tree-sitter-typescript', wasm: 'tree-sitter-typescript.wasm', extract: symbolsOf(TS_QUERIES, METHOD_DECORATORS), usage: ECMA_USAGE, deps: depsOf(TS_QUERIES) },
  packages: npmPackages,
};

export const tsx: LanguageModule = {
  id: 'tsx',
  extensions: ['.tsx'],
  parse: { package: 'tree-sitter-typescript', wasm: 'tree-sitter-tsx.wasm', extract: symbolsOf(TS_QUERIES, METHOD_DECORATORS), usage: ECMA_USAGE, deps: depsOf(TS_QUERIES) },
  packages: npmPackages,
};

export const javascript: LanguageModule = {
  id: 'javascript',
  extensions: ['.js', '.mjs', '.cjs', '.jsx'],
  parse: { package: 'tree-sitter-javascript', wasm: 'tree-sitter-javascript.wasm', extract: symbolsOf(JS_QUERIES), usage: ECMA_USAGE, deps: depsOf(JS_QUERIES) },
  packages: npmPackages,
};
