// 코드 화면의 "이름이 같은 곳": 심볼 이름이 쓰인 줄을 저장소에서 찾는다. 누를 때 계산하고 인덱스에는 저장하지 않는다.
// 이름으로만 맞추므로(타입을 풀지 않는다) 이름이 같은 다른 것도 섞인다. 화면에 그렇게 밝힌다.
// 정의 파일 자신, 정의 파일을 import·use한 파일, import 없이 쓰는 같은 패키지의 파일(Go·Java·Kotlin·C#)의 줄은
// confirmed로 표시하고 먼저 보인다.
import type { Node } from 'web-tree-sitter';
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { indexedImportTargets } from './deps.ts';
import { languageById } from './languages/index.ts';
import { resolveContext } from './packages.ts';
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
  /** 정의 파일 자신이거나 정의 파일을 import·use한 파일인가. 아니면 이름만 같은 다른 것일 수 있다 */
  confirmed: boolean;
  /** 그 줄에 이름을 부르는 꼴이 있는가 (calledAt) */
  called: boolean;
}

export interface UsageResult {
  /** 찾은 이름: 'Store::rot'이면 'rot' */
  name: string;
  usages: Usage[];
  /** 찾은 전체 수. usages보다 크면 잘린 것이다 */
  total: number;
  /** 그중 confirmed인 수 */
  confirmed: number;
}

const MAX_TEXT = 160;

/** 심볼 이름의 마지막 조각 ('Class.method' → 'method', 'Type::fn' → 'fn') */
export function lastSegment(qualifiedName: string): string {
  return qualifiedName.split(/::|\./).at(-1) ?? qualifiedName;
}

