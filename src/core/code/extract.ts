import { createHash } from 'node:crypto';
import type { Node } from 'web-tree-sitter';
import { extractRustSymbols } from './extract-rust.ts';
import type { ParseLang } from './lang.ts';

export type SymbolKind = 'function' | 'class' | 'method' | 'interface' | 'type' | 'enum' | 'variable' | 'struct' | 'trait' | 'module' | 'macro';

export interface ExtractedSymbol {
  name: string;
  /** 클래스 멤버는 'Class.method', Rust의 impl·trait 함수는 'Type::method' 형태다 */
  qualifiedName: string;
  kind: SymbolKind;
  exported: boolean;
  signature: string | null;
  doc: string | null;
  /** 1부터 센다 */
  startLine: number;
  endLine: number;
  /** 선언 원문의 해시. 연결된 결정의 stale 판정에 쓴다 */
  hash: string;
}

/**
 * 추출 규칙이 바뀌면 올린다. 인덱스에 기록된 값과 다르면 내용이 같은 파일도 다시 파싱한다.
 * 해시만 보면 규칙이 바뀌어도 옛 결과가 남기 때문이다.
 */
export const EXTRACTOR_VERSION = 2;

const MAX_SIGNATURE = 300;
const MAX_DOC = 500;

export function sha1(text: string | Uint8Array): string {
  return createHash('sha1').update(text).digest('hex');
}

/**
 * 파일 최상위 선언과 클래스 멤버를 뽑는다. 함수 안의 지역 선언과 namespace 내부는 뽑지 않는다.
 * 목적이 "결정이 걸리는 단위"와 "사람이 구조를 훑는 단위"이기 때문이다. Rust는 extract-rust.ts가 같은 기준으로 뽑는다.
 */
export function extractSymbols(root: Node, lang: ParseLang = 'typescript'): ExtractedSymbol[] {
  if (lang === 'rust') return extractRustSymbols(root);
  const out: ExtractedSymbol[] = [];
  for (const child of root.namedChildren) visitTopLevel(child, out);
  return out;
}

function visitTopLevel(node: Node, out: ExtractedSymbol[]): void {
  if (node.type === 'export_statement') {
    const decl = node.namedChildren.find(c => DECLARATION_TYPES.has(c.type));
    if (decl) visitDeclaration(decl, node, true, out);
    return;
  }
  // .d.ts 등의 'declare function x(): void;'
  if (node.type === 'ambient_declaration') {
    for (const c of node.namedChildren) if (DECLARATION_TYPES.has(c.type)) visitDeclaration(c, node, false, out);
    return;
  }
  if (DECLARATION_TYPES.has(node.type)) visitDeclaration(node, node, false, out);
}

const DECLARATION_TYPES = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_signature',
  'class_declaration',
  'abstract_class_declaration',
  'interface_declaration',
  'type_alias_declaration',
  'enum_declaration',
  'lexical_declaration',
  'variable_declaration',
]);

/**
 * @param decl 선언 노드
 * @param outer export 등으로 감싼 바깥 노드. 위치·해시·문서 주석은 바깥 기준으로 잡는다.
 */
