import { readFileSync, realpathSync, statSync, type Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Db } from '../db/adapter.ts';
import { toRepoRelative } from '../paths.ts';
import { EXTRACTOR_VERSION, sha1, type ExtractedSymbol } from './extract.ts';
import { extractSymbols, languageById } from './languages/index.ts';
import { excludeFilter, gitIgnored, isExcluded, listFilesAsync, untrackedFolders } from './files.ts';

/**
 * 마지막 색인이 뺀 경로인지. 색인에 없는 까닭이 지워짐이 아니라 제외라는 것을 연결 판정이 알게 한다.
 * 제외 목록은 설정(exclude)과 파일 폴백의 지시 파일을 합친 것이고, 색인할 때마다 meta에 적는다
 */
export function isIndexExcluded(db: Db, path: string): boolean {
  return isExcluded(path, indexExcludeList(db));
}

/** 마지막 색인이 쓴 제외 목록. 아직 색인하지 않았으면 빈 목록 */
export function indexExcludeList(db: Db): string[] {
  const raw = db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'index_exclude'")?.value;
  return raw === undefined ? [] : (JSON.parse(raw) as string[]);
}

/** 색인이 속한 프로젝트 루트. 색인은 언제나 <루트>/.devwiki/index.db에 있다 (wikiPaths) */
export function indexRoot(db: Db): string {
  return dirname(dirname(db.path));
}

/** 마지막 색인 기준의 추적 해제 폴더 (`untrackedFolders`). 디스크에 있는지는 보지 않는다 */
export function indexUntrackedFolders(db: Db): string[] {
  return untrackedFolders(indexExcludeList(db));
}
import { langOf, parseLangOf } from './lang.ts';
import { isBinaryContent, lstatInsideAll, statInside } from './source.ts';
import { loadParsers, type Parsers } from './parser.ts';
import { needsPackageRefresh, readPackages, savePackages } from './packages.ts';

/**
 * 이보다 큰 파일은 내용을 읽지 않는다: 해시는 크기·수정 시각으로 대신하고 글자 파일이 아닌 것으로 기록한다.
 * 큰 생성물·데이터 파일 하나로 메모리가 넘치거나(2GiB 넘으면 readFileSync가 실패) 갱신이 느려지지 않게 한다 (DEC-097)
 */
export const INDEX_MAX_BYTES = 20 * 1024 * 1024;

/**
 * 파일 확인 반복문이 이만큼 실행 줄을 붙잡으면 한 번 양보한다. GUI 서버가 확인하는 동안에도 옛 색인으로 다른 요청에 답하게 하려는 것이다.
 * 색인은 반복문이 끝난 뒤 트랜잭션 하나로 바뀌므로, 그 사이 요청은 바뀌기 전 색인을 온전히 본다
 */
export const INDEX_YIELD_MS = 20;

export interface IndexContext {
  root: string;
  db: Db;
  exclude: readonly string[];
}

export interface UpdateOptions {
  /** 지정하면 이 파일들만 다시 확인한다 (hook의 편집 후 갱신용). 없으면 전체 스캔 */
  paths?: readonly string[];
  /**
   * paths가 git이 낸 루트 기준 이름(status·ls-files·log)이다. 전체 스캔처럼 git의 이름을 그대로 쓰고 디스크 대소문자로 바꾸지 않는다.
   * 셸 명령 뒤 바뀐 파일 수백 개를 파일마다 realpath하면(Windows에서 개당 약 90µs) 그것만 수십 ms가 들었다
   */
  gitNames?: boolean;
  /** 테스트에서 시각을 고정하기 위해 둔다 */
  now?: Date;
  /** 양보 간격. 기본은 INDEX_YIELD_MS. 테스트가 0으로 두어 파일마다 양보하게 한다 */
  yieldMs?: number;
}

export interface UpdateSummary {
  full: boolean;
  scanned: number;
  changed: number;
  removed: number;
  /**
   * 내용(해시)이 바뀐 파일과 디스크에서 지워진 파일. 셸 명령이 바꾼 파일을 찾는 데 쓴다.
   * 추적 해제·.gitignore로 색인에서만 빠진 파일은 디스크에서 바뀌지 않았으므로 removedPaths에 넣지 않는다(removed 수에는 든다, REQ-118)
   */
  changedPaths: string[];
  removedPaths: string[];
  /** 이번에 다시 파싱했는데 문법 오류가 있던 파일 */
  partial: string[];
  /** 읽지 못한 파일(다른 프로그램이 잠금 등). 인덱스의 기존 기록을 그대로 두고 다음 갱신에서 다시 본다 */
  unreadable: string[];
  /** 이번에 다시 읽은 manifest(package.json·Cargo.toml·tsconfig 등) 중 읽지 못한 것. 그 패키지만 빠진다 */
  manifestErrors: { path: string; message: string }[];
  /** 갱신 후 인덱스 전체의 심볼 수 */
  symbols: number;
  durationMs: number;
}

