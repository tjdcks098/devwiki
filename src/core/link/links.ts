import { sha1 } from '../code/extract.ts';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isExcluded, literalPrefix, matchesPattern, untrackedFolderOf } from '../code/files.ts';
import type { Db } from '../db/adapter.ts';
import type { Translate } from '../i18n/index.ts';
import { similarTargets } from '../search.ts';
import { indexRoot, indexUntrackedFolders, isIndexExcluded } from '../code/indexer.ts';
import { isNonCodeFile } from '../code/languages/index.ts';
import { ACTIVE_STATUSES, coverScope, STRUCTURE_PREFIX, type CoverTarget, type IntentDoc } from '../intent/model.ts';
import { bodyConstRefs, bodyCovers } from '../wiki/refs.ts';
import type { Reviewer, Reviews } from './reviews.ts';

/** drift: 값 인용 연결의 상수가 바뀜. stale과 달리 규칙 확인이 아니라 본문 숫자 확인이라 따로 센다 */
export type LinkState = 'ok' | 'stale' | 'broken' | 'drift';
/** covers: frontmatter에 적은 연결, body: 주제 페이지 본문의 코드 링크 (DEC-033), value: 본문이 값을 인용한 상수 이름 */
export type LinkSource = 'covers' | 'body' | 'value';

/**
 * 연결 대상이 이 파일에 해당하는지. 심볼 연결은 그 심볼이 있는 파일에 해당한다.
 * 파일 컨텍스트와 push 판단이 같은 규칙을 쓰도록 여기 한 곳에 둔다.
 */
export function coversPath(kind: CoverTarget['kind'], target: string, path: string): boolean {
  switch (kind) {
    case 'file':
      return target === path;
    case 'glob':
      return matchesPattern(path, target);
    case 'symbol':
      return target.split('#')[0] === path;
    case 'structure': {
      const scope = coverScope(kind, target);
      return scope.isGlob ? matchesPattern(path, scope.path) : scope.path === path;
    }
  }
}

/**
 * 연결 대상(파일, glob, '파일#심볼')이 주요 코드(review.watch glob들)와 겹치는지 (DEC-091).
 * 심볼은 그 파일로 본다. glob 대상은 어느 파일이 바뀌었는지 모르므로, 고정 앞부분 디렉터리가 주요 코드와 위아래로 겹치면 겹친다고 본다
 */
export function inWatch(target: string, watch: readonly string[]): boolean {
  const path = (target.startsWith(STRUCTURE_PREFIX) ? target.slice(STRUCTURE_PREFIX.length) : target).split('#')[0]!;
  if (literalPrefix(path) === path) return isExcluded(path, watch);
  const base = staticDir(path);
  return watch.some(p => {
    const w = literalPrefix(p) === p ? p : staticDir(p);
    return isUnder(w, base) || isUnder(base, w);
  });
}

/** glob의 첫 특수 문자 앞에서 마지막 '/'까지 ('src/a/**' → 'src/a', '**' → '') */
function staticDir(glob: string): string {
  const prefix = literalPrefix(glob);
  return prefix.slice(0, Math.max(0, prefix.lastIndexOf('/')));
}

const isUnder = (path: string, dir: string) => !dir || path === dir || path.startsWith(`${dir}/`);

type FileRow = { path: string; hash: string };

/**
 * 구조 연결이 보는 구조: 맞는 파일 경로와 파일마다 import 대상(해석한 파일, 못 하면 적힌 그대로)을 줄로 쓴 글.
 * import한 이름은 넣지 않는다. 같은 파일에서 함수 하나를 더 가져오는 것은 구조가 바뀐 것이 아니기 때문이다.
 * import를 뽑지 않는 언어의 파일은 경로 줄만 있다. 맞는 파일이 없으면 null
 */
