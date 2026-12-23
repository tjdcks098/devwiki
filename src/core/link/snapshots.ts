// 검토 당시 코드: "마지막 검토 뒤 무엇이 바뀌었나"를 보여 주는 비교 기준.
// 검토 기록(reviews.yaml)에는 해시만 있어 내용을 되살릴 수 없다. 그래서 연결이 ok(검토한 해시 = 현재 해시)인 동안
// 대상 파일들의 내용을 index.db에 담아 둔다. ok인 순간의 현재 내용이 곧 검토한 내용이므로, 검토를 쓰는 곳마다
// 끼어들 필요 없이 동기화 한 곳에서 처리한다. 인덱스를 다시 만들면 사라지고, 그때는 git 기록에서 찾는다.
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { matchesPattern } from '../code/files.ts';
import { sha1, toCrlf, toLf } from '../code/extract.ts';
import { langOf } from '../code/lang.ts';
import { gitAt, lit } from '../wiki/page.ts';
import { realInside } from '../code/source.ts';
import { coversPath, loadSameContent, PARTIAL_PREFIX, sameContent, structureText } from './links.ts';
import { STRUCTURE_PREFIX } from '../intent/model.ts';
import { loadReviews } from './reviews.ts';

/** 이보다 큰 파일은 내용을 담지 않는다 (소스 보기와 같은 한도) */
const MAX_TEXT = 2 * 1024 * 1024;
/** 한 번에 보여 줄 바뀐 파일 수. 넓은 glob이 저장소 전체를 다룰 때 응답이 커지지 않게 한다 */
const DIFF_FILES = 30;
/** git 기록에서 검토 당시 판을 찾을 때 거슬러 올라갈 커밋 수 */
const GIT_SEARCH = 100;

/**
 * 구조 연결은 파일 내용 대신 구조 글(structureText) 하나를 가상 파일로 담는다. 경로는 연결 키, 해시는 그 글의 해시다.
 * 그러면 담기·비교·화면이 파일 diff와 같은 길로 "생기고 없어진 파일·import"를 보인다
 */
function structureVersion(db: Db, key: string): { path: string; hash: string; text: string } | null {
  const text = structureText(db, key);
  return text === null ? null : { path: key, hash: sha1(text), text };
}

const filesOf = (db: Db, kind: string, key: string): { path: string; hash: string }[] => {
  if (kind === 'glob') return db.all<{ path: string; hash: string }>('SELECT path, hash FROM files ORDER BY path').filter(f => matchesPattern(f.path, key));
  const path = kind === 'symbol' ? key.slice(0, key.indexOf('#')) : key;
  return db.all<{ path: string; hash: string }>('SELECT path, hash FROM files WHERE path = ?', path);
};

/** 색인과 같은 바이트: 글자 파일은 줄 끝을 LF로 맞춘다 */
const lfText = (raw: Buffer): Buffer => (raw.includes(0) ? raw : toLf(raw));

/** 글자 파일이면 내용, 크거나 이진이면 null */
function textOf(raw: Buffer): string | null {
  if (raw.length > MAX_TEXT || raw.includes(0)) return null;
  return raw.toString('utf8');
}

/**
 * ok인 연결의 대상 내용을 담는다. 이미 담긴 (대상, 해시)는 건너뛴다.
 * 파일이 색인 뒤에 또 바뀌었으면(해시가 다르면) 이번에는 담지 않는다. 다음 동기화에서 다시 본다.
 * 끝에 어떤 연결의 검토 해시에도 쓰이지 않는 내용을 지운다.
 * 연결 표(links)를 읽으므로 동기화가 할 일이 없어 건너뛸 때도 부른다: 이 기능 전에 검토한 ok 연결이나
 * 인덱스를 다시 만든 뒤의 연결도, 코드가 바뀌기 전에 담아 두어야 하기 때문이다.
 */
