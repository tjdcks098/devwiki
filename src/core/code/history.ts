// 코드 화면의 변경 이력: 이 파일을 바꾼 커밋과 커밋별 바뀐 줄. git에서 볼 때 읽고 저장하지 않는다.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { posix } from 'node:path';
import { DevWikiError } from '../errors.ts';
import type { Db } from '../db/adapter.ts';
import { git, gitAsync, gitAt, lit, revPath } from '../wiki/page.ts';
import { coversPath } from '../link/links.ts';
import { coverScope, ENDED_STATUSES_SQL, type CoverTarget } from '../intent/model.ts';
import { isBinaryContent, readCodeText, realInside } from './source.ts';
import { gitStatus, gitStatusAt, gitStatusAtAsync, isExcluded, type GitStatusEntry } from './files.ts';
import { sha1, toLf, type ExtractedSymbol } from './extract.ts';
import { extractSymbols } from './languages/index.ts';
import { langOf, parseLangOf } from './lang.ts';
import { jsonKeys } from './jsonKeys.ts';
import { withTree, type Parsers } from './parser.ts';

/** 한 번에 보여 줄 커밋 수 */
const HISTORY_LIMIT = 50;
/** 커밋 하나의 diff 한도. 넘으면 자르고 잘렸다고 알린다 */
const PATCH_LIMIT = 300 * 1024;

export interface FileCommit {
  /** null이면 커밋 전 변경 (작업 트리와 HEAD의 차이) */
  hash: string | null;
  author: string | null;
  date: string | null;
  subject: string | null;
  /** 이름이 바뀐 커밋이면 그 커밋 당시 경로 */
  path: string;
}

export interface FileHistory {
  /** git 저장소가 아니거나 git이 없으면 false */
  available: boolean;
  commits: FileCommit[];
  /** HISTORY_LIMIT에서 잘렸는지 */
  more: boolean;
  /** 아직 git이 추적하지 않는 새 파일 */
  untracked: boolean;
}

const known = (db: Db, path: string) => {
  if (!db.get('SELECT 1 AS x FROM files WHERE path = ?', path)) throw new DevWikiError('code.notFound', { path });
};

/**
 * 커밋 안의 옛 경로(at)는 지금 인덱스에 없을 수 있어 known으로 못 거른다. 저장소 기준 상대 경로 꼴만 받는다:
 * NUL(프로세스 인자로 못 넘김), 옵션처럼 보이는 '-' 시작, 절대 경로, '..' 마디는 거절한다.
 */
const repoPath = (path: string): string => {
  if (!path || path.includes('\0') || /^[-/\\:]|^[A-Za-z]:/.test(path) || path.includes('\\') || path.split('/').includes('..') || posix.normalize(path) !== path) throw new DevWikiError('code.notFound', { path });
  return path;
};

/** 그 판에서 이 경로가 파일(blob)인가. 디렉터리 경로로 그 아래 파일들의 diff를 받아 가는 것을 막는다 */
const isBlob = (root: string, rev: string, path: string): boolean => git(root, ['cat-file', '-t', `${rev}:${path}`])?.trim() === 'blob';

/**
 * 이력 화면의 경로. 지운 파일·이름 바꾸기 전 경로처럼 지금 인덱스에 없을 수 있다:
 * 인덱스에 있거나, 저장소 상대 경로 꼴이고 제외 설정(비밀 등)에 걸리지 않아야 한다
 */
const pastPath = (db: Db | null, path: string, exclude: readonly string[]): boolean => {
  if (db?.get('SELECT 1 AS x FROM files WHERE path = ?', path)) return true;
  repoPath(path);
  // 디렉터리처럼 쓰인 경로도 그 아래가 제외면 거절한다
  if (isExcluded(path, exclude) || isExcluded(`${path}/_`, exclude)) throw new DevWikiError('code.notFound', { path });
  return false;
};

export function fileHistory(db: Db, root: string, path: string, exclude: readonly string[] = []): FileHistory {
  const indexed = pastPath(db, path, exclude);
  // 이름이 바뀐 앞쪽 기록도 따라간다. 커밋마다 그때 경로를 함께 받는다
  const log = git(root, ['log', '--follow', '--relative', `-n${HISTORY_LIMIT + 1}`, '--format=%x00%H%x09%an%x09%aI%x09%s', '--name-only', '--', lit(path)]);
  if (log === undefined) return { available: false, commits: [], more: false, untracked: false };
  const commits: FileCommit[] = [];
  for (const chunk of log.split('\0').slice(1)) {
    const [head, ...rest] = chunk.split('\n');
    const [hash, author, date, ...subject] = head!.split('\t');
    if (!hash) continue;
    commits.push({ hash, author: author ?? null, date: date ?? null, subject: subject.join('\t') || null, path: rest.find(l => l.trim())?.trim() ?? path });
  }
  // 인덱스에도 git 기록에도 없는 경로는 없는 파일이다. 디렉터리 경로면 가장 최근 커밋에 그 이름의 파일이 없다
  if (!indexed && commits[0]?.path !== path) throw new DevWikiError('code.notFound', { path });
  const more = commits.length > HISTORY_LIMIT;
  const dirty = gitStatusAt(root, [path])?.entries.find(e => e.path === path);
  const untracked = dirty?.xy === '??';
  const head: FileCommit[] = dirty && !untracked ? [{ hash: null, author: null, date: null, subject: null, path }] : [];
  return { available: true, commits: [...head, ...commits.slice(0, HISTORY_LIMIT)], more, untracked };
}