export function structureText(db: Db, key: string, files?: readonly FileRow[]): string | null {
  const scope = coverScope('structure', key);
  const matched = scope.isGlob
    ? (files ?? db.all<FileRow>('SELECT path, hash FROM files ORDER BY path')).filter(f => matchesPattern(f.path, scope.path)).map(f => f.path)
    : db.all<{ path: string }>('SELECT path FROM files WHERE path = ?', scope.path).map(f => f.path);
  if (matched.length === 0) return null;
  const lines: string[] = [];
  for (const path of matched) {
    lines.push(path);
    const deps = db.all<{ resolved_file: string | null; specifier: string }>('SELECT resolved_file, specifier FROM imports WHERE from_file = ?', path);
    for (const dep of [...new Set(deps.map(d => d.resolved_file ?? d.specifier))].sort()) lines.push(`  → ${dep}`);
  }
  return lines.join('\n') + '\n';
}

/**
 * covers 대상의 현재 해시. 대상이 없으면(파일 삭제, glob 결과 0개, 심볼 없음) null이다.
 * glob은 맞는 파일들의 (경로, 해시)를 합쳐 해시한다. 파일이 추가·삭제돼도 바뀌게 하기 위해서다.
 */
export function targetHash(db: Db, cover: CoverTarget, files?: readonly FileRow[]): string | null {
  const hash = indexedHash(db, cover, files);
  if (hash !== null) return hash;
  // 추적 해제한 폴더를 통째로 가리키는 연결은 안을 보지 않으므로 늘 같은 해시다: 정상이고 stale이 되지 않는다 (REQ-112)
  const folders = indexUntrackedFolders(db);
  if (coversUntrackedFolder(cover, folders)) return sha1(`untracked:${cover.key}`);
  // 폴더 안쪽(파일·하위 폴더·glob)을 가리키는 연결은 색인이 없어 디스크에 있는지만 본다: 있으면 정상, 없으면 끊김 (REQ-119)
  const inside = untrackedPathOf(cover, folders);
  if (inside === undefined) return null;
  const root = indexRoot(db);
  const found = inside.glob === undefined ? existsSync(join(root, inside.path)) : diskGlobHit(root, inside.path, inside.glob);
  return found ? sha1(`untracked:${cover.key}`) : null;
}

/** 판정 방식이 내용이 아닌 고정 해시: 있고 없음(present:)·추적 해제(untracked:) */
function isFixedHash(key: string, hash: string): boolean {
  return hash === sha1(`present:${key}`) || hash === sha1(`untracked:${key}`);
}

/**
 * 연결이 가리키는 추적 해제 폴더 안쪽 경로. glob이면 path는 와일드카드 앞의 디렉터리이고 glob을 함께 준다.
 * 심볼이거나 폴더 밖이면 undefined
 */
function untrackedPathOf(cover: CoverTarget, folders: readonly string[]): { path: string; glob?: string } | undefined {
  if (cover.kind === 'symbol' || !folders.length) return undefined;
  const scope = coverScope(cover.kind, cover.key);
  if (!scope.isGlob) {
    const path = scope.path.replace(/\/+$/, '');
    return path && untrackedFolderOf(folders, path) ? { path } : undefined;
  }
  const prefix = literalPrefix(scope.path);
  const dir = prefix.slice(0, prefix.lastIndexOf('/') + 1).replace(/\/+$/, '');
  return dir && untrackedFolderOf(folders, dir) ? { path: dir, glob: scope.path } : undefined;
}

/** 디스크에서 glob에 맞는 파일을 찾을 때 훑는 항목 수 상한. 넘으면 찾지 못했어도 있다고 본다(큰 폴더를 끊김으로 잘못 보지 않게) */
const DISK_GLOB_LIMIT = 20_000;

/** dir 아래 디스크 파일 중 glob에 맞는 것이 하나라도 있는가. 링크는 따라가지 않는다 */
function diskGlobHit(root: string, dir: string, glob: string): boolean {
  let seen = 0;
  const visit = (rel: string): boolean => {
    let entries;
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      if (++seen > DISK_GLOB_LIMIT) return true;
      const child = `${rel}/${e.name}`;
      if (e.isFile() && matchesPattern(child, glob)) return true;
      if (e.isDirectory() && e.name !== '.git' && visit(child)) return true;
    }
    return false;
  };
  return visit(dir);
}

