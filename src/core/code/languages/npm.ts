// npm 생태계(TypeScript·TSX·JavaScript가 같이 쓴다): package.json·pnpm-workspace.yaml로 패키지를, tsconfig.json으로 paths 별칭을 읽고,
// 상대 경로·별칭·패키지 이름 import를 저장소 안 파일로 푼다.
import { posix } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { dirOf, joinRepo } from './paths.ts';
import type { PackageIndex, PackageInfo, PackageSupport, PathAliases, ResolveContext } from './types.ts';

const ECMA_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.js', '.jsx', '.mjs', '.cjs'];

/** 경로 하나가 가리킬 수 있는 파일들: 그대로, ESM TS의 .js → .ts, 확장자 붙이기, 디렉터리의 index */
export function fileCandidates(base: string): string[] {
  const swapped = base.replace(/\.js$/, '.ts').replace(/\.jsx$/, '.tsx').replace(/\.mjs$/, '.mts').replace(/\.cjs$/, '.cts');
  return [base, swapped, swapped.replace(/\.ts$/, '.tsx'), ...ECMA_EXTS.map(e => base + e), ...ECMA_EXTS.map(e => joinRepo(base, 'index' + e))].filter(Boolean);
}

const firstIndexed = (bases: readonly string[], has: (p: string) => boolean) => {
  for (const b of bases) for (const c of fileCandidates(b)) if (has(c)) return c;
  return null;
};

// ── 읽기 ────────────────────────────────────────────────────────────────

