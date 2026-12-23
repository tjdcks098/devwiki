import { readFileSync, realpathSync, type Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Tree } from 'web-tree-sitter';
import type { Db } from '../db/adapter.ts';
import { toRepoRelative } from '../paths.ts';
import { EXTRACTOR_VERSION, sha1, toCrlf, toLf, type ExtractedSymbol } from './extract.ts';
import { extractSymbols, languageById } from './languages/index.ts';
import type { ImportRef } from './languages/types.ts';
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

const metaOf = (db: Db, key: string) => db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)?.value;

/** 색인을 다 만든 판이 이 판이 아닌가: 판이 바뀐 뒤 아직 전체를 다시 읽지 않았거나, 떠 있던 옛 판이 옛 규칙으로 다시 읽었다 */
const rulesOutdated = (db: Db): boolean => metaOf(db, 'extractor_version') !== String(EXTRACTOR_VERSION);

/** 더 새 판이 자기 규칙으로 만든 색인인가 */
export const rulesNewer = (db: Db): boolean => Number(metaOf(db, 'extractor_version') ?? 0) > EXTRACTOR_VERSION;

/** 지난 전체 확인이 시간이 모자라 그만뒀는가 (giveUpAt). 전체를 다 만들면 지운다 */
export const scanGaveUp = (db: Db): boolean => metaOf(db, 'gave_up') !== undefined;

/** 색인을 쓸 때마다 남기는 '판 시각'. 이 표시를 모르는 옛 판이 색인을 쓰면 last_update만 앞서간다 */
const RULES_STAMP = 'rules_stamp';
const stampVersion = (db: Db) => Number(metaOf(db, RULES_STAMP)?.split(' ')[0] ?? 0);

/** 이 판이 다 만든 색인의 일부를, 업데이트 전부터 떠 있던 옛 판(MCP 서버의 wiki_context_for 등)이 옛 규칙으로 고쳐 썼는가 */
const rewrittenByOlder = (db: Db): boolean => stampVersion(db) === EXTRACTOR_VERSION && metaOf(db, RULES_STAMP) !== `${EXTRACTOR_VERSION} ${metaOf(db, 'last_update')}`;

/** 색인에 다른 판의 규칙으로 읽은 파일이 섞여 있을 수 있는가. 그동안은 검토 기록을 옮기거나 정리하지 않는다 */
export const mixedRules = (db: Db): boolean => rulesOutdated(db) || rewrittenByOlder(db);

/** 옛 판이 고쳐 쓴 파일: 옛 판은 crlf_hash를 채우지 않고, 글자 파일을 디스크의 바이트 그대로 해시한다 */
const olderRows = (db: Db): string[] =>
  db.all<{ path: string }>(
    `SELECT path FROM files f WHERE text = 1 AND (crlf_hash IS NULL OR hash = crlf_hash
      OR (parse_status <> 'unsupported' AND NOT EXISTS (SELECT 1 FROM symbols WHERE file = f.path AND crlf_hash IS NOT NULL)))`,
  ).map(r => r.path);

/** 색인이 속한 프로젝트 루트. 색인은 언제나 <루트>/.devwiki 바로 아래에 있다 (wikiPaths, db/open.ts) */
export function indexRoot(db: Db): string {
  return dirname(dirname(db.path));
}