/**
 * 연결이 추적 해제 폴더 하나를 통째로 가리키는가: 폴더 경로 그대로(파일·구조 연결)이거나 그 폴더 전체에 맞는 glob.
 * 폴더 안의 파일·심볼이나 하위 폴더만 가리키면 아니다 (그런 연결은 '색인에서 제외된 경로'로 알린다)
 */
export function coversUntrackedFolder(cover: CoverTarget, folders: readonly string[]): boolean {
  if (cover.kind === 'symbol' || !folders.length) return false;
  const scope = coverScope(cover.kind, cover.key);
  return folders.some(f => (scope.isGlob ? matchesPattern(`${f}/_`, scope.path) : scope.path === f));
}

function indexedHash(db: Db, cover: CoverTarget, files?: readonly FileRow[]): string | null {
  switch (cover.kind) {
    case 'file':
      return db.get<{ hash: string }>('SELECT hash FROM files WHERE path = ?', cover.key)?.hash ?? null;
    case 'glob': {
      const all = files ?? db.all<{ path: string; hash: string }>('SELECT path, hash FROM files ORDER BY path');
      const matched = all.filter(f => matchesPattern(f.path, cover.key));
      return matched.length ? sha1(matched.map(f => `${f.path}:${f.hash}`).join('\n')) : null;
    }
    case 'symbol': {
      const [file, name] = cover.key.split('#') as [string, string];
      // 오버로드는 같은 이름으로 여러 개다. 모두 합쳐 해시한다.
      const hashes = db.all<{ hash: string }>('SELECT hash FROM symbols WHERE file = ? AND qualified_name = ? ORDER BY start_line', file, name);
      return hashes.length ? sha1(hashes.map(h => h.hash).join('\n')) : null;
    }
    case 'structure': {
      const text = structureText(db, cover.key, files);
      return text === null ? null : sha1(text);
    }
  }
}

/**
 * 넓은 연결의 기준: 이만큼 이상의 심볼을 통째로 다루는 파일·glob 연결은 그 안의 어떤 수정에도 stale이 되어
 * "그 부분은 바뀌지 않았다"는 내용 없는 해소를 낳는다(2026-12-19, api.ts 155개·main.tsx 170개 파일 연결에서 확인)
 */
export const BROAD_COVER_SYMBOLS = 40;

export interface BroadCover {
  target: string;
  kind: 'file' | 'glob';
  /** 덮는 심볼 수 */
  symbols: number;
}

/**
 * 넓은 연결. 파일 연결은 모든 문서에서, glob 연결은 결정 같은 규칙 문서에서만 본다:
 * 주제·자료 페이지는 테스트·문서 묶음을 glob으로 설명하라고 안내하고 있고, 그 서술은 파일이 바뀔 때 다시 볼 만하다.
 * 심볼·구조 연결은 넓지 않다
 */
export function broadCover(db: Db, cover: CoverTarget, narrative: boolean): BroadCover | null {
  if (cover.kind === 'file') {
    const n = db.get<{ n: number }>('SELECT count(*) AS n FROM symbols WHERE file = ?', cover.key)?.n ?? 0;
    return n >= BROAD_COVER_SYMBOLS ? { target: cover.key, kind: 'file', symbols: n } : null;
  }
  if (cover.kind !== 'glob' || narrative) return null;
  let n = 0;
  for (const r of db.all<{ file: string; n: number }>('SELECT file, count(*) AS n FROM symbols GROUP BY file')) if (matchesPattern(r.file, cover.key)) n += r.n;
  return n >= BROAD_COVER_SYMBOLS ? { target: cover.key, kind: 'glob', symbols: n } : null;
}

/** 넓은 연결 하나를 고칠 방법과 함께 한 줄로 */
export function describeBroadCover(t: Translate, b: BroadCover): string {
  return t(b.kind === 'file' ? 'mcp.broadCover.file' : 'mcp.broadCover.glob', { target: b.target, n: b.symbols });
}