export function snapshotReviewed(db: Db, root: string): void {
  moveCrlfSnapshots(db);
  const missing = db.all<{ target_kind: string; target: string; reviewed_hash: string }>(
    `SELECT DISTINCT l.target_kind, l.target, l.reviewed_hash FROM links l
     WHERE l.state = 'ok' AND l.reviewed_hash IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM review_snapshots s WHERE s.target = l.target AND s.target_hash = l.reviewed_hash)`,
  );
  if (missing.length === 0) return;
  for (const r of missing) {
    if (r.target_kind === 'structure') {
      const v = structureVersion(db, r.target);
      if (!v || v.hash !== r.reviewed_hash) continue;
      db.run('INSERT OR IGNORE INTO review_snapshots (target, target_hash, path, file_hash) VALUES (?, ?, ?, ?)', r.target, r.reviewed_hash, v.path, v.hash);
      db.run('INSERT OR IGNORE INTO snapshot_texts (hash, text) VALUES (?, ?)', v.hash, v.text);
      continue;
    }
    const files = filesOf(db, r.target_kind, r.target);
    const texts: { path: string; hash: string; text: string | null }[] = [];
    let drifted = false;
    for (const f of files) {
      let raw: Buffer;
      try {
        const real = realInside(root, f.path);
        if (real === null) throw new Error('outside');
        if (statSync(real).size > MAX_TEXT) {
          texts.push({ ...f, text: null });
          continue;
        }
        raw = lfText(readFileSync(real));
      } catch {
        drifted = true;
        break;
      }
      if (sha1(raw) !== f.hash) {
        drifted = true;
        break;
      }
      texts.push({ ...f, text: textOf(raw) });
    }
    if (drifted || texts.length === 0) continue;
    for (const f of texts) {
      db.run('INSERT OR IGNORE INTO review_snapshots (target, target_hash, path, file_hash) VALUES (?, ?, ?, ?)', r.target, r.reviewed_hash, f.path, f.hash);
      if (f.text !== null) db.run('INSERT OR IGNORE INTO snapshot_texts (hash, text) VALUES (?, ?)', f.hash, f.text);
    }
  }
}

/**
 * 줄 끝을 맞추지 않던 판이 CRLF로 담아 둔 글을 LF로 옮긴다. 두면 바뀌지 않은 파일과 이름까지 바뀐 것으로 나온다.
 * 이제는 LF로만 담으므로 색인마다 한 번이다
 */
function moveCrlfSnapshots(db: Db): void {
  if (db.get("SELECT 1 FROM meta WHERE key = 'snapshot_eol'")) return;
  for (const { hash, text } of db.all<{ hash: string; text: string }>("SELECT hash, text FROM snapshot_texts WHERE instr(text, char(13, 10)) > 0")) {
    const lf = text.replaceAll('\r\n', '\n');
    db.run('INSERT OR IGNORE INTO snapshot_texts (hash, text) VALUES (?, ?)', sha1(lf), lf);
    db.run('UPDATE review_snapshots SET file_hash = ? WHERE file_hash = ?', sha1(lf), hash);
    db.run('DELETE FROM snapshot_texts WHERE hash = ?', hash);
  }
  db.run("INSERT INTO meta (key, value) VALUES ('snapshot_eol', 'lf')");
}

