// 저장소 안의 패키지(모노레포 워크스페이스 멤버, 단일 패키지 저장소의 루트)와 tsconfig paths 별칭.
// 생태계별 manifest 읽기는 언어 모듈의 packages 훅에 있고, 여기는 그것을 모아 색인 meta에 담고 꺼낸다.
// 스키마를 바꾸지 않으려고 표 대신 meta의 JSON 하나로 둔다 (고정본이 db.tooNew로 멈추지 않게, DEC-098과 같은 이유)
import type { Db } from '../db/adapter.ts';
import { LANGUAGES, languageById } from './languages/index.ts';
import { posix } from 'node:path';
import { dirOf, packageOf } from './languages/paths.ts';
import type { PackageIndex, PackageInfo, PackageSupport, ResolveContext } from './languages/types.ts';
import { readCodeText } from './source.ts';

/** 패키지 읽기 규칙이 바뀌면 올린다. 다음 갱신에서 manifest를 다시 읽는다 */
export const PACKAGES_VERSION = 2;

export const EMPTY_PACKAGES: PackageIndex = { packages: [], aliases: [], errors: [] };

/** 생태계마다 훅 하나 (TS·TSX·JS가 npm 훅을 같이 쓴다) */
export function packageSupports(): PackageSupport[] {
  const by = new Map<string, PackageSupport>();
  for (const l of LANGUAGES) if (l.packages && !by.has(l.packages.ecosystem)) by.set(l.packages.ecosystem, l.packages);
  return [...by.values()];
}

/** 패키지의 진입점 파일 (색인에 없으면 null) */
export function entryOf(p: PackageInfo, has: (path: string) => boolean): string | null {
  const s = packageSupports().find(x => x.ecosystem === p.ecosystem);
  return s?.entry ? s.entry(p, has) : (p.entries.find(has) ?? null);
}

/** 언어(files.lang)가 속한 생태계 */
export function ecosystemOfLang(lang: string | null): string | undefined {
  return lang ? LANGUAGES.find(l => l.id === lang)?.packages?.ecosystem : undefined;
}

export function isManifest(path: string): boolean {
  return packageSupports().some(s => s.isManifest(path));
}

/** manifest를 디스크에서 읽어 패키지·별칭을 모은다. 한 생태계의 실패가 다른 생태계를 막지 않는다 */
export function readPackages(root: string, files: readonly string[]): PackageIndex {
  const out: PackageIndex = { packages: [], aliases: [], errors: [] };
  const readText = (path: string) => readCodeText(root, path);
  for (const s of packageSupports()) {
    try {
      const r = s.read(files, readText);
      out.packages.push(...r.packages);
      out.aliases.push(...r.aliases);
      out.errors.push(...r.errors);
    } catch (e) {
      out.errors.push({ path: s.ecosystem, message: e instanceof Error ? e.message : String(e) });
    }
  }
  out.packages.sort((a, b) => a.dir.localeCompare(b.dir) || a.ecosystem.localeCompare(b.ecosystem));
  return out;
}

const meta = (db: Db, key: string) => db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)?.value;

/** 전체 스캔, manifest가 바뀌거나 지워짐, 읽기 규칙 변경, 아직 읽은 적 없음 중 하나면 다시 읽는다 */
export function needsPackageRefresh(db: Db, full: boolean, touchedPaths: readonly string[]): boolean {
  return full || meta(db, 'packages_version') !== String(PACKAGES_VERSION) || touchedPaths.some(isManifest);
}

export function savePackages(db: Db, index: PackageIndex): void {
  const put = (key: string, value: string) =>
    db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  db.transaction(() => {
    put('packages', JSON.stringify(index));
    put('packages_version', String(PACKAGES_VERSION));
  });
}

export { packageOf };

let cached: { raw: string; index: PackageIndex } | undefined;

export function loadPackages(db: Db): PackageIndex {
  const raw = meta(db, 'packages');
  if (raw === undefined) return EMPTY_PACKAGES;
  if (cached?.raw !== raw) cached = { raw, index: JSON.parse(raw) as PackageIndex };
  return cached.index;
}

/** 패키지를 가리키는 키 (생태계마다 디렉터리가 겹칠 수 있다: 루트에 package.json과 Cargo.toml이 함께 있는 경우) */
export const packageKey = (p: Pick<PackageInfo, 'ecosystem' | 'dir'>) => `${p.ecosystem}:${p.dir}`;

export function indexedPathSet(db: Db): Set<string> {
  return new Set(db.all<{ path: string }>('SELECT path FROM files').map(f => f.path));
}

/** 한 번만 계산해 두는 값 */
function lazy<T>(make: () => T): () => T {
  let value: T | undefined;
  let made = false;
  return () => {
    if (!made) {
      value = make();
      made = true;
    }
    return value as T;
  };
}

const NONE: readonly string[] = [];

/** import 해석 맥락. 같은 조회 안에서는 한 번 만들어 쓴다 */
export function resolveContext(db: Db, paths: Set<string> = indexedPathSet(db)): ResolveContext {
  const groupBy = (key: (p: string) => string) =>
    lazy(() => {
      const by = new Map<string, string[]>();
      for (const p of paths) by.set(key(p), [...(by.get(key(p)) ?? []), p]);
      return by;
    });
  const dirs = groupBy(dirOf);
  const names = groupBy(p => posix.basename(p));
  // package·namespace 선언은 module 심볼로 색인된다 (Java·Kotlin·C#). 언어 묶음별로 나눈다
  const modules = lazy(() => {
    const byName = new Map<string, string[]>();
    const byFile = new Map<string, string[]>();
    const rows = db.all<{ file: string; qualified_name: string; lang: string | null }>("SELECT s.file, s.qualified_name, f.lang FROM symbols s JOIN files f ON f.path = s.file WHERE s.kind = 'module'");
    for (const r of rows) {
      const group = r.lang ? languageById(r.lang)?.parse?.usage.group : undefined;
      if (!group) continue;
      const key = `${group}\0${r.qualified_name}`;
      byName.set(key, [...(byName.get(key) ?? []), r.file]);
      byFile.set(r.file, [...(byFile.get(r.file) ?? []), r.qualified_name]);
    }
    return { byName, byFile };
  });
  const partial = lazy(() => new Set(db.all<{ path: string }>("SELECT path FROM files WHERE parse_status = 'partial'").map(r => r.path)));
  const symbols = new Map<string, Set<string>>();
  return {
    has: p => paths.has(p),
    packages: loadPackages(db),
    inDir: dir => dirs().get(dir) ?? NONE,
    named: fileName => names().get(fileName) ?? NONE,
    declaring: (group, name) => modules().byName.get(`${group}\0${name}`) ?? NONE,
    declaredBy: path => modules().byFile.get(path) ?? NONE,
    symbolsOf(path) {
      let s = symbols.get(path);
      if (!s) symbols.set(path, (s = new Set(db.all<{ qualified_name: string }>('SELECT qualified_name FROM symbols WHERE file = ?', path).map(r => r.qualified_name))));
      return s;
    },
    partial: path => partial().has(path),
  };
}