interface FileRow {
  path: string;
  hash: string;
  size: number;
  mtime_ms: number;
  text: number | null;
  parse_status: string;
}

interface ChangedFile {
  path: string;
  hash: string;
  size: number;
  mtimeMs: number;
  text: boolean;
  lang: string | null;
  parseStatus: 'ok' | 'partial' | 'unsupported';
  symbols: ExtractedSymbol[];
  /** import·use·mod에 적힌 대상(소스 그대로). 의존 관계를 지원하지 않는 언어면 빈 배열 */
  imports: string[];
}

/** 파일 하나를 살펴본 결과. 파싱할 내용이 있는 파일만 content를 싣는다 */
type Examined =
  | { kind: 'gone' }
  | { kind: 'same' }
  | { kind: 'unreadable' }
  | { kind: 'touched'; size: number; mtimeMs: number; text: boolean }
  | { kind: 'changed'; file: ChangedFile }
  | { kind: 'content'; stat: Stats; hash: string; text: boolean; content: Buffer };

interface PendingWrites {
  removed: readonly string[];
  dropped: readonly string[];
  touched: readonly { path: string; size: number; mtimeMs: number; text: boolean }[];
  changed: readonly ChangedFile[];
}

/**
 * 1단계(쓰기 잠금 없음): 파일 읽기·해시·파싱. 2단계: 짧은 트랜잭션으로 한 번에 쓴다.
 * hook이 편집 직후 같은 인덱스를 갱신할 수 있어, 쓰기 잠금을 파싱 시간 동안 잡지 않기 위해서다.
 */
export async function updateIndex(ctx: IndexContext, options: UpdateOptions = {}): Promise<UpdateSummary> {
  const started = performance.now();
  const now = (options.now ?? new Date()).toISOString();
  const { root, db } = ctx;
  const existing = new Map(db.all<FileRow>('SELECT path, hash, size, mtime_ms, text, parse_status FROM files').map(r => [r.path, r]));

  const full = options.paths === undefined;
  // 전체 확인은 git 파일 목록을 먼저 띄우고, git이 도는 동안 지난번 색인한 파일들의 lstat을 뒤에서 함께 돌린다.
  // 목록을 받기 전에 잰 stat이라도, 그 뒤의 변경은 이전처럼 다음 확인이 잡는다 (stat과 읽기 사이의 변경과 같다)
  const listing = full ? listFilesAsync(ctx.root, ctx.exclude) : undefined;
  const prefetched = full ? lstatInsideAll(root, existing.keys()) : undefined;
  const { candidates, removed, dropped } = listing
    ? fullScanTargets(ctx, existing, await listing)
    : { ...pathTargets(ctx, existing, options.paths ?? [], options.gitNames === true), dropped: [] as string[] };
  const lstatted = await prefetched;
  // 추출 규칙이 바뀌었으면 코드 파일은 내용이 같아도 다시 파싱한다. 버전 기록은 전체 스캔에서만 갱신한다.
  const recordedVersion = db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'extractor_version'")?.value;
  const reparseAll = recordedVersion !== String(EXTRACTOR_VERSION);

  const changed: ChangedFile[] = [];
  const unreadable: string[] = [];
  const touched: PendingWrites['touched'][number][] = [];
  let parsers: Parsers | undefined;
  const realDirs = new Map<string, string>();
  const yieldMs = options.yieldMs ?? INDEX_YIELD_MS;
  let lastYield = performance.now();

  for (const path of candidates) {
    if (performance.now() - lastYield >= yieldMs) {
      await new Promise(r => setImmediate(r));
      lastYield = performance.now();
    }
    const prev = existing.get(path);
    const parseLang = parseLangOf(path);
    const r = examineFile(root, path, prev, mustReparse(parseLang, prev, reparseAll), realDirs, lstatted);
    if (r.kind === 'gone') {
      if (prev) removed.push(path);
    } else if (r.kind === 'unreadable') {
      unreadable.push(path);
    } else if (r.kind === 'touched') {
      touched.push({ path, size: r.size, mtimeMs: r.mtimeMs, text: r.text });
    } else if (r.kind === 'changed') {
      changed.push(r.file);
    } else if (r.kind === 'content') {
      if (parseLang) parsers ??= await loadParsers();
      const parsed = parseLang && parsers ? parseFile(parsers, parseLang, r.content) : { symbols: [], imports: [], parseStatus: 'unsupported' as const };
      changed.push({ path, hash: r.hash, size: r.stat.size, mtimeMs: r.stat.mtimeMs, text: r.text, lang: langOf(path), ...parsed });
    }
  }

  writeIndex(ctx, { removed, dropped, touched, changed }, full, now);

  // 패키지(워크스페이스 멤버)와 tsconfig 별칭: manifest가 바뀌었을 때만 다시 읽어 meta에 담는다. import 해석이 쓴다
  let manifestErrors: UpdateSummary['manifestErrors'] = [];
  if (needsPackageRefresh(db, full, [...changed.map(f => f.path), ...removed, ...dropped])) {
    const index = readPackages(root, db.all<{ path: string }>('SELECT path FROM files ORDER BY path').map(f => f.path));
    savePackages(db, index);
    manifestErrors = index.errors;
  }

  return {
    full,
    scanned: candidates.length,
    changed: changed.length,
    removed: removed.length + dropped.length,
    changedPaths: changed.map(f => f.path),
    removedPaths: [...removed],
    partial: changed.filter(f => f.parseStatus === 'partial').map(f => f.path),
    unreadable,
    manifestErrors,
    symbols: db.get<{ n: number }>('SELECT count(*) AS n FROM symbols')?.n ?? 0,
    durationMs: Math.round(performance.now() - started),
  };
}

