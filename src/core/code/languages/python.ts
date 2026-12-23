// Python: 심볼 규칙은 queries/python.scm. 쿼리로 못 하는 공개 여부(__all__)와 import 풀이만 여기 있다.
import type { Node } from 'web-tree-sitter';
import { docstringOf } from './docs.ts';
import { dirOf, joinRepo, stemOf } from './paths.ts';
import { localNames, queryImports, querySymbols, type Found } from './query.ts';
import type { LanguageModule, NameForm, ResolveContext } from './types.ts';

const QUERIES = ['python'];

export const python: LanguageModule = {
  id: 'python',
  extensions: ['.py'],
  parse: {
    package: 'tree-sitter-python',
    wasm: 'tree-sitter-python.wasm',
    extract: querySymbols({ queries: QUERIES, separator: '.', doc: (_definition, decl) => docstringOf(decl), finish: markExports }),
    // 속성 접근(a.b)의 b도 identifier다
    usage: { group: 'python', identifierTypes: ['identifier'], forms: { from: ['import_statement', 'import_from_statement', 'wildcard_import'], read: pythonForms }, unread: ['.ipynb', '.pyx'] },
    deps: {
      imports: queryImports(QUERIES, pythonSpecs),
      moduleOf: spec => spec.replace(/(?<=[^.])\.[^.]+$/, ''),
      resolve: (from, spec, ctx) => resolvePythonModule(from, spec, ctx.has) ?? resolveProjectPackage(spec, ctx),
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

const LITERALS = new Set(['string', 'concatenated_string', 'list', 'tuple', 'dictionary', 'set', 'integer', 'float', 'list_comprehension', 'dictionary_comprehension', 'set_comprehension']);
const BUILTINS = new Set(['str', 'bytes', 'bytearray', 'int', 'float', 'bool', 'dict', 'list', 'set', 'frozenset', 'tuple', 'object', 'type']);

/** 함수의 매개변수와 본문에서 담는 변수 (localNames) */
function declaredIn(scope: Node): string[] | undefined {
  if (scope.type !== 'function_definition' && scope.type !== 'lambda') return undefined;
  return [
    ...(scope.childForFieldName('parameters')?.descendantsOfType('identifier') ?? []),
    ...(scope.childForFieldName('body')?.descendantsOfType(['assignment', 'for_statement', 'as_pattern_target']).map(a => a!.childForFieldName('left') ?? a) ?? []),
  ].map(n => n!.text);
}

/** 이름이 적힌 꼴. self·cls는 관례를 따른다 */
function pythonForms(nodes: readonly Node[], unresolved: (spec: string) => boolean): (n: Node) => NameForm | undefined {
  // 상대 경로는 풀지 못했어도 저장소 안의 것이다
  const isOutside = (spec: string) => !spec.startsWith('.') && unresolved(spec);
  const modules = new Set<string>();
  const imported = new Set<string>();
  const outside = new Set<string>();
  let wildcard = false;
  for (const s of nodes) {
    if (s.type === 'wildcard_import') {
      wildcard = true;
      continue;
    }
    const specs = pythonSpecs(s);
    s.childrenForFieldName('name').forEach((c, i) => {
      const name = (c!.type === 'aliased_import' ? c!.childForFieldName('alias') : s.type === 'import_statement' ? c!.namedChildren[0] : c)?.text;
      // 'import a.b'는 a를 모듈로 묶는다. 'from a import b'의 b는 모듈일 수도 클래스일 수도 있다
      if (name) (isOutside(specs[i] ?? '') ? outside : s.type === 'import_statement' ? modules : imported).add(name);
    });
  }
  for (const name of [...modules, ...imported]) outside.delete(name);
  const isLocal = localNames(declaredIn);
  return n => {
    const p = n.parent;
    if (p?.type === 'keyword_argument' && p.childForFieldName('name')?.id === n.id) return { kind: 'label' };
    if (p?.type === 'dotted_name') return { kind: 'module' };
    if (p?.type !== 'attribute' || p.childForFieldName('attribute')?.id !== n.id) return outside.has(n.text) ? { kind: 'outside' } : { kind: 'bare', imported: wildcard || imported.has(n.text) };
    const on = p.childForFieldName('object')!;
    if (LITERALS.has(on.type)) return { kind: 'outside' };
    if (on.type === 'call' && on.childForFieldName('function')?.text === 'super') return { kind: 'super' };
    if (on.type === 'identifier') {
      const name = on.text;
      if (name === 'self' || name === 'cls') return { kind: 'own' };
      if (modules.has(name)) return { kind: 'module' };
      if (imported.has(name)) return { kind: 'value', name, imported: true };
      return (outside.has(name) || BUILTINS.has(name)) && !isLocal(name, n) ? { kind: 'outside' } : { kind: 'value', name, imported: false };
    }
    let head = on;
    while (head.type === 'attribute') head = head.childForFieldName('object')!;
    if (head.type === 'identifier' && outside.has(head.text) && !isLocal(head.text, n)) return { kind: 'outside' };
    const chain = on.type === 'attribute' && head.type === 'identifier' && (modules.has(head.text) || imported.has(head.text));
    return { kind: 'value', name: chain ? on.childForFieldName('attribute')!.text : null, imported: chain };
  };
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
 * 상대 경로('.x', '..pkg.y')는 이 파일의 패키지부터, 절대 경로는 이 파일이 든 디렉터리에서 저장소 루트까지와 저마다의 src/에서 찾는다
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
    roots.push(dir, joinRepo(dir, 'src'));
    if (!dir) break;
  }
  for (const root of roots) {
    const file = deepestModule(root, segs, has);
    if (file) return file;
  }
  return null;
}

const PROJECT_FILES = ['pyproject.toml', 'setup.py', 'setup.cfg'];

/** 설치된 패키지보다 늘 먼저 찾는 표준 라이브러리 이름. 다른 프로젝트의 queue.py나 email/은 그 프로젝트 안에서만 보인다 */
const STDLIB = new Set(
  ('abc argparse array ast asyncio atexit base64 binascii bisect builtins bz2 calendar cgi cmd code codecs collections concurrent configparser contextlib copy crypt csv ctypes curses dataclasses datetime dbm decimal difflib dis distutils doctest email enum errno filecmp fileinput fnmatch fractions ftplib functools ' +
    'gc getopt getpass gettext glob graphlib gzip hashlib heapq hmac html http imaplib importlib inspect io ipaddress itertools json keyword linecache locale logging lzma mailbox marshal math mimetypes mmap multiprocessing netrc numbers operator optparse os ' +
    'pathlib pdb pickle pkgutil platform plistlib pprint profile pydoc queue random re resource runpy sched secrets select selectors shelve shlex shutil signal site smtplib socket socketserver sqlite3 ssl stat statistics string struct subprocess symtable sys sysconfig ' +
    'tarfile tempfile test textwrap threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc types typing unicodedata unittest urllib uuid venv warnings wave weakref webbrowser wsgiref xml xmlrpc zipapp zipfile zipimport zlib zoneinfo').split(' '),
);
/** 프로젝트 폴더 바로 아래에 있어도 패키지로 설치되지 않는 폴더 (setuptools가 찾을 때 빼는 것) */
const NOT_INSTALLED = new Set(['tests', 'doc', 'docs', 'example', 'examples', 'script', 'scripts', 'tool', 'tools', 'util', 'utils', 'benchmark', 'benchmarks', 'build', 'dist', 'tasks']);

/** 조회 하나 동안의 답. 어느 파일에서 부르든 같은데 프로젝트마다 찾아보므로, 기억하지 않으면 프로젝트 200개에 파일 1만 개인 저장소에서 1분 반이 걸린다 */
const projectPackages = new WeakMap<ResolveContext, Map<string, string | null>>();

/**
 * 저장소 안 다른 프로젝트의 패키지 (uv·poetry workspace의 packages/y/src/y). 프로젝트 파일이 있는 폴더의 src/ 아래에 있는 것과, 바로 아래의 패키지(__init__.py)만 본다:
 * 이름이 같은 폴더라고 풀면 바깥 패키지(redis, openai)가 어댑터 폴더나 시험용 가짜로 잘못 이어진다. 둘 이상에 있으면 모른다
 */
function resolveProjectPackage(spec: string, ctx: ResolveContext): string | null {
  if (spec.startsWith('.')) return null;
  const segs = spec.split('.').filter(Boolean);
  const top = segs[0];
  if (!top || STDLIB.has(top)) return null;
  let answers = projectPackages.get(ctx);
  if (!answers) projectPackages.set(ctx, (answers = new Map()));
  let answer = answers.get(spec);
  if (answer === undefined) {
    const projects = PROJECT_FILES.flatMap(f => ctx.named(f)).map(dirOf);
    const bases = new Set(projects.flatMap(dir => [under(dir, 'src'), ...(!NOT_INSTALLED.has(top) && ctx.has(under(dir, `${top}/__init__.py`)) ? [dir] : [])]));
    const found = new Set([...bases].flatMap(base => deepestModule(base, segs, ctx.has) ?? []));
    answers.set(spec, (answer = found.size === 1 ? [...found][0]! : null));
  }
  return answer;
}

/** joinRepo와 같되 경로를 정리하지 않아 훨씬 싸다. import 하나마다 프로젝트 수만큼 부른다 */
const under = (dir: string, name: string): string => (dir ? `${dir}/${name}` : name);

/** base에서 segs를 따라가며 닿는 가장 깊은 모듈 파일. __init__.py가 없는 디렉터리(namespace 패키지)는 지나가기만 한다 */
function deepestModule(base: string, segs: string[], has: (path: string) => boolean): string | null {
  let file: string | null = null;
  let dir = base;
  for (const seg of segs) {
    const module = under(dir, `${seg}.py`);
    // .py 파일 아래에는 하위 모듈이 없다
    if (has(module)) return module;
    dir = under(dir, seg);
    const init = under(dir, '__init__.py');
    if (has(init)) file = init;
    else if (file) break;
  }
  return file;
}