/** 어떤 연결의 검토 해시에도 쓰이지 않는 내용을 지운다 (연결 표를 다시 쓸 때) */
export function pruneSnapshots(db: Db): void {
  // 해소가 바뀐(다시 해소·되돌림) 기록은 지운다. 남은 해소의 이전 판 내용은 근거 diff에 쓰므로 함께 남긴다
  db.run('DELETE FROM review_prev WHERE NOT EXISTS (SELECT 1 FROM links l WHERE l.doc_id = review_prev.doc_id AND l.target = review_prev.target AND l.reviewed_hash = review_prev.new_hash)');
  db.run(`DELETE FROM meta WHERE key LIKE '${PARTIAL_PREFIX}%' AND substr(key, ${PARTIAL_PREFIX.length + 1}) NOT IN (SELECT doc_id || '|' || target FROM review_prev)`);
  // 쓰이는 (대상, 해시) 목록을 한 번 만들어 대본다. 행마다 연결 표를 훑으면 파일 5000개를 덮는 glob 연결에서 연결을 다시 쓸 때마다
  // 13ms쯤 들었다. 두 열이 NOT NULL이고 NULL 검토 해시는 빼므로 NOT EXISTS와 같은 답이다
  db.run(`DELETE FROM meta WHERE key LIKE '${REPEAT_PREFIX}%' AND substr(key, ${REPEAT_PREFIX.length + 1}) NOT IN (SELECT doc_id || '|' || target FROM links)`);
  db.run(`DELETE FROM review_snapshots WHERE (target, target_hash) NOT IN
    (SELECT target, reviewed_hash FROM links WHERE reviewed_hash IS NOT NULL UNION ALL SELECT target, prev_hash FROM review_prev)`);
  db.run('DELETE FROM snapshot_texts WHERE hash NOT IN (SELECT file_hash FROM review_snapshots)');
}

export interface ReviewDiffFile {
  path: string;
  change: 'changed' | 'added' | 'removed';
  /** 검토 당시 내용. 이진·큰 파일이거나 찾지 못했으면 null */
  before: string | null;
  after: string | null;
  /** 바뀐 심볼 요약 (api가 붙인다. 심볼을 뽑는 언어가 아니면 supported: false) */
  symbols?: import('../code/history.ts').SymbolChanges;
  /** 심볼 연결이면 그 심볼의 줄 범위 (api가 붙인다). 화면이 파일 전체 대신 이 부분만 먼저 보인다 */
  focus?: { symbol: string; before: [number, number][]; after: [number, number][] };
}

export interface ReviewDiff {
  /** 비교 기준을 어디서 찾았나. null이면 검토 당시 내용을 찾지 못했다 */
  base: 'snapshot' | 'git' | null;
  /** 사람이 AI의 해소를 되돌려 기준 해시가 비어 있다. 비교할 판이 없는 까닭을 화면이 바로 적는다 */
  reopened?: boolean;
  /** 해소 근거만: 사람이 확인하지 않은 앞선 해소의 변경을 찾지 못해 빠져 있다 */
  partial?: boolean;
  reviewedAt: string | null;
  reviewedBy: string | null;
  note: string | null;
  files: ReviewDiffFile[];
  /** DIFF_FILES를 넘어 보이지 않은 바뀐 파일 수 */
  more: number;
}

/**
 * git 기록에서 내용 해시(sha1)가 맞는 판을 찾는다. 파일 연결만 된다:
 * 심볼·glob 연결의 검토 해시는 여러 값을 합친 것이라 파일 판 하나로 되짚을 수 없다.
 */
