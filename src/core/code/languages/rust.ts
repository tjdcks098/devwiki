import type { Node } from 'web-tree-sitter';
import { rustDocBefore } from './docs.ts';
import { cargoPackages } from './cargo.ts';
import { dirOf, joinRepo, packageOf, stemOf } from './paths.ts';
import { decorationsBefore, queryImports, querySymbols, type Found } from './query.ts';
import { outOfTime } from '../treesitter.ts';
import type { DepsSupport, LanguageModule, NameForm, ResolveContext } from './types.ts';

const QUERIES = ['rust'];
const ATTRIBUTE = 'attribute_item';

export const rust: LanguageModule = {
  id: 'rust',
  extensions: ['.rs'],
  parse: {
    package: 'tree-sitter-rust',
    wasm: 'tree-sitter-rust.wasm',
    extract: querySymbols({ queries: QUERIES, separator: '::', doc: rustDocBefore, decoration: { type: ATTRIBUTE, ignore: isHint }, owner: baseTypeName, finish: macroExports }),
    // 매크로 인자(token_tree) 안의 이름도 identifier로 나온다
    usage: { group: 'rust', identifierTypes: ['identifier', 'field_identifier', 'type_identifier'], forms: { from: ['use_declaration', 'use_as_clause', 'type_parameters'], read: rustForms } },
    deps: {
      imports: queryImports(QUERIES, rustSpecs, olderRustSpecs),
      moduleOf(spec) {
        const segs = spec.replace(/^::/, '').split('::');
        // 'use std::fs'처럼 크레이트 바로 아래의 소문자 이름은 모듈이다
        return segs.length === 1 || (segs.length === 2 && /^[a-z]/.test(segs[1]!)) ? segs.join('::') : segs.slice(0, -1).join('::');
      },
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

/** '#[serde(default)]' → 'serde' */
const attributeName = (item: Node) => item.namedChildren[0]?.namedChildren[0]?.text;

/** 컴파일러 경고 끄기, 최적화 힌트, 문서. 붙이거나 떼도 코드가 하는 일은 같아 결정을 다시 볼 까닭이 없다 */
const HINTS: ReadonlySet<string | undefined> = new Set(['allow', 'expect', 'warn', 'inline', 'doc']);
function isHint(item: Node): boolean {
  return HINTS.has(attributeName(item));
}

/** 항목 바로 위의 '#[...]' 속성들 중에 이 이름이 있는지 */
const hasAttribute = (node: Node, name: string) => decorationsBefore(node, ATTRIBUTE).some(a => attributeName(a) === name);

// ── 이름이 적힌 꼴 ────────────────────────────────────────────────────────

const LITERALS = new Set(['string_literal', 'raw_string_literal', 'char_literal', 'integer_literal', 'float_literal', 'boolean_literal', 'array_expression']);
/** 매크로 인자와 macro_rules! 본문의 되풀이($( … )*). 문법이 낱말로만 나눠 둔다 */
const TOKENS = new Set(['token_tree', 'token_repetition']);
const PRIMITIVES = /^(u8|u16|u32|u64|u128|usize|i8|i16|i32|i64|i128|isize|f32|f64|bool|char|str)$/;

function rustForms(nodes: readonly Node[], unresolved: (spec: string) => boolean): (n: Node) => NameForm | undefined {
  // 크레이트 안의 경로는 풀지 못했어도 저장소 안의 것이다
  const isOutside = (spec: string) => !/^(crate|self|super)\b/.test(spec) && unresolved(spec);
  /** use … as로 바꾼 이름 → 본디 이름 */
  const renamed = new Map<string, string>();
  const used = new Set<string>();
  const outside = new Set<string>();
  let wildcard = false;
  const parametersOf = (list: Node | null): string[] => list?.namedChildren.map(t => (t!.childForFieldName('name') ?? t!).text) ?? [];
  const parameters = new Set<string>();
  for (const node of nodes) {
    if (node.type === 'type_parameters') parametersOf(node).forEach(p => parameters.add(p));
    else if (node.type === 'use_as_clause') renamed.set(node.childForFieldName('alias')!.text, node.childForFieldName('path')!.text.split('::').at(-1)!);
    else {
      for (const spec of rustSpecs(node)) {
        const name = spec.split('::').at(-1)!;
        if (name === '*') wildcard ||= !isOutside(spec);
        else (isOutside(spec) ? outside : used).add(name);
      }
    }
  }
  /** 감싼 항목의 타입 매개변수인가. 거슬러 오르기가 느려, 이 파일에 그런 매개변수가 있을 때만 오른다 */
  const isGeneric = (name: string, at: Node): boolean => {
    if (!parameters.has(name)) return false;
    for (let p = at.parent; p && !outOfTime(at.tree); p = p.parent) if (parametersOf(p.childForFieldName('type_parameters')).includes(name)) return true;
    return false;
  };
  const byName = (name: string, n: Node): NameForm => {
    if (name === 'Self') return { kind: 'own' };
    if (/^[a-z_]/.test(name) && !PRIMITIVES.test(name)) return { kind: 'module', name };
    return isGeneric(name, n) ? { kind: 'abstract' } : { kind: 'type', name: renamed.get(name) ?? name };
  };
  const byPath = (path: Node, n: Node): NameForm | undefined => {
    const type = path.type === 'generic_type' || path.type === 'generic_type_with_turbofish' ? path.childForFieldName('type') : path;
    if (type?.type === 'scoped_identifier' || type?.type === 'scoped_type_identifier') {
      const head = type.childForFieldName('path');
      // Self::Db::open(), T::Db::open()은 연관 타입이다
      if (head && (head.text === 'Self' || isGeneric(head.text, n))) return { kind: 'abstract' };
      return byName(type.childForFieldName('name')!.text, n);
    }
    return type && /^[\w]+$/.test(type.text) ? byName(type.text, n) : undefined;
  };
  return n => {
    const p = n.parent;
    const bare = (): NameForm => (outside.has(n.text) && !used.has(n.text) ? { kind: 'outside' } : { kind: 'bare', imported: wildcard || used.has(n.text) });
    if (p && TOKENS.has(p.type)) {
      const sign = n.previousSibling;
      const left = sign?.previousSibling;
      if (sign?.type === '::') return left && /^\w+$/.test(left.text) ? byName(left.text, n) : undefined;
      if (sign?.type === '.') return left?.type === 'self' ? { kind: 'own' } : { kind: 'value', name: null, imported: false };
      return bare();
    }
    if (p?.type === 'use_list' || p?.type === 'use_as_clause') return { kind: 'module' };
    if ((p?.type === 'scoped_identifier' || p?.type === 'scoped_type_identifier') && p.childForFieldName('name')?.id === n.id) {
      const path = p.childForFieldName('path');
      return path ? byPath(path, n) : { kind: 'module' };
    }
    if (p?.type === 'field_expression' && p.childForFieldName('field')?.id === n.id) {
      const value = p.childForFieldName('value')!;
      if (value.type === 'self') return { kind: 'own' };
      return LITERALS.has(value.type) ? { kind: 'outside' } : { kind: 'value', name: null, imported: false };
    }
    if (p?.type === 'field_declaration' || p?.type === 'field_initializer' || p?.type === 'field_pattern') {
      return p.childForFieldName('name')?.id === n.id || p.childForFieldName('field')?.id === n.id ? { kind: 'label' } : bare();
    }
    return bare();
  };
}

// ── 파일 사이 의존 관계: use·mod를 모듈 파일로 ─────────────────────────────

/**
 * 저마다 따로 크레이트인 파일: 통합 시험·벤치·예제·추가 바이너리 (tests/it.rs의 'mod common;'은 tests/common/mod.rs다).
 * src/ 안의 tests/·examples/는 보통 모듈 폴더다
 */
const isTargetFile = (path: string) =>
  !path.endsWith('/mod.rs') && (/(^|\/)src\/bin\/[^/]+\.rs$/.test(path) || (/(^|\/)(tests|benches|examples)\/[^/]+\.rs$/.test(path) && !/(^|\/)src\//.test(path)));
const isCrateRootFile = (path: string) => /(^|\/)(main|lib)\.rs$/.test(path) || isTargetFile(path);

/**
 * use 트리를 경로 하나씩으로 편다: 'a::{b::{C, d}, e as f, self}' → a::b::C, a::b::d, a::e, a.
 * 이름 바꾸기(as)는 대상과 상관없어 지운다
 */
export function expandUseTree(text: string): string[] {
  const s = text.replace(/(?<!\s)\s+as\s+\w+/g, '').replace(/\s+/g, '');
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
  for (let p = n.parent; p && !outOfTime(n.tree); p = p.parent) if (p.type === 'mod_item' && p.childForFieldName('body')) depth++;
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

const SCOPED = /^scoped_(type_)?identifier$/;

/** use 없이 전체 경로로 쓴 것(crate::ui::toast())의 경로. use 선언·pub(in …)의 것이거나, 더 긴 경로의 앞부분이면 없다 */
function fullPath(n: Node): string | null {
  if (n.parent && (SCOPED.test(n.parent.type) || n.parent.type === 'visibility_modifier')) return null;
  if (n.parent && TOKENS.has(n.parent.type)) {
    let path = n.text;
    for (let at = n; at.nextSibling?.type === '::' && /^(identifier|super)$/.test(at.nextSibling.nextSibling?.type ?? ''); ) {
      at = at.nextSibling.nextSibling!;
      path += `::${at.text}`;
    }
    return path.includes('::') && n.previousSibling?.type !== '::' ? path : null;
  }
  for (let p = n.parent; p && !/(_item|statement|block)$/.test(p.type) && !outOfTime(n.tree); p = p.parent) if (p.type === 'use_declaration') return null;
  const path = n.text.replace(/\s+/g, '').replace(/(::)?<.*$/s, '');
  return /^(crate|super|self)::/.test(path) ? path : null;
}

/** ImportRef.older: 전체 경로는 담지 않았고, mod는 #[path]와 r#을 읽지 않고 적힌 이름만 담았다 */
function olderRustSpecs(n: Node): string[] | undefined {
  if (n.type === 'mod_item') return [`self::${n.childForFieldName('name')?.text}`];
  return n.type === 'use_declaration' ? undefined : [];
}

/** import 자리 하나의 대상. 'mod food;'는 같은 모듈의 하위 파일이라 'self::food'로 둔다 */
function rustSpecs(n: Node): string[] {
  if (SCOPED.test(n.type) || n.type === 'crate' || n.type === 'super') {
    const path = fullPath(n);
    return path ? [fromFileModule(path, inlineModDepth(n))] : [];
  }
  if (n.type === 'mod_item') {
    const path = decorationsBefore(n, ATTRIBUTE).map(a => /^#\[\s*path\s*=\s*"([^"]*)"/.exec(a.text)?.[1]).find(Boolean);
    if (path) return [path.replaceAll('\\\\', '/')];
    const name = n.childForFieldName('name')?.text.replace(/^r#/, '');
    return name ? [`self::${name}`] : [];
  }
  const depth = inlineModDepth(n);
  return expandUseTree(n.childForFieldName('argument')?.text ?? '').map(spec => fromFileModule(spec, depth));
}

/** 이 파일의 하위 모듈 파일이 놓이는 디렉터리 (src/sim.rs → src/sim, src/sim/mod.rs → src/sim) */
function childDir(file: string): string {
  return /(^|\/)(mod|main|lib)\.rs$/.test(file) || isTargetFile(file) ? dirOf(file) : file.slice(0, -'.rs'.length);
}

/** 파일이 속한 크레이트의 루트 디렉터리: 위로 올라가며 main.rs·lib.rs가 있는 첫 디렉터리 */
function crateRootDir(from: string, has: (p: string) => boolean): string | null {
  if (isTargetFile(from)) return dirOf(from);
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
 * 인라인 mod 블록은 따지지 않는다. 바깥 크레이트(bevy::…)는 null
 */
export function resolveRustPath(from: string, spec: string, has: (p: string) => boolean): string | null {
  // '#[path = "x.rs"] mod y;'는 이 파일의 폴더에서 본 파일 경로다
  if (spec.endsWith('.rs')) return [joinRepo(dirOf(from), spec)].find(has) ?? null;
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
