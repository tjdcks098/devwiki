// 코드 화면과 wiki_refs의 "부르는 것": 심볼 본문에 쓰인 이름 가운데, 같은 파일, 이 파일이 import·use한 파일,
// import 없이 쓰는 같은 패키지의 파일(Go·Java·Kotlin·C#)의 심볼과 이름이 맞는 것. 누를 때 계산하고 인덱스에는 저장하지 않는다(DEC-059와 같은 방식).
// 이름으로만 맞추므로 지역 변수가 다른 파일의 심볼과 이름이 같으면 섞이고, 선언 없이 전체 경로로 부르는 것은 빠진다.
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { importTargets } from './deps.ts';
import { resolveContext } from './packages.ts';
import { languageById } from './languages/index.ts';
import { withTree, type Parsers } from './parser.ts';
import { readCodeText } from './source.ts';
import { calledAt, lastSegment } from './usages.ts';

export interface CallTarget {
  path: string;
  symbol: string;
  line: number;
}

export interface Call {
  /** 본문에 쓰인 이름 */
  name: string;
  /** 그 이름이 쓰인 줄 */
  lines: number[];
  /** 이름이 맞는 심볼. 둘 이상이면 어느 것인지 이름만으로는 모른다 */
  targets: CallTarget[];
  /** 부르는 꼴이 한 번이라도 있는가 (calledAt). 없으면 같은 이름의 필드나 변수일 수 있다 */
  called: boolean;
}

export interface CallResult {
  /** 이 언어가 이름 찾기와 의존 관계를 지원하는가 */
  supported: boolean;
  calls: Call[];
}

interface SymRow {
  file: string;
  qualified_name: string;
  start_line: number;
  end_line: number;
}

export function findCalls(db: Db, root: string, parsers: Parsers, path: string, symbol: string): CallResult {
  const file = db.get<{ lang: string | null }>('SELECT lang FROM files WHERE path = ?', path);
  // 오버로드처럼 이름이 같은 정의는 모두 합쳐 본다. 화면과 AI가 심볼을 이름으로 가리키므로 하나만 보면 나머지가 부르는 것이 빠진다
  const defs = db.all<{ start_line: number; end_line: number }>(
    'SELECT start_line, end_line FROM symbols WHERE file = ? AND qualified_name = ? ORDER BY start_line',
    path,
    symbol,
  );
  if (!file || !defs.length) throw new DevWikiError('code.notFound', { path: `${path}#${symbol}` });
  const parse = file.lang ? languageById(file.lang)?.parse : undefined;
  const text = readCodeText(root, path)?.replace(/^\uFEFF/, '') ?? null;
  if (!parse || text === null) return { supported: false, calls: [] };

  const types = parse.usage.identifierTypes;
  const own = lastSegment(symbol);
  const used = new Map<string, Set<number>>();
  const called = new Set<string>();
  withTree(parsers, file.lang!, text, r => {
    for (const n of r.descendantsOfType([...types])) {
      if (!n) continue;
      const line = n.startPosition.row + 1;
      if (!defs.some(d => line >= d.start_line && line <= d.end_line)) continue;
      // 정의 줄의 자기 이름은 부르는 것이 아니다
      if (n.text === own && defs.some(d => line === d.start_line)) continue;
      used.set(n.text, (used.get(n.text) ?? new Set()).add(line));
      if (!called.has(n.text) && calledAt(text, n)) called.add(n.text);
    }
  });
  if (!used.size) return { supported: true, calls: [] };

  const ctx = resolveContext(db);
  const files = [...new Set([path, ...(parse.deps?.packageMates?.(path, ctx) ?? []), ...(importTargets(parsers, file.lang!, text, path, ctx) ?? [])])];
  const marks = files.map(() => '?').join(',');
  const candidates = db
    .all<SymRow>(`SELECT file, qualified_name, start_line, end_line FROM symbols WHERE file IN (${marks}) ORDER BY file, start_line`, ...files)
    // 자기 자신과 그 안의 멤버는 이 심볼의 일부다
    .filter(s => !(s.file === path && defs.some(d => s.start_line >= d.start_line && s.end_line <= d.end_line)));
  const byName = new Map<string, CallTarget[]>();
  for (const s of candidates) {
    const name = lastSegment(s.qualified_name);
    if (!used.has(name)) continue;
    // 오버로드는 화면과 그래프에서 한 심볼이다. 정의 수만큼 넣으면 후보가 여럿인 것(이름만 같음)으로 보인다
    if (byName.get(name)?.some(t => t.path === s.file && t.symbol === s.qualified_name)) continue;
    byName.set(name, [...(byName.get(name) ?? []), { path: s.file, symbol: s.qualified_name, line: s.start_line }]);
  }
  const calls = [...byName].map(([name, targets]) => ({ name, lines: [...used.get(name)!].sort((a, b) => a - b), targets, called: called.has(name) }));
  return { supported: true, calls: calls.sort((a, b) => a.lines[0]! - b.lines[0]! || a.name.localeCompare(b.name)) };
}
