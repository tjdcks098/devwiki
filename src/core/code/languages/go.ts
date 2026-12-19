// Go: 심볼 규칙은 queries/go.scm. 쿼리로 못 하는 공개 여부(첫 글자)와 import 풀이만 여기 있다.
// Go 패키지는 디렉터리 하나라서 import는 그 디렉터리의 .go 파일 전부를 가리키고, 같은 디렉터리 파일끼리는 import 없이 쓴다.
import type { Node } from 'web-tree-sitter';
import { goDocBefore } from './docs.ts';
import { goPackages } from './gomod.ts';
import { dirOf, joinRepo } from './paths.ts';
import { queryImports, querySymbols, type Found } from './query.ts';
import type { DepsSupport, LanguageModule, ResolveContext } from './types.ts';

const QUERIES = ['go'];

const isGo = (p: string) => p.endsWith('.go');

/** 리시버 타입 이름: '*Store' → 'Store', 'Store[T]' → 'Store' */
function receiverType(type: Node): string | undefined {
  if (type.type === 'pointer_type') return type.namedChildren[0] ? receiverType(type.namedChildren[0]) : undefined;
  if (type.type === 'generic_type') {
    const base = type.childForFieldName('type');
    return base ? receiverType(base) : undefined;
  }
  return type.type === 'type_identifier' ? type.text : undefined;
}

const isUpper = (name: string) => /^\p{Lu}/u.test(name);

/** 대문자로 시작하는 이름이 패키지 밖에 공개된다. 메서드는 자기 이름과 타입 이름이 모두 대문자일 때 공개로 본다 */
function markExports(found: Found[]): void {
  for (const { symbol } of found) {
    const dot = symbol.qualifiedName.lastIndexOf('.');
    const owner = symbol.kind === 'method' && dot > 0 ? symbol.qualifiedName.slice(0, dot) : undefined;
    symbol.exported = isUpper(symbol.name) && (owner === undefined || isUpper(owner));
  }
}

/** 'example.com/m/sub' → 모듈 경로가 가장 길게 맞는 go.mod 모듈의 sub 디렉터리 .go 파일 (_test.go 제외). 표준 라이브러리·외부 모듈은 null */
export function resolveGoImport(spec: string, ctx: ResolveContext): readonly string[] | null {
  let best: { dir: string; name: string } | undefined;
  for (const p of ctx.packages.packages) {
    if (p.ecosystem !== 'go' || (spec !== p.name && !spec.startsWith(`${p.name}/`))) continue;
    if (!best || p.name.length > best.name.length) best = p;
  }
  if (!best) return null;
  const dir = joinRepo(best.dir, spec.slice(best.name.length + 1));
  const files = ctx.inDir(dir).filter(f => isGo(f) && !f.endsWith('_test.go'));
  return files.length ? files : null;
}

export const go: LanguageModule = {
  id: 'go',
  extensions: ['.go'],
  parse: {
    package: 'tree-sitter-go',
    wasm: 'tree-sitter-go.wasm',
    extract: querySymbols({ queries: QUERIES, separator: '.', doc: goDocBefore, owner: receiverType, finish: markExports }),
    usage: { group: 'go', identifierTypes: ['identifier', 'type_identifier', 'field_identifier', 'package_identifier'] },
    deps: {
      imports: queryImports(QUERIES, n => {
        const path = n.childForFieldName('path');
        return path ? [path.text.slice(1, -1)] : [];
      }),
      resolve: (_from, spec, ctx) => resolveGoImport(spec, ctx),
      // 패키지는 디렉터리 이름으로 가리킨다 (import 경로의 끝 조각)
      needles: target => [dirOf(target).split('/').at(-1) ?? ''],
      packageMates: (path, ctx) => ctx.inDir(dirOf(path)).filter(isGo),
    } satisfies DepsSupport,
  },
  packages: goPackages,
};
