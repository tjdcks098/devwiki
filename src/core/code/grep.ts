// 코드 본문 검색: 인덱스에 있는 글자 파일에서 낱말이 든 줄을 찾는다. 이름 검색(searchCode)이 못 찾는
// 문자열·설정 키·오류 메시지 같은 것을 모르는 언어의 코드에서도 찾게 한다. 정규식은 받지 않는다.
import type { Db } from '../db/adapter.ts';
import { readCodeText } from './source.ts';
import { enclosingSymbol } from './usages.ts';

/** 보여 줄 줄 수 한도. 넘으면 멈추고 더 있다고 알린다 */
const HIT_LIMIT = 300;
/** 한 줄을 보여 줄 때 최대 글자 수 (긴 줄은 찾은 곳 둘레만) */
const LINE_SHOWN = 200;
export const TEXT_QUERY_MIN = 2;

export interface TextHit {
  path: string;
  line: number;
  text: string;
  /** text 안에서 찾은 곳의 시작 (화면 강조용) */
  at: number;
  /** 그 줄을 품은 심볼. 함수 밖이면 null */
  inside: string | null;
}

export interface TextSearchOptions {
  /** 그 아래(디렉터리) 또는 그 파일만 */
  path?: string;
  /** 앞뒤가 글자·숫자·_가 아닌 곳만 (낱말 단위) */
  word?: boolean;
  /** 대소문자를 가린다 */
  caseSensitive?: boolean;
}

export interface TextSearch {
  hits: TextHit[];
  /** 찾은 줄이 들어 있는 파일 수 */
  files: number;
  /** HIT_LIMIT에서 멈췄는지 */
  more: boolean;
  scanned: number;
}

/** 긴 줄은 찾은 곳 앞뒤만 남긴다. 남긴 글자 안에서 찾은 곳의 위치도 돌려준다 */
function clipAround(line: string, at: number, len: number): { text: string; at: number } {
  const text = line.trim();
  const lead = line.length - line.trimStart().length;
  if (text.length <= LINE_SHOWN) return { text, at: at - lead };
  const start = Math.max(0, at - lead - Math.floor((LINE_SHOWN - len) / 2));
  const prefix = start > 0 ? '…' : '';
  return { text: `${prefix}${text.slice(start, start + LINE_SHOWN)}${start + LINE_SHOWN < text.length ? '…' : ''}`, at: at - lead - start + prefix.length };
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;

/** 줄에서 처음 맞는 곳. 낱말 단위면 앞뒤가 낱말 글자가 아닌 곳만 */
function findIn(line: string, q: string, word: boolean): number {
  for (let at = line.indexOf(q); at >= 0; at = line.indexOf(q, at + 1)) {
    if (!word) return at;
    const before = at > 0 ? line[at - 1]! : '';
    const after = line[at + q.length] ?? '';
    if (!WORD_CHAR.test(before) && !WORD_CHAR.test(after)) return at;
  }
  return -1;
}

/**
 * 대소문자를 가리지 않는 부분 일치. path를 주면 그 디렉터리(또는 파일) 아래만 찾는다.
 * 경로 순으로 읽어 HIT_LIMIT에서 멈춘다. 이진 파일과 2MB를 넘는 파일은 건너뛴다(소스 보기와 같은 한도).
 */
export function searchCodeText(db: Db, root: string, query: string, opts: TextSearchOptions = {}): TextSearch {
  const path = opts.path ?? '';
  const fold = (s: string) => (opts.caseSensitive ? s : s.toLowerCase());
  const q = fold(query.trim());
  if (q.length < TEXT_QUERY_MIN) return { hits: [], files: 0, more: false, scanned: 0 };
  const prefix = path.replace(/^\/+|\/+$/g, '');
  const files = db
    .all<{ path: string }>('SELECT path FROM files ORDER BY path')
    .filter(f => !prefix || f.path === prefix || f.path.startsWith(`${prefix}/`));
  const hits: TextHit[] = [];
  const found = new Set<string>();
  let scanned = 0;
  for (const f of files) {
    const text = readCodeText(root, f.path);
    if (text === null || text.includes('\0')) continue;
    scanned++;
    if (!fold(text).includes(q)) continue;
    const lines = text.split('\n');
    const insideOf = enclosingSymbol(db, f.path);
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i]!.replace(/\r$/, '');
      const at = findIn(fold(raw), q, opts.word === true);
      if (at < 0) continue;
      if (hits.length >= HIT_LIMIT) return { hits, files: found.size, more: true, scanned };
      hits.push({ path: f.path, line: i + 1, ...clipAround(raw, at, q.length), inside: insideOf(i + 1) });
      found.add(f.path);
    }
  }
  return { hits, files: found.size, more: false, scanned };
}
