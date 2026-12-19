// Kotlin: 심볼 규칙은 queries/kotlin.scm. 쿼리로 못 하는 공개 여부와 import 풀이만 여기 있다.
// import는 경로가 아니라 파일이 선언한 package로 푼다 (declared.ts). Java와 서로 import하므로 같은 묶음(jvm)이다.
import type { Node } from 'web-tree-sitter';
import { declaredMates, JVM_GROUP, resolveDeclared } from './declared.ts';
import { jsdocBefore } from './docs.ts';
import { stemOf } from './paths.ts';
import { queryImports, querySymbols, type Found } from './query.ts';
import type { DepsSupport, LanguageModule } from './types.ts';

const QUERIES = ['kotlin'];

/** private·internal·protected가 붙으면 모듈 밖에서 쓰지 못한다. 아무것도 없거나 public이면 공개다 */
function visible(node: Node): boolean {
  const modifiers = node.namedChildren.find(c => c?.type === 'modifiers');
  const vis = modifiers?.namedChildren.find(c => c?.type === 'visibility_modifier')?.text;
  return vis === undefined || vis === 'public';
}

/** 멤버는 자기와 소속 클래스가 모두 공개일 때 공개다. package 선언은 코드가 아니라 비공개로 둔다 (설명 작업이 고르지 않게) */
function markExports(found: Found[]): void {
  const topLevel = new Map<string, boolean>();
  for (const f of found) {
    if (f.symbol.kind === 'method') continue;
    f.symbol.exported = f.symbol.kind !== 'module' && visible(f.node);
    topLevel.set(f.symbol.name, f.symbol.exported);
  }
  for (const f of found) {
    if (f.symbol.kind !== 'method') continue;
    const owner = f.symbol.qualifiedName.slice(0, -(f.symbol.name.length + 1));
    f.symbol.exported = (topLevel.get(owner) ?? false) && visible(f.node);
  }
}

/** 'import a.b.C' → 'a.b.C', 'import a.b.*' → 'a.b.*', 'import a.b.C as D' → 'a.b.C' */
function kotlinSpecs(n: Node): string[] {
  const name = n.namedChildren.find(c => c?.type === 'qualified_identifier' || c?.type === 'identifier');
  if (!name) return [];
  return [/\.\s*\*\s*$/.test(n.text) ? `${name.text}.*` : name.text];
}

export const kotlin: LanguageModule = {
  id: 'kotlin',
  extensions: ['.kt', '.kts'],
  parse: {
    package: '@tree-sitter-grammars/tree-sitter-kotlin',
    wasm: 'tree-sitter-kotlin.wasm',
    extract: querySymbols({ queries: QUERIES, separator: '.', doc: jsdocBefore, finish: markExports }),
    // 타입 이름도 identifier다 (user_type 안)
    usage: { group: JVM_GROUP, identifierTypes: ['identifier'] },
    deps: {
      imports: queryImports(QUERIES, kotlinSpecs),
      resolve: (_from, spec, ctx) => resolveDeclared(JVM_GROUP, spec, ctx),
      needles: target => [stemOf(target)],
      packageMates: declaredMates(JVM_GROUP),
    } satisfies DepsSupport,
  },
};