export interface FilePatch {
  /** 통합 diff 본문 (머리 줄 제외). 새로 만든 파일이면 모두 + 줄이다 */
  patch: string;
  truncated: boolean;
}

/** 커밋 하나(또는 커밋 전 변경)가 이 파일을 어떻게 바꿨나. commit은 이력에서 받은 해시만 받는다 */
export function fileCommitPatch(db: Db, root: string, path: string, commit: string | null, at: string = path, exclude: readonly string[] = []): FilePatch {
  const indexed = pastPath(db, path, exclude);
  const atIndexed = pastPath(db, at, exclude);
  if (commit !== null && !/^[0-9a-f]{7,40}$/.test(commit)) throw new DevWikiError('code.notFound', { path: `${path}@${commit}` });
  let out: string;
  if (commit === null) {
    // 스테이지한 이름 바꿈이면 옛 경로와 함께 넘겨야 파일 전체가 + 줄이 되지 않는다
    const entry = statusList(root)?.find(f => f.path === path);
    if (!indexed && !entry) throw new DevWikiError('code.notFound', { path });
    out = git(root, ['diff', '--no-color', '--no-ext-diff', '-M', 'HEAD', '--', ...(entry?.from ? [lit(entry.from)] : []), lit(path)]) ?? '';
  } else {
    if (!atIndexed && !isBlob(root, commit, at) && !isBlob(root, `${commit}^`, at)) throw new DevWikiError('code.notFound', { path: at });
    out = git(root, ['show', '--no-color', '--no-ext-diff', '--format=', '-M', commit, '--', lit(at)]) ?? '';
  }
  // 커밋 전 새 파일은 git diff에 안 나온다: 추적되지 않는 파일이면 비어 있다
  const body = out.slice(Math.max(0, out.indexOf('\n@@') + 1));
  const patch = out.includes('\n@@') || out.startsWith('@@') ? body : '';
  return patch.length > PATCH_LIMIT ? { patch: patch.slice(0, PATCH_LIMIT), truncated: true } : { patch, truncated: false };
}

/** 커밋 전 변경 검토 화면의 파일 한 줄 */
export interface WorkingFile {
  path: string;
  /** M 고침 · A 새로 추가(스테이지) · D 지움 · R 이름 바꿈 · ? 추적 안 하는 새 파일 */
  status: 'M' | 'A' | 'D' | 'R' | '?';
  /** 이름을 바꿨으면 옛 경로 */
  from: string | null;
  added: number | null;
  removed: number | null;
  /** 인덱스에 있는 파일인지 (코드 탭으로 갈 수 있는지) */
  indexed: boolean;
  /** 지금 작업 트리 내용의 해시 (지운 파일은 null). 화면의 "봤음"이 이 값으로 "본 뒤 바뀜"을 가린다 */
  hash: string | null;
  /** 이 파일에 걸린 문서와 그 연결 상태. symbols는 문서가 콕 집어 건 이 파일의 심볼 (파일·glob으로만 걸렸으면 빈 목록) */
  docs: { id: string; title: string; type: string; state: string; symbols: string[] }[];
}

export interface WorkingChanges {
  available: boolean;
  files: WorkingFile[];
  /** 위키 문서(.devwiki/) 변경 수. 그쪽은 최근 탭의 페이지 변경에서 본다 */
  wikiFiles: number;
}

const WIKI_DIR = '.devwiki/';

type StatusItem = { path: string; status: WorkingFile['status']; from: string | null };

function statusList(root: string): StatusItem[] | undefined {
  return statusItems(gitStatus(root));
}

function statusItems(entries: GitStatusEntry[] | undefined): StatusItem[] | undefined {
  if (entries === undefined) return undefined;
  const list: { path: string; status: WorkingFile['status']; from: string | null }[] = [];
  for (const { xy, path, from } of entries) {
    if (path === null) continue; // 루트 밖 파일
    if (xy === '??') list.push({ path, status: '?', from: null });
    else if (xy.includes('R')) list.push({ path, status: 'R', from });
    // 복사(diff.renames=copies)는 새 파일로 다룬다
    else if (xy.includes('C')) list.push({ path, status: 'A', from: null });
    else if (xy.includes('D')) list.push({ path, status: 'D', from: null });
    else if (xy.includes('A')) list.push({ path, status: 'A', from: null });
    else list.push({ path, status: 'M', from: null });
  }
  return list;
}

/** 이보다 큰 파일(모델 가중치 등)은 내용을 읽지 않고 크기·수정 시각으로 '봤음' 비교용 값을 만든다 */
const HASH_READ_LIMIT = 32 * 1024 * 1024;

function contentHash(root: string, path: string): string | null {
  const real = realInside(root, path);
  if (real === null) return null;
  try {
    const st = statSync(real);
    if (st.size > HASH_READ_LIMIT) return `size:${st.size}:${st.mtimeMs}`;
    const raw = readFileSync(real);
    return sha1(isBinaryContent(raw) ? raw : toLf(raw));
  } catch {
    return null;
  }
}

/** 글자 파일의 줄 수 (끝 줄바꿈 뒤의 빈 조각은 세지 않는다) */
const lineCount = (text: string): number => (text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0));

