// 코드 화면의 "이름이 같은 곳": 심볼 이름이 쓰인 줄을 저장소에서 찾는다. 누를 때 계산하고 인덱스에는 저장하지 않는다.
// 이름으로만 맞추므로(타입을 풀지 않는다) 이름이 같은 다른 것도 섞인다. 화면에 그렇게 밝힌다.
// 정의 파일 자신, 정의 파일을 import·use한 파일, import 없이 쓰는 같은 패키지의 파일(Go·Java·Kotlin·C#)의 줄은
// confirmed로 표시하고 먼저 보인다. C·C++의 정의는 그 원형이 있는 헤더를 include한 파일도 그렇고, 건너 보이는 파일(C·C++·C#)은 클래스 이름을 적은 것만 그렇다.
// 적힌 자리의 글자만으로 그 정의일 수 없음을 아는 줄은 확인으로 치지 않는다 (forms.ts).
import type { Node } from 'web-tree-sitter';
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { declarationPairs, indexedImportTargets, reachableFiles } from './deps.ts';
import { isDeclaredName, siteReader } from './forms.ts';
import { languageById } from './languages/index.ts';
import { resolveContext } from './packages.ts';
import { withTree, type Parsers } from './parser.ts';
import { readCodeText } from './source.ts';
import { outOfTime } from './treesitter.ts';

/** 한 번에 보일 최대 개수. 흔한 이름(new, get)은 수천 곳이라 다 보여줘도 읽을 수 없다 */
export const USAGE_LIMIT = 300;

export interface Usage {
  path: string;
  line: number;
  /** 그 줄 (앞뒤 공백을 걷고 길면 자른다) */
  text: string;
  /** 그 줄을 품은 가장 안쪽 심볼. 함수 밖(최상위 문장)이면 null */
  inside: string | null;
  /** 정의 파일 자신이거나 정의 파일을 import·use한 파일이고, 적힌 꼴이 이 심볼과 어긋나지 않는가(forms.ts). 아니면 이름만 같은 다른 것일 수 있다 */
  confirmed: boolean;
  /** 그 줄에 이름을 부르는 꼴이 있는가 (calledAt). 꼴이 어긋난 이름은 치지 않는다 */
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
  /** 이 언어를 부를 수 있지만 심볼을 읽지 못하는 파일(.vue 등) 가운데 이 이름이 적힌 것. usages에는 들지 않는다 */
  unread: string[];
}

const MAX_TEXT = 160;

/** 심볼 이름의 마지막 조각 ('Class.method' → 'method', 'Type::fn' → 'fn') */
export function lastSegment(qualifiedName: string): string {
  return qualifiedName.split(/::|\./).at(-1) ?? qualifiedName;
}

