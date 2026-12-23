// C·C++: 기본 지원(문법 패키지의 tags.scm, DEC-089)에 #include 자리를 보충한다 (queries/include.scm, 풀이는 include.ts).
// 헤더(.h)는 C++ 문법으로 읽는다: C++ 문법이 C 헤더 대부분을 읽고, 확장자만으로는 어느 쪽인지 알 수 없다.
// 서로 include하므로 같은 묶음(c-family)이다.
import type { Node, Tree } from 'web-tree-sitter';
import { doxygenBefore } from './docs.ts';
import { resolveInclude } from './include.ts';
import { posix } from 'node:path';
import { basic, queryImports, type Declared } from './query.ts';
import { outOfTime } from '../treesitter.ts';
import type { DepsSupport, LinkedFunction } from './types.ts';

const GROUP = 'c-family';
/** Objective-C, CUDA, 아두이노, 나눠 둔 템플릿 본문 */
const UNREAD = ['.m', '.mm', '.cu', '.ino', '.inl', '.ipp', '.tpp'];

/** '#include "a/b.h"' → 'a/b.h', '#include <vector>' → '<vector>' (꺾쇠는 남겨 해석 규칙을 가른다) */
function includeSpecs(n: Node): string[] {
  const path = n.childForFieldName('path');
  if (!path) return [];
  if (path.type === 'system_lib_string') return [path.text];
  const content = path.namedChildren.find(c => c?.type === 'string_content');
  return content ? [content.text] : [];
}

/**
 * 타입 이름 앞의 내보내기 매크로('class SIM_API World : public Base {'). 매크로를 펼치지 않는 문법은 이것을 이름이 SIM_API인 클래스를 돌려주는
 * 함수로 읽어, 클래스 이름과 멤버의 소속을 모두 잃는다. 이름 뒤에 본문이 오는 것만 본다: 'enum COLOR kind : 8;'은 비트 필드다.
 * 상속 목록의 길이를 묶는다: 본문이 없는 글에서 class마다 파일 끝까지 훑으면 길이의 제곱으로 느려진다
 */
const MACRO = String.raw`[A-Z][A-Z0-9_]*(?:\([^()\n]*\))?`;
const EXPORT_MACRO = new RegExp(String.raw`\b(class|struct|union|enum(?:[ \t]+(?:class|struct))?)([ \t]+)(${MACRO}(?:[ \t]+${MACRO})*)(?=\s+(?!final\b)[A-Za-z_]\w*(?:::\w+)*(?:<[^<>;{}]{0,4000}>)?(?:\s+final)?\s*(?::(?!:)[^;{}]{0,4000})?\{)`, 'g');
/** 'struct POINT origin {0, 0};'의 초기값. 클래스 본문은 비었거나 ';'이 있다 */
const INITIALIZER = /\{\s*[^\s;{}][^;{}]*\}/y;

/**
 * 타입·template·이름 공간 선언 앞에 홀로 선 매크로 줄('FMT_BEGIN_NAMESPACE'). 문법은 이것을 뒤 선언의 타입으로 읽어 그 타입과 멤버의 소속을 잃고, 뒤가 template이면 수천 줄을 함께 잃는다.
 * 사이의 빈 줄과 주석을 건너며, 그 길이를 묶는다
 */
const MACRO_LINE = /^[ \t]*[A-Z][A-Z0-9_]*[ \t]*$(?=(?:\s|\/\/[^\n]*\n|\/\*(?:[^*]|\*(?!\/)){0,4000}\*\/){0,4000}(?:template\s*<|(?:class|struct|enum|union|namespace|using|typedef)\s))/gm;
/** Unreal enum 값의 꾸밈('Idle UMETA(DisplayName = "Idle"),'). 둘 이상이면 그 enum을 놓친다 */
const ENUMERATOR_META = /\bUMETA\((?:"(?:[^"\\\n]|\\.)*"|[^()"\n])*\)/g;