function visitDeclaration(decl: Node, outer: Node, exported: boolean, out: ExtractedSymbol[]): void {
  const doc = docCommentBefore(outer);
  const base = { exported, doc, startLine: outer.startPosition.row + 1, endLine: outer.endPosition.row + 1, hash: sha1(outer.text) };

  switch (decl.type) {
    case 'function_declaration':
    case 'generator_function_declaration':
    case 'function_signature': {
      const name = nameOf(decl);
      if (name) out.push({ ...base, name, qualifiedName: name, kind: 'function', signature: signatureBefore(decl, 'body') });
      return;
    }
    case 'class_declaration':
    case 'abstract_class_declaration': {
      const name = nameOf(decl);
      if (!name) return;
      out.push({ ...base, name, qualifiedName: name, kind: 'class', signature: signatureBefore(decl, 'body') });
      const body = decl.childForFieldName('body');
      if (body) visitClassBody(body, name, exported, out);
      return;
    }
    case 'interface_declaration':
    case 'type_alias_declaration':
    case 'enum_declaration': {
      const name = nameOf(decl);
      const kind: SymbolKind = decl.type === 'interface_declaration' ? 'interface' : decl.type === 'enum_declaration' ? 'enum' : 'type';
      const signature = decl.type === 'type_alias_declaration' ? clip(decl.text) : signatureBefore(decl, 'body');
      if (name) out.push({ ...base, name, qualifiedName: name, kind, signature });
      return;
    }
    case 'lexical_declaration':
    case 'variable_declaration':
      for (const declarator of decl.namedChildren) {
        if (declarator.type !== 'variable_declarator') continue;
        const nameNode = declarator.childForFieldName('name');
        // 구조 분해 선언({ a, b } = ...)은 이름 하나로 대표할 수 없어 건너뛴다.
        if (nameNode?.type !== 'identifier') continue;
        const value = declarator.childForFieldName('value');
        const isFunction = value !== null && FUNCTION_VALUES.has(value.type);
        // 함수가 아닌 변수는 export된 것만 남긴다 (내부 상수까지 넣으면 구조를 훑기 어려워진다).
        if (!isFunction && !exported) continue;
        out.push({
          ...base,
          name: nameNode.text,
          qualifiedName: nameNode.text,
          kind: isFunction ? 'function' : 'variable',
          signature: isFunction && value ? signatureBefore(declarator, 'body', value) : clip(declarator.text.split('\n')[0] ?? ''),
        });
      }
      return;
  }
}

const FUNCTION_VALUES = new Set(['arrow_function', 'function_expression', 'function', 'generator_function']);

function visitClassBody(body: Node, className: string, exported: boolean, out: ExtractedSymbol[]): void {
  for (const member of body.namedChildren) {
    if (member.type !== 'method_definition' && member.type !== 'abstract_method_signature' && member.type !== 'method_signature') continue;
    const name = nameOf(member);
    if (!name) continue;
    out.push({
      name,
      qualifiedName: `${className}.${name}`,
      kind: 'method',
      exported: exported && !isNonPublic(member, name),
      signature: signatureBefore(member, 'body'),
      doc: docCommentBefore(member),
      startLine: member.startPosition.row + 1,
      endLine: member.endPosition.row + 1,
      hash: sha1(member.text),
    });
  }
}

/** '#name' 또는 private·protected 멤버는 클래스 밖에서 쓸 수 없으므로 export로 보지 않는다. */
function isNonPublic(member: Node, name: string): boolean {
  if (name.startsWith('#')) return true;
  const modifier = member.namedChildren.find(c => c.type === 'accessibility_modifier')?.text;
  return modifier === 'private' || modifier === 'protected';
}

function nameOf(node: Node): string | undefined {
  return node.childForFieldName('name')?.text;
}

/**
 * 본문 앞까지의 원문을 시그니처로 쓴다. 공백을 하나로 줄이고 길이를 자른다.
 * @param bodyOwner 본문 필드를 가진 노드 (화살표 함수처럼 선언과 다를 때 지정)
 */
export function signatureBefore(node: Node, bodyField: string, bodyOwner: Node = node): string {
  const body = bodyOwner.childForFieldName(bodyField);
  const end = body ? body.startIndex - node.startIndex : node.text.length;
  return clip(node.text.slice(0, end).replace(/\s*(=>|\{|;)?\s*$/, ''));
}

export function clip(text: string, max = MAX_SIGNATURE): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
}

/** 바로 위에 붙은 '/** ... *\/' 주석만 문서로 본다. 한 줄 이상 떨어진 주석은 다른 맥락일 수 있다. */
function docCommentBefore(node: Node): string | null {
  const prev = node.previousNamedSibling;
  if (prev?.type !== 'comment' || !prev.text.startsWith('/**')) return null;
  if (node.startPosition.row - prev.endPosition.row > 1) return null;
  const text = prev.text
    .replace(/^\/\*\*\s?/, '')
    .replace(/\s*\*\/$/, '')
    .split('\n')
    .map(line => line.replace(/^\s*\*\s?/, ''))
    .join('\n')
    .trim();
  return clipDoc(text);
}

/** 문서 주석 본문을 길이에 맞춰 자른다. 비었으면 null */
export function clipDoc(text: string): string | null {
  if (!text) return null;
  return text.length > MAX_DOC ? text.slice(0, MAX_DOC - 1) + '…' : text;
}
