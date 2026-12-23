// 코드 화면의 "의존 관계": 이 파일이 쓰는 파일과 이 파일을 쓰는 파일. 누를 때 계산하고 인덱스에는 저장하지 않는다(DEC-059와 같은 방식).
// import·use·mod 선언과, Rust에서 선언 없이 전체 경로로 쓴 것(crate::a::f())을 본다. 다른 크레이트를 그 이름으로 바로 부르는 것은 세지 않는다.
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { languageById } from './languages/index.ts';
import { dirOf } from './languages/paths.ts';
import type { DepsSupport, ImportRef, LinkedFunction, ResolveContext } from './languages/types.ts';
import { packageOf } from './languages/paths.ts';
import { ecosystemOfLang, entryOf, loadPackages, packageKey, resolveContext } from './packages.ts';
import { withTree, type Parsers } from './parser.ts';
import { readCodeText } from './source.ts';

export interface DepLink {
  path: string;
  /** 그 대상을 적은 줄 (쓰는 파일이면 이 파일의 줄, 쓰이는 파일이면 상대 파일의 줄) */
  lines: number[];
}

export interface FileDeps {
  /** 이 언어가 의존 관계를 지원하는가. false면 나머지는 비어 있다 */
  supported: boolean;
  uses: DepLink[];
  /** 저장소 밖(패키지·바깥 크레이트)이거나 찾지 못한 대상. spec 그대로 */
  external: { spec: string; lines: number[] }[];
  usedBy: DepLink[];
}

/** 대상별로 줄을 모은다 */
function group<K extends string>(items: { key: K; line: number }[]): { key: K; lines: number[] }[] {
  const by = new Map<K, Set<number>>();
  for (const it of items) by.set(it.key, (by.get(it.key) ?? new Set()).add(it.line));
  return [...by].map(([key, lines]) => ({ key, lines: [...lines].sort((a, b) => a - b) }));
}

/** import 하나가 가리키는 저장소 안 파일들 (패키지를 가리키면 여럿, 못 찾으면 빈 목록) */
export function resolveTargets(deps: DepsSupport, from: string, spec: string, ctx: ResolveContext): readonly string[] {
  const r = deps.resolve(from, spec, ctx);
  return r === null ? [] : typeof r === 'string' ? [r] : r;
}

function importsOf(parsers: Parsers, lang: string, deps: DepsSupport, text: string): ImportRef[] {
  return withTree(parsers, lang, text, root => deps.imports(root));
}

/** 이 파일의 import·use·mod가 가리키는 저장소 안 파일들 (자기 자신 제외). 의존 관계를 지원하지 않는 언어면 null */
export function importTargets(parsers: Parsers, lang: string, text: string, from: string, ctx: ResolveContext): Set<string> | null {
  const deps = languageById(lang)?.parse?.deps;
  if (!deps) return null;
  const targets = importsOf(parsers, lang, deps, text).flatMap(r => resolveTargets(deps, from, r.spec, ctx));
  return new Set(targets.filter(p => p !== from));
}

/** 디렉터리 화면의 의존 요약: 이 디렉터리 밖으로 나가는 연결과 밖에서 들어오는 연결을 상대 디렉터리별로 센다 */
export interface DirDepEdge {
  dir: string;
  /** 쓰는 쪽 파일 수 (구조 탭의 의존 표와 같은 뜻) */
  files: number;
  /** 파일 쌍(쓰는 파일 → 쓰이는 파일) 수 */
  links: number;
}

export interface DirDeps {
  uses: DirDepEdge[];
  usedBy: DirDepEdge[];
  /** 읽은 파일 수 (의존 관계를 지원하는 언어만) */
  scanned: number;
}

/**
 * 색인이 담아 둔 import 대상(imports 표)을 파일별로 푼 연결. 파싱하지 않는다 (DEC-098).
 * from을 주면 그 파일만, 없으면 의존 관계를 지원하는 파일 전부다
 */
export function indexedEdges(db: Db, from?: string, ctx: ResolveContext = resolveContext(db)): Map<string, Set<string>> {
  const rows = db.all<{ from_file: string; specifier: string; lang: string | null }>(
    `SELECT i.from_file, i.specifier, f.lang FROM imports i JOIN files f ON f.path = i.from_file${from === undefined ? '' : ' WHERE i.from_file = ?'}`,
    ...(from === undefined ? [] : [from]),
  );
  const out = new Map<string, Set<string>>();
  for (const r of rows) {
    const deps = r.lang ? languageById(r.lang)?.parse?.deps : undefined;
    if (!deps) continue;
    for (const to of resolveTargets(deps, r.from_file, r.specifier, ctx)) {
      if (to !== r.from_file) out.set(r.from_file, (out.get(r.from_file) ?? new Set()).add(to));
    }
  }
  return out;
}

