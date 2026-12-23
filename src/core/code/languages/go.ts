// Go: 심볼 규칙은 queries/go.scm. 쿼리로 못 하는 공개 여부(첫 글자), 쓰인 자리의 규칙과 import 풀이만 여기 있다.
// Go 패키지는 디렉터리 하나라서 import는 그 디렉터리의 .go 파일 전부를 가리키고, 같은 디렉터리 파일끼리는 import 없이 쓴다.
import type { Node } from 'web-tree-sitter';
import { goDocBefore } from './docs.ts';
import { goPackages } from './gomod.ts';
import { dirOf, joinRepo } from './paths.ts';
import { queryImports, querySymbols, type Found } from './query.ts';
import type { DepsSupport, LanguageModule, ResolveContext, SiteRules } from './types.ts';

const QUERIES = ['go'];

const isGo = (p: string) => p.endsWith('.go');
const isTest = (p: string) => p.endsWith('_test.go');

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
  const files = ctx.inDir(dir).filter(f => isGo(f) && !isTest(f));
  return files.length ? files : null;
}

/** 파일이 import를 부르는 이름 → 경로. 이름을 적지 않으면 경로의 끝 조각이다 (메이저 판 '/v5'는 뺀다) */
function importNames(root: Node): Map<string, string> {
  const out = new Map<string, string>();
  for (const s of root.descendantsOfType('import_spec')) {
    const path = s?.childForFieldName('path')?.text.slice(1, -1);
    if (path) out.set(s!.childForFieldName('name')?.text ?? path.replace(/\/v\d+$/, '').split('/').at(-1)!, path);
  }
  return out;
}

/** 파일의 함수들이 선언한 지역 이름 (인자·리시버·:=·var·range·select·type switch) */
function localNames(root: Node): Set<string> {
  const names = new Set<string>();
  const types = ['short_var_declaration', 'parameter_declaration', 'variadic_parameter_declaration', 'var_spec', 'range_clause', 'receive_statement', 'type_switch_statement'];
  for (const d of root.descendantsOfType(types)) {
    for (const field of ['left', 'alias']) for (const c of d!.childForFieldName(field)?.namedChildren ?? []) if (c) names.add(c.text);
    for (const c of d!.childrenForFieldName('name')) if (c) names.add(c.text);
  }
  return names;
}

/**
 * Go는 메서드를 늘 값 뒤에 점으로 부르고(x.M()), 다른 패키지의 것은 늘 패키지 이름을 앞에 적는다(store.New()).
 * 그래서 errors.New·http.Handler가 이 패키지의 New·Handler를 가리킬 수 없음을 문법만으로 안다
 */
const SITES: SiteRules = {
  read(root) {
    const imports = importNames(root);
    const locals = localNames(root);
    return n => {
      const p = n.parent;
      if (p?.type === 'selector_expression' && p.childForFieldName('field')?.id === n.id) {
        const operand = p.childForFieldName('operand')!;
        if (operand.type !== 'identifier') return { form: 'member' };
        const spec = imports.get(operand.text);
        const local = locals.has(operand.text);
        // import 이름을 지역 변수가 가리면(url := …; url.String()) 어느 쪽인지 모른다. 어느 쪽에도 없으면 디렉터리와
        // 이름이 다른 패키지(store-v2의 package store)나 패키지 변수다
        if (spec === undefined) return { form: local ? 'member' : 'any' };
        return local ? { form: 'any' } : { form: 'pkg', spec };
      }
      if (p?.type === 'qualified_type' && p.childForFieldName('name')?.id === n.id) {
        const spec = imports.get(p.childForFieldName('package')!.text);
        return spec === undefined ? { form: 'any' } : { form: 'pkg', spec };
      }
      if (n.type === 'field_identifier') return { form: 'field' };
      return { form: imports.has('.') ? 'any' : 'bare' };
    };
  },
  fits(site, from, target, ctx) {
    if (site.form === 'any') return true;
    if (site.form === 'member') return target.kind === 'method';
    if (target.kind === 'method' || site.form === 'field') return false;
    const sameDir = dirOf(from) === dirOf(target.path);
    // 한 파일이 스스로 정의한 이름은 같은 디렉터리의 다른 파일 것일 수 없다: 같은 이름은 빌드나 패키지(p와 p_test)가 다를 때만 함께 있다
    if (site.form === 'bare') return sameDir && (from === target.path || !ctx.symbolsOf(from).has(target.symbol));
    const files = resolveGoImport(site.spec!, ctx) ?? [];
    // 외부 시험 패키지(p_test)는 p를 import하지만, 같은 디렉터리의 export_test.go가 내준 것도 p.X로 부른다
    return files.includes(target.path) || (sameDir && isTest(from) && isTest(target.path) && files.some(f => dirOf(f) === dirOf(from)));
  },
};

export const go: LanguageModule = {
  id: 'go',
  extensions: ['.go'],
  parse: {
    package: 'tree-sitter-go',
    wasm: 'tree-sitter-go.wasm',
    extract: querySymbols({ queries: QUERIES, separator: '.', doc: goDocBefore, owner: receiverType, finish: markExports }),
    usage: { group: 'go', identifierTypes: ['identifier', 'type_identifier', 'field_identifier', 'package_identifier'], sites: SITES },
    deps: {
      imports: queryImports(QUERIES, n => {
        const path = n.childForFieldName('path');
        return path ? [path.text.slice(1, -1)] : [];
      }),
      resolve: (_from, spec, ctx) => resolveGoImport(spec, ctx),
      // 패키지는 디렉터리 이름으로 가리킨다 (import 경로의 끝 조각)
      needles: target => [dirOf(target).split('/').at(-1) ?? ''],
      packageMates: (path, ctx) => ctx.inDir(dirOf(path)).filter(isGo),
      sees: (from, to) => isTest(from) || !isTest(to),
      // 시험 파일은 p와 p_test 두 패키지일 수 있어, 같은 이름이라고 하나로 보지 않는다
      uniqueNames: path => !isTest(path),
    } satisfies DepsSupport,
  },
  packages: goPackages,
};
