import { createHash } from 'node:crypto';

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
 * 4: import 대상(imports 표)도 색인 때 담는다
 * 5: Java·C#·C++의 import·using·#include와 Java package·C# 점 이름 namespace를 담는다 (Go·Kotlin·C는 새로 지원해 DEC-090으로 다시 파싱)
 */
export const EXTRACTOR_VERSION = 5;

const MAX_SIGNATURE = 300;
const MAX_DOC = 500;

export function sha1(text: string | Uint8Array): string {
  return createHash('sha1').update(text).digest('hex');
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