/** 내보내기 매크로와 홀로 선 매크로 줄, enum 값의 꾸밈을 같은 길이의 빈칸으로 가린다 */
function maskExportMacros(source: string): string {
  const blank = (s: string) => ' '.repeat(s.length);
  return source.replace(MACRO_LINE, blank).replace(ENUMERATOR_META, blank).replace(EXPORT_MACRO, (whole, keyword: string, gap: string, macros: string, at: number) => {
    INITIALIZER.lastIndex = source.indexOf('{', at);
    return !keyword.startsWith('enum') && INITIALIZER.test(source) ? whole : keyword + gap + ' '.repeat(macros.length);
  });
}

const CONTINUED = /\\\r?$/;
const CONDITION = /^[ \t]*#[ \t]*(if|ifdef|ifndef|elif|elifdef|elifndef|else|endif)\b/;
/** 글자와 주석 밖의 괄호. 닫지 않은 따옴표는 줄 끝까지 삼킨다: 다시 앞에서부터 찾으면 한 줄짜리 긴 글에서 제곱으로 느려진다. 홑따옴표는 숫자의 자릿수 구분(1'000)이기도 해 짧은 것만 글자로 본다 */
const BRACES = /"(?:[^"\\\n]|\\[^])*"?|'(?:[^'\\\n]|\\.){1,12}'|\/\/.*|\/\*(?:[^]*?\*\/|[^]*)|[{}]/g;
/** 이보다 깊게 겹친 '#if'는 고치지 않는다 (C 표준이 보장하는 깊이는 63). 겹칠 때마다 안쪽 글을 다시 본다 */
const DEEPEST_CONDITION = 64;

/** 짝 없는 괄호만 지운다: 여는 것은 ';'로('if (y) {' → 'if (y) ;'), 닫는 것은 뒤의 else와 함께 빈칸으로 */
function unpairBraces(text: string): string {
  const open: number[] = [];
  const out = text.split('');
  for (const m of text.matchAll(BRACES)) {
    if (m[0] === '{') open.push(m.index);
    else if (m[0] === '}' && open.pop() === undefined) {
      const end = m.index + /^\}(?:\s*else\b)?/.exec(text.slice(m.index, m.index + 200))![0].length;
      for (let i = m.index; i < end; i++) if (out[i] !== '\n') out[i] = ' ';
    }
  }
  for (const at of open) out[at] = ';';
  return out.join('');
}

/**
 * 갈래마다 괄호를 따로 여닫은 조건부 묶음('#ifdef A / if (x) { / #else / if (y) { / #endif')은 첫 갈래의 괄호만 남긴다. 문법은 두 갈래를 모두 읽어 괄호 짝을 잃고,
 * 그 함수를 놓치거나 뒤의 함수를 모두 그 본문으로 읽는다. 다른 갈래를 통째로 가리지는 않는다: 거기서만 부르는 이름이 쓰인 곳에서 사라진다. 갈래마다 짝이 맞는 묶음은 그대로 둔다
 */
function repairBranches(source: string): string {
  const lines = source.split('\n');
  const groups: { marks: number[]; depth: number; split: boolean; first?: number }[] = [];
  /** '#…' 줄을 이어 쓴 줄('\')까지 */
  const blank = (at: number) => {
    for (let i = at, more = true; more && i < lines.length; i++) {
      more = CONTINUED.test(lines[i]!);
      lines[i] = ' '.repeat(lines[i]!.length);
    }
  };
  let inMacro = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const word = inMacro ? undefined : CONDITION.exec(line)?.[1];
    const group = groups.at(-1);
    if (word?.startsWith('if')) groups.push({ marks: [i], depth: 0, split: false });
    else if (word && group) {
      group.marks.push(i);
      group.split ||= group.depth !== 0;
      group.first ??= group.depth;
      group.depth = 0;
      if (word === 'endif') {
        groups.pop();
        if (group.split && groups.length < DEEPEST_CONDITION) {
          for (const at of group.marks) blank(at);
          for (const [n, at] of group.marks.slice(1, -1).entries()) {
            const to = group.marks[n + 2]!;
            for (const [k, l] of unpairBraces(lines.slice(at, to).join('\n')).split('\n').entries()) lines[at + k] = l;
          }
        }
        const outer = groups.at(-1);
        if (outer) outer.depth += group.first;
      }
    } else if (group && !inMacro && !/^[ \t]*#/.test(line)) {
      for (const [c] of line.matchAll(BRACES)) {
        if (c !== '{' && c !== '}') continue;
        group.depth += c === '{' ? 1 : -1;
        group.split ||= group.depth < 0;
      }
    }
    inMacro = (inMacro || /^[ \t]*#/.test(line)) && CONTINUED.test(line);
  }
  return lines.join('\n');
}

