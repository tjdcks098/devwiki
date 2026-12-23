// Java: 심볼 규칙은 queries/java.scm. 쿼리로 못 하는 소속·지역 선언 버리기·공개 여부, 맨 이름의 자리 규칙과 import 풀이만 여기 있다.
// import는 경로가 아니라 파일이 선언한 package로 푼다 (declared.ts). Kotlin과 서로 import하므로 같은 묶음(jvm)이다.
import type { Node } from 'web-tree-sitter';
import { declaredMates, JVM_GROUP, jvmPackageOf, resolveDeclared } from './declared.ts';
import { jsdocBefore } from './docs.ts';
import { ownFirst, type BareUse, type NameUse } from './own.ts';
import { stemOf } from './paths.ts';
import { queryImports, querySymbols, type Found } from './query.ts';
import { outOfTime } from '../treesitter.ts';
import type { DepsSupport, LanguageModule } from './types.ts';

const QUERIES = ['java'];

const TYPES = new Set(['class_declaration', 'record_declaration', 'enum_declaration', 'interface_declaration', 'annotation_type_declaration']);
/** 타입과 그 멤버 사이에 끼는 노드. 이 밖의 것이 끼면(메서드 본문, 익명 클래스, enum 값의 몸체) 지역 선언이다 */
const BODIES = new Set(['class_body', 'interface_body', 'enum_body', 'enum_body_declarations', 'annotation_type_body']);

const nameOf = (n: Node) => n.childForFieldName('name')?.text ?? '';
const modifiersOf = (n: Node) => n.namedChildren.find(c => c?.type === 'modifiers')?.children.map(c => c?.type) ?? [];
const isInterface = (n: Node | undefined) => n?.type === 'interface_declaration' || n?.type === 'annotation_type_declaration';

/** 바깥 타입들 (가까운 것부터). 지역 선언이면 null */
function enclosingTypes(n: Node): Node[] | null {
  const out: Node[] = [];
  for (let p = n.parent; p && p.type !== 'program' && !outOfTime(n.tree); p = p.parent) {
    if (TYPES.has(p.type)) out.push(p);
    // 파서가 못 읽은 자리(ERROR)는 지역 선언이라는 뜻이 아니다
    else if (!BODIES.has(p.type) && p.type !== 'ERROR') return null;
  }
  return out;
}

/** 소속을 붙이고, 지역 선언과 상수가 아닌 필드를 버리고, 공개 여부를 정한다. package 선언은 비공개로 둔다 */
function finish(found: Found[]): void {
  const kept = found.filter(({ symbol, node }) => {
    if (symbol.kind === 'module') return true;
    // 품은 타입을 찾는 값은 깊이의 제곱이다
    if (outOfTime(node.tree)) return false;
    const outer = enclosingTypes(node);
    // 자바의 메서드·상수는 늘 타입 안에 있다. 못 읽은 자리(ERROR)에서 타입을 모르면 틀린 이름이 된다
    if (!outer || (!outer.length && node.parent!.type !== 'program' && !TYPES.has(node.type))) return false;
    const mods = modifiersOf(node);
    if (node.type === 'field_declaration' && !(mods.includes('static') && mods.includes('final'))) return false;
    // interface 안의 것은 public을 적지 않아도 공개다
    const open = (n: Node, owner: Node | undefined) => modifiersOf(n).includes('public') || (isInterface(owner) && !modifiersOf(n).includes('private'));
    symbol.exported = [node, ...outer].every((n, i, all) => open(n, all[i + 1]));
    // 생성자는 이름이 클래스와 같아 그대로 두면 'new Order()'가 둘에 맞는다. TypeScript처럼 constructor로 부른다
    if (node.type.endsWith('constructor_declaration')) symbol.name = 'constructor';
    // 소속은 가장 가까운 타입 하나다: 기본 지원 때 색인한 이름('Inner.run')에 건 연결이 끊기지 않게
    symbol.qualifiedName = outer[0] ? `${nameOf(outer[0])}.${symbol.name}` : symbol.name;
    return true;
  });
  found.splice(0, found.length, ...kept);
}

function useOf(n: Node): NameUse | null {
  const p = n.parent;
  if (n.type !== 'identifier' || !p) return null;
  const is = (field: string) => p.childForFieldName(field)?.id === n.id;
  const onThis = () => { const object = p.childForFieldName('object'); return !object || object.type === 'this'; };
  if (p.type === 'method_invocation' && is('name')) return onThis() ? 'call' : null;
  if (p.type === 'field_access' && is('field')) return onThis() ? 'value' : null;
  if (p.type === 'scoped_identifier' || (p.type === 'method_reference' && p.firstChild?.id !== n.id)) return null;
  return is('name') ? 'naming' : 'value';
}

/** 타입 선언 하나가 스스로 둔 메서드 이름이나 필드·enum 값 이름 */
function membersOf(type: Node, use: BareUse): Set<string> {
  const names = new Set<string>();
  const kinds = use === 'call' ? ['method_declaration'] : ['field_declaration', 'constant_declaration', 'enum_constant'];
  const add = (n: Node | null): void => {
    if (n?.type === 'enum_body_declarations') n.namedChildren.forEach(add);
    if (!n || !kinds.includes(n.type)) return;
    // 필드 선언 하나가 이름 여럿을 둘 수 있다 (int a, b;)
    const declarators = n.childrenForFieldName('declarator');
    for (const d of declarators.length ? declarators : [n]) if (d) names.add(nameOf(d));
  };
  type.childForFieldName('body')?.namedChildren.forEach(add);
  // record의 구성 요소는 필드이자 같은 이름의 메서드다
  if (type.type === 'record_declaration') for (const c of type.childForFieldName('parameters')?.namedChildren ?? []) if (c) names.add(nameOf(c));
  return names;
}

/** 'import a.b.C;' → 'a.b.C', 'import a.b.*;' → 'a.b.*', 'import static a.b.C.run;' → 'a.b.C.run' */
function javaSpecs(n: Node): string[] {
  const name = n.namedChildren.find(c => c?.type === 'scoped_identifier' || c?.type === 'identifier');
  if (!name) return [];
  return [n.namedChildren.some(c => c?.type === 'asterisk') ? `${name.text}.*` : name.text];
}

export const java: LanguageModule = {
  id: 'java',
  extensions: ['.java'],
  parse: {
    package: 'tree-sitter-java',
    wasm: 'tree-sitter-java.wasm',
    extract: querySymbols({ queries: QUERIES, separator: '.', doc: jsdocBefore, finish }),
    usage: {
      group: JVM_GROUP,
      identifierTypes: ['identifier', 'type_identifier'],
      sites: ownFirst({
        use: useOf,
        scope: (n, use) => {
          if (!TYPES.has(n.type)) return null;
          const names = membersOf(n, use);
          return { prefix: `${nameOf(n)}.`, has: name => names.has(name.text) };
        },
        receiver: n => n.type === 'object_creation_expression' && n.namedChildren.some(c => c?.type === 'class_body'),
      }),
    },
    deps: {
      imports: queryImports(QUERIES, javaSpecs),
      moduleOf: jvmPackageOf,
      resolve: (_from, spec, ctx) => resolveDeclared(JVM_GROUP, spec, ctx),
      needles: target => [stemOf(target)],
      packageMates: declaredMates(JVM_GROUP),
    } satisfies DepsSupport,
  },
};
