// C#: 기본 지원(문법 패키지의 tags.scm, DEC-089)에 점이 든 namespace 선언과 using 자리를 보충한다 (queries/csharp.scm).
// using은 경로가 아니라 파일이 선언한 namespace로 푼다 (declared.ts).
import type { Node } from 'web-tree-sitter';
import { declaredMates, outerMates, resolveDeclared } from './declared.ts';
import { xmlDocBefore } from './docs.ts';
import { stemOf } from './paths.ts';
import { basic, queryImports } from './query.ts';
import { outOfTime } from '../treesitter.ts';

const GROUP = 'csharp';

/** 'using A.B;' → 'A.B', 'using static A.B.C;' → 'A.B.C', 'using X = A.B.C;' → 'A.B.C' (별칭 이름은 뺀다) */
function usingSpecs(n: Node): string[] {
  const alias = n.childForFieldName('name');
  const target = n.namedChildren.filter(c => c && c.id !== alias?.id && (c.type === 'qualified_name' || c.type === 'identifier')).at(-1);
  return target ? [target.text] : [];
}

const HIDDEN = new Set(['private', 'internal', 'protected', 'file']);
/** 시험 실행기(NUnit·xUnit·MSTest·Unity)만 부르는 메서드의 속성 */
const TEST_ATTRIBUTE = /^(?:Unity)?(?:Test|TestCase|TestCaseSource|TestMethod|DataTestMethod|Fact|Theory|SetUp|TearDown|OneTimeSetUp|OneTimeTearDown|TestInitialize|TestCleanup|ClassInitialize|ClassCleanup)$/;

/**
 * public이고 감싼 타입도 모두 public이면 공개다. 인터페이스 멤버는 적지 않아도 public이다.
 * 시험 메서드는 public이어야 돌지만 다른 코드가 부르는 것이 아니라 비공개로 둔다: 그러지 않으면 이름이 곧 설명인 시험 수백 개를 설명 작업이 고른다
 */
function isPublic(declaration: Node): boolean {
  const attributes = declaration.namedChildren.filter(c => c?.type === 'attribute_list').flatMap(l => l!.namedChildren);
  if (attributes.some(a => TEST_ATTRIBUTE.test(a?.childForFieldName('name')?.text.split('.').at(-1)?.replace(/Attribute$/, '') ?? ''))) return false;
  let inner = true;
  for (let n: Node | null = declaration; n && !n.type.endsWith('namespace_declaration') && !outOfTime(declaration.tree); n = n.parent) {
    if (!n.type.endsWith('_declaration')) continue;
    const words = n.children.filter(c => c?.type === 'modifier').map(c => c!.text);
    const implied = inner && n.parent?.parent?.type === 'interface_declaration' && !words.some(w => HIDDEN.has(w));
    if (!words.includes('public') && !implied) return false;
    inner = false;
  }
  // 최상위 문장 파일(Program.cs)의 함수는 어느 타입에도 들지 않는 지역 함수라 다른 파일이 부를 수 없다
  return !inner;
}

export const csharp = basic('csharp', 'tree-sitter-c-sharp', 'tree-sitter-c_sharp.wasm', ['identifier'], ['.cs'], {
  queries: ['csharp'],
  doc: xmlDocBefore,
  exported: isPublic,
  classNamedConstructors: true,
  unread: ['.razor', '.cshtml', '.xaml'],
  deps: {
    imports: queryImports(['csharp'], usingSpecs),
    resolve: (_from, spec, ctx) => resolveDeclared(GROUP, spec, ctx),
    needles: target => [stemOf(target)],
    packageMates: declaredMates(GROUP),
    reachable: outerMates(GROUP),
  },
});