const MACRO_NAME = /^[A-Z][A-Z0-9_]*$/;

/** 세미콜론 없이 쓰는 매크로 줄(Unreal의 GENERATED_BODY(), UFUNCTION(…))인가. 반환 타입 없는 대문자 이름이고 그 클래스의 생성자가 아니다 */
function isBareMacro(declaration: Node, name: Node): boolean {
  if (declaration.type !== 'declaration' || declaration.childForFieldName('type') || !MACRO_NAME.test(name.text)) return false;
  return declaration.parent?.parent?.childForFieldName('name')?.text !== name.text;
}

/**
 * 앞뒤로 매크로가 붙은 함수('LIB_API void stop(void) NOEXCEPT;')의 선언 전체. 매크로를 펼치지 않는 문법은 끝 매크로를 선언한 이름으로 보고 진짜 함수를 그 앞의 ERROR로 둔다.
 * 끝 매크로 바로 앞의 것만 본다. 그 앞에 문장이나 본문이 끼면 여러 선언을 뭉뚱그려 잘못 읽은 것이다
 */
function unreadHead(declarator: Node): Node | undefined {
  const error = declarator.parent;
  const holder = error?.type === 'ERROR' ? error.parent : null;
  if (!error || !holder || !FUNCTION_DECLARATIONS.has(holder.type) || error.lastNamedChild?.id !== declarator.id) return undefined;
  const last = holder.childForFieldName('declarator')?.text.split('(')[0]!.trim() ?? '';
  return MACRO_NAME.test(last) && !/[{;]/.test(holder.text.slice(0, error.endIndex - holder.startIndex)) ? holder : undefined;
}

/** 그 끝 매크로에 인자가 있어('RELEASES(lock)') 함수로 읽힌 것인가 */
const isTrailingMacro = (declaration: Node, declarator: Node): boolean =>
  declaration.children.some(c => c?.type === 'ERROR' && c.startIndex < declarator.startIndex && c.namedChildren.some(d => d?.type === 'function_declarator'));

/** 매크로가 붙은 생성자('LIB_API Point(int a) : x(a), y(a) { }')의 초기화 목록에 든 멤버인가. 문법은 이것을 비트 필드 뒤에 이어 선언한 함수로 읽는다 */
const isMemberInit = (declaration: Node, declarator: Node): boolean =>
  declaration.children.some(c => c?.type === 'bitfield_clause' && c.startIndex < declarator.startIndex);

/** 이름과 선언 사이에 끼는 노드: 포인터·참조를 돌려주는 함수('T *f()'), 함수 포인터를 돌려주는 함수('int (*f(void))(int)') */
const DECLARATORS = new Set(['pointer_declarator', 'reference_declarator', 'parenthesized_declarator', 'array_declarator', 'function_declarator', 'attributed_declarator']);
const FUNCTION_DECLARATIONS = new Set(['function_definition', 'declaration', 'field_declaration']);
/** 함수 안에 있으면 지역 선언인 것 (본문이 있는 타입과 함수는 넣지 않는다: 문법이 앞을 잘못 읽어 블록에 든 진짜 선언일 수 있다) */
const LOCAL_DECLARATIONS = new Set(['declaration', 'alias_declaration', 'type_definition', 'preproc_def', 'preproc_function_def']);
const TYPE_SPECIFIERS = new Set(['class_specifier', 'struct_specifier', 'union_specifier', 'enum_specifier']);
/** 오류가 난 자리에서 문법이 함수 이름이나 반환 타입으로 읽는 예약어 */
const STATEMENTS = new Set(['if', 'else', 'for', 'while', 'do', 'switch', 'case', 'return', 'sizeof']);

/** 'Store::add' → 'Store', 'sim::Store::add' → 'Store', 'Pool<T>::get' → 'Pool'. 이름 바로 앞의 소속만 쓴다 (클래스 안 선언의 'Class.name'과 같게) */
function scopeOf(name: Node): string | undefined {
  const inner = name.parent?.type === 'template_function' ? name.parent : name;
  const scope = inner.parent && scopeNode(inner.parent);
  return (scope?.type === 'template_type' ? scope.childForFieldName('name') : scope)?.text;
}

/**
 * qualified_identifier의 소속. 매크로가 낀 선언('void WINAPI entry()', 'LIB_API lib_result start()')에서 문법은 이름 앞의 매크로나 반환 타입을 '::'이 빠진
 * 소속으로 읽고, 진짜 소속이 있으면('void WINAPI Store::put()') 그것을 ERROR로 둔다
 */
function scopeNode(qualified: Node): Node | null {
  if (qualified.type !== 'qualified_identifier' || qualified.children.some(c => c?.type === '::' && c.isMissing)) return null;
  return qualified.children.find(c => c?.type === 'ERROR')?.namedChildren.at(-1) ?? qualified.childForFieldName('scope');
}

const namespaces = new WeakMap<Tree, ReadonlySet<string>>();

/** 이 파일이 이름 공간으로 쓰는 이름들: 'namespace a::b {', 'using namespace a::b;', 'namespace fs = …' */
function namespacesOf(node: Node): ReadonlySet<string> {
  let names = namespaces.get(node.tree);
  if (!names) {
    const nodes = node.tree.rootNode.descendantsOfType(['namespace_definition', 'namespace_alias_definition', 'using_declaration']);
    names = new Set(nodes.flatMap(n => {
      if (!n) return [];
      const target = n.type !== 'using_declaration' ? n.childForFieldName('name') : n.children.some(c => c?.type === 'namespace') ? n.namedChildren[0] : null;
      return target?.text.match(/\w+/g) ?? [];
    }));
    namespaces.set(node.tree, names);
  }
  return names;
}

/** 이 함수 이름 앞의 소속이 클래스가 아니라 이름 공간인가 */
function inNamespace(name: Node, owner: string): boolean {
  if (!namespacesOf(name).has(owner)) return false;
  // 'void Engine::Engine::run()'이나 'namespace Engine { void Engine::run() }'의 마지막 Engine은 이름 공간과 이름이 같은 클래스다
  const outer = qualifiersOf(name).slice(0, -1);
  for (let p = name.parent; p && !outOfTime(name.tree); p = p.parent) if (p.type === 'namespace_definition') outer.push(...(p.childForFieldName('name')?.text.split('::') ?? []));
  return !outer.includes(owner);
}

/** 감싼 문장 블록 가운데 가장 바깥 것 */
function outermostBlock(node: Node): Node | undefined {
  let outermost: Node | undefined;
  for (let p = node.parent; p && !outOfTime(node.tree); p = p.parent) if (p.type === 'compound_statement') outermost = p;
  return outermost;
}

/**
 * 감싼 함수가 심볼이 아니어서 최상위로 보이는 지역 선언인가. 매크로로 시작하는 블록('TEST_CASE("…") {')은 함수로 읽히지 않고, 변환 연산자는 심볼로 뽑지 않는다.
 * 원형은 함수 정의의 본문에 있어도 남긴다: 가리지 못한 내보내기 매크로('class yyjson_api Doc {')가 붙은 클래스를 문법이 함수로 읽어, 멤버의 선언이 거기 든다
 */
function isLocal(node: Node): boolean {
  if (!LOCAL_DECLARATIONS.has(node.type)) return false;
  const block = outermostBlock(node);
  return block !== undefined && (node.type !== 'declaration' || node.childForFieldName('declarator')?.type === 'init_declarator' || block.parent?.type !== 'function_definition');
}

/**
 * tags.scm은 함수의 선언자만 잡으므로 정의·원형 전체로 넓힌다. template<…>도 선언의 일부다.
 * 인자로 받는 함수('int cb(int)')와 본문 없이 이름만 쓴 타입('class A;', 'enum E mode')은 선언이 아니라 버린다
 */
function declarationOf(definition: Node, name: Node): Declared | undefined {
  let node = definition;
  if (definition.type === 'function_declarator') {
    let up = node.parent;
    while (up && DECLARATORS.has(up.type) && !outOfTime(node.tree)) {
      node = up;
      up = up.parent;
    }
    const holder = STATEMENTS.has(name.text) ? undefined : unreadHead(node);
    if (holder) node = holder;
    else {
      if (!up || !FUNCTION_DECLARATIONS.has(up.type)) return undefined;
      node = up;
      if (isBareMacro(node, name) || isTrailingMacro(node, definition) || isMemberInit(node, definition)) return undefined;
    }
  } else if (name.parent && TYPE_SPECIFIERS.has(name.parent.type) && !name.parent.childForFieldName('body')) return undefined;
  if (isLocal(node)) return undefined;
  // 생성자의 초기화 목록(': id_(id)')은 시그니처가 아니라 본문이다
  const body = node.namedChildren.find(c => c?.type === 'field_initializer_list') ?? node.childForFieldName('body');
  const owner = scopeOf(name);
  const topLevel = isSwallowed(node, name) && { topLevel: true as const };
  for (let up = node.parent; up?.type === 'template_declaration' && !outOfTime(node.tree); up = up.parent) node = up;
  // 'void sim::step()'은 클래스 멤버와 꼴이 같다. 이 파일이 sim을 이름 공간으로 쓰면 헤더의 원형처럼 소속 없는 함수다
  if (name.parent?.type === 'qualified_identifier' && (!owner || inNamespace(name, owner))) return { node, kind: 'function', ...topLevel, ...(body && { body }) };
  return { node, ...topLevel, ...(body && { body }), ...(owner && { owner }) };
}

/**
 * 읽지 못한 자리가 있는 함수의 본문에 든 함수 정의인가. C·C++는 함수 안의 정의를 허용하지 않는다: 괄호를 닫는 매크로나 인라인 어셈블리에서 문법이 괄호 짝을 잃고,
 * 그 뒤의 함수를 모두 앞 함수의 본문으로 읽은 것이다. 지역 클래스의 멤버는 지역 선언이고, 함수 꼴로 읽힌 문장('FOREACH(x) {', 'else if (x) {', 'CHECK(ready(x)) {', 매크로 줄 둘)은 정의가 아니다
 */
function isSwallowed(definition: Node, name: Node): boolean {
  const type = definition.childForFieldName('type');
  if (definition.type !== 'function_definition' || !type || definition.childForFieldName('declarator')?.type === 'parenthesized_declarator') return false;
  if (MACRO_NAME.test(name.text) || [name.text, type.text].some(w => STATEMENTS.has(w))) return false;
  for (let p = definition.parent; p && !outOfTime(definition.tree); p = p.parent) {
    if (TYPE_SPECIFIERS.has(p.type) || p.type === 'lambda_expression') return false;
    if (p.type === 'function_definition') return p.hasError;
  }
  return false;
}

/** 이름 앞에 적은 소속: 'sim::Pool<T>::get' → ['sim', 'Pool'] */
function qualifiersOf(name: Node): string[] {
  const out: string[] = [];
  for (let n = name.parent; n && (n.type === 'qualified_identifier' || n.type === 'template_function') && !outOfTime(name.tree); n = n.parent) {
    if (n.type === 'template_function') continue;
    const scope = scopeNode(n);
    // 'API std::string text()'의 std는 반환 타입의 것이다
    if (!scope) break;
    out.unshift(...scope.text.replace(/<.*>/s, '').split('::').filter(Boolean));
  }
  return out;
}

function linkedFunctions(root: Node): LinkedFunction[] {
  return root.descendantsOfType('function_declarator').flatMap(d => {
    let name = d?.childForFieldName('declarator');
    while (name?.type === 'qualified_identifier' || name?.type === 'template_function') name = name.childForFieldName('name');
    const declared = d && name && declarationOf(d, name);
    if (!declared) return [];
    const outer: string[] = [];
    let inClass = false;
    let owner = declared.owner;
    for (let p = declared.node.parent; p && !outOfTime(root.tree); p = p.parent) {
      if (p.type !== 'namespace_definition' && !TYPE_SPECIFIERS.has(p.type)) continue;
      const scope = p.childForFieldName('name');
      if (!scope) return [];
      const names = scope.text.replace(/<.*>/s, '').split('::');
      if (p.type !== 'namespace_definition') {
        inClass = true;
        owner ??= names.at(-1);
      }
      outer.unshift(...names);
    }
    const explicit = qualifiersOf(name!);
    // 클래스 안의 static은 멤버라는 뜻이고, 밖의 static은 이 파일에서만 부른다는 뜻이다
    let holder = declared.node;
    while (holder.type === 'template_declaration') holder = holder.namedChildren.at(-1)!;
    if (!inClass && holder.namedChildren.some(c => c?.type === 'storage_class_specifier' && c.text === 'static')) return [];
    return [{ symbol: owner ? `${owner}.${name!.text}` : name!.text, path: [...outer, ...explicit, name!.text].join('.'), exact: !inClass && !explicit.length, hasBody: holder.type === 'function_definition' }];
  });
}

/** 이 파일이 include한 것과, 이어서 그것이 include한 것. #include는 글을 그대로 붙이므로 건너 include한 헤더의 이름도 쓴다 */
function includeReach(path: string, targetsOf: (path: string) => ReadonlySet<string>): ReadonlySet<string> {
  const seen = new Set<string>();
  const queue = [...targetsOf(path)];
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...targetsOf(next));
  }
  return seen;
}

