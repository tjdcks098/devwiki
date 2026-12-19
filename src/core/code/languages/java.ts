// Java: 기본 지원(문법 패키지의 tags.scm, DEC-089)에 package 선언과 import 자리를 보충한다 (queries/java.scm).
// import는 경로가 아니라 파일이 선언한 package로 푼다 (declared.ts). Kotlin과 서로 import하므로 같은 묶음(jvm)이다.
import type { Node } from 'web-tree-sitter';
import { declaredMates, JVM_GROUP, resolveDeclared } from './declared.ts';
import { stemOf } from './paths.ts';
import { basic, queryImports } from './query.ts';

/** 'import a.b.C;' → 'a.b.C', 'import a.b.*;' → 'a.b.*', 'import static a.b.C.run;' → 'a.b.C.run' */
function javaSpecs(n: Node): string[] {
  const name = n.namedChildren.find(c => c?.type === 'scoped_identifier' || c?.type === 'identifier');
  if (!name) return [];
  return [n.namedChildren.some(c => c?.type === 'asterisk') ? `${name.text}.*` : name.text];
}

export const java = basic('java', 'tree-sitter-java', 'tree-sitter-java.wasm', ['identifier', 'type_identifier'], ['.java'], {
  group: JVM_GROUP,
  queries: ['java'],
  deps: {
    imports: queryImports(['java'], javaSpecs),
    resolve: (_from, spec, ctx) => resolveDeclared(JVM_GROUP, spec, ctx),
    needles: target => [stemOf(target)],
    packageMates: declaredMates(JVM_GROUP),
  },
});
