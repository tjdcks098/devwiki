// Cargo 생태계(Rust): 루트(없으면 가장 위) Cargo.toml의 [workspace] members·exclude와 각 멤버의 [package]·[lib]·의존 이름 바꾸기를 읽는다.
// 다른 크레이트를 가리키는 use의 해석은 rust.ts에 있다 (모듈 파일 따라가기를 같이 쓰므로).
import { createRequire } from 'node:module';
import { globMatches, isHeavyGlob } from '../glob.ts';
import { withoutEndSlash } from '../../paths.ts';
import { dirOf, joinRepo, topManifests } from './paths.ts';
import type { PackageIndex, PackageInfo, PackageSupport } from './types.ts';

type Table = Record<string, unknown>;

// smol-toml은 Cargo.toml을 읽을 때만 불러온다: 정적 import면 hook·CLI 프로세스마다 6ms쯤 더 든다.
// 읽기가 동기라 require로 부른다 (Node 24는 ESM을 require로 불러온다)
let toml: typeof import('smol-toml') | undefined;
const parseToml = (text: string): unknown => (toml ??= createRequire(import.meta.url)('smol-toml') as typeof import('smol-toml')).parse(text);
const isTable = (v: unknown): v is Table => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const cleanGlob = (g: string) => withoutEndSlash(g.replace(/^\.\//, ''));

/** version·description이 { workspace = true }이면 루트 [workspace.package]의 값을 쓴다 */
function inherited(value: unknown, key: string, workspace: Table | undefined): string | undefined {
  if (isTable(value) && value['workspace'] === true) {
    const pkg = workspace?.['package'];
    return isTable(pkg) ? text(pkg[key]) : undefined;
  }
  return text(value);
}

/** [dependencies] 등에서 package = "…"로 이름을 바꾼 의존: use에 쓰는 이름(- → _) → 패키지 이름 */
function renamesOf(manifest: Table, workspace: Table | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  const wsDeps = isTable(workspace?.['dependencies']) ? (workspace['dependencies'] as Table) : {};
  const tables = ['dependencies', 'dev-dependencies', 'build-dependencies'].map(k => manifest[k]);
  const target = manifest['target'];
  if (isTable(target)) for (const t of Object.values(target)) if (isTable(t)) tables.push(t['dependencies'], t['dev-dependencies'], t['build-dependencies']);
  for (const deps of tables) {
    if (!isTable(deps)) continue;
    for (const [key, value] of Object.entries(deps)) {
      if (!isTable(value)) continue;
      const fromWs = value['workspace'] === true && isTable(wsDeps[key]) ? text((wsDeps[key] as Table)['package']) : undefined;
      const name = text(value['package']) ?? fromWs;
      if (name) out[key.replace(/-/g, '_')] = name;
    }
  }
  return out;
}

function readPackage(dir: string, manifestPath: string, manifest: Table, workspace: Table | undefined): PackageInfo | null {
  const pkg = manifest['package'];
  if (!isTable(pkg)) return null;
  const name = text(pkg['name']) ?? '';
  const lib = isTable(manifest['lib']) ? manifest['lib'] : {};
  const renames = renamesOf(manifest, workspace);
  const version = inherited(pkg['version'], 'version', workspace);
  const description = inherited(pkg['description'], 'description', workspace);
  return {
    ecosystem: 'cargo',
    dir,
    name,
    manifest: manifestPath,
    ...(version && { version }),
    ...(description && { description }),
    entries: [joinRepo(dir, text(lib['path']) ?? 'src/lib.rs'), joinRepo(dir, 'src/main.rs')],
    crate: (text(lib['name']) ?? name).replace(/-/g, '_'),
    ...(Object.keys(renames).length > 0 && { renames }),
  };
}

export const cargoPackages: PackageSupport = {
  ecosystem: 'cargo',
  isManifest: p => /(^|\/)Cargo\.toml$/.test(p),
  read(files, readText) {
    const out: PackageIndex = { packages: [], aliases: [], errors: [] };
    const load = (path: string): Table | null => {
      const raw = readText(path);
      if (raw === null) return null;
      try {
        return parseToml(raw.replace(/^﻿/, '')) as Table;
      } catch (e) {
        // smol-toml은 형식 오류와 지나친 중첩에서 예외를 던진다. 그 manifest만 빼고 알린다 (DEC-097)
        out.errors.push({ path, message: e instanceof Error ? e.message.split('\n')[0]! : String(e) });
        return null;
      }
    };
    for (const top of topManifests(files, 'Cargo.toml')) {
      const at = dirOf(top);
      const root = load(top);
      if (!root) continue;
      const workspace = isTable(root['workspace']) ? root['workspace'] : undefined;
      const self = readPackage(at, top, root, workspace);
      if (self) out.packages.push(self);
      const members = strings(workspace?.['members']).map(cleanGlob);
      const exclude = strings(workspace?.['exclude']).map(cleanGlob);
      for (const g of [...members, ...exclude]) if (isHeavyGlob(g)) out.errors.push({ path: top, message: `workspace glob is too complex: ${g.slice(0, 80)}` });
      if (!members.length) continue;
      for (const f of files) {
        if (f === top || !f.endsWith('/Cargo.toml') || (at && !f.startsWith(`${at}/`))) continue;
        const dir = dirOf(f);
        const rel = at ? dir.slice(at.length + 1) : dir;
        if (!members.some(g => globMatches(rel, g)) || exclude.some(g => rel === g || globMatches(rel, g))) continue;
        const manifest = load(f);
        const info = manifest && readPackage(dir, f, manifest, workspace);
        if (info) out.packages.push(info);
      }
    }
    return out;
  },
};
