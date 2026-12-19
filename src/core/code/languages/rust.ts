import type { Node } from 'web-tree-sitter';
import { rustDocBefore } from './docs.ts';
import { cargoPackages } from './cargo.ts';
import { dirOf, joinRepo, packageOf, stemOf } from './paths.ts';
import { queryImports, querySymbols, type Found } from './query.ts';
import type { DepsSupport, LanguageModule, ResolveContext } from './types.ts';

const QUERIES = ['rust'];

export const rust: LanguageModule = {
  id: 'rust',
  extensions: ['.rs'],
  parse: {
    package: 'tree-sitter-rust',
    wasm: 'tree-sitter-rust.wasm',
    extract: querySymbols({ queries: QUERIES, separator: '::', doc: rustDocBefore, owner: baseTypeName, finish: macroExports }),
    // 매크로 인자(token_tree) 안의 이름도 identifier로 나온다
    usage: { group: 'rust', identifierTypes: ['identifier', 'field_identifier', 'type_identifier'] },
    deps: {
      imports: queryImports(QUERIES, rustSpecs),
      resolve: (from, spec, ctx) => resolveRustPath(from, spec, ctx.has) ?? resolveCratePath(from, spec, ctx),
      // 크레이트 루트(main.rs·lib.rs)는 crate::로, mod.rs는 디렉터리 이름으로 가리킨다
      needles: target => (isCrateRootFile(target) ? ['crate', 'super'] : [stemOf(target) === 'mod' ? stemOf(dirOf(target)) : stemOf(target)]),
    } satisfies DepsSupport,
  },
  packages: cargoPackages,
};

// ── 심볼: 규칙은 queries/rust.scm, 쿼리로 못 하는 것만 여기 ─────────────────

/** 'Vec<u8>' → 'Vec', 'fmt::Formatter' → 'Formatter', '&mut Foo' → 'Foo'. 모르는 꼴이면 그 impl의 함수를 남기지 않는다 */
function baseTypeName(type: Node | null): string | undefined {
  if (!type) return undefined;
  switch (type.type) {
    case 'type_identifier':
    case 'primitive_type':
      return type.text;
    case 'generic_type':
      return baseTypeName(type.childForFieldName('type'));
    case 'scoped_type_identifier':
      return type.childForFieldName('name')?.text;
    case 'reference_type':
      return baseTypeName(type.childForFieldName('type'));
    default:
      return undefined;
  }
}

/** macro_rules!는 가시성 대신 항목 바로 위의 '#[macro_export]' 속성으로 공개된다 */
function macroExports(found: Found[]): void {
  for (const f of found) if (f.node.type === 'macro_definition') f.symbol.exported = hasAttribute(f.node, 'macro_export');
}

/** 항목 바로 위의 '#[...]' 속성들 중에 이 이름이 있는지 */
function hasAttribute(node: Node, name: string): boolean {
  for (let prev = node.previousNamedSibling; prev?.type === 'attribute_item'; prev = prev.previousNamedSibling) {
    if (prev.namedChildren[0]?.namedChildren[0]?.text === name) return true;
  }
  return false;
}

// ── 파일 사이 의존 관계: use·mod를 모듈 파일로 ─────────────────────────────

const isCrateRootFile = (path: string) => /(^|\/)(main|lib)\.rs$/.test(path);

/**
 * use 트리를 경로 하나씩으로 편다: 'a::{b::{C, d}, e as f, self}' → a::b::C, a::b::d, a::e, a.
 * 이름 바꾸기(as)는 대상과 상관없어 지운다
 */
export function expandUseTree(text: string): string[] {
  const s = text.replace(/\s+as\s+[\w]+/g, '').replace(/\s+/g, '');
  const open = s.indexOf('{');
  if (open < 0) return s ? [s] : [];
  const prefix = s.slice(0, open);
  const close = s.lastIndexOf('}');
  const items: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open + 1; i < close; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') depth--;
    else if (s[i] === ',' && depth === 0) {
      items.push(s.slice(start, i));
      start = i + 1;
    }
  }
  items.push(s.slice(start, close));
  return items.filter(Boolean).flatMap(item => (item === 'self' ? [prefix.replace(/::$/, '')] : expandUseTree(item).map(x => prefix + x)));
}

/** 노드를 감싼 인라인 mod 블록 수 (mod tests { … }) */
function inlineModDepth(n: Node): number {
  let depth = 0;
  for (let p = n.parent; p; p = p.parent) if (p.type === 'mod_item' && p.childForFieldName('body')) depth++;
  return depth;
}

/**
 * 인라인 mod 블록 안의 경로를 파일 모듈 기준으로 바꾼다. mod tests { use super::*; }의 super는 부모 파일이 아니라 이 파일이다.
 * 파일 안의 다른 인라인 모듈을 가리키면 'self'(이 파일)로 둔다
 */
function fromFileModule(spec: string, depth: number): string {
  if (!depth) return spec;
  const segs = spec.split('::');
  if (segs[0] === 'self') return 'self';
  if (segs[0] !== 'super') return spec;
  let supers = 0;
  while (segs[supers] === 'super') supers++;
  if (supers < depth) return 'self';
  const rest = segs.slice(supers);
  return supers === depth ? ['self', ...rest].join('::') : [...Array(supers - depth).fill('super'), ...rest].join('::');
}