/** 연결 대상이 지금 없는 이유. 무엇을 고쳐야 하는지 사람과 AI에게 알리는 데 쓴다 */
export type MissingReason = 'noFile' | 'noMatch' | 'unsupported' | 'noSymbol' | 'excluded';

/** 대상이 있으면 null. 심볼을 읽지 못하는 언어의 파일에 건 심볼 연결은 'unsupported'다 (언제나 끊긴다) */
export function missingReason(db: Db, cover: CoverTarget): { reason: MissingReason; lang: string | null } | null {
  if (targetHash(db, cover) !== null) return null;
  // 추적 해제 폴더 안쪽은 디스크에 없는 것이라 제외가 아니라 없는 파일이다
  if (untrackedPathOf(cover, indexUntrackedFolders(db)) !== undefined) return { reason: cover.kind === 'glob' ? 'noMatch' : 'noFile', lang: null };
  if (cover.kind === 'glob') return { reason: 'noMatch', lang: null };
  if (cover.kind === 'structure') {
    const scope = coverScope(cover.kind, cover.key);
    return { reason: scope.isGlob ? 'noMatch' : isIndexExcluded(db, scope.path) ? 'excluded' : 'noFile', lang: null };
  }
  const file = cover.kind === 'symbol' ? cover.key.split('#')[0]! : cover.key;
  const row = db.get<{ lang: string | null; parse_status: string }>('SELECT lang, parse_status FROM files WHERE path = ?', file);
  if (!row) return { reason: isIndexExcluded(db, file) ? 'excluded' : 'noFile', lang: null };
  if (cover.kind === 'symbol' && row.parse_status === 'unsupported') return { reason: 'unsupported', lang: row.lang };
  return { reason: 'noSymbol', lang: null };
}

/** 지금 코드에서 찾지 못하는 연결 대상과 고칠 단서 (DEC-054). 제안 응답·편집 뒤 알림·할 일 탭이 같이 쓴다 */
export interface CoverIssue {
  target: string;
  reason: MissingReason;
  /** reason이 'unsupported'일 때 그 파일의 언어 */
  lang: string | null;
  /** 이름을 바꾸거나 옮긴 곳일 수 있는 후보 (covers 표기). 언어 미지원이면 그 파일 자체다 */
  candidates: string[];
}

/** 마지막 색인 기준이다. 대상이 있으면 null */
export function coverIssue(db: Db, cover: CoverTarget): CoverIssue | null {
  const miss = missingReason(db, cover);
  if (!miss) return null;
  const candidates =
    miss.reason === 'excluded' ? []
    : miss.reason === 'unsupported' ? [cover.key.split('#')[0]!]
    : cover.kind === 'structure' ? similarTargets(db, coverScope(cover.kind, cover.key).path).filter(c => !c.includes('#')).map(c => STRUCTURE_PREFIX + c)
    : similarTargets(db, cover.key);
  return { target: cover.key, ...miss, candidates };
}

/** "대상: 이유 혹시: 후보" 한 줄 */
export function describeCoverIssue(t: Translate, issue: Pick<CoverIssue, 'reason' | 'lang' | 'candidates'>): string {
  const reason = t(`link.reason.${issue.reason}`, { lang: issue.lang ?? '' });
  return issue.candidates.length ? `${reason} ${t('mcp.coverIssue.candidates', { list: issue.candidates.join(', ') })}` : reason;
}

export interface LinkRow {
  docId: string;
  cover: CoverTarget;
  source: LinkSource;
  current: string | null;
  reviewed: string | null;
  state: LinkState;
}

export interface LinkSyncResult {
  rows: LinkRow[];
  /** 검토 기록을 바꿨는지 (새 기준점 기록, 정리) */
  reviewsChanged: boolean;
}