/** 클래스 멤버면, 그 클래스 이름이 글에 나오는지 보는 함수 (DepsSupport.reachable의 조건). 소속이 없으면 늘 참이다 */
export function namesOwner(qualifiedName: string): (text: string) => boolean {
  const owner = qualifiedName.split(/::|\./).at(-2);
  if (!owner) return () => true;
  const word = new RegExp(`\\b${owner.replace(/\W/g, '\\$&')}\\b`);
  return text => word.test(text);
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
  // Go의 타입 인자를 적은 호출 cache.New[int](n)은 문법이 형 변환으로 읽는다
  const callee = n.parent?.type === 'qualified_type' ? n.parent : n;
  if (callee.parent?.type === 'generic_type' && callee.parent.parent?.type === 'type_conversion_expression' && callee.startIndex === callee.parent.startIndex) return true;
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

/** 확장자가 extensions인 파일 가운데 name이 낱말로 적힌 것 */
function filesNaming(db: Db, root: string, extensions: readonly string[], name: string): string[] {
  const dirs = new Map<string, string>();
  const word = new RegExp(`(?<![\\p{L}\\p{N}_$])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_$])`, 'u');
  return db
    .all<{ path: string }>('SELECT path FROM files ORDER BY path')
    .map(f => f.path)
    .filter(p => {
      if (!extensions.some(e => p.toLowerCase().endsWith(e))) return false;
      const text = readCodeText(root, p, dirs);
      return !!text?.includes(name) && word.test(text);
    });
}

/** 이 이름을 자기 이름으로 가진 선언의 길이. name·declarator 필드로만 올라간다. 선언의 이름이 아니면 0 */
function declaredSpan(n: Node): number {
  let node = n;
  while (node.parent && !outOfTime(n.tree) && ['name', 'declarator'].some(f => node.parent!.childForFieldName(f)?.id === node.id)) node = node.parent;
  // 'obj.Run'·'f(size=1)'·'[Run]'과 본문 없는 'struct node *next'도 name 필드를 쓰지만 선언이 아니다
  if (node.id === n.id || /argument|expression|attribute/.test(node.type) || (node.type.endsWith('_specifier') && !node.childForFieldName('body'))) return 0;
  return node.endIndex - node.startIndex;
}

/**
 * 정의의 머리(선언의 첫 줄부터 이름이 적힌 줄까지)에 드는 줄인가. 데코레이터·속성·template·반환 타입 줄이 앞에 오면 이름은 첫 줄에 없고,
 * 거기 적힌 같은 이름('@size.setter', '[SetUp]', '[Case(nameof(Run))]')은 그 선언의 일부이지 부르는 것이 아니다.
 * 이름 노드를 가리지 못하는 선언은 이름이 처음 나온 줄까지로 본다. 'typedef struct node { … } node;'은 이름을 두 번 짓는다: 그 두 줄만 정의이고, 사이의 'struct node *next'는 쓰인 곳이다
 * @param nodes 글자가 그 이름인 노드 (문서 순서)
 */
export function inDefinitionHead(nodes: readonly Node[], defs: readonly { start_line: number; end_line: number }[]): (line: number) => boolean {
  const heads = defs.map(def => {
    let first = { line: 0, span: -1 };
    let widest = first;
    for (const n of nodes) {
      const line = n.startPosition.row + 1;
      if (line < def.start_line || line > def.end_line) continue;
      const span = declaredSpan(n);
      if (first.span <= 0 && span > first.span) first = { line, span };
      if (span > widest.span) widest = { line, span };
    }
    return { from: def.start_line, to: first.line, name: widest.line };
  });
  return line => heads.some(h => (h.from <= line && line <= h.to) || line === h.name);
}

/** 파일의 줄 번호를 주면 그 줄을 품은 가장 안쪽 심볼의 이름. 함수 밖이면 null */
export function enclosingSymbol(db: Db, path: string): (line: number) => string | null {
  const symbols = db.all<{ qualified_name: string; start_line: number; end_line: number }>('SELECT qualified_name, start_line, end_line FROM symbols WHERE file = ?', path);
  return line => symbols.filter(s => s.start_line <= line && line <= s.end_line).sort((a, b) => a.end_line - a.start_line - (b.end_line - b.start_line))[0]?.qualified_name ?? null;
}

/** @param options.unread false면 심볼을 읽지 못하는 파일은 살피지 않는다 (결과의 unread가 늘 빈다) */
export function findUsages(db: Db, root: string, parsers: Parsers, path: string, symbol: string, options: { unread?: boolean } = {}): UsageResult {
  const file = db.get<{ lang: string | null }>('SELECT lang FROM files WHERE path = ?', path);
  const def = db.get<{ kind: string }>('SELECT kind FROM symbols WHERE file = ? AND qualified_name = ? ORDER BY start_line LIMIT 1', path, symbol);
  if (!file || !def) throw new DevWikiError('code.notFound', { path: `${path}#${symbol}` });
  const usage = file.lang ? languageById(file.lang)?.parse?.usage : undefined;
  const name = lastSegment(symbol);
  if (!usage) return { name, usages: [], total: 0, confirmed: 0, unread: [] };
  // 서로 부를 수 있는 언어(같은 group)의 파일만 본다
  const langs = new Set(db.all<{ lang: string }>('SELECT DISTINCT lang FROM files WHERE lang IS NOT NULL').map(r => r.lang).filter(l => languageById(l)?.parse?.usage.group === usage.group));
  const files = db.all<{ path: string; lang: string }>('SELECT path, lang FROM files WHERE lang IS NOT NULL ORDER BY path').filter(f => langs.has(f.lang));
  const ctx = resolveContext(db);
  const deps = languageById(file.lang!)?.parse?.deps;
  const mates = new Set((deps?.packageMates?.(path, ctx) ?? []).filter(f => deps?.sees?.(f, path) ?? true));
  const homes = [path, ...declarationPairs(db, root, parsers, ctx).headersOf(path, symbol)];
  const reachable = reachableFiles(db, ctx);
  const ownerNamed = namesOwner(symbol);
  const read = siteReader(db, ctx);
  const target = { path, symbol, kind: def.kind };
  const matched: { path: string; text: string; rows: Map<number, { fits: boolean; called: boolean }>; confirmed: boolean; fits: boolean }[] = [];
  for (const f of files) {
    const text = readCodeText(root, f.path)?.replace(/^\uFEFF/, '') ?? null;
    // 글자로 먼저 거른다. 대부분의 파일은 파싱하지 않는다
    if (text === null || !text.includes(name)) continue;
    const { identifierTypes, forms } = languageById(f.lang)!.parse!.usage;
    // 정의의 이름은 쓰인 곳이 아니다. 이 심볼만이 아니라 이름이 같은 다른 정의(트레이트 구현, 같은 이름 메서드)도 뺀다
    const definitions = db.all<{ start_line: number; end_line: number }>('SELECT start_line, end_line FROM symbols WHERE file = ? AND name = ?', f.path, name);
    const insideOf = enclosingSymbol(db, f.path);
    const rows = new Map<number, { fits: boolean; called: boolean }>();
    withTree(parsers, f.lang, text, r => {
      const all = r.descendantsOfType([...identifierTypes, ...(forms?.from ?? [])]).map(n => n!);
      const named = all.filter(n => n.text === name && identifierTypes.includes(n.type));
      // 선언이 짓는 이름은 머리를 찾은 뒤에 뺀다: 먼저 빼면 생성자 본문의 'new Order()'를 정의 머리로 본다
      const inHead = inDefinitionHead(named, definitions);
      const nodes = named.filter(n => !inHead(n.startPosition.row + 1) && !isDeclaredName(n));
      if (!nodes.length) return;
      const siteOf = read(f.lang, f.path, r, all);
      for (const n of nodes) {
        const row = n.startPosition.row + 1;
        const at = rows.get(row) ?? { fits: false, called: false };
        rows.set(row, at);
        if (!siteOf(n, () => insideOf(row))(target)) continue;
        at.fits = true;
        at.called ||= calledAt(text, n);
      }
    });
    if (!rows.size) continue;
    // import로 이 파일을 가리키는지는 색인에 담아 둔 import 대상으로 본다 (다시 파싱하지 않음)
    const imported = indexedImportTargets(db, f.path, ctx);
    const confirmed = mates.has(f.path) || homes.some(h => f.path === h || imported.has(h)) || (ownerNamed(text) && homes.some(h => reachable(f.path, f.lang).has(h)));
    // 한 파일에서도 꼴이 맞는 줄과 어긋난 줄을 나눈다
    for (const ok of [true, false]) {
      const part = new Map([...rows].filter(([, r]) => r.fits === ok));
      if (part.size) matched.push({ path: f.path, text, rows: part, confirmed: confirmed && ok, fits: ok });
    }
  }
  // 확인된 것, import는 못 찾았지만 꼴이 맞는 것 순: 한도에 걸려 잘려도 확실한 쪽이 남게
  matched.sort((a, b) => Number(b.confirmed) - Number(a.confirmed) || Number(b.fits) - Number(a.fits) || a.path.localeCompare(b.path));
  const found: Usage[] = [];
  let total = 0;
  let confirmedTotal = 0;
  for (const f of matched) {
    total += f.rows.size;
    if (f.confirmed) confirmedTotal += f.rows.size;
    if (found.length >= USAGE_LIMIT) continue;
    const lines = f.text.split('\n');
    const insideOf = enclosingSymbol(db, f.path);
    for (const [line, { called }] of f.rows) {
      if (found.length >= USAGE_LIMIT) break;
      const body = (lines[line - 1] ?? '').trim();
      found.push({ path: f.path, line, text: body.length > MAX_TEXT ? body.slice(0, MAX_TEXT - 1) + '…' : body, inside: insideOf(line), confirmed: f.confirmed, called });
    }
  }
  return { name, usages: found, total, confirmed: confirmedTotal, unread: usage.unread && options.unread !== false ? filesNaming(db, root, usage.unread, name) : [] };
}
