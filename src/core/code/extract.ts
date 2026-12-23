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
  /**
   * 선언 원문(줄 끝은 LF)의 해시. 연결된 결정의 stale 판정에 쓴다.
   * 꾸밈(Rust 속성, TS 메서드의 데코레이터)이 선언 밖에 놓이는 선언은 '원문+꾸밈' 꼴이다 (decoratedHash)
   */
  hash: string;
  /** 같은 원문을 CRLF로 썼을 때의 해시. 줄 끝을 맞추지 않던 판의 검토 기록을 알아보는 데만 쓴다. 그 판은 꾸밈을 보지 않았으므로 꾸밈은 넣지 않는다 */
  crlfHash: string;
  /** 추출 판 5까지가 해시하던 글이 지금과 다르면(C·C++ 함수는 선언자만) 그 글의 해시. 그때 crlfHash도 그 글의 것이다. 색인할 때 디스크의 줄 끝에 맞는 하나만 담는다 */
  olderHash?: string;
  /** 선언 밖에 놓인 꾸밈까지 넣은 첫 줄. 비교 화면이 쓰고 색인에는 담지 않는다. 꾸밈이 없으면 없다 */
  decoratedLine?: number;
}

/**
 * 추출 규칙이 바뀌면 올린다. 인덱스에 기록된 값과 다르면 내용이 같은 파일도 다시 파싱한다.
 * 해시만 보면 규칙이 바뀌어도 옛 결과가 남기 때문이다.
 * 4: import 대상(imports 표)도 색인 때 담는다
 * 5: Java·C#·C++의 import·using·#include와 Java package·C# 점 이름 namespace를 담는다 (Go·Kotlin·C는 새로 지원해 DEC-090으로 다시 파싱)
 * 6: C·C++ 함수가 선언자 한 줄이 아니라 반환 타입부터 본문 끝까지를 차지하고, 클래스 밖 정의는 'Class.method'다.
 *    Java를 정식 지원으로 올리고(enum·record·생성자·상수·문서·공개 여부), Kotlin 중첩 타입·enum companion 함수·const를 담는다.
 *    Kotlin 2.2 구문이 뒤 선언을 삼키지 않으며, Go의 '_'는 담지 않는다.
 *    C·C++의 상수·매크로·별칭·union도 뽑고, 내보내기 매크로가 붙은 클래스를 제 이름으로 읽는다.
 *    C#의 enum·struct·record·delegate·생성자·상수·내용 있는 프로퍼티도 뽑고, C#의 공개 여부와 C·C++·C#의 문서 주석을 채운다.
 *    Rust 속성과 TS 메서드의 데코레이터를 심볼 해시에 넣고, Rust는 use 없이 전체 경로로 쓴 것도 import로 담는다
 * 7: C·C++의 '#if' 갈래마다 따로 연 괄호, 앞뒤에 붙은 매크로, 홀로 선 매크로 줄이 그 뒤의 선언을 잃게 하지 않는다
 */
export const EXTRACTOR_VERSION = 7;

const MAX_SIGNATURE = 300;
const MAX_DOC = 500;

export function sha1(text: string | Uint8Array): string {
  return createHash('sha1').update(text).digest('hex');
}

/**
 * 꾸밈이 선언 밖에 놓일 수 있는 선언의 해시. 꾸밈이 없어도 '+'를 붙인다:
 * 붙이지 않으면 꾸밈이 새로 생긴 것과, 꾸밈을 보지 않던 판이 적은 검토 기록을 가릴 수 없다 (links.ts의 기준점 옮기기)
 */
export function decoratedHash(text: string, decorations: string): string {
  return `${sha1(text)}+${decorations ? sha1(decorations) : ''}`;
}

/** 꾸밈을 뺀 원문만의 해시 */
export const bodyHash = (hash: string): string => hash.split('+')[0]!;

/**
 * 줄 끝을 LF로 맞춘 바이트 (UTF-8이 아닌 파일도 깨지지 않게 바이트 단위). git의 core.autocrlf(Windows 설치 기본값 true)는 같은 커밋을
 * PC마다 다른 줄 끝으로 풀어 놓으므로, 해시는 늘 이것으로 만든다
 */
export function toLf(content: Buffer): Buffer {
  return content.includes('\r\n') ? Buffer.from(content.toString('latin1').replaceAll('\r\n', '\n'), 'latin1') : content;
}

/** LF로 맞춘 바이트를 CRLF로 */
export function toCrlf(lf: Buffer): Buffer {
  return Buffer.from(lf.toString('latin1').replaceAll('\n', '\r\n'), 'latin1');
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
