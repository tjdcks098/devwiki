import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import type { Translate } from '../i18n/index.ts';
import { computeLinks, resolveLinks, writeLinks } from '../link/links.ts';
import { loadReviews, saveReviews } from '../link/reviews.ts';
import type { WikiPaths } from '../paths.ts';
import { localDate } from '../time.ts';
import { DOC_STATUSES, type DocStatus, type IntentDoc } from './model.ts';
import type { DocWarning } from './parse.ts';
import { loadDocs } from './store.ts';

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

/**
 * 의도 문서(Markdown 원본)를 인덱스에 반영하고 연결 상태를 다시 계산한다.
 * 문서 수가 많지 않아 매번 전체를 다시 쓴다. 코드 인덱스 갱신 뒤에 불러야 해시가 맞는다.
 */
export function syncIntent(ctx: IntentContext, now: Date): SyncResult {
  const loaded = loadDocs(ctx.paths);
  const reviews = loadReviews(ctx.paths.reviews);
  const { rows, reviewsChanged } = computeLinks(ctx.db, loaded.docs, reviews, localDate(now), loaded.unreadable === 0);
  if (reviewsChanged) saveReviews(ctx.paths.reviews, reviews, ctx.t('reviews.header'));
  ctx.db.transaction(() => {
    writeDocsIndex(ctx.db, loaded.docs);
    writeLinks(ctx.db, rows);
  });
  return {
    docs: loaded.docs.length,
    warnings: loaded.warnings,
    links: rows.length,
    stale: rows.filter(r => r.state === 'stale').length,
    broken: rows.filter(r => r.state === 'broken').length,
  };
}

/**
 * 문서의 stale 연결을 검토 완료로 처리한다. coverKey를 주면 그 연결만 처리한다.
 * @returns 해소한 연결 수
 */
export function resolveStale(ctx: IntentContext, docId: string, now: Date, coverKey?: string): number {
  const loaded = loadDocs(ctx.paths);
  if (!loaded.docs.some(d => d.id === docId)) throw new DevWikiError('intent.notFound', { id: docId });
  const today = localDate(now);
  const reviews = loadReviews(ctx.paths.reviews);
  const { rows, reviewsChanged } = computeLinks(ctx.db, loaded.docs, reviews, today, loaded.unreadable === 0);
  const resolved = resolveLinks(rows, reviews, docId, today, coverKey);
  if (reviewsChanged || resolved > 0) saveReviews(ctx.paths.reviews, reviews, ctx.t('reviews.header'));
  syncIntent(ctx, now);
  return resolved;
}

function writeDocsIndex(db: Db, docs: readonly IntentDoc[]): void {
  db.run('DELETE FROM intent_docs');
  db.run('DELETE FROM fts_docs');
  for (const d of docs) {
    db.run(
      `INSERT INTO intent_docs (id, type, status, path, title, decided_at, last_confirmed, strength, body, file_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      d.id, d.type, d.status, d.path, d.title, d.decidedAt, d.lastConfirmed, d.strength, d.body, d.fileHash,
    );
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
    stale: issues('stale'),
    broken: issues('broken'),
    warnings: loadDocs(ctx.paths).warnings,
  };
}