/** 마지막 색인 기준의 추적 해제 폴더 (`untrackedFolders`). 디스크에 있는지는 보지 않는다 */
export function indexUntrackedFolders(db: Db): string[] {
  return untrackedFolders(indexExcludeList(db));
}
import { langOf, parseLangOf } from './lang.ts';
import { jsonKeys, type JsonKey } from './jsonKeys.ts';
import { isBinaryContent, lstatInsideAll, realInside, statInside } from './source.ts';
import { loadParsers, parserDied, type Parsers } from './parser.ts';
import { gaveUpOn } from './treesitter.ts';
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
  /** 이 시각(Date.now)이 지나도록 다 읽지 못하면 아무것도 쓰지 않고 그만둔다. 제한 시간에 끊기는 hook이 답할 시간을 남긴다 */
  giveUpAt?: number;
  /**
   * 내용이 그대로인 파일을 다시 읽어 쓰는 갱신이면, 쓰기를 이 함수에 맡긴다 (쓰기 트랜잭션 안에서 부른다).
   * 쓰기 앞뒤의 해시를 견줘, 규칙만 바뀐 것과 코드가 바뀐 것을 가르게 한다. changed는 내용이 바뀌거나 색인에 들고 난 파일이다
   */
  rewriting?: (write: () => void, changed: readonly string[]) => void;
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
  /** changedPaths 가운데 색인에 처음 들어온 파일 */
  createdPaths: string[];
  /** giveUpAt이 지나 그만뒀다. 색인은 그대로다 */
  gaveUp?: true;
  /** 이번에 다시 파싱했는데 문법 오류가 있던 파일 */
  partial: string[];
  /** 읽지 못한 파일(다른 프로그램이 잠금 등). 인덱스의 기존 기록을 그대로 두고 다음 갱신에서 다시 본다 */
  unreadable: string[];
  /** 이번에 다시 읽은 manifest(package.json·Cargo.toml·tsconfig 등) 중 읽지 못한 것. 그 패키지만 빠진다 */
  manifestErrors: { path: string; message: string }[];
  /** git이 없거나 실패해 .gitignore 없이 훑었다 (전체 스캔에서만) */
  gitignoreSkipped?: boolean;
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
  /** 같은 내용이 CRLF일 때의 해시 (ExtractedSymbol.crlfHash와 같은 쓰임). 이진·큰 파일은 null */
  crlfHash: string | null;
  size: number;
  mtimeMs: number;
  text: boolean;
  lang: string | null;
  parseStatus: 'ok' | 'partial' | 'unsupported';
  symbols: ExtractedSymbol[];
  /** import·use·mod에 적힌 대상(소스 그대로). 의존 관계를 지원하지 않는 언어면 빈 배열 */
  imports: { spec: string; older: readonly string[] | null }[];
  /** JSON 파일의 최상위 키 */
  keys?: JsonKey[];
  /** 내용은 그대로이고 다시 읽기만 했다 */
  same: boolean;
}

/** 파일 하나를 살펴본 결과. 파싱할 내용이 있는 파일만 content를 싣는다 */
type Examined =
  | { kind: 'gone' }
  | { kind: 'same' }
  | { kind: 'unreadable' }
  | { kind: 'touched'; size: number; mtimeMs: number; text: boolean; crlfHash: string | null }
  | { kind: 'changed'; file: ChangedFile }
  | { kind: 'content'; stat: Stats; hash: string; crlfHash: string | null; text: boolean; content: Buffer; same: boolean; crlf: boolean };

interface PendingWrites {
  removed: readonly string[];
  dropped: readonly string[];
  touched: readonly { path: string; size: number; mtimeMs: number; text: boolean; crlfHash: string | null }[];
  changed: readonly ChangedFile[];
  /** 전체 스캔에서 적용한 .gitignore들의 지문 (FileListing.rules) */
  ignoreRules: string | undefined;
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
  const passedRules = full ? db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'gitignore_rules'")?.value : undefined;
  const listing = full ? listFilesAsync(ctx.root, ctx.exclude, { has: path => existing.has(path), rules: passedRules }) : undefined;
  const prefetched = full ? lstatInsideAll(root, existing.keys()) : undefined;
  const { candidates, removed, dropped } = listing
    ? fullScanTargets(ctx, existing, (await listing).files)
    : { ...(await pathTargets(ctx, existing, options.paths ?? [], options.gitNames === true)), dropped: [] as string[] };
  const lstatted = await prefetched;
  // 추출 규칙이 바뀌었으면 코드 파일은 내용이 같아도 다시 파싱한다. 버전 기록은 전체 스캔에서만 갱신한다.
  const reparseAll = rulesOutdated(db);
  const older = new Set(!reparseAll && rewrittenByOlder(db) ? olderRows(db) : []);

