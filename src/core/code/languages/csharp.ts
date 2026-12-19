// C#: 기본 지원(문법 패키지의 tags.scm, DEC-089)에 점이 든 namespace 선언과 using 자리를 보충한다 (queries/csharp.scm).
// using은 경로가 아니라 파일이 선언한 namespace로 푼다 (declared.ts).
import type { Node } from 'web-tree-sitter';
import { declaredMates, resolveDeclared } from './declared.ts';
import { stemOf } from './paths.ts';
import { basic, queryImports } from './query.ts';

const GROUP = 'csharp';

/** 'using A.B;' → 'A.B', 'using static A.B.C;' → 'A.B.C', 'using X = A.B.C;' → 'A.B.C' (별칭 이름은 뺀다) */
function usingSpecs(n: Node): string[] {
  const alias = n.childForFieldName('name');
  const target = n.namedChildren.filter(c => c && c.id !== alias?.id && (c.type === 'qualified_name' || c.type === 'identifier')).at(-1);
  return target ? [target.text] : [];
}

export const csharp = basic('csharp', 'tree-sitter-c-sharp', 'tree-sitter-c_sharp.wasm', ['identifier'], ['.cs'], {
  queries: ['csharp'],
  deps: {
    imports: queryImports(['csharp'], usingSpecs),
    resolve: (_from, spec, ctx) => resolveDeclared(GROUP, spec, ctx),
    needles: target => [stemOf(target)],
    packageMates: declaredMates(GROUP),
  },
});