/**
 * 승인된 문서의 covers마다 현재 해시와 검토 기록을 비교한다.
 * 처음 보는 연결은 지금을 기준점으로 기록한다 (연결한 시점에는 문서와 코드가 맞는다고 본다).
 * 대상이 없는 연결은 기준점을 만들지 않는다. 나중에 대상이 생기면 그때 기록한다.
 * reviews는 제자리에서 고친다.
 * @param prune 사라진 문서·연결의 기록을 지울지. 읽지 못한 문서가 있으면 false로 줘야 한다.
 *   편집 중 frontmatter가 잠깐 깨진 문서를 "사라짐"으로 보고 기준점을 지우면 stale이 조용히 초기화되기 때문이다.
 */
export function computeLinks(db: Db, docs: readonly IntentDoc[], reviews: Reviews, today: string, prune: boolean): LinkSyncResult {
  const files = db.all<{ path: string; hash: string; lang: string | null }>('SELECT path, hash, lang FROM files ORDER BY path');
  const nonCode = new Set(files.filter(f => isNonCodeFile(f.path, f.lang)).map(f => f.path));
  // 미결 결정도 코드에 연결해야 그 코드를 다룰 때 "임의로 정하지 말라"를 주입할 수 있다.
  const active = docs.filter(d => ACTIVE_STATUSES.includes(d.status));
  const rows: LinkRow[] = [];
  let reviewsChanged = false;

  for (const doc of active) {
    // 본문 링크는 covers에 이미 적은 대상을 빼고 더한다. 같은 키의 검토 기록을 함께 쓰므로 출처만 다르다.
    const written = new Set(doc.covers.map(c => c.key));
    const known = new Set(Object.keys(reviews[doc.id] ?? {}));
    const body = bodyCovers(db, doc, known).filter(c => !written.has(c.key));
    for (const c of body) written.add(c.key);
    const targets = [
      ...doc.covers.map(cover => ({ cover, source: 'covers' as const })),
      ...body.map(cover => ({ cover, source: 'body' as const })),
      ...bodyConstRefs(db, doc, known, false).covers.filter(c => !written.has(c.key)).map(cover => ({ cover, source: 'value' as const })),
    ];
    for (const { cover, source } of targets) {
      // 본문이 출처로 적은 문서·데이터·설정 파일(CLAUDE.md 등)은 있고 없음만 본다: 내용이 바뀔 때마다 그 파일을 적은
      // 주제가 모두 stale이 되지 않게 한다. 지워지거나 옮겨지면 끊김으로 드러난다 (REQ-116)
      const presence = source === 'body' && cover.kind === 'file' && nonCode.has(cover.key) ? sha1(`present:${cover.key}`) : null;
      const current = presence ?? targetHash(db, cover, files);
      let entry = reviews[doc.id]?.[cover.key];
      if (entry && current !== null && entry.hash !== current && (isFixedHash(cover.key, current) || isFixedHash(cover.key, entry.hash))) {
        // 판정 방식이 바뀌었다(내용 해시 ↔ 있고 없음·추적 해제): 견줄 것이 없으니 기준점을 새 방식으로 조용히 옮긴다.
        // 폴더를 추적 해제·다시 추적하거나 본문에 적던 파일을 covers로 옮길 때 연결이 한꺼번에 stale이 되지 않게 한다
        entry = { ...entry, hash: current };
        reviews[doc.id]![cover.key] = entry;
        reviewsChanged = true;
      }
      if (!entry && current !== null) {
        entry = { hash: current, reviewed_at: today };
        (reviews[doc.id] ??= {})[cover.key] = entry;
        reviewsChanged = true;
      }
      const reviewed = entry?.hash ?? null;
      const state: LinkState = current === null ? 'broken' : reviewed === current ? 'ok' : source === 'value' ? 'drift' : 'stale';
      rows.push({ docId: doc.id, cover, source, current, reviewed, state });
    }
  }

  if (!prune) return { rows, reviewsChanged };
  // 사라진 문서·연결의 기록은 지운다. 남겨 두면 같은 키가 다시 생길 때 엉뚱한 기준점과 비교하게 된다.
  const live = new Map<string, Set<string>>();
  for (const r of rows) (live.get(r.docId) ?? live.set(r.docId, new Set()).get(r.docId)!).add(r.cover.key);
  for (const docId of Object.keys(reviews)) {
    const keys = live.get(docId);
    for (const key of Object.keys(reviews[docId]!)) {
      if (!keys?.has(key)) {
        delete reviews[docId]![key];
        reviewsChanged = true;
      }
    }
    if (Object.keys(reviews[docId]!).length === 0) delete reviews[docId];
  }
  return { rows, reviewsChanged };
}

