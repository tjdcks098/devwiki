// 검토 당시 코드: "마지막 검토 뒤 무엇이 바뀌었나"를 보여 주는 비교 기준.
// 검토 기록(reviews.yaml)에는 해시만 있어 내용을 되살릴 수 없다. 그래서 연결이 ok(검토한 해시 = 현재 해시)인 동안
// 대상 파일들의 내용을 index.db에 담아 둔다. ok인 순간의 현재 내용이 곧 검토한 내용이므로, 검토를 쓰는 곳마다
// 끼어들 필요 없이 동기화 한 곳에서 처리한다. 인덱스를 다시 만들면 사라지고, 그때는 git 기록에서 찾는다.
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { matchesPattern } from '../code/files.ts';
import { sha1 } from '../code/extract.ts';
import { lit } from '../wiki/page.ts';
import { realInside } from '../code/source.ts';
import { structureText } from './links.ts';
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
        raw = readFileSync(real);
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

/** 어떤 연결의 검토 해시에도 쓰이지 않는 내용을 지운다 (연결 표를 다시 쓸 때) */
export function pruneSnapshots(db: Db): void {
  // 해소가 바뀐(다시 해소·되돌림) 기록은 지운다. 남은 해소의 이전 판 내용은 근거 diff에 쓰므로 함께 남긴다
  db.run('DELETE FROM review_prev WHERE NOT EXISTS (SELECT 1 FROM links l WHERE l.doc_id = review_prev.doc_id AND l.target = review_prev.target AND l.reviewed_hash = review_prev.new_hash)');
  // 쓰이는 (대상, 해시) 목록을 한 번 만들어 대본다. 행마다 연결 표를 훑으면 파일 5000개를 덮는 glob 연결에서 연결을 다시 쓸 때마다
  // 13ms쯤 들었다. 두 열이 NOT NULL이고 NULL 검토 해시는 빼므로 NOT EXISTS와 같은 답이다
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
/** LF를 CRLF로 (바이트 단위: UTF-8이 아닌 파일도 깨지지 않게) */
function toCrlf(body: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === 10 && (i === 0 || body[i - 1] !== 13)) out.push(13);
    out.push(body[i]!);
  }
  return Buffer.from(out);
}

function gitVersion(root: string, path: string, contentHash: string): Buffer | null {
  const log = spawnSync('git', ['-C', root, 'log', `-n${GIT_SEARCH}`, '--format=', '--raw', '--no-abbrev', '--', lit(path)], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  if (log.status !== 0) return null;
  const blobs = [...new Set(log.stdout.split('\n').map(l => l.split(/\s+/)[3]).filter((b): b is string => !!b && /^[0-9a-f]{40}$/.test(b) && !/^0+$/.test(b)))];
  if (blobs.length === 0) return null;
  const out = spawnSync('git', ['-C', root, 'cat-file', '--batch'], { input: blobs.join('\n') + '\n', maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  if (out.status !== 0) return null;
  const buf = out.stdout as Buffer;
  let at = 0;
  while (at < buf.length) {
    const nl = buf.indexOf(10, at);
    if (nl < 0) break;
    const [, type, size] = buf.subarray(at, nl).toString('utf8').split(' ');
    if (type !== 'blob' || size === undefined) break;
    const body = buf.subarray(nl + 1, nl + 1 + Number(size));
    if (sha1(body) === contentHash) return Buffer.from(body);
    // core.autocrlf로 작업 트리는 CRLF인데 git에는 LF로 담긴 경우: 지금 해시는 CRLF 바이트로 만든 것이다
    if (!body.includes(0) && body.includes(10)) {
      const crlf = toCrlf(body);
      if (sha1(crlf) === contentHash) return crlf;
    }
    at = nl + 1 + Number(size) + 1;
  }
  return null;
}

type Version = { path: string; hash: string; text: () => string | null };

/** 대상의 한 판(검토 해시 기준)을 이루는 파일들: 담아 둔 내용, 없으면 파일 연결만 git 기록에서 */
function versionAt(db: Db, root: string, kind: string, target: string, hash: string | null): { base: 'snapshot' | 'git'; files: Version[] } | null {
  if (!hash) return null;
  const snap = db.all<{ path: string; file_hash: string }>('SELECT path, file_hash FROM review_snapshots WHERE target = ? AND target_hash = ? ORDER BY path', target, hash);
  if (snap.length > 0) {
    return { base: 'snapshot', files: snap.map(s => ({ path: s.path, hash: s.file_hash, text: () => db.get<{ text: string }>('SELECT text FROM snapshot_texts WHERE hash = ?', s.file_hash)?.text ?? null })) };
  }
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
        return real === null ? null : textOf(readFileSync(real));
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
  return { base: before.base, ...meta, ...compare(before.files, after.files) };
}

/** newHash로 끝난 해소의 앞쪽 판. 이 PC에서 한 해소가 아니면 없다 */
export function resolutionBase(db: Db, docId: string, target: string, newHash: string): string | undefined {
  return db.get<{ prev_hash: string }>('SELECT prev_hash FROM review_prev WHERE doc_id = ? AND target = ? AND new_hash = ?', docId, target, newHash)?.prev_hash;
}

/** 해소할 때 이전 검토 해시를 남긴다 (해소 근거 diff의 앞쪽 판) */
export function recordResolution(db: Db, docId: string, target: string, prevHash: string, newHash: string): void {
  db.run('INSERT INTO review_prev (doc_id, target, new_hash, prev_hash) VALUES (?, ?, ?, ?) ON CONFLICT(doc_id, target) DO UPDATE SET new_hash = excluded.new_hash, prev_hash = excluded.prev_hash', docId, target, newHash, prevHash);
}