/** 파싱할 수 있는 파일이 내용이 같아도 다시 파싱해야 하는지: 추출 규칙이 바뀌었거나, 언어 지원이 새로 생긴 파일(전에 파싱하지 않고 기록한 파일) */
function mustReparse(parseLang: string | undefined, prev: FileRow | undefined, reparseAll: boolean): boolean {
  return parseLang !== undefined && (reparseAll || prev?.parse_status === 'unsupported');
}

/**
 * 지금 디스크의 stat. 링크(중간 디렉터리의 junction 포함)를 따라 저장소 밖으로 나가는 파일, 목록을 만든 뒤 지워진 파일,
 * 서브모듈처럼 목록에 섞여 온 디렉터리는 없는 파일처럼 null이다. realDirs는 이번 갱신 동안 기억하는 폴더의 실제 경로다
 */
function currentStat(root: string, path: string, realDirs: Map<string, string>, pre?: Stats): Stats | null {
  try {
    const s = statInside(root, path, realDirs, pre);
    return s?.isFile() ? s : null;
  } catch {
    return null;
  }
}

/** 파일 하나를 재고, 필요하면 읽어 해시한다. 파싱은 하지 않는다 */
function examineFile(
  root: string,
  path: string,
  prev: FileRow | undefined,
  forced: boolean,
  realDirs: Map<string, string>,
  lstatted: Map<string, Stats> | undefined,
): Examined {
  let stat = currentStat(root, path, realDirs, lstatted?.get(path));
  if (!stat) return { kind: 'gone' };
  // 크기와 수정 시각이 같으면 내용을 읽지 않는다. 글자 파일 여부를 아직 모르면(v7 이전 행) 한 번 읽어 채운다.
  if (!forced && prev && prev.text !== null && prev.size === stat.size && prev.mtime_ms === stat.mtimeMs) return { kind: 'same' };
  // 미리 잰 stat은 git 목록을 기다리는 동안 낡았을 수 있다. 내용을 읽을 파일만 다시 재어, 그새 지워졌거나
  // 저장소 밖을 가리키는 링크로 바뀐 파일을 읽지 않는다 (건너뛴 파일의 변경은 다음 확인이 잡는다)
  if (lstatted?.has(path)) {
    stat = currentStat(root, path, realDirs);
    if (!stat) return { kind: 'gone' };
  }
  if (stat.size > INDEX_MAX_BYTES) {
    const hash = `size:${stat.size}:${stat.mtimeMs}`;
    // 파싱하지 않으므로 추출 규칙이 바뀌어도 다시 쓸 것이 없다
    if (prev?.hash === hash) return { kind: 'same' };
    return { kind: 'changed', file: { path, hash, size: stat.size, mtimeMs: stat.mtimeMs, text: false, lang: langOf(path), parseStatus: 'unsupported', symbols: [], imports: [] } };
  }
  let content: Buffer;
  try {
    content = readFileSync(join(root, path));
  } catch (err) {
    // stat과 읽기 사이에 지워진 파일은 지운 것으로 처리한다.
    // 그 밖의 실패(잠긴 파일)는 그 파일 하나 때문에 전체 갱신이 실패하지 않게 건너뛰고, 기존 기록은 지우지 않는다
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'gone' } : { kind: 'unreadable' };
  }
  const hash = sha1(content);
  const text = !isBinaryContent(content);
  if (!forced && prev && prev.hash === hash) return { kind: 'touched', size: stat.size, mtimeMs: stat.mtimeMs, text };
  return { kind: 'content', stat, hash, text, content };
}