function gitVersion(root: string, path: string, contentHash: string): Buffer | null {
  const log = spawnSync('git', [...gitAt(root), 'log', `-n${GIT_SEARCH}`, '--format=', '--raw', '--no-abbrev', '--', lit(path)], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  if (log.status !== 0) return null;
  const blobs = [...new Set(log.stdout.split('\n').map(l => l.split(/\s+/)[3]).filter((b): b is string => !!b && /^[0-9a-f]{40}$/.test(b) && !/^0+$/.test(b)))];
  if (blobs.length === 0) return null;
  const out = spawnSync('git', [...gitAt(root), 'cat-file', '--batch'], { input: blobs.join('\n') + '\n', maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  if (out.status !== 0) return null;
  const buf = out.stdout as Buffer;
  let at = 0;
  while (at < buf.length) {
    const nl = buf.indexOf(10, at);
    if (nl < 0) break;
    const [, type, size] = buf.subarray(at, nl).toString('utf8').split(' ');
    if (type !== 'blob' || size === undefined) break;
    const body = buf.subarray(nl + 1, nl + 1 + Number(size));
    const lf = lfText(body);
    if (sha1(lf) === contentHash) return Buffer.from(lf);
    // 줄 끝을 맞추지 않던 판이 CRLF 바이트로 적은 검토 해시
    if (!body.includes(0) && body.includes(10) && sha1(toCrlf(lf)) === contentHash) return Buffer.from(lf);
    at = nl + 1 + Number(size) + 1;
  }
  return null;
}

type Version = { path: string; hash: string; text: () => string | null };

/** 대상의 한 판으로 담아 둔 파일들 */
const snapshotOf = (db: Db, target: string, hash: string): Version[] =>
  db.all<{ path: string; hash: string }>('SELECT path, file_hash AS hash FROM review_snapshots WHERE target = ? AND target_hash = ? ORDER BY path', target, hash)
    .map(s => ({ ...s, text: () => db.get<{ text: string }>('SELECT text FROM snapshot_texts WHERE hash = ?', s.hash)?.text ?? null }));

/** 대상의 한 판(검토 해시 기준)을 이루는 파일들: 담아 둔 내용, 없으면 파일 연결만 git 기록에서 */
function versionAt(db: Db, root: string, kind: string, target: string, hash: string | null): { base: 'snapshot' | 'git'; files: Version[] } | null {
  if (!hash) return null;
  const snap = snapshotOf(db, target, hash);
  if (snap.length > 0) return { base: 'snapshot', files: snap };
  if (kind !== 'file') return null;
  const raw = gitVersion(root, target, hash);
  return raw ? { base: 'git', files: [{ path: target, hash, text: () => textOf(raw) }] } : null;
}

/** 지금 파일들 */
function currentVersion(db: Db, root: string, kind: string, target: string): Version[] {
  if (kind === 'structure') {
    const v = structureVersion(db, target);
    return v ? [{ path: v.path, hash: v.hash, text: () => v.text }] : [];
  }
  return filesOf(db, kind, target).map(f => ({
    path: f.path,
    hash: f.hash,
    text: () => {
      try {
        const real = realInside(root, f.path);
        return real === null ? null : textOf(lfText(readFileSync(real)));
      } catch {
        return null;
      }
    },
  }));
}

/** 두 판 사이에 바뀐 파일만 (최대 DIFF_FILES개) */
function compare(before: Version[], after: Version[]): { files: ReviewDiffFile[]; more: number } {
  const now = new Map(after.map(f => [f.path, f]));
  const then = new Map(before.map(f => [f.path, f]));
  const files: ReviewDiffFile[] = [];
  let more = 0;
  for (const path of [...new Set([...then.keys(), ...now.keys()])].sort()) {
    const old = then.get(path);
    const cur = now.get(path);
    if (old && cur && cur.hash === old.hash) continue;
    if (files.length >= DIFF_FILES) {
      more++;
      continue;
    }
    files.push({ path, change: !old ? 'added' : !cur ? 'removed' : 'changed', before: old ? old.text() : null, after: cur ? cur.text() : null });
  }
  return { files, more };
}

function linkOf(db: Db, docId: string, target: string) {
  const link = db.get<{ target_kind: string; reviewed_hash: string | null }>('SELECT target_kind, reviewed_hash FROM links WHERE doc_id = ? AND target = ?', docId, target);
  if (!link) throw new DevWikiError('link.notFound', { id: docId, target });
  return link;
}

const metaOf = (reviewsFile: string, docId: string, target: string) => {
  const entry = loadReviews(reviewsFile)[docId]?.[target];
  return { reviewedAt: entry?.reviewed_at ?? null, reviewedBy: entry?.reviewed_by ?? null, note: entry?.note ?? null };
};

/** 문서의 연결 하나가 마지막 검토 뒤 어떻게 바뀌었나 */
export function reviewDiff(db: Db, root: string, reviewsFile: string, docId: string, target: string): ReviewDiff {
  const link = linkOf(db, docId, target);
  const meta = metaOf(reviewsFile, docId, target);
  const before = versionAt(db, root, link.target_kind, target, link.reviewed_hash);
  if (!before) return { base: null, ...(link.reviewed_hash === '' && { reopened: true }), ...meta, files: [], more: 0 };
  return { base: before.base, ...meta, ...compare(before.files, currentVersion(db, root, link.target_kind, target)) };
}

/**
 * 해소의 근거: 해소하기 전 검토한 판에서 해소한 판까지 무엇이 바뀌었나. AI가 해소한 것을 사람이 확인할 때 쓴다.
 * 해소할 때 이전 검토 해시를 review_prev에 남겨 두었고, 그 판의 내용은 해소가 바뀌기 전까지 지우지 않는다.
 */
export function resolutionDiff(db: Db, root: string, reviewsFile: string, docId: string, target: string): ReviewDiff {
  const link = linkOf(db, docId, target);
  const meta = metaOf(reviewsFile, docId, target);
  const prev = db.get<{ prev_hash: string; new_hash: string }>('SELECT prev_hash, new_hash FROM review_prev WHERE doc_id = ? AND target = ?', docId, target);
  if (!prev || prev.new_hash !== link.reviewed_hash) return { base: null, ...meta, files: [], more: 0 };
  const before = versionAt(db, root, link.target_kind, target, prev.prev_hash);
  const after = versionAt(db, root, link.target_kind, target, prev.new_hash);
  if (!before || !after) return { base: null, ...meta, files: [], more: 0 };
  return { base: before.base, ...(isPartial(db, docId, target, prev.new_hash) && { partial: true }), ...meta, ...compare(before.files, after.files) };
}

const isPartial = (db: Db, docId: string, target: string, hash: string): boolean =>
  db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', `${PARTIAL_PREFIX}${docId}|${target}`)?.value === hash;

/** 검토 해시가 hash인 해소가 근거로 삼는 앞쪽 판 */
const prevHash = (db: Db, docId: string, target: string, hash: string): string | undefined =>
  db.get<{ prev_hash: string }>('SELECT prev_hash FROM review_prev WHERE doc_id = ? AND target = ? AND new_hash = ?', docId, target, hash)?.prev_hash;

/**
 * 해소할 때 이전 검토 해시를 남긴다 (해소 근거 diff의 앞쪽 판).
 * inherit: 사람이 확인하지 않은 AI 해소를 AI가 덮는 것이라, 그 해소가 근거로 삼던 앞쪽 판을 이어받는다. 새로 잡으면 사람이 본 적 없는
 * 변경이 근거에서 빠진다 (DEC-187). 이어받을 판의 내용이 없으면(색인을 새로 만듦, 되돌린 해소, 다른 PC의 해소) 이번 변경만이라도 보이고, 빠진 것이 있다고 적는다
 */
export function recordResolution(db: Db, root: string, docId: string, target: string, r: { prev: string; next: string; inherit: boolean }): void {
  const kind = db.get<{ target_kind: string }>('SELECT target_kind FROM links WHERE doc_id = ? AND target = ?', docId, target)?.target_kind ?? '';
  const kept = r.inherit ? prevHash(db, docId, target, r.prev) : undefined;
  const usable = kept !== undefined && versionAt(db, root, kind, target, kept) !== null;
  writePrev(db, docId, target, { next: r.next, prev: usable ? kept : r.prev, partial: r.inherit && (!usable || isPartial(db, docId, target, r.prev)) });
}

function writePrev(db: Db, docId: string, target: string, r: { next: string; prev: string; partial: boolean }): void {
  const key = `${PARTIAL_PREFIX}${docId}|${target}`;
  if (r.partial) db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, r.next);
  else db.run('DELETE FROM meta WHERE key = ?', key);
  db.run('INSERT INTO review_prev (doc_id, target, new_hash, prev_hash) VALUES (?, ?, ?, ?) ON CONFLICT(doc_id, target) DO UPDATE SET new_hash = excluded.new_hash, prev_hash = excluded.prev_hash', docId, target, r.next, r.prev);
}

/**
 * 따로 둔 색인에만 있는 검토 때의 글과 해소의 근거를 옮긴다. 쓰이지 않는 것은 다음 동기화가 지운다 (pruneSnapshots).
 * 해소의 근거는 연결마다 하나라, 지금 검토 기록이 그 색인에서 한 해소일 때만 옮긴다. 그냥 덮으면 이 색인에서 나중에 한 해소의 근거를 잃는다.
 * pairSameContent 뒤에 부른다: 판이 달라 해시가 다르게 적힌 같은 해소를 알아본다
 */
export function adoptReviewTexts(db: Db, from: Db, reviewsFile: string): void {
  for (const s of from.all<{ target: string; target_hash: string; path: string; file_hash: string }>('SELECT target, target_hash, path, file_hash FROM review_snapshots')) {
    db.run('INSERT OR IGNORE INTO review_snapshots (target, target_hash, path, file_hash) VALUES (?, ?, ?, ?)', s.target, s.target_hash, s.path, s.file_hash);
  }
  for (const s of from.all<{ hash: string; text: string }>('SELECT hash, text FROM snapshot_texts')) db.run('INSERT OR IGNORE INTO snapshot_texts (hash, text) VALUES (?, ?)', s.hash, s.text);
  const [reviews, known] = [loadReviews(reviewsFile), loadSameContent(db)];
  for (const p of from.all<{ doc_id: string; target: string; new_hash: string; prev_hash: string }>('SELECT doc_id, target, new_hash, prev_hash FROM review_prev')) {
    const hash = reviews[p.doc_id]?.[p.target]?.hash;
    if (hash === undefined) continue;
    const current = (h: string) => h === hash || sameContent(known, p.target, hash, h);
    const mine = db.get<{ new_hash: string }>('SELECT new_hash FROM review_prev WHERE doc_id = ? AND target = ?', p.doc_id, p.target)?.new_hash;
    if (!current(p.new_hash) || (mine !== undefined && current(mine))) continue;
    writePrev(db, p.doc_id, p.target, { next: hash, prev: p.prev_hash, partial: isPartial(from, p.doc_id, p.target, p.new_hash) });
  }
}

/** 거듭 해소한 횟수를 적는 meta 열쇠. 힌트를 낼지에만 쓰므로 색인을 새로 만들어 사라져도 된다 */
const REPEAT_PREFIX = 'resolve_repeats:';
/** 파일 연결이 본문 그대로 이만큼 거듭 해소되면 심볼로 좁히라고 알린다 */
export const REPEAT_RESOLVES = 3;
/** 앞서 센 때부터 이 안에 다시 해소한 것은 같은 작업으로 보고 세지 않는다 */
const REPEAT_GAP_MS = 3 * 60 * 60 * 1000;

/**
 * AI가 파일 연결을 본문을 고치지 않고 거듭 해소한 횟수를 센다. 이번에 REPEAT_RESOLVES번이 되면 true. 문서와 연결마다 한 번뿐이다.
 * 본문이 바뀌었으면 이번 해소는 '그대로'가 아니라 0으로, 앞의 해소를 사람이 확인했거나 직접 해소했으면(unseen 아님) 1부터 다시 센다.
 * 좁힐 이름이 없는 파일(CSS 등)은 세지 않는다
 */
export function countRepeat(db: Db, docId: string, target: string, r: { prev: string; next: string; unseen: boolean; body: string }, now: Date): boolean {
  if (!db.get("SELECT 1 FROM links WHERE doc_id = ? AND target = ? AND target_kind = 'file' AND EXISTS (SELECT 1 FROM link_names WHERE file = target)", docId, target)) return false;
  const key = `${REPEAT_PREFIX}${docId}|${target}`;
  const body = sha1(r.body);
  const raw = db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)?.value;
  const old = raw ? (JSON.parse(raw) as { hash: string; body: string; n: number; at: number; told: boolean }) : undefined;
  const count = (): [n: number, at: number] => {
    if (!old || !r.unseen || old.hash !== r.prev) return [1, now.getTime()];
    if (old.body !== body) return [0, now.getTime()];
    return now.getTime() - old.at < REPEAT_GAP_MS ? [old.n, old.at] : [old.n + 1, now.getTime()];
  };
  const [n, at] = count();
  const told = !!old?.told || n >= REPEAT_RESOLVES;
  db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify({ hash: r.next, body, n, at, told }));
  return told && !old?.told;
}

