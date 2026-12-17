import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import type { Translate } from '../i18n/index.ts';
import { computeLinks, resolveLinks, writeLinks } from '../link/links.ts';
import { loadReviews, saveReviews, type Reviewer } from '../link/reviews.ts';
import type { WikiPaths } from '../paths.ts';
import { extractDocRefs, resolveRef } from '../wiki/refs.ts';
import { localDate } from '../time.ts';
import { DOC_STATUSES, type DocStatus, type IntentDoc } from './model.ts';
import type { DocWarning } from './parse.ts';
import { docsFingerprint, loadDocs, type LoadedDocs } from './store.ts';

export interface IntentContext {
  paths: WikiPaths;
  db: Db;
  t: Translate;
}

export interface SyncResult {
  docs: number;
  warnings: DocWarning[];
  links: number;
  stale: number;
  broken: number;
}

export interface SyncOptions {
  /**
   * 코드 인덱스가 이번에 바뀌었는지. false로 주면, 의도 문서도 그대로일 때 동기화를 통째로 건너뛴다.
   * 주지 않으면 바뀐 것으로 본다(문서를 쓰는 동작은 항상 다시 계산해야 하므로 기본값이 안전한 쪽이다).
   */
  codeChanged?: boolean;
}

/** 마지막으로 읽은 의도 문서. 지문이 같으면 Markdown을 다시 읽지 않고 이것을 쓴다 (index.db의 meta에 둔다). */
interface DocsCache extends LoadedDocs {
  fingerprint: string;
}

const CACHE_KEY = 'intent_cache';

function readCache(db: Db): DocsCache | undefined {
  const raw = db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', CACHE_KEY)?.value;
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as DocsCache;
  } catch {
    return undefined;
  }
}

/**
 * 의도 문서(Markdown 원본)를 인덱스에 반영하고 연결 상태를 다시 계산한다. 코드 인덱스 갱신 뒤에 불러야 해시가 맞는다.
 * 모든 hook이 부르므로 증분으로 한다:
 * - 문서·검토 기록의 지문이 같고 코드도 안 바뀌었으면 아무것도 하지 않는다.
 * - 지문이 같으면 Markdown을 다시 읽지 않고 캐시한 문서로 연결만 다시 계산한다.
 * 캐시에는 읽지 못한 문서 수도 들어 있어, 깨진 문서가 있을 때 검토 기록을 정리하지 않는 규칙(DEC-012)이 그대로 지켜진다.
 */
export function syncIntent(ctx: IntentContext, now: Date, options: SyncOptions = {}): SyncResult {
  const fingerprint = docsFingerprint(ctx.paths);
  const cache = readCache(ctx.db);
  const docsSame = cache?.fingerprint === fingerprint;
  if (docsSame && options.codeChanged === false) return resultFromIndex(ctx.db, cache);

  const loaded: LoadedDocs = docsSame ? cache : loadDocs(ctx.paths);
  const reviews = loadReviews(ctx.paths.reviews);
  const { rows, reviewsChanged } = computeLinks(ctx.db, loaded.docs, reviews, localDate(now), loaded.unreadable === 0);
  if (reviewsChanged) saveReviews(ctx.paths.reviews, reviews, ctx.t('reviews.header'));
  // 검토 기록을 방금 썼으면 지문이 바뀌므로, 저장한 뒤의 지문을 캐시에 남긴다.
  const stored: DocsCache = { ...loaded, fingerprint: reviewsChanged ? docsFingerprint(ctx.paths) : fingerprint };
  ctx.db.transaction(() => {
    if (!docsSame) writeDocsIndex(ctx.db, loaded.docs);
    writeLinks(ctx.db, rows);
    ctx.db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', CACHE_KEY, JSON.stringify(stored));
  });
  return {
    docs: loaded.docs.length,
    warnings: loaded.warnings,
    links: rows.length,
    stale: rows.filter(r => r.state === 'stale').length,
    broken: rows.filter(r => r.state === 'broken').length,
  };
}

/** 건너뛸 때의 결과. 연결 수는 인덱스에 남아 있는 값으로 센다. */
function resultFromIndex(db: Db, cache: DocsCache): SyncResult {
  const count = (state?: string) =>
    db.get<{ n: number }>(`SELECT count(*) AS n FROM links${state ? ' WHERE state = ?' : ''}`, ...(state ? [state] : []))?.n ?? 0;
  return { docs: cache.docs.length, warnings: cache.warnings, links: count(), stale: count('stale'), broken: count('broken') };
}