/** tsconfig·package.json의 JSONC: 주석과 꼬리 쉼표를 지운다. 문자열 안은 건드리지 않는다 */
export function stripJsonc(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** 워크스페이스 glob ('packages/*', './apps/**', '!packages/old') */
const cleanGlob = (g: string) => g.replace(/^\.\//, '').replace(/\/+$/, '');

function matchesGlobs(dir: string, globs: readonly string[]): boolean {
  const include = globs.filter(g => !g.startsWith('!')).map(cleanGlob);
  const exclude = globs.filter(g => g.startsWith('!')).map(g => cleanGlob(g.slice(1)));
  return include.some(g => posix.matchesGlob(dir, g)) && !exclude.some(g => posix.matchesGlob(dir, g));
}

/** exports 값에서 파일 경로들을 조건 우선순위대로 꺼낸다 (소스에 가까운 것부터) */
const CONDITIONS = ['source', 'types', 'typings', 'import', 'module', 'require', 'node', 'default'];
function exportTargets(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(exportTargets);
  if (!isObject(v)) return [];
  const keys = [...CONDITIONS.filter(k => k in v), ...Object.keys(v).filter(k => !CONDITIONS.includes(k))];
  return keys.flatMap(k => exportTargets(v[k]));
}

/** 빌드 결과 경로를 소스 경로로 바꿔 본다: dist/esm/index.js → src/index.js (확장자는 fileCandidates가 바꾼다) */
function sourceOf(path: string, dir: string): string | null {
  const rest = dir ? path.slice(dir.length + 1) : path;
  const m = /^(dist|lib|build|out)(\/(esm|cjs|mjs|types|es|commonjs))?\/(.*)$/.exec(rest);
  return m ? joinRepo(dir, 'src', m[4]!.replace(/\.d\.ts$/, '.ts')) : null;
}

/** 필드 순서대로의 후보 뒤에, 빌드 결과를 소스로 바꾼 후보와 관례 위치(src/index, index)를 붙인다 */
function withFallbacks(dir: string, raw: readonly string[], conventional: readonly string[]): string[] {
  const paths = raw.map(r => joinRepo(dir, r));
  const sources = paths.map(p => sourceOf(p, dir)).filter((p): p is string => p !== null);
  return [...new Set([...paths, ...sources, ...conventional.map(c => joinRepo(dir, c))])];
}

function readPackageJson(dir: string, manifest: string, json: Json): PackageInfo {
  const exportsField = json['exports'];
  const root = isObject(exportsField) && Object.keys(exportsField).some(k => k.startsWith('.')) ? exportsField['.'] : exportsField;
  const fields = [json['source'], json['types'], json['typings'], ...exportTargets(root), json['module'], json['main']].filter((x): x is string => typeof x === 'string');
  const subpaths: Record<string, string[]> = {};
  if (isObject(exportsField)) {
    for (const [key, value] of Object.entries(exportsField)) {
      if (!key.startsWith('./') || key === './package.json') continue;
      subpaths[key] = withFallbacks(dir, exportTargets(value), []);
    }
  }
  return {
    ecosystem: 'npm',
    dir,
    name: typeof json['name'] === 'string' ? json['name'] : '',
    manifest,
    ...(typeof json['version'] === 'string' && { version: json['version'] }),
    ...(typeof json['description'] === 'string' && { description: json['description'] }),
    entries: withFallbacks(dir, fields, ['src/index', 'index']),
    ...(Object.keys(subpaths).length > 0 && { subpaths }),
  };
}

/** tsconfig의 extends 사슬을 따라 baseUrl·paths를 정한다. 패키지 이름 extends(@tsconfig/…)는 따라가지 않는다 */
function readAliases(config: string, load: (path: string) => Json | null): PathAliases | null {
  let baseUrl: { from: string; value: string } | undefined;
  let paths: { from: string; value: Record<string, string[]> } | undefined;
  const seen = new Set<string>();
  // 자식이 부모를 덮으므로, 자식부터 올라가며 아직 정해지지 않은 것만 채운다
  for (let cur: string | null = config; cur && !seen.has(cur); ) {
    seen.add(cur);
    const json = load(cur);
    if (!json) break;
    const opts = isObject(json['compilerOptions']) ? json['compilerOptions'] : {};
    if (!baseUrl && typeof opts['baseUrl'] === 'string') baseUrl = { from: cur, value: opts['baseUrl'] };
    if (!paths && isObject(opts['paths'])) {
      paths = { from: cur, value: Object.fromEntries(Object.entries(opts['paths']).map(([k, v]) => [k, strings(v)])) };
    }
    const ext = typeof json['extends'] === 'string' ? json['extends'] : strings(json['extends'])[0];
    cur = ext && (ext.startsWith('./') || ext.startsWith('../')) ? joinRepo(dirOf(cur), ext.endsWith('.json') ? ext : `${ext}.json`) : null;
  }
  if (!paths) return null;
  const base = baseUrl ? joinRepo(dirOf(baseUrl.from), baseUrl.value) : dirOf(paths.from);
  return { dir: dirOf(config), base, paths: paths.value, config };
}

export const npmPackages: PackageSupport = {
  ecosystem: 'npm',
  isManifest: p => /(^|\/)(package\.json|pnpm-workspace\.yaml|[jt]sconfig[^/]*\.json)$/.test(p),
  entry: (p, has) => firstIndexed(p.entries, has),
  read(files, readText) {
    const out: PackageIndex = { packages: [], aliases: [], errors: [] };
    const fileSet = new Set(files);
    const cache = new Map<string, Json | null>();
    const loadJson = (path: string): Json | null => {
      if (cache.has(path)) return cache.get(path)!;
      let json: Json | null = null;
      const text = fileSet.has(path) ? readText(path) : null;
      if (text !== null) {
        try {
          const v: unknown = JSON.parse(stripJsonc(text.replace(/^﻿/, '')));
          if (isObject(v)) json = v;
          else out.errors.push({ path, message: 'not an object' });
        } catch (e) {
          out.errors.push({ path, message: e instanceof Error ? e.message : String(e) });
        }
      }
      cache.set(path, json);
      return json;
    };

    const root = loadJson('package.json');
    const globs: string[] = [];
    const ws = root?.['workspaces'];
    globs.push(...strings(ws), ...(isObject(ws) ? strings(ws['packages']) : []));
    if (fileSet.has('pnpm-workspace.yaml')) {
      try {
        const y: unknown = parseYaml(readText('pnpm-workspace.yaml') ?? '');
        if (isObject(y)) globs.push(...strings(y['packages']));
      } catch (e) {
        out.errors.push({ path: 'pnpm-workspace.yaml', message: e instanceof Error ? e.message : String(e) });
      }
    }
    if (root) out.packages.push(readPackageJson('', 'package.json', root));
    if (globs.length) {
      for (const f of files) {
        if (!f.endsWith('/package.json') || f.split('/').includes('node_modules')) continue;
        const dir = dirOf(f);
        if (!matchesGlobs(dir, globs)) continue;
        const json = loadJson(f);
        if (json) out.packages.push(readPackageJson(dir, f, json));
      }
    }
    for (const f of files) {
      if (!/(^|\/)[jt]sconfig\.json$/.test(f) || f.split('/').includes('node_modules')) continue;
      const a = readAliases(f, loadJson);
      if (a) out.aliases.push(a);
    }
    return out;
  },
};

// ── 해석 ────────────────────────────────────────────────────────────────

/** 'paths' 키 하나와 맞추기: 정확히 같거나, '*' 하나를 품은 꼴. 맞으면 '*'에 들어갈 글자 */
function matchAlias(key: string, spec: string): string | null {
  const star = key.indexOf('*');
  if (star < 0) return key === spec ? '' : null;
  const prefix = key.slice(0, star);
  const suffix = key.slice(star + 1);
  return spec.length >= prefix.length + suffix.length && spec.startsWith(prefix) && spec.endsWith(suffix) ? spec.slice(prefix.length, spec.length - suffix.length) : null;
}

function resolveAlias(from: string, spec: string, ctx: ResolveContext): string | null {
  // 파일을 품은 tsconfig 중 가장 깊은 것 하나만 적용된다 (TypeScript가 프로젝트마다 설정 하나를 쓰는 것과 같게)
  let alias: PathAliases | undefined;
  for (const a of ctx.packages.aliases) {
    if (a.dir && !from.startsWith(`${a.dir}/`)) continue;
    if (!alias || a.dir.length > alias.dir.length) alias = a;
  }
  if (!alias) return null;
  // 고정 앞부분이 가장 긴 키가 이긴다 (TypeScript 규칙)
  const keys = Object.keys(alias.paths)
    .map(k => ({ k, star: matchAlias(k, spec) }))
    .filter((x): x is { k: string; star: string } => x.star !== null)
    .sort((a, b) => b.k.indexOf('*') - a.k.indexOf('*'));
  for (const { k, star } of keys) {
    const found = firstIndexed(alias.paths[k]!.map(t => joinRepo(alias.base, t.replace('*', star))), ctx.has);
    if (found) return found;
  }
  return null;
}

function resolvePackage(spec: string, ctx: ResolveContext): string | null {
  let pkg: PackageInfo | undefined;
  for (const p of ctx.packages.packages) {
    if (p.ecosystem !== 'npm' || !p.name || (spec !== p.name && !spec.startsWith(`${p.name}/`))) continue;
    if (!pkg || p.name.length > pkg.name.length) pkg = p;
  }
  if (!pkg) return null;
  if (spec === pkg.name) return firstIndexed(pkg.entries, ctx.has);
  const sub = spec.slice(pkg.name.length + 1);
  for (const [key, targets] of Object.entries(pkg.subpaths ?? {})) {
    const star = matchAlias(key, `./${sub}`);
    if (star === null) continue;
    const found = firstIndexed(targets.map(t => t.replace('*', star)), ctx.has);
    if (found) return found;
  }
  return firstIndexed([joinRepo(pkg.dir, sub), joinRepo(pkg.dir, 'src', sub)], ctx.has);
}

/** 상대 경로, tsconfig paths 별칭, 저장소 안 패키지 이름 순으로 푼다. 바깥 패키지는 null */
export function resolveEcma(from: string, spec: string, ctx: ResolveContext): string | null {
  if (spec.startsWith('./') || spec.startsWith('../')) return firstIndexed([joinRepo(dirOf(from), spec)], ctx.has);
  return resolveAlias(from, spec, ctx) ?? resolvePackage(spec, ctx);
}