export interface ChangedPart {
  /** 파일 경로. 구조 연결이면 연결 키 */
  of: string;
  /** 바뀐 심볼 이름, 구조 연결이면 생기거나 없어진 줄('+경로', '-경로 → import 대상'). 최근 것부터. 비었으면 이름 있는 선언 밖이나 지운 곳만 바뀌었다 */
  names: string[];
}

/**
 * 검토가 필요해진 연결들이 사람이 마지막으로 본 판(DEC-187과 같은 기준) 뒤 어디가 바뀌었나. 알림에 이름만 싣는 데 쓴다.
 * 심볼 연결은 대상이 곧 바뀐 곳이라 뺀다. files는 이번에 바뀐 파일로, glob 연결은 그 안에서만 본다. 같은 파일의 같은 판은 한 번만 센다.
 * hook에서 돌아 파싱하지 않는다: 지금 심볼의 줄들이 옛 판에 그대로 있으면 안 바뀐 것으로 본다. 그래서 지워진 심볼의 이름은 대지 못한다.
 * 담아 둔 판이 없는 것(새로 만든 색인, 2MB를 넘는 파일)과 심볼을 뽑지 않는 파일은 뺀다.
 * 서식 도구가 파일 수천 개를 바꿔도 느려지지 않게 max개까지만 읽어 견주고, 나머지는 수(more)만 센다
 */