const STATE_RANK = (state: string): number => (state === 'stale' ? 2 : state === 'broken' ? 1 : 0);

/** 커밋 전 변경: 바뀐 파일, 줄 수, 그 파일에 걸린 문서. 사람이 커밋 전에 AI 작업을 검토하는 입구다 */
export async function workingChanges(db: Db, root: string, exclude: readonly string[] = []): Promise<WorkingChanges> {
  // status와 줄 수(diff --numstat)는 서로 기다릴 필요가 없어 함께 띄운다 (Windows에서 git 하나가 30~40ms)
  const [repo, diff] = await Promise.all([gitStatusAtAsync(root), gitAsync(root, ['diff', '--numstat', '-z', '--relative', 'HEAD'])]);
  const list = statusItems(repo?.entries);
  if (list === undefined) return { available: false, files: [], wikiFiles: 0 };
  const numstat = new Map<string, [number | null, number | null]>();
  const tokens = (diff ?? '').split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(tokens[i]!);
    if (!m) continue;
    // 이름 바꿈은 'n\tm\t' 뒤에 옛 경로·새 경로가 따로 온다 (-z)
    const path = m[3] === '' ? tokens[(i += 2)] : m[3];
    if (path) numstat.set(path, [m[1] === '-' ? null : Number(m[1]), m[2] === '-' ? null : Number(m[2])]);
  }
  const links = db.all<{ doc_id: string; target_kind: CoverTarget['kind']; target: string; state: string; title: string; type: string }>(
    'SELECT l.doc_id, l.target_kind, l.target, l.state, d.title, d.type FROM links l JOIN intent_docs d ON d.id = l.doc_id ORDER BY l.doc_id',
  );
  const indexed = new Set(db.all<{ path: string }>('SELECT path FROM files').map(f => f.path));
  const files: WorkingFile[] = [];
  let wikiFiles = 0;
  for (const f of list) {
    if (f.path.startsWith(WIKI_DIR)) {
      wikiFiles++;
      continue;
    }
    // 제외 설정에 걸린 파일(비밀 등)은 diff를 주지 않으므로 목록에도 넣지 않는다
    if (isExcluded(f.path, exclude)) continue;
    const docs = new Map<string, WorkingFile['docs'][number]>();
    for (const l of links) {
      if (!coversPath(l.target_kind, l.target, f.path)) continue;
      const d = docs.get(l.doc_id) ?? { id: l.doc_id, title: l.title, type: l.type, state: l.state, symbols: [] };
      // 한 문서가 여러 대상으로 걸리면 가장 급한 상태(stale > broken > ok)를 보인다
      if (STATE_RANK(l.state) > STATE_RANK(d.state)) d.state = l.state;
      if (l.target_kind === 'symbol') d.symbols.push(l.target.slice(l.target.indexOf('#') + 1));
      docs.set(l.doc_id, d);
    }
    let [added, removed] = numstat.get(f.path) ?? [null, null];
    if (f.status === '?' && indexed.has(f.path)) {
      const text = readCodeText(root, f.path);
      added = text === null ? null : lineCount(text);
      removed = 0;
    }
    files.push({ ...f, added, removed, indexed: indexed.has(f.path), hash: contentHash(root, f.path), docs: [...docs.values()] });
  }
  files.sort((x, y) => x.path.localeCompare(y.path));
  return { available: true, files, wikiFiles };
}

