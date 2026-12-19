// Python: 심볼 규칙은 queries/python.scm. 쿼리로 못 하는 공개 여부(__all__)와 import 풀이만 여기 있다.
import type { Node } from 'web-tree-sitter';
import { docstringOf } from './docs.ts';
import { dirOf, joinRepo, stemOf } from './paths.ts';
import { queryImports, querySymbols, type Found } from './query.ts';
import type { LanguageModule } from './types.ts';

const QUERIES = ['python'];

export const python: LanguageModule = {
  id: 'python',
  extensions: ['.py'],
  parse: {
    package: 'tree-sitter-python',
    wasm: 'tree-sitter-python.wasm',
    extract: querySymbols({ queries: QUERIES, separator: '.', doc: (_definition, decl) => docstringOf(decl), finish: markExports }),
    // 속성 접근(a.b)의 b도 identifier다
    usage: { group: 'python', identifierTypes: ['identifier'] },
    deps: {
      imports: queryImports(QUERIES, pythonSpecs),
      resolve: (from, spec, ctx) => resolvePythonModule(from, spec, ctx.has),
      // 패키지(__init__.py)는 디렉터리 이름으로 가리킨다
      needles: target => [stemOf(target) === '__init__' ? stemOf(dirOf(target)) : stemOf(target)],
    },
  },
};

/** 밑줄로 시작하면 모듈·클래스 안에서만 쓰는 이름이다. __init__ 같은 특수 메서드는 밖에서 쓰므로 공개다 */
const isPrivateName = (name: string) => name.startsWith('_') && !/^__\w+__$/.test(name);

/**
 * 최상위 이름은 __all__이 있으면 그 목록, 없으면 밑줄로 시작하지 않는 이름이 공개다.
 * 메서드는 클래스가 공개이고 자기 이름이 밑줄로 시작하지 않을 때 공개다
 */
function markExports(found: Found[], root: Node): void {
  const all = dunderAll(root);
  const topLevel = new Map<string, boolean>();
  for (const { symbol } of found) {
    if (symbol.kind === 'method') continue;
    symbol.exported = all ? all.has(symbol.name) : !isPrivateName(symbol.name);
    topLevel.set(symbol.name, symbol.exported);
  }
  for (const { symbol } of found) {
    if (symbol.kind !== 'method') continue;
    const owner = symbol.qualifiedName.slice(0, -(symbol.name.length + 1));
    symbol.exported = (topLevel.get(owner) ?? false) && !isPrivateName(symbol.name);
  }
}

/** 최상위의 '__all__ = [...]'·'__all__ += [...]'에 적힌 이름. 없으면 undefined */
function dunderAll(root: Node): Set<string> | undefined {
  let names: Set<string> | undefined;
  for (const stmt of root.namedChildren) {
    const assign = stmt.type === 'expression_statement' ? stmt.namedChildren[0] : undefined;
    if (!assign || (assign.type !== 'assignment' && assign.type !== 'augmented_assignment')) continue;
    if (assign.childForFieldName('left')?.text !== '__all__') continue;
    const right = assign.childForFieldName('right');
    if (right?.type !== 'list' && right?.type !== 'tuple') continue;
    names ??= new Set();
    for (const item of right.namedChildren) {
      if (item.type === 'string') names.add(item.namedChildren.filter(c => c.type === 'string_content').map(c => c.text).join(''));
    }
  }
  return names;
}

/**
 * import 자리 하나의 대상들. 'from a.b import c, d' → a.b.c, a.b.d ('c'가 모듈인지 이름인지는 풀 때 가린다).
 * 'from . import x' → '.x', 'from a import *' → 'a'
 */
function pythonSpecs(n: Node): string[] {
  const names = n.childrenForFieldName('name').map(c => (c.type === 'aliased_import' ? c.childForFieldName('name') : c)?.text ?? '');
  if (n.type === 'import_statement') return names.filter(Boolean);
  const module = n.childForFieldName('module_name')?.text ?? '';
  if (!names.length) return [module];
  return names.filter(Boolean).map(name => (module.endsWith('.') ? module + name : `${module}.${name}`));
}

/**
 * 점 경로를 그 경로가 닿는 가장 깊은 모듈 파일로 푼다 ('pkg.mod.Name' → pkg/mod.py).
 * 상대 경로('.x', '..pkg.y')는 이 파일의 패키지부터, 절대 경로는 이 파일이 든 디렉터리에서 저장소 루트까지와 src/에서 찾는다
 * (스크립트 디렉터리와 프로젝트 루트가 sys.path에 오는 흔한 배치). 설치된 패키지와 sys.path 조작은 따지지 않는다
 */
export function resolvePythonModule(from: string, spec: string, has: (path: string) => boolean): string | null {
  const dots = /^\.*/.exec(spec)![0].length;
  const segs = spec.slice(dots).split('.').filter(Boolean);
  if (dots) {
    let dir = dirOf(from);
    for (let i = 1; i < dots; i++) {
      if (!dir) return null;
      dir = dirOf(dir);
    }
    // 'from . import name'의 name이 모듈이 아니면 그 패키지의 __init__.py에 있다
    const init = joinRepo(dir, '__init__.py');
    return deepestModule(dir, segs, has) ?? (has(init) ? init : null);
  }
  const roots: string[] = [];
  for (let dir = dirOf(from); ; dir = dirOf(dir)) {
    roots.push(dir);
    if (!dir) break;
  }
  if (!roots.includes('src')) roots.push('src');
  for (const root of roots) {
    const file = deepestModule(root, segs, has);
    if (file) return file;
  }
  return null;
}

/** base에서 segs를 따라가며 닿는 가장 깊은 모듈 파일. __init__.py가 없는 디렉터리(namespace 패키지)는 지나가기만 한다 */
function deepestModule(base: string, segs: string[], has: (path: string) => boolean): string | null {
  let file: string | null = null;
  let dir = base;
  for (const seg of segs) {
    const module = joinRepo(dir, `${seg}.py`);
    // .py 파일 아래에는 하위 모듈이 없다
    if (has(module)) return module;
    dir = joinRepo(dir, seg);
    const init = joinRepo(dir, '__init__.py');
    if (has(init)) file = init;
    else if (file) break;
  }
  return file;
}