/** import 자리 하나의 대상. 'mod food;'는 같은 모듈의 하위 파일이라 'self::food'로 둔다 */
function rustSpecs(n: Node): string[] {
  if (n.type === 'mod_item') {
    const name = n.childForFieldName('name')?.text;
    return name ? [`self::${name}`] : [];
  }
  const depth = inlineModDepth(n);
  return expandUseTree(n.childForFieldName('argument')?.text ?? '').map(spec => fromFileModule(spec, depth));
}

/** 이 파일의 하위 모듈 파일이 놓이는 디렉터리 (src/sim.rs → src/sim, src/sim/mod.rs → src/sim) */
function childDir(file: string): string {
  return /(^|\/)(mod|main|lib)\.rs$/.test(file) ? dirOf(file) : file.slice(0, -'.rs'.length);
}

/** 파일이 속한 크레이트의 루트 디렉터리: 위로 올라가며 main.rs·lib.rs가 있는 첫 디렉터리 */
function crateRootDir(from: string, has: (p: string) => boolean): string | null {
  let dir = dirOf(from);
  for (;;) {
    if (has(joinRepo(dir, 'main.rs')) || has(joinRepo(dir, 'lib.rs'))) return dir;
    if (!dir) return null;
    dir = dirOf(dir);
  }
}

/** 하위 모듈 디렉터리(dir)를 가진 모듈의 파일 */
function moduleFileOf(dir: string, crateDir: string, has: (p: string) => boolean): string | null {
  const candidates = dir === crateDir ? [joinRepo(dir, 'lib.rs'), joinRepo(dir, 'main.rs')] : [`${dir}.rs`, joinRepo(dir, 'mod.rs')];
  return candidates.find(has) ?? null;
}

/**
 * use 경로를 그 경로가 닿는 가장 깊은 모듈 파일로 푼다 (crate::sim::food::Store → src/sim/food.rs).
 * #[path]와 인라인 mod 블록은 따지지 않는다. 바깥 크레이트(bevy::…)는 null
 */
export function resolveRustPath(from: string, spec: string, has: (p: string) => boolean): string | null {
  const crateDir = crateRootDir(from, has);
  if (crateDir === null) return null;
  const segs = spec.replace(/^::/, '').split('::');
  let dir: string;
  let i = 0;
  if (segs[0] === 'crate') {
    dir = crateDir;
    i = 1;
  } else if (segs[0] === 'self' || segs[0] === 'super') {
    dir = childDir(from);
    if (segs[0] === 'self') i = 1;
    while (segs[i] === 'super') {
      if (dir === crateDir) return null;
      dir = dirOf(dir);
      i++;
    }
  } else {
    // 2018 판: 앞이 crate·self·super가 아니면 이 모듈의 하위 모듈이거나 바깥 크레이트다
    const own = childDir(from);
    const step = (d: string) => [`${joinRepo(d, segs[0]!)}.rs`, joinRepo(d, segs[0]!, 'mod.rs')].some(has);
    if (step(own)) dir = own;
    else if (isCrateRootFile(from) && step(crateDir)) dir = crateDir;
    else return null;
  }
  return walkModules(dir, moduleFileOf(dir, crateDir, has), segs, i, has);
}

/** 모듈 디렉터리 dir(그 모듈 파일 file)에서 segs[i..]를 하위 모듈로 따라 내려간다. 더 못 가면 거기까지의 파일 */
function walkModules(dir: string, file: string | null, segs: readonly string[], i: number, has: (p: string) => boolean): string | null {
  for (; i < segs.length; i++) {
    const seg = segs[i]!;
    const next = [`${joinRepo(dir, seg)}.rs`, joinRepo(dir, seg, 'mod.rs')].find(has);
    if (!next) break;
    file = next;
    dir = joinRepo(dir, seg);
  }
  return file;
}

/**
 * 저장소 안 다른 크레이트(워크스페이스 멤버)를 가리키는 use: 'other_crate::a::B' → 그 크레이트의 lib.rs부터 모듈을 따라간다.
 * Cargo.toml에서 이름을 바꾼 의존(foo = { package = "bar" })은 쓰는 쪽 패키지의 기록으로 푼다.
 * 바이너리·테스트가 자기 라이브러리를 크레이트 이름으로 부르는 것도 여기서 풀린다
 */
export function resolveCratePath(from: string, spec: string, ctx: ResolveContext): string | null {
  const segs = spec.replace(/^::/, '').split('::');
  const first = segs[0]!;
  const renamed = packageOf(ctx.packages, from, 'cargo')?.renames?.[first];
  const target = ctx.packages.packages.find(p => p.ecosystem === 'cargo' && (renamed ? p.name === renamed : p.crate === first));
  const entry = target?.entries.find(ctx.has);
  if (!entry) return null;
  return walkModules(dirOf(entry), entry, segs, 1, ctx.has);
}