/** 저장소에서 의존 관계를 지원하는 파일 전부의 연결(쓰는 파일 → 쓰이는 파일). 디렉터리 요약이 쓴다 */
function allEdges(db: Db): { edges: { from: string; to: string }[]; scanned: number } {
  const edges = [...indexedEdges(db)].flatMap(([from, targets]) => [...targets].map(to => ({ from, to })));
  const scanned = db.all<{ lang: string | null }>('SELECT lang FROM files').filter(f => f.lang && languageById(f.lang)?.parse?.deps).length;
  return { edges, scanned };
}

/** 색인 기준으로 이 파일이 import하는 저장소 안 파일들 (자기 자신 제외) */
export function indexedImportTargets(db: Db, path: string, ctx?: ResolveContext): Set<string> {
  return indexedEdges(db, path, ctx).get(path) ?? new Set();
}

/** indexedImportTargets를 이 함수가 사는 동안 파일마다 한 번만 푼다 */
function rememberedTargets(db: Db, ctx: ResolveContext): (path: string) => ReadonlySet<string> {
  const direct = new Map<string, ReadonlySet<string>>();
  return path => {
    let t = direct.get(path);
    if (!t) direct.set(path, (t = indexedImportTargets(db, path, ctx)));
    return t;
  };
}

/** import 없이도 이 파일에서 보이는 파일들 (DepsSupport.reachable). 바로 import한 것도 들 수 있다 */
export function reachableFiles(db: Db, ctx: ResolveContext): (path: string, lang: string) => ReadonlySet<string> {
  const targetsOf = rememberedTargets(db, ctx);
  return (path, lang) => languageById(lang)?.parse?.deps?.reachable?.(path, ctx, targetsOf) ?? new Set();
}

export interface SymbolPlace {
  file: string;
  qualified_name: string;
  start_line: number;
}

/**
 * 헤더 원형과 본문의 짝 (DepsSupport.functions가 있는 언어). 정의 파일이 import한 헤더에 바깥 이름까지 같은 선언이 있으면 한 심볼로 본다.
 * 이름 공간은 색인에 없어 후보가 있을 때만 그 파일들을 파싱하고, 이 함수가 사는 동안 기억한다
 */
