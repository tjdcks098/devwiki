// 코드 화면의 "이름이 같은 곳": 심볼 이름이 쓰인 줄을 저장소에서 찾는다. 누를 때 계산하고 인덱스에는 저장하지 않는다.
// 이름으로만 맞추므로(타입을 풀지 않는다) 이름이 같은 다른 것도 섞인다. 화면에 그렇게 밝힌다.
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { languageById } from './languages/index.ts';
import { withTree, type Parsers } from './parser.ts';
import { readCodeText } from './source.ts';

/** 한 번에 보일 최대 개수. 흔한 이름(new, get)은 수천 곳이라 다 보여줘도 읽을 수 없다 */
export const USAGE_LIMIT = 300;

export interface Usage {
  path: string;
  line: number;
  /** 그 줄 (앞뒤 공백을 걷고 길면 자른다) */
  text: string;
  /** 그 줄을 품은 가장 안쪽 심볼. 함수 밖(최상위 문장)이면 null */
  inside: string | null;
}

export interface UsageResult {
  /** 찾은 이름: 'Store::rot'이면 'rot' */
  name: string;
  usages: Usage[];
  /** 찾은 전체 수. usages보다 크면 잘린 것이다 */
  total: number;
}

const MAX_TEXT = 160;

/** 심볼 이름의 마지막 조각 ('Class.method' → 'method', 'Type::fn' → 'fn') */
export function lastSegment(qualifiedName: string): string {
  return qualifiedName.split(/::|\./).at(-1) ?? qualifiedName;
}

export function findUsages(db: Db, root: string, parsers: Parsers, path: string, symbol: string): UsageResult {
  const file = db.get<{ lang: string | null }>('SELECT lang FROM files WHERE path = ?', path);
  const def = db.get<{ start_line: number }>('SELECT start_line FROM symbols WHERE file = ? AND qualified_name = ? ORDER BY start_line LIMIT 1', path, symbol);
  if (!file || !def) throw new DevWikiError('code.notFound', { path: `${path}#${symbol}` });
  const usage = file.lang ? languageById(file.lang)?.parse?.usage : undefined;
  const name = lastSegment(symbol);
  if (!usage) return { name, usages: [], total: 0 };
  // 서로 부를 수 있는 언어(같은 group)의 파일만 본다
  const langs = new Set(db.all<{ lang: string }>('SELECT DISTINCT lang FROM files WHERE lang IS NOT NULL').map(r => r.lang).filter(l => languageById(l)?.parse?.usage.group === usage.group));
  const files = db.all<{ path: string; lang: string }>('SELECT path, lang FROM files WHERE lang IS NOT NULL ORDER BY path').filter(f => langs.has(f.lang));
  const found: Usage[] = [];
  let total = 0;
  for (const f of files) {
    const text = readCodeText(root, f.path);
    // 글자로 먼저 거른다. 대부분의 파일은 파싱하지 않는다
    if (text === null || !text.includes(name)) continue;
    const types = languageById(f.lang)!.parse!.usage.identifierTypes;
    let rows = withTree(parsers, f.lang, text, r => [...new Set(r.descendantsOfType([...types]).filter(n => n?.text === name).map(n => n!.startPosition.row + 1))]);
    // 정의 줄은 쓰인 곳이 아니다
    if (f.path === path) rows = rows.filter(r => r !== def.start_line);
    if (!rows.length) continue;
    total += rows.length;
    if (found.length >= USAGE_LIMIT) continue;
    const lines = text.split('\n');
    const symbols = db.all<{ qualified_name: string; start_line: number; end_line: number }>('SELECT qualified_name, start_line, end_line FROM symbols WHERE file = ?', f.path);
    for (const line of rows) {
      if (found.length >= USAGE_LIMIT) break;
      const inside = symbols.filter(s => s.start_line <= line && line <= s.end_line).sort((a, b) => a.end_line - a.start_line - (b.end_line - b.start_line))[0];
      const body = (lines[line - 1] ?? '').trim();
      found.push({ path: f.path, line, text: body.length > MAX_TEXT ? body.slice(0, MAX_TEXT - 1) + '…' : body, inside: inside?.qualified_name ?? null });
    }
  }
  return { name, usages: found, total };
}