  const changed: ChangedFile[] = [];
  const unreadable: string[] = [];
  const touched: PendingWrites['touched'][number][] = [];
  let parsers: Parsers | undefined;
  const realDirs = new Map<string, string>();
  const yieldMs = options.yieldMs ?? INDEX_YIELD_MS;
  let lastYield = performance.now();

  for (const path of new Set([...candidates, ...older])) {
    if (performance.now() - lastYield >= yieldMs) {
      await new Promise(r => setImmediate(r));
      lastYield = performance.now();
    }
    if (options.giveUpAt !== undefined && Date.now() > options.giveUpAt) {
      db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('gave_up', ?)", now);
      return { ...untouchedIndex(db), full, gaveUp: true, durationMs: Math.round(performance.now() - started) };
    }
    const reread = reparseAll || older.has(path);
    // 코드가 아닌 파일의 해시와 키도 옛 판이 만든 것일 수 있다. 크기가 다른 것처럼 두어 모두 다시 읽는다
    const row = existing.get(path);
    const prev = row && reread ? { ...row, size: -1 } : row;
    const parseLang = parseLangOf(path);
    const r = examineFile(root, path, prev, mustReparse(parseLang, prev, reread) || needsKeys(path, prev), realDirs, lstatted);
    if (r.kind === 'gone') {
      if (prev) removed.push(path);
    } else if (r.kind === 'unreadable') {
      unreadable.push(path);
    } else if (r.kind === 'touched') {
      touched.push({ path, size: r.size, mtimeMs: r.mtimeMs, text: r.text, crlfHash: r.crlfHash });
    } else if (r.kind === 'changed') {
      changed.push(r.file);
    } else if (r.kind === 'content') {
      if (parseLang) parsers = await loadParsers([parseLang]);
      const parsed = parseLang && parsers ? parseFile(parsers, parseLang, r.content, r.crlf) : { symbols: [], imports: [], parseStatus: 'unsupported' as const };
      changed.push({ path, same: r.same, hash: r.hash, crlfHash: r.crlfHash, size: r.stat.size, mtimeMs: r.stat.mtimeMs, text: r.text, lang: langOf(path), ...parsed, ...(langOf(path) === 'json' && r.text && { keys: jsonKeys(r.content.toString('utf8')) }) });
    }
  }

  const listed = await listing;
  db.transaction(() => {
    const write = () => writeIndex(ctx, { removed, dropped, touched, changed, ignoreRules: listed?.rules }, full, now);
    if (!options.rewriting || !changed.some(f => f.same)) return write();
    // 읽는 동안 다른 프로세스가 그 파일을 새로 색인했으면 그대로라고 할 수 없다
    const unsure = changed.filter(f => !f.same || db.get<{ hash: string }>('SELECT hash FROM files WHERE path = ?', f.path)?.hash !== existing.get(f.path)?.hash);
    options.rewriting(write, [...unsure.map(f => f.path), ...removed, ...dropped]);
  });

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
    // 추출 규칙의 판이 올라 다시 파싱만 한 파일은 뺀다
    changedPaths: changed.filter(f => !f.same).map(f => f.path),
    removedPaths: [...removed],
    createdPaths: changed.filter(f => !existing.has(f.path)).map(f => f.path),
    partial: changed.filter(f => f.parseStatus === 'partial').map(f => f.path),
    unreadable,
    manifestErrors,
    ...(listed?.gitignoreSkipped && { gitignoreSkipped: true }),
    symbols: db.get<{ n: number }>('SELECT count(*) AS n FROM symbols')?.n ?? 0,
    durationMs: Math.round(performance.now() - started),
  };
}

