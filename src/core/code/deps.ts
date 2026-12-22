// 코드 화면의 "의존 관계": 이 파일이 쓰는 파일과 이 파일을 쓰는 파일. 누를 때 계산하고 인덱스에는 저장하지 않는다(DEC-059와 같은 방식).
// import·use·mod 선언만 본다. 선언 없이 경로로 부르는 것(crate::a::f())은 세지 않는다.
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { languageById } from './languages/index.ts';
import { dirOf } from './languages/paths.ts';
import type { DepsSupport, ImportRef, ResolveContext } from './languages/types.ts';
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
