// 코드 화면의 "의존 관계": 이 파일이 쓰는 파일과 이 파일을 쓰는 파일. 누를 때 계산하고 인덱스에는 저장하지 않는다(DEC-059와 같은 방식).
// import·use·mod 선언만 본다. 선언 없이 경로로 부르는 것(crate::a::f())은 세지 않는다.
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { languageById } from './languages/index.ts';
import { dirOf } from './languages/paths.ts';
import type { DepsSupport, ImportRef } from './languages/types.ts';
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

function importsOf(parsers: Parsers, lang: string, deps: DepsSupport, text: string): ImportRef[] {
  return withTree(parsers, lang, text, root => deps.imports(root));
}

/** 인덱스에 있는 경로인지 (resolve가 대상 파일을 고를 때 쓴다) */
export function indexedPaths(db: Db): (path: string) => boolean {
  const all = new Set(db.all<{ path: string }>('SELECT path FROM files').map(f => f.path));
  return p => all.has(p);
}

/** 이 파일의 import·use·mod가 가리키는 저장소 안 파일들 (자기 자신 제외). 의존 관계를 지원하지 않는 언어면 null */
export function importTargets(parsers: Parsers, lang: string, text: string, from: string, has: (path: string) => boolean): Set<string> | null {
  const deps = languageById(lang)?.parse?.deps;
  if (!deps) return null;
  const targets = importsOf(parsers, lang, deps, text).map(r => deps.resolve(from, r.spec, has));
  return new Set(targets.filter((p): p is string => p !== null && p !== from));
}

/** 디렉터리 화면의 의존 요약: 이 디렉터리 밖으로 나가는 연결과 밖에서 들어오는 연결을 상대 디렉터리별로 센다 */
export interface DirDepEdge {
  dir: string;
  /** 그 디렉터리에서 연결에 걸린 파일 수 */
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

/** 저장소에서 의존 관계를 지원하는 파일 전부의 연결(쓰는 파일 → 쓰이는 파일). 디렉터리 요약이 쓴다 */
function allEdges(db: Db, root: string, parsers: Parsers): { edges: { from: string; to: string }[]; scanned: number } {
  const all = db.all<{ path: string; lang: string | null }>('SELECT path, lang FROM files ORDER BY path');
  const indexed = new Set(all.map(f => f.path));
  const has = (p: string) => indexed.has(p);
  const edges: { from: string; to: string }[] = [];
  let scanned = 0;
  for (const f of all) {
    const deps = f.lang ? languageById(f.lang)?.parse?.deps : undefined;
    if (!deps) continue;
    const text = readCodeText(root, f.path);
    if (text === null) continue;
    scanned++;
    const targets = new Set(importsOf(parsers, f.lang!, deps, text).map(r => deps.resolve(f.path, r.spec, has)));
    for (const to of targets) if (to && to !== f.path) edges.push({ from: f.path, to });
  }
  return { edges, scanned };
}

export function dirDeps(db: Db, root: string, parsers: Parsers, path: string): DirDeps {
  const clean = path.replace(/^\/+|\/+$/g, '');
  const prefix = clean ? `${clean}/` : '';
  if (!db.all<{ path: string }>('SELECT path FROM files').some(f => f.path.startsWith(prefix))) throw new DevWikiError('code.notFound', { path });
  const inside = (p: string) => p.startsWith(prefix);
  const { edges, scanned } = allEdges(db, root, parsers);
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
    uses: tally(edges.filter(e => inside(e.from) && !inside(e.to)).map(e => ({ key: dirOf(e.to), file: e.to, pair: `${e.from}>${e.to}` }))),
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
  const indexed = new Set(all.map(f => f.path));
  const has = (p: string) => indexed.has(p);

  const resolved = importsOf(parsers, file.lang!, deps, text).map(r => ({ ...r, target: deps.resolve(path, r.spec, has) }));
  const uses = group(resolved.filter(r => r.target && r.target !== path).map(r => ({ key: r.target!, line: r.line }))).map(g => ({ path: g.key, lines: g.lines }));
  const external = group(resolved.filter(r => !r.target).map(r => ({ key: r.spec, line: r.line }))).map(g => ({ spec: g.key, lines: g.lines }));

  // 서로 부를 수 있는 언어(같은 group)의 파일 중, 이 파일을 가리키는 낱말이 든 것만 파싱한다
  const needles = deps.needles(path);
  const usedBy: DepLink[] = [];
  for (const f of all) {
    if (f.path === path || !f.lang) continue;
    const other = languageById(f.lang)?.parse;
    if (!other?.deps || other.usage.group !== parse.usage.group) continue;
    const src = readCodeText(root, f.path);
    if (src === null || !needles.some(n => src.includes(n))) continue;
    const lines = importsOf(parsers, f.lang, other.deps, src)
      .filter(r => other.deps!.resolve(f.path, r.spec, has) === path)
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

export function dirGraph(db: Db, root: string, parsers: Parsers, depth: number): DirGraph {
  const d = Math.min(DIR_GRAPH_MAX_DEPTH, Math.max(1, Math.floor(depth) || 2));
  const { edges, scanned } = allEdges(db, root, parsers);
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
