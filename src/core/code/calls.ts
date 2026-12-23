// 코드 화면과 wiki_refs의 "부르는 것": 심볼 본문에 쓰인 이름 가운데, 같은 파일, 이 파일이 import·use한 파일,
// import 없이 쓰는 같은 패키지의 파일(Go·Java·Kotlin·C#), 거기 없으면 건너 보이는 파일(C·C++·C#)의 심볼과 이름이 맞는 것. 누를 때 계산하고 인덱스에는 저장하지 않는다(DEC-059와 같은 방식).
// 이름으로 맞추고 적힌 꼴이 어긋난 것은 뺀다(forms.ts). 타입을 풀지 않으므로 지역 변수가 다른 파일의 심볼과 이름이 같으면 섞이고, 선언 없이 전체 경로로 부르는 것은 Rust의 크레이트 안 경로만 잡는다.
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { declarationPairs, importTargets, reachableFiles } from './deps.ts';
import { isDeclaredName, siteReader, type FormTarget } from './forms.ts';
import { resolveContext } from './packages.ts';
import { languageById } from './languages/index.ts';
import { withTree, type Parsers } from './parser.ts';
import { readCodeText } from './source.ts';
import { calledAt, enclosingSymbol, inDefinitionHead, lastSegment, namesOwner } from './usages.ts';

export interface CallTarget {
  path: string;
  symbol: string;
  line: number;
  /**
   * 이 심볼로 정해지는가: 맞는 후보가 이것 하나이거나, 나머지 후보가 같은 것을 파일마다 나눠 정의한 것이다 (DepsSupport.uniqueNames).
   * 아니면 후보 가운데 어느 것인지 이름만으로는 모른다
   */
  certain: boolean;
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
  kind: string;
  start_line: number;
  end_line: number;
}

/** 이름이 쓰인 자리 하나 */
interface Use {
  line: number;
  called: boolean;
  /** 이 자리가 그 심볼을 가리킬 수 있는가 (forms.ts) */
  fits: (target: FormTarget, written: boolean) => boolean;
}