/** 이름 뒤의 타입 인자('<'부터)가 닫히는 자리 다음. 닫히지 않으면(크기 비교 등) -1 */
function afterTypeArguments(text: string, at: number): number {
  let depth = 0;
  let parens = 0;
  for (let i = at; i < Math.min(text.length, at + 400); i++) {
    const c = text[i];
    if (c === '<') depth++;
    else if (c === '(') parens++;
    else if (c === ')' && --parens < 0) return -1;
    // 함수 타입의 화살표(=>, ->)는 닫는 괄호가 아니다
    else if (c === '>' && text[i - 1] !== '=' && text[i - 1] !== '-' && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * 이름을 부르는 꼴인가: 괄호, 타입 인자 뒤의 괄호, 매크로, Kotlin의 끝 람다, JSX 요소, 데코레이터 (DEC-188).
 * 이름만 맞추면 같은 이름의 필드와 지역 변수까지 부르는 것으로 보여, 호출 그래프의 실선은 이 꼴이 있는 것만 그린다.
 * @param text 파싱한 글 (BOM을 뺀 것이라 노드 위치와 맞는다)
 */
export function calledAt(text: string, n: Node): boolean {
  const rest = /^(?:[ \t]*(?:\?\.|::)?(?=\()|(?:\?\.|::)?(?=<))/.exec(text.slice(n.endIndex, n.endIndex + 40));
  if (rest) {
    const at = n.endIndex + rest[0].length;
    if (text[at] === '(') return true;
    const end = afterTypeArguments(text, at);
    if (end > 0 && /^[ \t]*\(/.test(text.slice(end, end + 10))) return true;
  }
  const next = text.slice(n.endIndex, n.endIndex + 10);
  if (/^![ \t]*[({[]/.test(next)) return true;
  if (/^[ \t]*\{/.test(next)) {
    const callee = n.parent?.type === 'navigation_expression' && n.parent.endIndex === n.endIndex ? n.parent.parent : n.parent;
    if (callee?.type === 'call_expression') return true;
  }
  const before = text[n.startIndex - 1];
  // '<' 앞이 이름이면 타입 인자(Map<Foo>)다. JSX 요소만 센다
  return before === '@' || (before === '<' && [n.parent, n.parent?.parent].some(p => p?.type.startsWith('jsx_')));
}

/** 파일의 줄 번호를 주면 그 줄을 품은 가장 안쪽 심볼의 이름. 함수 밖이면 null */
export function enclosingSymbol(db: Db, path: string): (line: number) => string | null {
  const symbols = db.all<{ qualified_name: string; start_line: number; end_line: number }>('SELECT qualified_name, start_line, end_line FROM symbols WHERE file = ?', path);
  return line => symbols.filter(s => s.start_line <= line && line <= s.end_line).sort((a, b) => a.end_line - a.start_line - (b.end_line - b.start_line))[0]?.qualified_name ?? null;
}

export function findUsages(db: Db, root: string, parsers: Parsers, path: string, symbol: string): UsageResult {
  const file = db.get<{ lang: string | null }>('SELECT lang FROM files WHERE path = ?', path);
  const def = db.get<{ start_line: number }>('SELECT start_line FROM symbols WHERE file = ? AND qualified_name = ? ORDER BY start_line LIMIT 1', path, symbol);
  if (!file || !def) throw new DevWikiError('code.notFound', { path: `${path}#${symbol}` });
  const usage = file.lang ? languageById(file.lang)?.parse?.usage : undefined;
  const name = lastSegment(symbol);
  if (!usage) return { name, usages: [], total: 0, confirmed: 0 };
  // 서로 부를 수 있는 언어(같은 group)의 파일만 본다
  const langs = new Set(db.all<{ lang: string }>('SELECT DISTINCT lang FROM files WHERE lang IS NOT NULL').map(r => r.lang).filter(l => languageById(l)?.parse?.usage.group === usage.group));
  const files = db.all<{ path: string; lang: string }>('SELECT path, lang FROM files WHERE lang IS NOT NULL ORDER BY path').filter(f => langs.has(f.lang));
  const ctx = resolveContext(db);
  const mates = new Set(languageById(file.lang!)?.parse?.deps?.packageMates?.(path, ctx) ?? []);
  const matched: { path: string; text: string; rows: number[]; called: Set<number>; confirmed: boolean }[] = [];
  for (const f of files) {
    const text = readCodeText(root, f.path)?.replace(/^\uFEFF/, '') ?? null;
    // 글자로 먼저 거른다. 대부분의 파일은 파싱하지 않는다
    if (text === null || !text.includes(name)) continue;
    const types = languageById(f.lang)!.parse!.usage.identifierTypes;
    const called = new Set<number>();
    let rows = withTree(parsers, f.lang, text, r => [...new Set(r.descendantsOfType([...types]).filter(n => n?.text === name).map(n => {
      const row = n!.startPosition.row + 1;
      if (calledAt(text, n!)) called.add(row);
      return row;
    }))]);
    // 정의 줄은 쓰인 곳이 아니다. 이 심볼만이 아니라 이름이 같은 다른 정의(트레이트 구현, 같은 이름 메서드)도 뺀다
    const defLines = new Set(
      db.all<{ qualified_name: string; start_line: number }>('SELECT qualified_name, start_line FROM symbols WHERE file = ?', f.path)
        .filter(s => lastSegment(s.qualified_name) === name)
        .map(s => s.start_line),
    );
    rows = rows.filter(r => !defLines.has(r));
    if (!rows.length) continue;
    // import로 이 파일을 가리키는지는 색인에 담아 둔 import 대상으로 본다 (다시 파싱하지 않음)
    const confirmed = f.path === path || mates.has(f.path) || indexedImportTargets(db, f.path, ctx).has(path);
    matched.push({ path: f.path, text, rows, called, confirmed });
  }
  // 확인된 파일을 먼저: 한도에 걸려 잘려도 확실한 쪽이 남게
  matched.sort((a, b) => Number(b.confirmed) - Number(a.confirmed) || a.path.localeCompare(b.path));
  const found: Usage[] = [];
  let total = 0;
  let confirmedTotal = 0;
  for (const f of matched) {
    total += f.rows.length;
    if (f.confirmed) confirmedTotal += f.rows.length;
    if (found.length >= USAGE_LIMIT) continue;
    const lines = f.text.split('\n');
    const insideOf = enclosingSymbol(db, f.path);
    for (const line of f.rows) {
      if (found.length >= USAGE_LIMIT) break;
      const body = (lines[line - 1] ?? '').trim();
      found.push({ path: f.path, line, text: body.length > MAX_TEXT ? body.slice(0, MAX_TEXT - 1) + '…' : body, inside: insideOf(line), confirmed: f.confirmed, called: f.called.has(line) });
    }
  }
  return { name, usages: found, total, confirmed: confirmedTotal };
}