const DEPS: DepsSupport = {
  imports: queryImports(['include'], includeSpecs),
  resolve: resolveInclude,
  needles: target => [posix.basename(target)],
  reachable: (path, _ctx, targetsOf) => includeReach(path, targetsOf),
  functions: linkedFunctions,
};

/** 'extern "C" int f();'의 주석은 감싼 선언 위에 있다 */
const docOf = (declaration: Node) => doxygenBefore(declaration.parent?.type === 'linkage_specification' ? declaration.parent : declaration);

export const cpp = basic(
  'cpp',
  'tree-sitter-cpp',
  'tree-sitter-cpp.wasm',
  ['identifier', 'type_identifier', 'field_identifier', 'namespace_identifier'],
  ['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx', '.h'],
  { group: GROUP, queries: ['c', 'cpp', 'include'], declaration: declarationOf, doc: docOf, mask: maskExportMacros, repair: repairBranches, classNamedConstructors: true, deps: DEPS, unread: UNREAD },
);

export const c = basic('c', 'tree-sitter-c', 'tree-sitter-c.wasm', ['identifier', 'type_identifier', 'field_identifier'], ['.c'], { group: GROUP, queries: ['c', 'include'], declaration: declarationOf, doc: docOf, repair: repairBranches, deps: DEPS, unread: UNREAD });