const keyOf = (s: SymRow) => `${s.file}#${s.qualified_name}`;
/** 생성자 이름이 클래스와 같은 언어(usage.classNamedConstructors)의 생성자 ('Order.Order'). 클래스 안의 클래스('Shop.Order')도 생성자는 'Order.Order'다 */
const isConstructor = (s: SymRow) => /^([^.]+)\.\1$/.test(s.qualified_name) && (s.kind === 'method' || s.kind === 'function');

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

  const ctx = resolveContext(db);
  const deps = parse.deps;
  const sees = (from: string, to: string) => deps?.sees?.(from, to) ?? true;
  const mates = (deps?.packageMates?.(path, ctx) ?? []).filter(f => sees(path, f));
  const nearFiles = new Set([path, ...mates, ...(importTargets(parsers, file.lang!, text, path, ctx) ?? [])]);
  const farFiles = [...reachableFiles(db, ctx)(path, file.lang!)].filter(f => !nearFiles.has(f));
  const { identifierTypes, forms, classNamedConstructors } = parse.usage;
  const own = lastSegment(symbol);
  const insideOf = enclosingSymbol(db, path);

  /** 그 파일들의 심볼 가운데 본문에 쓰인 이름과 맞는 것 */
  const symbolsIn = (files: Iterable<string>, used: ReadonlySet<string>) => {
    const byName = new Map<string, SymRow[]>();
    const rows = db.all<SymRow>('SELECT file, qualified_name, kind, start_line, end_line FROM symbols WHERE file IN (SELECT value FROM json_each(?)) ORDER BY file, start_line', JSON.stringify([...files]));
    for (const s of rows) {
      const name = lastSegment(s.qualified_name);
      // 자기 자신과 그 안의 멤버는 이 심볼의 일부다
      if (!used.has(name) || (s.file === path && defs.some(d => s.start_line >= d.start_line && s.end_line <= d.end_line))) continue;
      const same = byName.get(name) ?? [];
      // 오버로드는 화면과 그래프에서 한 심볼이다. 정의 수만큼 넣으면 후보가 여럿인 것(이름만 같음)으로 보인다
      if (!same.some(t => keyOf(t) === keyOf(s))) byName.set(name, [...same, s]);
    }
    return byName;
  };

  const uses = new Map<string, Use[]>();
  /** 이름마다 보이는 파일의 후보. 바로 보이는 파일에 없는 이름만 건너 보이는 파일에서 찾는다: 다 섞으면 이름만 같은 후보가 늘어 확인된 연결이 줄어든다 */
  let visible = new Map<string, SymRow[]>();
  withTree(parsers, file.lang!, text, r => {
    const all = r.descendantsOfType([...identifierTypes, ...(forms?.from ?? [])]).map(n => n!);
    const inside = all.flatMap(n => {
      const line = n.startPosition.row + 1;
      return defs.some(d => line >= d.start_line && line <= d.end_line) && identifierTypes.includes(n.type) ? [{ n, name: n.text, line }] : [];
    });
    // 정의 줄의 자기 이름과 선언이 짓는 이름은 부르는 것이 아니다. 생성자의 이름은 머리를 찾은 뒤에 뺀다 (usages.ts와 같다)
    const inHead = inDefinitionHead(inside.filter(x => x.name === own).map(x => x.n), defs);
    const names = inside.filter(x => !(x.name === own && inHead(x.line)) && !isDeclaredName(x.n));
    const used = new Set(names.map(x => x.name));
    const near = symbolsIn(nearFiles, used);
    const far = farFiles.length ? [...symbolsIn(farFiles, new Set([...used].filter(name => !near.has(name))))] : [];
    visible = new Map([...near, ...far.map(([name, rows]) => [name, rows.filter(s => namesOwner(s.qualified_name)(text))] as const)]);
    const siteOf = visible.size ? siteReader(db, ctx)(file.lang!, path, r, all) : undefined;
    for (const { n, name, line } of names) {
      if (!visible.has(name)) continue;
      const use = { line, called: calledAt(text, n), fits: siteOf!(n, () => insideOf(line)) };
      const same = uses.get(name);
      if (same) same.push(use);
      else uses.set(name, [use]);
    }
  });

  const { bodyOf } = declarationPairs(db, root, parsers, ctx);
  const definitions = new Map<string, SymRow>();
  /** 헤더의 원형이면 본문이 있는 정의: 그대로 두면 호출 그래프가 원형 한 줄에서 끊긴다. 본문이 여럿이면(플랫폼마다 따로) 어느 것인지 몰라 원형을 남긴다 */
  const definitionOf = (s: SymRow): SymRow => {
    if (!deps?.functions) return s;
    let one = definitions.get(keyOf(s));
    if (!one) definitions.set(keyOf(s), (one = { ...s, ...bodyOf(s.file, s.qualified_name) }));
    return one;
  };
  /** 한 자리의 후보를 가리키는 심볼로 바꾼다: 원형은 본문으로, 클래스와 그 생성자가 함께 있으면 클래스 하나로 (둘 다 두면 생성 호출이 늘 후보 둘이다) */
  const settle = (fits: readonly SymRow[]): SymRow[] => {
    // 자기 원형은 자기 자신이다
    const found = [...new Map(fits.map(definitionOf).map(s => [keyOf(s), s])).values()].filter(s => keyOf(s) !== `${path}#${symbol}`);
    const others = classNamedConstructors ? found.filter(s => !isConstructor(s)) : found;
    return others.length ? others : found;
  };
  // 나눠 정의한 한 심볼인가: 같은 패키지의 파일들이 같은 이름을 정의한다
  const sameThing = (a: SymRow, b: SymRow) =>
    a.qualified_name === b.qualified_name && [a.file, b.file].every(f => mates.includes(f) && deps?.uniqueNames?.(f));

  // 보이는 파일의 후보(visible)를 자리마다 거른다: 자리의 문법이 가리킬 수 있는 것 → 원형은 본문으로 → 생성자는 클래스로 → 하나로 정해지는가
  const calls: Call[] = [];
  for (const [name, all] of uses) {
    // 같은 이름이라도 적힌 자리(A::new, B::new)마다 가리킬 수 있는 후보가 다르다. 후보가 같은 자리끼리 묶는다
    const groups = new Map<string, Call>();
    for (const use of all) {
      const fits = settle(visible.get(name)!.filter(s => use.fits({ path: s.file, kind: s.kind, symbol: s.qualified_name }, true)));
      // 하나도 없으면 이름만 같은 다른 것이다
      if (!fits.length) continue;
      const key = fits.map(keyOf).join('\n');
      const group = groups.get(key) ?? {
        name,
        lines: [],
        targets: fits.map(s => ({ path: s.file, symbol: s.qualified_name, line: s.start_line, certain: fits.every(o => o === s || sameThing(o, s)) })),
        called: false,
      };
      groups.set(key, group);
      if (!group.lines.includes(use.line)) group.lines.push(use.line);
      group.called ||= use.called;
    }
    calls.push(...groups.values());
  }
  return { supported: true, calls: calls.sort((a, b) => a.lines[0]! - b.lines[0]! || a.name.localeCompare(b.name)) };
}