/** 색인을 건드리지 않은 갱신의 요약 */
export function untouchedIndex(db: Db): UpdateSummary {
  return {
    full: false,
    scanned: 0,
    changed: 0,
    removed: 0,
    changedPaths: [],
    createdPaths: [],
    removedPaths: [],
    partial: [],
    unreadable: [],
    manifestErrors: [],
    symbols: db.get<{ n: number }>('SELECT count(*) AS n FROM symbols')?.n ?? 0,
    durationMs: 0,
  };
}

/** 파싱할 수 있는 파일이 내용이 같아도 다시 파싱해야 하는지: 추출 규칙이 바뀌었거나, 언어 지원이 새로 생긴 파일(전에 파싱하지 않고 기록한 파일) */
function mustReparse(parseLang: string | undefined, prev: FileRow | undefined, reparseAll: boolean): boolean {
  return parseLang !== undefined && (reparseAll || prev?.parse_status === 'unsupported');
}

/** 최상위 키를 아직 뽑지 않은 JSON 파일인지. 키가 생기기 전 색인을 올린 직후 한 번뿐이다 (schema.ts v13이 크기를 -1로 둔다) */
const needsKeys = (path: string, prev: FileRow | undefined): boolean => prev?.size === -1 && langOf(path) === 'json';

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
    return { kind: 'changed', file: { path, same: false, hash, crlfHash: null, size: stat.size, mtimeMs: stat.mtimeMs, text: false, lang: langOf(path), parseStatus: 'unsupported', symbols: [], imports: [] } };
  }
  let raw: Buffer;
  try {
    raw = readFileSync(join(root, path));
  } catch (err) {
    // stat과 읽기 사이에 지워진 파일은 지운 것으로 처리한다.
    // 그 밖의 실패(잠긴 파일)는 그 파일 하나 때문에 전체 갱신이 실패하지 않게 건너뛰고, 기존 기록은 지우지 않는다
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'gone' } : { kind: 'unreadable' };
  }
  const text = !isBinaryContent(raw);
  const content = text ? toLf(raw) : raw;
  const hash = sha1(content);
  const crlfHash = text ? sha1(toCrlf(content)) : null;
  if (!forced && prev && prev.hash === hash) return { kind: 'touched', size: stat.size, mtimeMs: stat.mtimeMs, text, crlfHash };
  // 줄 끝을 맞추지 않던 판은 디스크의 바이트를 그대로 해시했다 (한 파일에 두 줄 끝이 섞인 것도)
  const same = prev !== undefined && (prev.hash === hash || prev.hash === crlfHash || (content !== raw && prev.hash === sha1(raw)));
  return { kind: 'content', stat, hash, crlfHash, text, content, same, crlf: content !== raw };
}

/** 심볼과 import 대상을 뽑는다. 읽는 데 너무 오래 걸리거나 파서가 견디지 못하는 파일은 심볼 없이 '일부만 파싱'으로 알린다 (DEC-097) */
function parseFile(parsers: Parsers, lang: string, content: Buffer, crlf: boolean): Pick<ChangedFile, 'symbols' | 'imports' | 'parseStatus'> {
  const unread = { symbols: [], imports: [], parseStatus: 'partial' as const };
  let tree: Tree | undefined;
  try {
    tree = parsers.parse(lang, content.toString('utf8').replace(/^\uFEFF/, ''));
    const symbols = extractSymbols(tree.rootNode, lang);
    if (!crlf) for (const s of symbols) s.crlfHash = s.olderHash ?? s.crlfHash;
    // 의존 그래프·쓰인 곳이 누를 때마다 저장소 전체를 파싱하지 않게, 이미 만든 트리에서 import 대상도 담는다 (DEC-098)
    const deps = languageById(lang)?.parse?.deps;
    const imports = deps ? distinctImports(deps.imports(tree.rootNode)) : [];
    return gaveUpOn(tree) ? unread : { symbols, imports, parseStatus: tree.rootNode.hasError ? 'partial' : 'ok' };
  } catch (e) {
    if (parserDied(e, tree)) tree = undefined;
    // RangeError는 재귀로 훑다 스택이 넘친 것
    else if (!(e instanceof RangeError)) throw e;
    return unread;
  } finally {
    // WASM 메모리는 GC가 회수하지 않는다.
    tree?.delete();
  }
}