export function declarationPairs(db: Db, root: string, parsers: Parsers, ctx: ResolveContext): {
  /** 이 정의의 원형이 있는 헤더들 */
  headersOf: (path: string, symbol: string) => string[];
  /** 이 원형의 본문. 원형이 아니거나(헤더에 본문이 있거나 나눠 두지 않는 언어) 본문이 여럿이면(플랫폼마다 따로) undefined */
  bodyOf: (path: string, symbol: string) => SymbolPlace | undefined;
} {
  const targetsOf = rememberedTargets(db, ctx);
  const files = new Map<string, LinkedFunction[]>();
  const functionsOf = (path: string, symbol: string) => {
    let all = files.get(path);
    if (!all) {
      const lang = db.get<{ lang: string | null }>('SELECT lang FROM files WHERE path = ?', path)?.lang;
      const functions = lang ? languageById(lang)?.parse?.deps?.functions : undefined;
      const text = functions ? readCodeText(root, path) : null;
      files.set(path, (all = functions && text !== null ? withTree(parsers, lang!, text, functions) : []));
    }
    return all.filter(f => f.symbol === symbol);
  };
  const related = (a: string, b: string) => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
  // 본문은 using으로 바깥 이름을 줄여 적을 수 있다. 거꾸로 원형이 짧은 것은 멤버만 짝이다(이름 공간을 매크로로 연 헤더): 'File::open'의 원형은 'open'이 아니다
  const paired = (body: LinkedFunction, prototype: LinkedFunction) => body.hasBody && !prototype.hasBody && (body.path === prototype.path || (!body.exact && (prototype.path.endsWith(`.${body.path}`) || (prototype.path.includes('.') && body.path.endsWith(`.${prototype.path}`)))));
  // 이 이름의 다른 심볼. 'sim.step'과 'step'처럼 소속을 적은 만큼이 달라도 후보다
  // 후보 목록은 이름마다 한 번만 읽는다: 모듈마다 init()을 두는 저장소에서 원형마다 다시 읽으면 원형 수의 제곱이 된다
  const sameName = new Map<string, (SymbolPlace & { signature: string | null })[]>();
  const others = (path: string, symbol: string) => {
    const name = symbol.split('.').at(-1)!;
    let rows = sameName.get(name);
    if (!rows) sameName.set(name, (rows = db.all("SELECT file, qualified_name, MIN(start_line) AS start_line, signature FROM symbols WHERE name = ? AND kind IN ('function', 'method') GROUP BY file, qualified_name", name)));
    return rows.filter(s => s.file !== path && related(s.qualified_name, symbol));
  };
  const splits = (path: string) => languageById(db.get<{ lang: string | null }>('SELECT lang FROM files WHERE path = ?', path)?.lang ?? '')?.parse?.deps?.functions !== undefined;
  const match = (body: SymbolPlace, header: SymbolPlace) => functionsOf(body.file, body.qualified_name).some(b => functionsOf(header.file, header.qualified_name).some(p => paired(b, p)));
  return {
    headersOf(path, symbol) {
      if (!splits(path)) return [];
      const imported = targetsOf(path);
      const self = { file: path, qualified_name: symbol, start_line: 0 };
      return [...new Set(others(path, symbol).filter(h => imported.has(h.file) && match(self, h)).map(h => h.file))];
    },
    bodyOf(path, symbol) {
      if (!splits(path)) return undefined;
      const self = { file: path, qualified_name: symbol, start_line: 0 };
      // 후보마다 파일을 파싱하므로 싸게 거를 수 있는 것부터 거른다: 파일마다 같은 이름의 함수를 두는 저장소(드라이버·플러그인)는 후보가 수천 개다
      const candidates = others(path, symbol).filter(b => !b.signature?.startsWith('static '));
      if (!candidates.length || !functionsOf(path, symbol).some(f => !f.hasBody)) return undefined;
      let body: SymbolPlace | undefined;
      for (const b of candidates) {
        if (!targetsOf(b.file).has(path) || !match(b, self)) continue;
        if (body) return undefined;
        body = b;
      }
      return body;
    },
  };
}

export function dirDeps(db: Db, path: string): DirDeps {
  const clean = path.replace(/^\/+|\/+$/g, '');
  const prefix = clean ? `${clean}/` : '';
  if (!db.all<{ path: string }>('SELECT path FROM files').some(f => f.path.startsWith(prefix))) throw new DevWikiError('code.notFound', { path });
  const inside = (p: string) => p.startsWith(prefix);
  const { edges, scanned } = allEdges(db);
  const tally = (pairs: { key: string; file: string; pair: string }[]): DirDepEdge[] => {
    const by = new Map<string, { files: Set<string>; links: Set<string> }>();
    for (const p of pairs) {
      const e = by.get(p.key) ?? { files: new Set(), links: new Set() };
      e.files.add(p.file);
      e.links.add(p.pair);
      by.set(p.key, e);
    }
    return [...by].map(([dir, e]) => ({ dir, files: e.files.size, links: e.links.size })).sort((a, b) => b.links - a.links || a.dir.localeCompare(b.dir));
  };
  return {
    uses: tally(edges.filter(e => inside(e.from) && !inside(e.to)).map(e => ({ key: dirOf(e.to), file: e.from, pair: `${e.from}>${e.to}` }))),
    usedBy: tally(edges.filter(e => !inside(e.from) && inside(e.to)).map(e => ({ key: dirOf(e.from), file: e.from, pair: `${e.from}>${e.to}` }))),
    scanned,
  };
}