/** 커밋 전 변경 한 파일의 diff. 지금 바뀐 파일 목록에 있는 경로만 받는다. 추적 안 하는 새 파일은 모두 + 줄로 만든다 */
export function workingPatch(root: string, path: string, exclude: readonly string[] = []): FilePatch {
  const entry = isExcluded(path, exclude) ? undefined : statusList(root)?.find(f => f.path === path);
  if (!entry) throw new DevWikiError('code.notFound', { path });
  let patch: string;
  if (entry.status === '?') {
    const text = readCodeText(root, path);
    const lines = text === null || text === '' ? [] : (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
    patch = lines.length === 0 ? '' : `@@ -0,0 +1,${lines.length} @@\n${lines.map(l => `+${l}`).join('\n')}`;
  } else {
    const out = git(root, ['diff', '--no-color', '--no-ext-diff', '-M', 'HEAD', '--', ...(entry.from ? [lit(entry.from)] : []), lit(path)]) ?? '';
    patch = out.includes('@@') ? out.slice(out.indexOf('@@')) : '';
  }
  return patch.length > PATCH_LIMIT ? { patch: patch.slice(0, PATCH_LIMIT), truncated: true } : { patch, truncated: false };
}

/** 줄별 마지막 커밋에서 이어진 줄 묶음. hash가 null이면 아직 커밋하지 않은 줄 */
export interface BlameRun {
  start: number;
  end: number;
  hash: string | null;
}

export interface FileBlame {
  available: boolean;
  untracked: boolean;
  runs: BlameRun[];
  commits: Record<string, { author: string; date: string; subject: string }>;
}

const ZERO_HASH = /^0{40}$/;

/**
 * 작업 트리 파일의 줄마다 마지막으로 바꾼 커밋 (git blame). 같은 커밋이 이어진 줄은 한 묶음으로 보낸다.
 * 공백만 바뀐 커밋은 건너뛴다(-w). 모르는 언어의 코드도 "이 줄이 언제 왜 바뀌었나"를 볼 수 있게 한다.
 */
export function fileBlame(db: Db, root: string, path: string): FileBlame {
  known(db, path);
  if (git(root, ['rev-parse', '--is-inside-work-tree']) === undefined) return { available: false, untracked: false, runs: [], commits: {} };
  if (git(root, ['ls-files', '--error-unmatch', '--', lit(path)]) === undefined) return { available: true, untracked: true, runs: [], commits: {} };
  const out = git(root, ['blame', '--porcelain', '-w', '--', path]);
  if (out === undefined) return { available: false, untracked: false, runs: [], commits: {} };
  const runs: BlameRun[] = [];
  const commits: FileBlame['commits'] = {};
  let current: string | null = null;
  let info: { author: string; date: string; subject: string } | undefined;
  for (const line of out.split('\n')) {
    const head = /^([0-9a-f]{40}) \d+ (\d+)/.exec(line);
    if (head) {
      const hash = ZERO_HASH.test(head[1]!) ? null : head[1]!;
      const n = Number(head[2]);
      current = hash;
      info = hash && !commits[hash] ? (commits[hash] = { author: '', date: '', subject: '' }) : undefined;
      const last = runs.at(-1);
      if (last && last.hash === hash && last.end === n - 1) last.end = n;
      else runs.push({ start: n, end: n, hash });
      continue;
    }
    if (!info || current === null) continue;
    if (line.startsWith('author ')) info.author = line.slice(7);
    else if (line.startsWith('author-time ')) info.date = new Date(Number(line.slice(12)) * 1000).toISOString();
    else if (line.startsWith('summary ')) info.subject = line.slice(8);
  }
  return { available: true, untracked: false, runs, commits };
}

/** 코드 활동에 보일 커밋 수 */
const ACTIVITY_LIMIT = 30;

export interface ActivityCommit {
  hash: string;
  author: string;
  date: string;
  subject: string;
  /** 이 커밋이 바꾼 파일 중 문서들이 다루는 것과, 그 파일을 다루는 문서 ID */
  files: { path: string; docs: string[] }[];
}

export interface CodeActivity {
  available: boolean;
  /** 활동을 모은 문서: 그 문서와, 주제면 본문에서 끌어온 결정들 */
  docs: string[];
  commits: ActivityCommit[];
  more: boolean;
}

/**
 * 문서(주제면 정한 결정까지)가 다루는 코드를 최근에 바꾼 커밋. 이 영역에서 최근 무엇이 바뀌었나를 한눈에 본다.
 * 연결 대상을 git pathspec으로 바꿔 git log 한 번으로 모은다(glob은 :(glob), 심볼은 그 파일).
 */
export function codeActivity(db: Db, root: string, docId: string): CodeActivity {
  const self = db.get<{ type: string }>('SELECT type FROM intent_docs WHERE id = ?', docId);
  if (!self) throw new DevWikiError('intent.notFound', { id: docId });
  const decided = self.type === 'topic'
    ? db.all<{ id: string }>(
        `SELECT DISTINCT d.id FROM doc_refs r JOIN intent_docs d ON d.id = r.resolved_id
         WHERE r.from_id = ? AND d.type = 'decision' AND d.status NOT IN (${ENDED_STATUSES_SQL}) ORDER BY d.id`,
        docId,
      ).map(r => r.id)
    : [];
  const docs = [docId, ...decided];
  const links = db.all<{ doc_id: string; target_kind: CoverTarget['kind']; target: string }>(
    `SELECT DISTINCT doc_id, target_kind, target FROM links WHERE doc_id IN (${docs.map(() => '?').join(', ')})`,
    ...docs,
  );
  if (links.length === 0) return { available: true, docs, commits: [], more: false };
  const specs = [...new Set(links.map(l => {
    const scope = coverScope(l.target_kind, l.target);
    return scope.isGlob ? `:(glob)${scope.path}` : scope.path;
  }))];
  const out = git(root, ['log', '--no-merges', '--relative', `-n${ACTIVITY_LIMIT + 1}`, '--format=%x1e%H%x1f%an%x1f%aI%x1f%s', '--name-only', '--', ...specs]);
  if (out === undefined) return { available: false, docs, commits: [], more: false };
  const commits: ActivityCommit[] = [];
  for (const record of out.split('\x1e').slice(1)) {
    const [head, ...rest] = record.split('\n');
    const [hash, author, date, subject] = head!.split('\x1f');
    const files = rest
      .map(p => p.trim())
      .filter(Boolean)
      .map(path => ({ path, docs: [...new Set(links.filter(l => coversPath(l.target_kind, l.target, path)).map(l => l.doc_id))] }));
    commits.push({ hash: hash!, author: author!, date: date!, subject: subject!, files });
  }
  return { available: true, docs, commits: commits.slice(0, ACTIVITY_LIMIT), more: commits.length > ACTIVITY_LIMIT };
}

/** 최근 코드 변경을 셀 때 거슬러 올라갈 커밋 수 */
const LAST_CHANGE_COMMITS = 2000;

export interface LastCodeChange {
  /** 다루는 코드가 마지막으로 바뀐 커밋 시각 (ISO). 커밋 전 변경만 있으면 null */
  at: string | null;
  /** 다루는 코드에 커밋 전 변경이 있는지 */
  uncommitted: boolean;
}

/**
 * 문서마다 다루는 코드가 마지막으로 바뀐 때. 결정 표에서 오래 안 건드린 결정과 자주 바뀌는 결정을 가린다.
 * 문서마다 git을 부르지 않고, log 한 번으로 파일별 마지막 커밋 시각을 모은 뒤 연결 대상과 맞춘다.
 */
/** 파일별 마지막 커밋 시각과 커밋 전 변경이 있는 파일. log 한 번과 status 한 번으로 모은다 */
function latestChanges(root: string): { latest: Map<string, string>; dirty: Set<string> } | undefined {
  const out = git(root, ['log', '--no-merges', '--relative', `-n${LAST_CHANGE_COMMITS}`, '--format=%x1e%aI', '--name-only', '--', '.']);
  if (out === undefined) return undefined;
  const latest = new Map<string, string>();
  for (const record of out.split('\x1e').slice(1)) {
    const [at, ...paths] = record.split('\n');
    for (const p of paths) {
      const path = p.trim();
      // 커밋마다 시간대가 달라도 문자열로 비교할 수 있게 UTC로 맞춘다
      if (path && !latest.has(path)) latest.set(path, new Date(at!.trim()).toISOString());
    }
  }
  return { latest, dirty: new Set((statusList(root) ?? []).map(f => f.path)) };
}

/** 코드 탭 디렉터리의 바로 아래 항목(파일·디렉터리)마다 그 아래에서 마지막으로 바뀐 때 */
export function recentInDir(root: string, dir: string): { available: boolean; entries: Record<string, LastCodeChange> } {
  const found = latestChanges(root);
  if (!found) return { available: false, entries: {} };
  const prefix = dir.replace(/^\/+|\/+$/g, '');
  const entries: Record<string, LastCodeChange> = {};
  const childOf = (path: string) => {
    if (prefix && !path.startsWith(`${prefix}/`)) return undefined;
    const rest = prefix ? path.slice(prefix.length + 1) : path;
    const slash = rest.indexOf('/');
    return prefix ? `${prefix}/${slash < 0 ? rest : rest.slice(0, slash)}` : slash < 0 ? rest : rest.slice(0, slash);
  };
  for (const [path, at] of found.latest) {
    const child = childOf(path);
    if (!child) continue;
    const e = (entries[child] ??= { at: null, uncommitted: false });
    if (!e.at || at > e.at) e.at = at;
  }
  for (const path of found.dirty) {
    const child = childOf(path);
    if (child) (entries[child] ??= { at: null, uncommitted: false }).uncommitted = true;
  }
  return { available: true, entries };
}

export function lastCodeChanges(db: Db, root: string): { available: boolean; docs: Record<string, LastCodeChange> } {
  const found = latestChanges(root);
  if (!found) return { available: false, docs: {} };
  const { latest, dirty } = found;
  const docs: Record<string, LastCodeChange> = {};
  // 같은 glob을 여러 문서가 쓰므로 glob마다 한 번만 대조한다
  const known = [...new Set([...latest.keys(), ...dirty])];
  const globHits = new Map<string, string[]>();
  const hitsOf = (glob: string) => {
    let hits = globHits.get(glob);
    if (!hits) globHits.set(glob, (hits = known.filter(p => coversPath('glob', glob, p))));
    return hits;
  };
  for (const l of db.all<{ doc_id: string; target_kind: CoverTarget['kind']; target: string }>('SELECT doc_id, target_kind, target FROM links')) {
    const entry = (docs[l.doc_id] ??= { at: null, uncommitted: false });
    const scope = coverScope(l.target_kind, l.target);
    const paths = scope.isGlob ? hitsOf(scope.path) : [scope.path];
    for (const path of paths) {
      const at = latest.get(path);
      if (at && (!entry.at || at > entry.at)) entry.at = at;
      if (dirty.has(path)) entry.uncommitted = true;
    }
  }
  return { available: true, docs };
}

/** 바뀐 심볼 요약에서 읽을 파일 크기 한도 (소스 보기와 같다) */
const SYMBOL_TEXT_LIMIT = 2 * 1024 * 1024;

export interface ChangedSymbol {
  name: string;
  kind: string;
  /** 바뀐 뒤 파일의 시작 줄 (지운 심볼은 바뀌기 전 줄) */
  line: number;
}

export interface SymbolChanges {
  /** 심볼을 뽑는 언어가 아니면 false */
  supported: boolean;
  added: ChangedSymbol[];
  modified: ChangedSymbol[];
  removed: ChangedSymbol[];
}

const NO_SYMBOL_CHANGES: SymbolChanges = { supported: false, added: [], modified: [], removed: [] };

/** HEAD에 있는 파일들의 blob id. 경로는 루트 기준이다 (ls-tree는 -C 폴더 기준으로 낸다) */
function headBlobIds(root: string, paths: readonly string[]): Map<string, string> {
  const ids = new Map<string, string>();
  if (paths.length === 0) return ids;
  const want = new Set(paths);
  for (const entry of (git(root, ['ls-tree', '-r', '-z', 'HEAD', '--', '.']) ?? '').split('\0')) {
    const tab = entry.indexOf('\t');
    const path = entry.slice(tab + 1);
    if (tab > 0 && want.has(path)) ids.set(path, entry.slice(0, tab).split(' ')[2]!);
  }
  return ids;
}

function gitText(root: string, rev: string, path: string): string {
  const out = git(root, ['show', revPath(rev, path)]);
  return out === undefined || out.length > SYMBOL_TEXT_LIMIT || out.includes('\0') ? '' : out;
}

/** 내용(blob) 여럿을 git 한 번으로 받는다. 너무 크거나 글자 파일이 아니면 빈 내용이다 */
function gitBlobs(root: string, ids: readonly string[]): Map<string, string> {
  const texts = new Map<string, string>();
  if (ids.length === 0) return texts;
  const out = spawnSync('git', [...gitAt(root), 'cat-file', '--batch'], { input: ids.join('\n') + '\n', maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  if (out.status !== 0) return texts;
  const buf = out.stdout as Buffer;
  let at = 0;
  while (at < buf.length) {
    const nl = buf.indexOf(10, at);
    if (nl < 0) break;
    const [id, type, size] = buf.subarray(at, nl).toString('utf8').split(' ');
    if (type === undefined || size === undefined) {
      at = nl + 1; // 없는 id는 "<id> missing" 한 줄뿐이다
      continue;
    }
    const body = buf.subarray(nl + 1, nl + 1 + Number(size));
    texts.set(id!, type !== 'blob' || body.length > SYMBOL_TEXT_LIMIT || body.includes(0) ? '' : body.toString('utf8'));
    at = nl + 1 + Number(size) + 1;
  }
  return texts;
}

/** 오버로드처럼 이름이 겹치는 심볼은 나온 순서로 구분한다 */
function keyed(symbols: readonly ExtractedSymbol[]): Map<string, ExtractedSymbol> {
  const seen = new Map<string, number>();
  const out = new Map<string, ExtractedSymbol>();
  for (const s of symbols) {
    const n = seen.get(s.qualifiedName) ?? 0;
    seen.set(s.qualifiedName, n + 1);
    out.set(`${s.qualifiedName}\0${n}`, s);
  }
  return out;
}

/**
 * 한 파일의 바뀌기 전과 뒤의 내용. commit이 null이면 커밋 전 변경(HEAD → 작업 트리, 지금 바뀐 파일 목록에 있는 경로만),
 * 아니면 그 커밋(부모 → 커밋)이다. file은 뒤쪽 내용의 경로
 */
function versionsOf(root: string, path: string, commit: string | null, at: string, exclude: readonly string[]): { before: string; after: string; file: string } {
  pastPath(null, path, exclude);
  pastPath(null, at, exclude);
  if (commit !== null && !/^[0-9a-f]{7,40}$/.test(commit)) throw new DevWikiError('code.notFound', { path: `${path}@${commit}` });
  let before: string;
  let after: string;
  let file = path;
  if (commit === null) {
    const entry = statusList(root)?.find(f => f.path === path);
    if (!entry) throw new DevWikiError('code.notFound', { path });
    before = entry.status === '?' || entry.status === 'A' ? '' : gitText(root, 'HEAD', entry.from ?? path);
    after = entry.status === 'D' ? '' : (readCodeText(root, path) ?? '');
  } else {
    file = at;
    // 이 커밋에서 이름을 바꿨으면 부모 쪽은 옛 경로에서 읽는다
    const renamed = (git(root, ['show', '--format=', '--name-status', '--relative', '-M', commit]) ?? '')
      .split('\n')
      .map(l => l.split('\t'))
      .find(cols => cols[0]?.startsWith('R') && cols[2] === at);
    before = gitText(root, `${commit}^`, renamed?.[1] ?? at);
    after = gitText(root, commit, at);
  }
  return { before, after, file };
}

/** 심볼 하나가 그 커밋(또는 커밋 전 변경)에서 바뀌기 전과 뒤의 코드. 그쪽에 심볼이 없으면 null */
export function symbolPatch(parsers: Parsers, root: string, path: string, symbol: string, commit: string | null, at: string = path, exclude: readonly string[] = []): { before: string | null; after: string | null } {
  const { before, after, file } = versionsOf(root, path, commit, at, exclude);
  const cut = (text: string) => {
    const ranges = symbolRangesOfText(parsers, file, text, symbol);
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    return ranges.length ? ranges.flatMap(([from, to]) => lines.slice(from - 1, to)).join('\n') : null;
  };
  return { before: cut(before), after: cut(after) };
}

/** 한 파일의 바뀐 심볼: 바뀌기 전과 뒤의 내용을 각각 파싱해 이름과 선언 해시로 맞춘다. 위치만 옮긴 심볼은 바뀐 것으로 치지 않는다 */
export function symbolChanges(parsers: Parsers, root: string, path: string, commit: string | null, at: string = path, exclude: readonly string[] = []): SymbolChanges {
  const { before, after, file } = versionsOf(root, path, commit, at, exclude);
  const lang = parseLangOf(file);
  if (!lang) return NO_SYMBOL_CHANGES;
  return compareSymbols(keyed(symbolsIn(parsers, lang, before)), keyed(symbolsIn(parsers, lang, after)));
}

/**
 * 비교용 심볼. CRLF를 LF로 맞춘 뒤 뽑는다: core.autocrlf면 git 판은 LF, 작업 트리는 CRLF라
 * 그대로 두면 선언 해시가 모두 달라 고치지 않은 심볼까지 '수정'이 된다. 줄 번호는 그대로다.
 */
function symbolsIn(parsers: Parsers, lang: string, text: string): ExtractedSymbol[] {
  return text ? withTree(parsers, lang, text.replace(/\r\n/g, '\n'), node => extractSymbols(node, lang)) : [];
}

function compareSymbols(old: Map<string, ExtractedSymbol>, now: Map<string, ExtractedSymbol>): SymbolChanges {
  const brief = (s: ExtractedSymbol): ChangedSymbol => ({ name: s.qualifiedName, kind: s.kind, line: s.startLine });
  const result: SymbolChanges = { supported: true, added: [], modified: [], removed: [] };
  for (const [key, s] of now) {
    const prev = old.get(key);
    if (!prev) result.added.push(brief(s));
    else if (prev.hash !== s.hash) result.modified.push(brief(s));
  }
  for (const [key, s] of old) if (!now.has(key)) result.removed.push(brief(s));
  return result;
}

export interface SymbolCommit extends FileCommit {
  change: 'added' | 'modified' | 'removed';
}

/**
 * 한 심볼을 추가·수정·삭제한 커밋 (커밋 전 변경 포함). 파일 이력의 커밋마다 바뀐 심볼을 비교해 거른다.
 * 최근 것부터 보고, 그 심볼이 처음 생긴 커밋을 만나면 멈춘다. 이름이 바뀐 심볼은 따라가지 않는다.
 */
export function symbolHistory(db: Db, parsers: Parsers, root: string, path: string, symbol: string): { available: boolean; commits: SymbolCommit[]; more: boolean } {
  known(db, path);
  const history = fileHistory(db, root, path);
  if (!history.available) return { available: false, commits: [], more: false };
  const list = history.commits;
  // 커밋마다 제 부모 판과 비교한다(이력 순서의 다음 커밋은 갈라진 이력에서 부모가 아니다).
  // git log --raw가 커밋마다 부모 쪽·이 커밋 쪽 내용(blob) id를 주므로, 내용은 cat-file 한 번으로 모두 받는다
  const sides = new Map<string, [before: string, after: string]>();
  const raw = git(root, ['log', '--follow', `-n${HISTORY_LIMIT + 1}`, '--format=%x00%H', '--raw', '--no-abbrev', '--', lit(path)]) ?? '';
  for (const chunk of raw.split('\0').slice(1)) {
    const [hash, ...lines] = chunk.split('\n');
    const f = lines.find(l => l.startsWith(':'))?.split(/\s+/);
    if (hash && f?.[2] && f[3]) sides.set(hash, [f[2], f[3]]);
  }
  const EMPTY = /^0+$/;
  const blobs = gitBlobs(root, [...new Set([...sides.values()].flat())].filter(b => !EMPTY.test(b)));
  // 같은 내용은 한 번만 파싱한다: 부모 쪽 내용은 대개 이력의 다음 커밋 내용과 같다
  const parsed = new Map<string, Map<string, ExtractedSymbol>>();
  const symbolsOf = (file: string, text: string): Map<string, ExtractedSymbol> => {
    const lang = parseLangOf(file);
    if (!lang || !text) return new Map();
    const key = createHash('sha1').update(text).digest('hex');
    let v = parsed.get(key);
    if (!v) {
      v = keyed(symbolsIn(parsers, lang, text));
      parsed.set(key, v);
    }
    return v;
  };
  const blobText = (id: string | undefined, fallback: () => string): string => (id === undefined ? fallback() : EMPTY.test(id) ? '' : (blobs.get(id) ?? fallback()));
  const versionAt = (i: number): Map<string, ExtractedSymbol> => {
    const c = list[i]!;
    if (c.hash === null) return symbolsOf(c.path, readCodeText(root, path) ?? '');
    return symbolsOf(c.path, blobText(sides.get(c.hash)?.[1], () => gitText(root, c.hash!, c.path)));
  };
  const before = (i: number): Map<string, ExtractedSymbol> => {
    const c = list[i]!;
    // 이 커밋에서 이름을 바꿨으면 부모 쪽 경로는 이력의 다음 항목 경로다
    const parentPath = list[i + 1]?.path ?? c.path;
    if (c.hash === null) {
      // 커밋 전 변경의 부모는 HEAD다. 스테이지한 이름 바꿈이면 HEAD 쪽은 옛 경로다
      const entry = statusList(root)?.find(f => f.path === path);
      if (entry?.status === 'A' || entry?.status === '?') return new Map();
      return symbolsOf(parentPath, gitText(root, 'HEAD', entry?.from ?? parentPath));
    }
    // --raw가 없는 커밋(머지 등)은 첫 부모 판을 읽는다
    return symbolsOf(parentPath, blobText(sides.get(c.hash)?.[0], () => gitText(root, `${c.hash}^`, parentPath)));
  };
  const commits: SymbolCommit[] = [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i]!;
    const changes = compareSymbols(before(i), versionAt(i));
    const change = (['added', 'modified', 'removed'] as const).find(k => changes[k].some(s => s.name === symbol));
    if (!change) continue;
    commits.push({ ...c, change });
    if (change === 'added') return { available: true, commits, more: false };
  }
  return { available: true, commits, more: history.more };
}

/** 내용 안에서 이 이름의 심볼이 차지하는 줄 범위들(1부터, 양 끝 포함, 앞에 붙은 속성·데코레이터 포함). 오버로드처럼 정의가 여럿이면 하나씩이라 사이에 낀 다른 함수는 들지 않는다. 없으면 빈 목록 */
export function symbolRangesOfText(parsers: Parsers, path: string, text: string, name: string): [number, number][] {
  const lang = parseLangOf(path);
  const found: { startLine: number; endLine: number; decoratedLine?: number }[] = lang ? symbolsIn(parsers, lang, text).filter(s => s.qualifiedName === name) : langOf(path) === 'json' ? jsonKeys(text).filter(k => k.name === name) : [];
  return found.map((s): [number, number] => [s.decoratedLine ?? s.startLine, s.endLine]).sort((a, b) => a[0] - b[0]);
}

/** 이미 가진 두 판의 내용으로 바뀐 심볼을 비교한다 (검토 뒤 바뀐 내용·해소 근거) */
export function symbolChangesOfTexts(parsers: Parsers, path: string, before: string, after: string): SymbolChanges {
  const lang = parseLangOf(path);
  if (!lang) return NO_SYMBOL_CHANGES;
  return compareSymbols(keyed(symbolsIn(parsers, lang, before)), keyed(symbolsIn(parsers, lang, after)));
}

/** 작업 트리 파일에서 커밋 전에 바뀐 줄 (지금 파일의 줄 번호). deletedAfter의 0은 첫 줄 앞에서 지운 것 */
export interface LineChanges {
  available: boolean;
  added: [number, number][];
  modified: [number, number][];
  deletedAfter: number[];
  /** 수정·지운 묶음의 바뀌기 전 줄. line은 표시할 지금 줄(수정은 첫 줄, 지움은 그 앞 줄, 첫 줄 앞이면 1) */
  before: { line: number; text: string }[];
}

/** 이전 내용은 마우스를 올릴 때 보는 것이라 묶음마다 앞 몇 줄만 보낸다 */
const BEFORE_LINES = 30;

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** 소스 보기의 바뀐 줄 표시. 바뀐 파일 목록에 없으면 빈 결과다 */
export function workingLineChanges(db: Db, root: string, path: string): LineChanges {
  known(db, path);
  const none = { added: [], modified: [], deletedAfter: [], before: [] };
  const list = statusList(root);
  if (!list) return { available: false, ...none };
  const entry = list.find(f => f.path === path);
  if (!entry) return { available: true, ...none };
  if (entry.status === '?') {
    const text = readCodeText(root, path);
    const count = text === null ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
    return { available: true, ...none, added: count ? [[1, count]] : [] };
  }
  const out = git(root, ['diff', '--no-color', '--no-ext-diff', '-M', '-U0', 'HEAD', '--', ...(entry.from ? [lit(entry.from)] : []), lit(path)]) ?? '';
  const result: LineChanges = { available: true, added: [], modified: [], deletedAfter: [], before: [] };
  let old: string[] | null = null;
  let anchor = 0;
  const flush = () => {
    if (old?.length) result.before.push({ line: anchor, text: old.length > BEFORE_LINES ? [...old.slice(0, BEFORE_LINES), '…'].join('\n') : old.join('\n') });
    old = null;
  };
  for (const line of out.split('\n')) {
    const m = HUNK.exec(line);
    if (!m) {
      // 묶음 안의 지운 줄 ('---' 머리는 첫 묶음 앞에만 있다)
      if (old && line.startsWith('-')) old.push(line.slice(1));
      continue;
    }
    flush();
    const removed = m[2] === undefined ? 1 : Number(m[2]);
    const start = Number(m[3]);
    const count = m[4] === undefined ? 1 : Number(m[4]);
    if (count === 0) result.deletedAfter.push(start);
    else (removed === 0 ? result.added : result.modified).push([start, start + count - 1]);
    old = removed > 0 ? [] : null;
    anchor = Math.max(1, start);
  }
  flush();
  return result;
}

export interface WorkingSymbolCounts {
  added: number;
  modified: number;
  removed: number;
  /** 바뀐 심볼의 이름들. 걸린 문서 가운데 바뀐 곳에 직접 걸린 것을 가리는 데 쓴다 */
  names: string[];
}

/** 커밋 전 변경 목록의 파일별 바뀐 심볼 수. 심볼을 뽑는 언어의 파일만 담는다 (지운 파일 제외) */
export function workingSymbolCounts(parsers: Parsers, root: string, exclude: readonly string[] = []): Record<string, WorkingSymbolCounts> {
  const counts: Record<string, WorkingSymbolCounts> = {};
  const files = (statusList(root) ?? []).filter(f => f.status !== 'D' && parseLangOf(f.path) && !isExcluded(f.path, exclude));
  const isNew = (f: { status: WorkingFile['status'] }) => f.status === '?' || f.status === 'A';
  // 파일마다 git show를 띄우지 않고 HEAD 내용을 한 번에 받는다
  const ids = headBlobIds(root, files.filter(f => !isNew(f)).map(f => f.from ?? f.path));
  const blobs = gitBlobs(root, [...new Set(ids.values())]);
  for (const f of files) {
    const before = isNew(f) ? '' : (blobs.get(ids.get(f.from ?? f.path) ?? '') ?? '');
    const c = symbolChangesOfTexts(parsers, f.path, before, readCodeText(root, f.path) ?? '');
    if (c.supported) counts[f.path] = { added: c.added.length, modified: c.modified.length, removed: c.removed.length, names: [...c.added, ...c.modified, ...c.removed].map(s => s.name) };
  }
  return counts;
}