export function changedParts(db: Db, root: string, reviewsFile: string, links: readonly { docId: string; target: string }[], files: readonly string[], max: number): { parts: ChangedPart[]; more: number } {
  const parts = new Map<string, { recent: Set<string>; older: Set<string> }>();
  const rest = new Set<string>();
  const counted = new Set<string>();
  // 여러 문서가 같은 glob을 걸면 같은 판과 같은 파일을 거듭 묻는다
  const versions = new Map<string, Map<string, Version>>();
  const versionOf = (target: string, hash: string) => {
    const key = `${target}\0${hash}`;
    return versions.get(key) ?? versions.set(key, new Map(snapshotOf(db, target, hash).map(f => [f.path, f]))).get(key)!;
  };
  const current = new Map<string, Version[]>();
  const currentOf = (f: string) => current.get(f) ?? current.set(f, currentVersion(db, root, 'file', f)).get(f)!;
  const named = (of: string) => of.startsWith(STRUCTURE_PREFIX) || db.get('SELECT 1 FROM link_names WHERE file = ? LIMIT 1', of) !== undefined;
  for (const { docId, target } of links) {
    const { kind, hash } = db.get<{ kind: string; hash: string | null }>('SELECT target_kind AS kind, reviewed_hash AS hash FROM links WHERE doc_id = ? AND target = ?', docId, target) ?? {};
    if (!hash || kind === 'symbol') continue;
    const reviewed = versionOf(target, hash);
    const before = seenHash(db, reviewsFile, docId, target, hash);
    const seen = before !== undefined && versionOf(target, before).size ? versionOf(target, before) : reviewed;
    if (!seen.size) continue;
    const now = kind === 'structure' ? currentVersion(db, root, kind, target) : files.filter(f => seen.has(f) || coversPath(kind as 'file' | 'glob', target, f)).flatMap(currentOf);
    for (const cur of now) {
      const [old, last] = [seen.get(cur.path), reviewed.get(cur.path)];
      const key = [cur.path, old?.hash, last?.hash].join('\0');
      if (old?.hash === cur.hash || counted.has(key)) continue;
      counted.add(key);
      if (!named(cur.path)) continue;
      if (parts.size >= max && !parts.has(cur.path)) {
        rest.add(cur.path);
        continue;
      }
      const text = cur.text();
      const diff = (from: Version | undefined) => {
        const before = from ? from.text() : '';
        return before === null || text === null ? null : kind === 'structure' ? changedLines(before, text) : changedSymbols(db, cur.path, before, text);
      };
      const names = diff(old);
      if (!names) continue;
      const recent = new Set(last?.hash === old?.hash ? names : diff(last));
      const part = parts.get(cur.path) ?? parts.set(cur.path, { recent: new Set(), older: new Set() }).get(cur.path)!;
      for (const name of names) part[recent.has(name) ? 'recent' : 'older'].add(name);
    }
  }
  return { parts: [...parts].map(([of, p]) => ({ of, names: [...new Set([...p.recent, ...p.older])] })), more: rest.size };
}