export function fileDeps(db: Db, root: string, parsers: Parsers, path: string): FileDeps {
  const file = db.get<{ lang: string | null }>('SELECT lang FROM files WHERE path = ?', path);
  if (!file) throw new DevWikiError('code.notFound', { path });
  const parse = file.lang ? languageById(file.lang)?.parse : undefined;
  const deps = parse?.deps;
  const text = readCodeText(root, path);
  if (!parse || !deps || text === null) return { supported: false, uses: [], external: [], usedBy: [] };
  const all = db.all<{ path: string; lang: string | null }>('SELECT path, lang FROM files ORDER BY path');
  const ctx = resolveContext(db, new Set(all.map(f => f.path)));

  const resolved = importsOf(parsers, file.lang!, deps, text).map(r => ({ ...r, targets: resolveTargets(deps, path, r.spec, ctx) }));
  const uses = group(resolved.flatMap(r => r.targets.filter(t => t !== path).map(t => ({ key: t, line: r.line })))).map(g => ({ path: g.key, lines: g.lines }));
  const external = group(resolved.filter(r => !r.targets.length).map(r => ({ key: r.spec, line: r.line }))).map(g => ({ spec: g.key, lines: g.lines }));

  // 색인의 import 대상으로 이 파일을 쓰는 파일을 고르고, 줄 번호를 보일 그 파일들만 파싱한다 (DEC-098)
  const users = new Set([...indexedEdges(db, undefined, ctx)].filter(([from, targets]) => from !== path && targets.has(path)).map(([from]) => from));
  const usedBy: DepLink[] = [];
  for (const f of all) {
    if (!users.has(f.path) || !f.lang) continue;
    const other = languageById(f.lang)?.parse;
    if (!other?.deps || other.usage.group !== parse.usage.group) continue;
    const src = readCodeText(root, f.path);
    if (src === null) continue;
    const lines = importsOf(parsers, f.lang, other.deps, src)
      .filter(r => resolveTargets(other.deps!, f.path, r.spec, ctx).includes(path))
      .map(r => r.line);
    if (lines.length) usedBy.push({ path: f.path, lines: [...new Set(lines)].sort((a, b) => a - b) });
  }
  return { supported: true, uses: uses.sort((a, b) => a.path.localeCompare(b.path)), external: external.sort((a, b) => a.spec.localeCompare(b.spec)), usedBy };
}

/** 구조 탭의 디렉터리 의존 그래프: 경로 앞 depth 단계로 묶은 디렉터리 사이의 연결 */
export interface DirGraph {
  depth: number;
  nodes: { dir: string; files: number }[];
  /** links: 파일 쌍 수, files: 쓰는 쪽 파일 수 */
  edges: { from: string; to: string; links: number; files: number }[];
  scanned: number;
}

export const DIR_GRAPH_MAX_DEPTH = 4;

/** 파일이 속한 디렉터리를 앞 depth 단계까지 자른다. 더 얕은 파일은 제 디렉터리 그대로다 */
export function dirAtDepth(path: string, depth: number): string {
  return dirOf(path).split('/').filter(Boolean).slice(0, depth).join('/');
}

const clampDepth = (depth: number) => Math.min(DIR_GRAPH_MAX_DEPTH, Math.max(1, Math.floor(depth) || 2));

/** 의존 표의 칸 하나를 이루는 파일들: 쓰는 파일마다 상대 폴더에서 쓰는 파일. 많이 쓰는 파일부터 */
export function dirGraphFiles(db: Db, depth: number, from: string, to: string): { from: string; to: string[] }[] {
  const d = clampDepth(depth);
  return [...indexedEdges(db)]
    .filter(([file]) => dirAtDepth(file, d) === from)
    .map(([file, targets]) => ({ from: file, to: [...targets].filter(t => dirAtDepth(t, d) === to).sort() }))
    .filter(x => x.to.length > 0)
    .sort((a, b) => b.to.length - a.to.length || (a.from < b.from ? -1 : 1));
}

export function dirGraph(db: Db, depth: number): DirGraph {
  const d = clampDepth(depth);
  const { edges, scanned } = allEdges(db);
  const sizes = new Map<string, number>();
  for (const f of db.all<{ path: string; lang: string | null }>('SELECT path, lang FROM files')) {
    if (!f.lang || !languageById(f.lang)?.parse?.deps) continue;
    const dir = dirAtDepth(f.path, d);
    sizes.set(dir, (sizes.get(dir) ?? 0) + 1);
  }
  const by = new Map<string, { from: string; to: string; links: number; files: Set<string> }>();
  for (const e of edges) {
    const from = dirAtDepth(e.from, d);
    const to = dirAtDepth(e.to, d);
    if (from === to) continue;
    const key = `${from}>${to}`;
    const x = by.get(key) ?? { from, to, links: 0, files: new Set<string>() };
    x.links++;
    x.files.add(e.from);
    by.set(key, x);
  }
  return {
    depth: d,
    nodes: [...sizes].map(([dir, files]) => ({ dir, files })).sort((a, b) => a.dir.localeCompare(b.dir)),
    edges: [...by.values()].map(x => ({ from: x.from, to: x.to, links: x.links, files: x.files.size })).sort((a, b) => b.links - a.links),
    scanned,
  };
}