/** 살펴본 결과를 트랜잭션 하나로 쓴다. 그동안의 요청은 바뀌기 전 색인을 온전히 보고, 끝나면 한꺼번에 새 색인이 된다 */
function writeIndex(ctx: IndexContext, w: PendingWrites, full: boolean, now: string): void {
  const { db } = ctx;
  db.transaction(() => {
    for (const path of [...w.removed, ...w.dropped]) db.run('DELETE FROM files WHERE path = ?', path);
    for (const t of w.touched) db.run('UPDATE files SET size = ?, mtime_ms = ?, text = ?, crlf_hash = ? WHERE path = ?', t.size, t.mtimeMs, t.text ? 1 : 0, t.crlfHash, t.path);
    for (const f of w.changed) writeFile(db, f, now);
    for (const f of w.changed) for (const dir of ancestors(f.path)) db.run('INSERT OR IGNORE INTO dirs (path, first_seen) VALUES (?, ?)', dir, now);
    if (full) pruneDirs(db);
    // 새 영역 판정의 기준: 첫 색인(도입·색인 재생성) 때 있던 디렉터리는 옛 영역이다 (DEC-084)
    if (w.changed.length) db.run("INSERT OR IGNORE INTO meta (key, value) VALUES ('dirs_baseline', ?)", now);
    db.run("INSERT INTO meta (key, value) VALUES ('last_update', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", now);
    db.run("INSERT INTO meta (key, value) VALUES ('index_exclude', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(ctx.exclude));
    if (full) {
      db.run("DELETE FROM meta WHERE key = 'gave_up'");
      db.run("INSERT INTO meta (key, value) VALUES ('last_full_scan', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", now);
      db.run("INSERT INTO meta (key, value) VALUES ('extractor_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(EXTRACTOR_VERSION));
      // git 저장소면 비운다. 저장소였을 때 색인한 파일(강제로 커밋한 것 등)은 .gitignore를 통과한 것이 아니다
      db.run("INSERT INTO meta (key, value) VALUES ('gitignore_rules', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", w.ignoreRules ?? '');
    }
    // 더 새 판의 표시는 낮추지 않는다. 그 판이 자기 색인을 옛 판이 고쳐 쓴 것을 알아야 한다
    if (!rulesOutdated(db) && stampVersion(db) <= EXTRACTOR_VERSION) db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', RULES_STAMP, `${EXTRACTOR_VERSION} ${now}`);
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
  const realDirs = new Map<string, string>();
  for (const p of existing.keys()) if (!current.has(p)) (currentStat(ctx.root, p, realDirs) ? dropped : removed).push(p);
  return { candidates, removed, dropped };
}

async function pathTargets(ctx: IndexContext, existing: Map<string, FileRow>, paths: readonly string[], gitNames: boolean) {
  const realRoot = gitNames ? null : realRootOf(ctx.root);
  const excluded = excludeFilter(ctx.exclude);
  const realDirs = new Map<string, string>();
  const rels = [...new Set(paths.map(p => onDiskCase(ctx.root, realRoot, toRepoRelative(ctx.root, resolve(ctx.root, p)), realDirs)))].filter(
    p => p !== '' && !p.startsWith('../') && !excluded(p),
  );
  const present = rels.filter(p => currentStat(ctx.root, p, realDirs) !== null);
  const removed = rels.filter(p => !present.includes(p) && existing.has(p));
  // 처음 보는 파일만 git 무시 여부를 확인한다. 전체 스캔과 결과가 어긋나지 않게 하기 위해서다.
  const ignored = await gitIgnored(ctx.root, present.filter(p => !existing.has(p)));
  return { candidates: present.filter(p => !ignored.has(p)), removed };
}

/**
 * 받은 경로를 디스크에 적힌 대소문자로 바꾼다. 대소문자를 가리지 않는 파일 시스템(Windows 등)에서 AI가 다른 대소문자로
 * 부른 경로가 같은 파일의 두 번째 행으로 색인되지 않게 한다. 대소문자 말고도 다르면(링크) 받은 그대로 둔다.
 * realRoot는 루트의 실제 경로다. 경로 수백 개를 받을 때(셸 명령 뒤 git이 낸 바뀐 파일) 루트를 파일마다 다시 따라가지 않게 한 번 구해 넘긴다
 */
function onDiskCase(root: string, realRoot: string | null, rel: string, realDirs = new Map<string, string>()): string {
  if (realRoot === null) return rel;
  try {
    // realpathSync.native는 링크를 끝까지 따라가 네트워크 경로를 건드릴 수 있다
    if (realInside(root, rel, realDirs) === null) return rel;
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

function writeFile(db: Db, f: ChangedFile, now: string): void {
  // first_seen은 처음 기록한 값을 유지한다 (새 영역 판정의 근거).
  db.run(
    `INSERT INTO files (path, hash, crlf_hash, lang, size, mtime_ms, first_seen, parse_status, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, crlf_hash = excluded.crlf_hash, lang = excluded.lang, size = excluded.size,
       mtime_ms = excluded.mtime_ms, parse_status = excluded.parse_status, text = excluded.text`,
    f.path, f.hash, f.crlfHash, f.lang, f.size, f.mtimeMs, now, f.parseStatus, f.text ? 1 : 0,
  );
  db.run('DELETE FROM symbols WHERE file = ?', f.path);
  for (const s of f.symbols) {
    db.run(
      `INSERT INTO symbols (file, name, qualified_name, kind, exported, signature, doc, start_line, end_line, hash, crlf_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      f.path, s.name, s.qualifiedName, s.kind, s.exported ? 1 : 0, s.signature, s.doc, s.startLine, s.endLine, s.hash, s.crlfHash,
    );
  }
  db.run('DELETE FROM json_keys WHERE file = ?', f.path);
  for (const k of f.keys ?? []) db.run('INSERT INTO json_keys (file, name, start_line, end_line, hash) VALUES (?, ?, ?, ?, ?)', f.path, k.name, k.startLine, k.endLine, k.hash);
  // 대상 파일(resolved_file)은 담지 않는다: 어느 파일로 풀리는지는 저장소의 파일 목록에 달려, 다른 파일이 생기거나 지워지면 바뀐다.
  // 조회할 때 언어 모듈의 resolve로 푼다 (문자열 처리라 싸다). names에는 옛 판이 담던 대상이 specifier와 다를 때만 그것을 적는다 (ImportRef.older)
  db.run('DELETE FROM imports WHERE from_file = ?', f.path);
  for (const { spec, older } of f.imports) db.run('INSERT INTO imports (from_file, specifier, names) VALUES (?, ?, ?)', f.path, spec, older && JSON.stringify(older));
}

/** 같은 대상을 여러 자리에 적었으면 하나로 모은다. 옛 판이 담던 것은 그 자리들의 것을 합친다 */
function distinctImports(refs: readonly ImportRef[]): ChangedFile['imports'] {
  const by = new Map<string, Set<string>>();
  for (const r of refs) {
    const older = by.get(r.spec) ?? new Set();
    (r.older ?? [r.spec]).forEach(o => older.add(o));
    by.set(r.spec, older);
  }
  return [...by].map(([spec, older]) => ({ spec, older: older.size === 1 && older.has(spec) ? null : [...older] }));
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
