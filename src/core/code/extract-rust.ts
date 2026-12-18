import type { Node } from 'web-tree-sitter';
import { clip, clipDoc, sha1, signatureBefore, type ExtractedSymbol, type SymbolKind } from './extract.ts';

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