export interface ResolveInput {
  reviewer: Reviewer;
  /** AI가 해소할 때는 필수: 무엇을 확인했는지 */
  note?: string;
  /** 이 covers 항목만 처리한다 (기본: 문서의 모든 stale 연결) */
  coverKey?: string;
}

/**
 * 문서의 stale 연결을 검토 완료로 처리한다.
 * AI가 검토 없이 해소하면 stale 감지 전체가 무력화되므로, AI 해소에는 사유를 요구하고 기록한다.
 * @returns 해소한 연결 수
 */
export function resolveStale(ctx: IntentContext, docId: string, now: Date, input: ResolveInput): number {
  const note = input.note?.trim();
  if (input.reviewer === 'ai' && !note) throw new DevWikiError('intent.resolveNoteRequired');
  const loaded = loadDocs(ctx.paths);
  if (!loaded.docs.some(d => d.id === docId)) throw new DevWikiError('intent.notFound', { id: docId });
  const today = localDate(now);
  const reviews = loadReviews(ctx.paths.reviews);
  const { rows, reviewsChanged } = computeLinks(ctx.db, loaded.docs, reviews, today, loaded.unreadable === 0);
  const resolved = resolveLinks(rows, reviews, docId, today, {
    reviewer: input.reviewer,
    ...(note ? { note } : {}),
    ...(input.coverKey !== undefined ? { coverKey: input.coverKey } : {}),
  });
  if (reviewsChanged || resolved > 0) saveReviews(ctx.paths.reviews, reviews, ctx.t('reviews.header'));
  syncIntent(ctx, now);
  return resolved;
}

function writeDocsIndex(db: Db, docs: readonly IntentDoc[]): void {
  db.run('DELETE FROM intent_docs');
  db.run('DELETE FROM fts_docs');
  db.run('DELETE FROM doc_refs');
  for (const d of docs) {
    db.run(
      `INSERT INTO intent_docs (id, type, status, path, title, decided_at, last_confirmed, strength, body, file_hash, covers, parent, implementation, supersedes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      d.id, d.type, d.status, d.path, d.title, d.decidedAt, d.lastConfirmed, d.strength, d.body, d.fileHash, JSON.stringify(d.covers),
      d.parent, d.implementation, d.supersedes,
    );
    for (const target of extractDocRefs(d.body)) {
      db.run('INSERT INTO doc_refs (from_id, target, resolved_id) VALUES (?, ?, ?)', d.id, target, resolveRef(target, docs));
    }
    db.run('INSERT INTO fts_docs (id, title, body) VALUES (?, ?, ?)', d.id, d.title, d.body);
  }
}

export interface LinkIssue {
  docId: string;
  target: string;
}

export interface IntentStatus {
  byStatus: Record<DocStatus, number>;
  proposals: string[];
  /** 미결 결정 ID (PLAN.md §12.2) */
  open: string[];
  stale: LinkIssue[];
  broken: LinkIssue[];
  warnings: DocWarning[];
}

/** 인덱스 기준의 현황. 경고는 문서를 다시 읽어 구한다 (읽기만 하고 아무것도 쓰지 않는다). */
export function intentStatus(ctx: IntentContext): IntentStatus {
  const byStatus = Object.fromEntries(DOC_STATUSES.map(s => [s, 0])) as Record<DocStatus, number>;
  for (const r of ctx.db.all<{ status: DocStatus; n: number }>('SELECT status, count(*) AS n FROM intent_docs GROUP BY status')) {
    byStatus[r.status] = r.n;
  }
  const issues = (state: string) =>
    ctx.db.all<{ doc_id: string; target: string }>('SELECT doc_id, target FROM links WHERE state = ? ORDER BY doc_id, target', state)
      .map(r => ({ docId: r.doc_id, target: r.target }));
  return {
    byStatus,
    proposals: ctx.db.all<{ id: string }>("SELECT id FROM intent_docs WHERE status = 'proposed' ORDER BY id").map(r => r.id),
    open: ctx.db.all<{ id: string }>("SELECT id FROM intent_docs WHERE status = 'open' ORDER BY id").map(r => r.id),
    stale: issues('stale'),
    broken: issues('broken'),
    warnings: loadDocs(ctx.paths).warnings,
  };
}