/** 패키지 사이 연결 하나: 상대 패키지와, 쓰는 쪽 파일 수·파일 쌍 수 */
export interface PackageEdge {
  key: string;
  name: string;
  dir: string;
  files: number;
  links: number;
}

/** 코드 탭의 패키지 목록·카드와 wiki_packages가 보이는 패키지 하나 */
export interface PackageView {
  key: string;
  ecosystem: string;
  dir: string;
  name: string;
  manifest: string;
  version?: string;
  description?: string;
  /** 진입점 파일 (색인에 없으면 null) */
  entry: string | null;
  /** 이 패키지에 속한 파일 수 (더 깊은 패키지의 파일은 뺀다) */
  files: number;
  uses: PackageEdge[];
  usedBy: PackageEdge[];
}

export interface PackageList {
  packages: PackageView[];
  errors: { path: string; message: string }[];
}

/** 구조 탭의 패키지 의존 그래프. 노드 id는 packageKey */
export interface PackageGraph {
  nodes: { key: string; name: string; dir: string; ecosystem: string; files: number }[];
  edges: { from: string; to: string; links: number; files: number }[];
}

/** 파일이 속한 패키지: 그 언어의 생태계 안에서 고른다. 생태계 없는 파일(문서·설정)은 가장 깊은 패키지 */
function packageOfFile(index: ReturnType<typeof loadPackages>, path: string, lang: string | null) {
  const eco = ecosystemOfLang(lang);
  return eco ? packageOf(index, path, eco) : packageOf(index, path);
}

/** 패키지 쌍마다의 연결 (쓰는 패키지 → 쓰이는 패키지). 같은 패키지 안 연결은 뺀다 */
function packageEdges(db: Db) {
  const index = loadPackages(db);
  const langs = new Map(db.all<{ path: string; lang: string | null }>('SELECT path, lang FROM files').map(f => [f.path, f.lang]));
  const by = new Map<string, { from: string; to: string; links: number; fromFiles: Set<string> }>();
  for (const [from, targets] of indexedEdges(db)) {
    const pf = packageOfFile(index, from, langs.get(from) ?? null);
    if (!pf) continue;
    for (const to of targets) {
      const pt = packageOfFile(index, to, langs.get(to) ?? null);
      if (!pt || packageKey(pt) === packageKey(pf)) continue;
      const k = `${packageKey(pf)}>${packageKey(pt)}`;
      const e = by.get(k) ?? { from: packageKey(pf), to: packageKey(pt), links: 0, fromFiles: new Set<string>() };
      e.links++;
      e.fromFiles.add(from);
      by.set(k, e);
    }
  }
  const files = new Map<string, number>();
  for (const [path, lang] of langs) {
    const p = packageOfFile(index, path, lang);
    if (p) files.set(packageKey(p), (files.get(packageKey(p)) ?? 0) + 1);
  }
  return { index, edges: [...by.values()], files };
}

export function packageList(db: Db): PackageList {
  const { index, edges, files } = packageEdges(db);
  const has = resolveContext(db).has;
  const byKey = new Map(index.packages.map(p => [packageKey(p), p]));
  const edge = (key: string, fileCount: number, links: number): PackageEdge => {
    const p = byKey.get(key)!;
    return { key, name: p.name, dir: p.dir, files: fileCount, links };
  };
  const order = (a: PackageEdge, b: PackageEdge) => b.links - a.links || a.dir.localeCompare(b.dir);
  const packages = index.packages.map((p): PackageView => {
    const key = packageKey(p);
    return {
      key,
      ecosystem: p.ecosystem,
      dir: p.dir,
      name: p.name,
      manifest: p.manifest,
      ...(p.version && { version: p.version }),
      ...(p.description && { description: p.description }),
      entry: entryOf(p, has),
      files: files.get(key) ?? 0,
      uses: edges.filter(e => e.from === key).map(e => edge(e.to, e.fromFiles.size, e.links)).sort(order),
      usedBy: edges.filter(e => e.to === key).map(e => edge(e.from, e.fromFiles.size, e.links)).sort(order),
    };
  });
  return { packages, errors: index.errors };
}

export function packageGraph(db: Db): PackageGraph {
  const { index, edges, files } = packageEdges(db);
  return {
    nodes: index.packages.map(p => ({ key: packageKey(p), name: p.name, dir: p.dir, ecosystem: p.ecosystem, files: files.get(packageKey(p)) ?? 0 })),
    edges: edges.map(e => ({ from: e.from, to: e.to, links: e.links, files: e.fromFiles.size })).sort((a, b) => b.links - a.links),
  };
}