/** 확인받지 않은 AI 해소면 그 앞쪽 판의 해시. 사람이 본 판이 곧 검토한 판이면 undefined */
function seenHash(db: Db, reviewsFile: string, docId: string, target: string, hash: string): string | undefined {
  const prev = prevHash(db, docId, target, hash);
  if (prev === undefined) return undefined;
  const entry = loadReviews(reviewsFile)[docId]?.[target];
  return entry?.reviewed_by === 'ai' && !entry.confirmed_at ? prev : undefined;
}

/** 지금 심볼 가운데 옛 글에 줄 그대로 있지 않은 것. 안쪽 멤버가 바뀌어 함께 걸린 바깥 심볼(클래스 등)은 뺀다. 심볼이 없는 파일이면 null */
function changedSymbols(db: Db, path: string, before: string, text: string): string[] | null {
  const symbols = db.all<{ name: string; s: number; e: number }>('SELECT name, start_line AS s, end_line AS e FROM link_names WHERE file = ? ORDER BY start_line', path);
  if (!symbols.length) return null;
  // JSON은 맨 끝에 키를 더하면 앞 키의 줄에 쉼표가 붙는다. 그 키가 바뀐 것은 아니다
  const json = langOf(path) === 'json';
  const [old, lines] = [before, text].map(s => (json ? s.replace(/,$/gm, '') : s).split('\n')) as [string[], string[]];
  const at = Map.groupBy(old.keys(), i => old[i]!);
  const same = ({ s, e }: { s: number; e: number }) => (at.get(lines[s - 1] ?? '') ?? []).some(i => {
    for (let k = 1; k <= e - s; k++) if (old[i + k] !== lines[s - 1 + k]) return false;
    return true;
  });
  const names = [...new Set(symbols.filter(x => !same(x)).map(x => x.name))];
  // JSON 키의 점('editor.tab')은 안쪽을 뜻하지 않는다
  if (json) return names;
  const outer = new Set(names.flatMap(n => [...n.matchAll(/\.|::/g)].map(m => n.slice(0, m.index))));
  return names.filter(n => !outer.has(n));
}

/** 구조 글(structureText)에서 생기고 없어진 줄. 새로 생기거나 없어진 파일은 그 파일의 import를 따로 대지 않는다 */
function changedLines(before: string, text: string): string[] {
  const lines = (s: string) => {
    let file = '';
    return new Map(s.split('\n').filter(Boolean).map(l => (l.startsWith('  → ') ? [`${file} → ${l.slice(4)}`, file] as const : [(file = l), null] as const)));
  };
  const [old, now] = [lines(before), lines(text)];
  const only = (a: typeof old, b: typeof old) => [...a].filter(([l, file]) => !b.has(l) && (file === null || b.has(file))).map(([l]) => l);
  return [...only(now, old).map(l => `+${l}`), ...only(old, now).map(l => `-${l}`)];
}
