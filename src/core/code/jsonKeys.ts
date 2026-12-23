// JSON 파일의 최상위 키. 연결을 `package.json#scripts`처럼 좁게 거는 데만 쓴다.
// 심볼 표(symbols)에 넣지 않는다: 검색·설명 작업·용어·코드 이름 검사가 `name`·`version` 같은 키를 코드 이름으로 보게 된다.
// 언어 모듈의 parse로 두지도 않는다: 그러면 JSON이 코드 파일이 되어 본문 언급이 내용까지 보게 된다 (DEC-151)
import { sha1 } from './extract.ts';

export interface JsonKey {
  name: string;
  startLine: number;
  endLine: number;
  /** `"키": 값` 원문의 해시 */
  hash: string;
}

/** 키가 이보다 많거나 글이 이보다 길면 설정이 아니라 데이터로 보고 뽑지 않는다 */
const KEYS_MAX = 200;
const TEXT_MAX = 1024 * 1024;

/**
 * 문자열, 주석(tsconfig.json), 묶음·구분 기호. 닫지 않은 문자열·주석은 끝까지 한 토큰으로 본다: 맞추지 못하게 두면
 * 끝이 잘린 파일에서 안쪽 따옴표마다 끝까지 다시 훑어, 224KB에 19초가 걸리고 hook 시간(15초)을 넘긴다
 */
const TOKEN = /"[^"\\]*(?:\\[^][^"\\]*)*(?:"|\\?$)|\/\/[^\n]*|\/\*[^]*?(?:\*\/|$)|[{}[\],]/g;

/** 글자를 훑어 찾는다. JSON.parse는 줄 번호를 주지 않고 주석을 받지 않는다. 최상위가 객체가 아니면 빈 목록 */
export function jsonKeys(text: string): JsonKey[] {
  if (text.length > TEXT_MAX) return [];
  const keys: JsonKey[] = [];
  let depth = 0;
  let open: { name: string; at: number; line: number } | null = null;
  let line = 1;
  let counted = 0;
  const lineAt = (at: number) => {
    for (; counted < at; counted++) if (text.charCodeAt(counted) === 10) line++;
    return line;
  };
  for (const { 0: token, index } of text.matchAll(TOKEN)) {
    const c = token[0]!;
    if (c === '/') continue;
    if (c === '"') {
      if (depth === 1 && !open) open = { name: token.slice(1, -1), at: index, line: lineAt(index) };
    } else if (c === '{' || c === '[') {
      if (++depth === 1 && c === '[') return [];
    } else {
      if (depth === 1 && open) {
        const source = text.slice(open.at, index).trimEnd();
        keys.push({ name: open.name, startLine: open.line, endLine: lineAt(open.at + source.length), hash: sha1(source) });
        if (keys.length > KEYS_MAX) return [];
        open = null;
      }
      if (c !== ',') depth--;
    }
  }
  return keys;
}