export function writeLinks(db: Db, rows: readonly LinkRow[]): void {
  db.run('DELETE FROM links');
  for (const r of rows) {
    db.run(
      'INSERT OR REPLACE INTO links (doc_id, target_kind, target, reviewed_hash, state, source) VALUES (?, ?, ?, ?, ?, ?)',
      r.docId, r.cover.kind, r.cover.key, r.reviewed, r.state, r.source,
    );
  }
}

/**
 * stale 연결을 검토 완료로 처리한다: 기준점을 현재 해시로 옮긴다.
 * 대상이 없는(broken) 연결은 해소할 수 없다. covers를 고쳐야 한다.
 * 누가 해소했는지와 사유를 함께 기록한다.
 * @returns 해소한 연결 수
 */
export function resolveLinks(
  rows: readonly LinkRow[],
  reviews: Reviews,
  docId: string,
  today: string,
  by: { reviewer: Reviewer; note?: string; coverKey?: string },
): number {
  let resolved = 0;
  for (const r of rows) {
    if (r.docId !== docId || (r.state !== 'stale' && r.state !== 'drift') || r.current === null) continue;
    if (by.coverKey !== undefined && r.cover.key !== by.coverKey) continue;
    (reviews[docId] ??= {})[r.cover.key] = {
      hash: r.current,
      reviewed_at: today,
      reviewed_by: by.reviewer,
      ...(by.note ? { note: by.note } : {}),
    };
    resolved++;
  }
  return resolved;
}

/**
 * 서로 다른 문서가 이만큼 이상 covers로 직접 건 심볼은 기능이 몰린 것으로 본다.
 * 주제 본문의 코드 언급(source 'body')은 참조라 세지 않는다. 파일 단위가 아니라 심볼 단위로 세는 것은,
 * 기능마다 작은 입구 함수가 모인 창구 파일(api.ts 같은)은 정상이고 한 함수에 여러 기능이 몰린 것만 문제이기 때문이다.
 * 기준: DevWiki 저장소의 최대는 3, CivilSim의 think(1,527줄)는 7이었다.
 */
export const CROWDED_SYMBOL_DOCS = 5;

export interface CrowdedSymbol {
  /** covers 표기 (경로#심볼) */
  target: string;
  docs: string[];
}

/** 기능이 몰린 심볼. path를 주면 그 파일의 심볼만. 끊긴 연결(대상 없음)은 세지 않는다. 많은 순 */
export function crowdedSymbols(db: Db, path?: string): CrowdedSymbol[] {
  const prefix = path === undefined ? '' : `${path}#`;
  const rows = db.all<{ target: string; doc_id: string }>(
    "SELECT DISTINCT target, doc_id FROM links WHERE source = 'covers' AND target_kind = 'symbol' AND state <> 'broken' AND substr(target, 1, length(?)) = ? ORDER BY target, doc_id",
    prefix,
    prefix,
  );
  const byTarget = new Map<string, string[]>();
  for (const r of rows) byTarget.set(r.target, [...(byTarget.get(r.target) ?? []), r.doc_id]);
  return [...byTarget]
    .filter(([, docs]) => docs.length >= CROWDED_SYMBOL_DOCS)
    .map(([target, docs]) => ({ target, docs }))
    .sort((a, b) => b.docs.length - a.docs.length || a.target.localeCompare(b.target));
}