/** 심볼과 import 대상을 뽑는다 */
function parseFile(parsers: Parsers, lang: string, content: Buffer): Pick<ChangedFile, 'symbols' | 'imports' | 'parseStatus'> {
  const tree = parsers.parse(lang, content.toString('utf8').replace(/^\uFEFF/, ''));
  try {
    const symbols = extractSymbols(tree.rootNode, lang);
    // 의존 그래프·쓰인 곳이 누를 때마다 저장소 전체를 파싱하지 않게, 이미 만든 트리에서 import 대상도 담는다 (DEC-098)
    const deps = languageById(lang)?.parse?.deps;
    const imports = deps ? [...new Set(deps.imports(tree.rootNode).map(r => r.spec))] : [];
    return { symbols, imports, parseStatus: tree.rootNode.hasError ? 'partial' : 'ok' };
  } finally {
    // WASM 메모리는 GC가 회수하지 않는다.
    tree.delete();
  }
}

/** 살펴본 결과를 트랜잭션 하나로 쓴다. 그동안의 요청은 바뀌기 전 색인을 온전히 보고, 끝나면 한꺼번에 새 색인이 된다 */
function writeIndex(ctx: IndexContext, w: PendingWrites, full: boolean, now: string): void {
  const { db } = ctx;
  db.transaction(() => {
    for (const path of [...w.removed, ...w.dropped]) db.run('DELETE FROM files WHERE path = ?', path);
    for (const t of w.touched) db.run('UPDATE files SET size = ?, mtime_ms = ?, text = ? WHERE path = ?', t.size, t.mtimeMs, t.text ? 1 : 0, t.path);
    for (const f of w.changed) writeFile(db, f, now);
    for (const f of w.changed) for (const dir of ancestors(f.path)) db.run('INSERT OR IGNORE INTO dirs (path, first_seen) VALUES (?, ?)', dir, now);
    if (full) pruneDirs(db);
    // 새 영역 판정의 기준: 첫 색인(도입·색인 재생성) 때 있던 디렉터리는 옛 영역이다 (DEC-084)
    if (w.changed.length) db.run("INSERT OR IGNORE INTO meta (key, value) VALUES ('dirs_baseline', ?)", now);
    db.run("INSERT INTO meta (key, value) VALUES ('last_update', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", now);
    db.run("INSERT INTO meta (key, value) VALUES ('index_exclude', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(ctx.exclude));
    if (full) {
      db.run("INSERT INTO meta (key, value) VALUES ('last_full_scan', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", now);
      db.run("INSERT INTO meta (key, value) VALUES ('extractor_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(EXTRACTOR_VERSION));
    }
  });
}

/**
 * 전체 스캔의 대상. 목록에서 빠진 색인 파일 가운데 디스크에 그대로 있는 것은 지워진 것이 아니라
 * 추적 해제·.gitignore로 색인에서만 빠진 것이다(dropped). 둘 다 색인에서 지우되 "바뀐 파일"로는 앞의 것만 센다
 */
function fullScanTargets(ctx: IndexContext, existing: Map<string, FileRow>, candidates: string[]) {
  const current = new Set(candidates);
  const removed: string[] = [];
  const dropped: string[] = [];
  for (const p of existing.keys()) if (!current.has(p)) (isFile(join(ctx.root, p)) ? dropped : removed).push(p);
  return { candidates, removed, dropped };
}

function pathTargets(ctx: IndexContext, existing: Map<string, FileRow>, paths: readonly string[], gitNames: boolean) {
  const realRoot = gitNames ? null : realRootOf(ctx.root);
  const excluded = excludeFilter(ctx.exclude);
  const rels = [...new Set(paths.map(p => onDiskCase(ctx.root, realRoot, toRepoRelative(ctx.root, resolve(ctx.root, p)))))].filter(
    p => p !== '' && !p.startsWith('../') && !excluded(p),
  );
  const present = rels.filter(p => isFile(join(ctx.root, p)));
  const removed = rels.filter(p => !present.includes(p) && existing.has(p));
  // 처음 보는 파일만 git 무시 여부를 확인한다. 전체 스캔과 결과가 어긋나지 않게 하기 위해서다.
  const ignored = gitIgnored(ctx.root, present.filter(p => !existing.has(p)));
  return { candidates: present.filter(p => !ignored.has(p)), removed };
}

/**
 * 받은 경로를 디스크에 적힌 대소문자로 바꾼다. 대소문자를 가리지 않는 파일 시스템(Windows 등)에서 AI가 다른 대소문자로
 * 부른 경로가 같은 파일의 두 번째 행으로 색인되지 않게 한다. 대소문자 말고도 다르면(링크) 받은 그대로 둔다.
 * realRoot는 루트의 실제 경로다. 경로 수백 개를 받을 때(셸 명령 뒤 git이 낸 바뀐 파일) 루트를 파일마다 다시 따라가지 않게 한 번 구해 넘긴다
 */
function onDiskCase(root: string, realRoot: string | null, rel: string): string {
  if (realRoot === null) return rel;
  try {
    const real = toRepoRelative(realRoot, realpathSync.native(join(root, rel)));
    return real !== rel && real.toLowerCase() === rel.toLowerCase() ? real : rel;
  } catch {
    return rel;
  }
}

/** 루트 기준 경로를 디스크의 대소문자 표기로 바꾼다. 파일이 없거나 링크 밖이면 그대로 둔다 */
export function diskCase(root: string, rel: string): string {
  return onDiskCase(root, realRootOf(root), rel);
}

function realRootOf(root: string): string | null {
  try {
    return realpathSync.native(root);
  } catch {
    return null;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function writeFile(db: Db, f: ChangedFile, now: string): void {
  // first_seen은 처음 기록한 값을 유지한다 (새 영역 판정의 근거).
  db.run(
    `INSERT INTO files (path, hash, lang, size, mtime_ms, first_seen, parse_status, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, lang = excluded.lang, size = excluded.size,
       mtime_ms = excluded.mtime_ms, parse_status = excluded.parse_status, text = excluded.text`,
    f.path, f.hash, f.lang, f.size, f.mtimeMs, now, f.parseStatus, f.text ? 1 : 0,
  );
  db.run('DELETE FROM symbols WHERE file = ?', f.path);
  for (const s of f.symbols) {
    db.run(
      `INSERT INTO symbols (file, name, qualified_name, kind, exported, signature, doc, start_line, end_line, hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      f.path, s.name, s.qualifiedName, s.kind, s.exported ? 1 : 0, s.signature, s.doc, s.startLine, s.endLine, s.hash,
    );
  }
  // 대상 파일(resolved_file)은 담지 않는다: 어느 파일로 풀리는지는 저장소의 파일 목록에 달려, 다른 파일이 생기거나 지워지면 바뀐다.
  // 조회할 때 언어 모듈의 resolve로 푼다 (문자열 처리라 싸다)
  db.run('DELETE FROM imports WHERE from_file = ?', f.path);
  for (const spec of f.imports) db.run('INSERT INTO imports (from_file, specifier) VALUES (?, ?)', f.path, spec);
}

/** 'src/a/b.ts' → ['src', 'src/a'] */
export function ancestors(path: string): string[] {
  const parts = path.split('/').slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

/** 파일이 하나도 남지 않은 디렉터리 기록을 지운다. 전체 스캔에서만 한다. */
function pruneDirs(db: Db): void {
  const live = new Set(db.all<{ path: string }>('SELECT path FROM files').flatMap(r => ancestors(r.path)));
  for (const { path } of db.all<{ path: string }>('SELECT path FROM dirs')) {
    if (!live.has(path)) db.run('DELETE FROM dirs WHERE path = ?', path);
  }
}

export interface IndexStatus {
  files: number;
  codeFiles: number;
  partialFiles: string[];
  symbols: number;
  lastFullScan: string | null;
}

export function indexStatus(db: Db): IndexStatus {
  const count = (sql: string) => db.get<{ n: number }>(sql)?.n ?? 0;
  return {
    files: count('SELECT count(*) AS n FROM files'),
    codeFiles: count("SELECT count(*) AS n FROM files WHERE parse_status != 'unsupported'"),
    partialFiles: db.all<{ path: string }>("SELECT path FROM files WHERE parse_status = 'partial' ORDER BY path").map(r => r.path),
    symbols: count('SELECT count(*) AS n FROM symbols'),
    lastFullScan: db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'last_full_scan'")?.value ?? null,
  };
}
