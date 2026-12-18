import type { Node } from 'web-tree-sitter';
import { clip, clipDoc, sha1, signatureBefore, type ExtractedSymbol, type SymbolKind } from '../extract.ts';
import { dirOf, joinRepo, stemOf } from './paths.ts';
import type { DepsSupport, ImportRef, LanguageModule } from './types.ts';

export const rust: LanguageModule = {
  id: 'rust',
  extensions: ['.rs'],
  parse: { package: 'tree-sitter-rust', wasm: 'tree-sitter-rust.wasm', extract: root => extractRustSymbols(root),
    // 매크로 인자(token_tree) 안의 이름도 identifier로 나온다
    usage: { group: 'rust', identifierTypes: ['identifier', 'field_identifier', 'type_identifier'] },
    deps: {
      imports: rustImports,
      resolve: resolveRustPath,
      // 크레이트 루트(main.rs·lib.rs)는 crate::로, mod.rs는 디렉터리 이름으로 가리킨다
      needles: target => (isCrateRootFile(target) ? ['crate', 'super'] : [stemOf(target) === 'mod' ? stemOf(dirOf(target)) : stemOf(target)]),
    } satisfies DepsSupport,
  },
};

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

/** use 선언(함수 안 포함)과 본문 없는 mod 선언. 'mod food;'는 같은 모듈의 하위 파일이라 'self::food'로 둔다 */
function rustImports(root: Node): ImportRef[] {
  const out: ImportRef[] = [];
  for (const n of root.descendantsOfType(['use_declaration', 'mod_item'])) {
    if (!n) continue;
    const line = n.startPosition.row + 1;
    if (n.type === 'mod_item') {
      const name = n.childForFieldName('name')?.text;
      if (name && !n.childForFieldName('body')) out.push({ spec: `self::${name}`, line });
      continue;
    }
    const depth = inlineModDepth(n);
    for (const spec of expandUseTree(n.childForFieldName('argument')?.text ?? '')) out.push({ spec: fromFileModule(spec, depth), line });
  }
  return out.sort((a, b) => a.line - b.line);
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
  let file = moduleFileOf(dir, crateDir, has);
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
 * Rust 파일의 최상위 항목과 impl·trait 안의 함수를 뽑는다. TypeScript와 같은 기준이다:
 * 함수 안의 지역 항목과 inline mod 내부는 뽑지 않는다 (mod는 모듈 하나로만 남긴다).
 * 이름은 Rust 표기대로 'Type::method'다. AI와 사람이 Rust 코드를 가리킬 때 쓰는 꼴이라 연결이 그대로 맞는다.
 */
export function extractRustSymbols(root: Node): ExtractedSymbol[] {
  const out: ExtractedSymbol[] = [];
  for (const item of root.namedChildren) visitItem(item, out);
  return out;
}

const ITEM_KINDS: Record<string, SymbolKind> = {
  function_item: 'function',
  function_signature_item: 'function',
  struct_item: 'struct',
  union_item: 'struct',
  enum_item: 'enum',
  type_item: 'type',
  trait_item: 'trait',
  const_item: 'variable',
  static_item: 'variable',
  mod_item: 'module',
  macro_definition: 'macro',
};

function visitItem(item: Node, out: ExtractedSymbol[]): void {
  if (item.type === 'impl_item') {
    visitImpl(item, out);
    return;
  }
  const kind = ITEM_KINDS[item.type];
  const name = item.childForFieldName('name')?.text;
  if (!kind || !name) return;
  // 'mod x;'는 다른 파일을 가리키는 선언일 뿐이라 남기지 않는다
  if (item.type === 'mod_item' && !item.childForFieldName('body')) return;
  const exported = item.type === 'macro_definition' ? hasAttribute(item, 'macro_export') : isPub(item);
  // 함수가 아닌 상수는 공개된 것만 남긴다 (TypeScript의 export된 변수와 같은 기준)
  if (kind === 'variable' && !exported) return;
  out.push(symbolOf(item, name, name, kind, exported));
  if (item.type === 'trait_item') visitMembers(item, name, exported, out);
}

/** impl 블록 자체는 심볼이 아니다. 안의 함수를 'Type::fn'으로 남긴다 */
function visitImpl(impl: Node, out: ExtractedSymbol[]): void {
  const typeName = baseTypeName(impl.childForFieldName('type'));
  if (!typeName) return;
  // trait 구현의 함수는 그 trait를 통해 밖에서 쓰므로 pub이 없어도 공개로 본다
  const viaTrait = impl.childForFieldName('trait') !== null;
  visitMembers(impl, typeName, viaTrait, out);
}

function visitMembers(owner: Node, ownerName: string, publicByOwner: boolean, out: ExtractedSymbol[]): void {
  const body = owner.childForFieldName('body');
  if (!body) return;
  for (const member of body.namedChildren) {
    if (member.type !== 'function_item' && member.type !== 'function_signature_item') continue;
    const name = member.childForFieldName('name')?.text;
    if (!name) continue;
    out.push(symbolOf(member, name, `${ownerName}::${name}`, 'method', publicByOwner || isPub(member)));
  }
}

function symbolOf(node: Node, name: string, qualifiedName: string, kind: SymbolKind, exported: boolean): ExtractedSymbol {
  return {
    name,
    qualifiedName,
    kind,
    exported,
    signature: signatureOf(node),
    doc: docBefore(node),
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    hash: sha1(node.text),
  };
}

function signatureOf(node: Node): string {
  switch (node.type) {
    // 타입 별칭은 오른쪽이 내용이다
    case 'type_item':
      return clip(node.text.replace(/;\s*$/, ''));
    // 상수는 첫 줄만 (값이 길 수 있다)
    case 'const_item':
    case 'static_item':
      return clip((node.text.split('\n')[0] ?? '').replace(/;\s*$/, ''));
    case 'macro_definition':
      return `macro_rules! ${node.childForFieldName('name')?.text ?? ''}`;
    default:
      return signatureBefore(node, 'body');
  }
}

/** 'Vec<u8>' → 'Vec', 'fmt::Formatter' → 'Formatter', '&mut Foo' → 'Foo' */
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

/** 'pub', 'pub(crate)' 등 가시성이 붙었으면 이 파일 밖에서 쓸 수 있다 */
function isPub(node: Node): boolean {
  return node.namedChildren.some(c => c.type === 'visibility_modifier');
}

/** 항목 바로 위의 '#[...]' 속성들 중에 이 이름이 있는지 */
function hasAttribute(node: Node, name: string): boolean {
  for (let prev = node.previousNamedSibling; prev?.type === 'attribute_item'; prev = prev.previousNamedSibling) {
    if (prev.namedChildren[0]?.namedChildren[0]?.text === name) return true;
  }
  return false;
}

/**
 * 바로 위의 '///' 줄들이나 '/** *\/'를 문서로 본다. 사이에 낀 '#[...]' 속성은 건너뛴다.
 * 한 줄 이상 떨어졌거나 보통 주석('//')이면 다른 맥락일 수 있어 멈춘다.
 */
function docBefore(node: Node): string | null {
  let prev = node.previousNamedSibling;
  let top = node.startPosition.row;
  while (prev?.type === 'attribute_item' && top - lastRow(prev) <= 1) {
    top = prev.startPosition.row;
    prev = prev.previousNamedSibling;
  }
  const lines: string[] = [];
  while (prev && isOuterDoc(prev) && top - lastRow(prev) <= 1) {
    const text = prev.namedChildren.find(c => c.type === 'doc_comment')?.text ?? '';
    if (prev.type === 'block_comment') {
      lines.unshift(...text.split('\n').map(line => line.replace(/^\s*\*\s?/, '')));
      top = prev.startPosition.row;
      break;
    }
    lines.unshift(text.replace(/^ /, '').replace(/\r?\n$/, ''));
    top = prev.startPosition.row;
    prev = prev.previousNamedSibling;
  }
  return clipDoc(lines.join('\n').trim());
}

/** '///' 주석은 줄바꿈까지 포함해 끝 위치가 다음 줄 0열이다. 실제로 글자가 있는 마지막 줄을 준다 */
function lastRow(node: Node): number {
  return node.endPosition.column === 0 && node.endPosition.row > node.startPosition.row ? node.endPosition.row - 1 : node.endPosition.row;
}

function isOuterDoc(node: Node): boolean {
  return (node.type === 'line_comment' || node.type === 'block_comment') && node.namedChildren.some(c => c.type === 'outer_doc_comment_marker');
}
