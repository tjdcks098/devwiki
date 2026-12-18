import { createHash } from 'node:crypto';
import type { Node } from 'web-tree-sitter';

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
export const EXTRACTOR_VERSION = 3;

const MAX_SIGNATURE = 300;
const MAX_DOC = 500;

export function sha1(text: string | Uint8Array): string {
  return createHash('sha1').update(text).digest('hex');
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

/** 문서 주석 본문을 길이에 맞춰 자른다. 비었으면 null */
export function clipDoc(text: string): string | null {
  if (!text) return null;
  return text.length > MAX_DOC ? text.slice(0, MAX_DOC - 1) + '…' : text;
}
