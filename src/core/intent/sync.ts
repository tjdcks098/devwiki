import type { Db } from '../db/adapter.ts';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DevWikiError } from '../errors.ts';
import { updateFile } from '../fsx.ts';
import { INTENT_RULES_VERSION, newerFormat } from '../format.ts';
import { syncApprovals } from './approvals.ts';
import type { Translate } from '../i18n/index.ts';
import { computeLinks, crowdedSymbols, inWatch, resolveLinks, writeLinks, type CrowdedSymbol } from '../link/links.ts';
import { loadReviews, saveReviews, type Reviewer } from '../link/reviews.ts';
import { pruneSnapshots, recordResolution, resolutionBase, snapshotReviewed } from '../link/snapshots.ts';
import type { WikiPaths } from '../paths.ts';
import { broadBodyLinkWarnings, constRefWarnings, extractDocRefs, resolveRef } from '../wiki/refs.ts';
import { takeCodeReadFailure, unknownCodeNameWarnings } from '../wiki/codeNames.ts';
import { imageState, imageWarnings } from '../wiki/images.ts';
import { localDate } from '../time.ts';
import { DOC_STATUSES, parseCover, type DocStatus, type IntentDoc } from './model.ts';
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

/** 지문이 같을 때 동기화 결과에 쓰는 캐시의 머리: 지문, 문서 수, 문서 경고 */
interface CacheHead {
  fingerprint: string;
  docs: number;
  warnings: LoadedDocs['warnings'];
}

/**
 * 캐시에서 머리만 꺼낸다. 캐시는 문서 본문까지 담아 수백 KB라, 매 hook·GUI 요청마다 통째로 JS로 파싱하면
 * 문서 200개 저장소에서 4ms쯤 들었다. SQLite의 JSON 함수가 필요한 칸만 꺼내면 1ms쯤이다. 깨진 캐시는 없는 것으로 본다
 */
function readCacheHead(db: Db): CacheHead | undefined {
  const row = db.get<{ fingerprint: unknown; docs: unknown; warnings: unknown }>(
    `SELECT json_extract(value, '$.fingerprint') AS fingerprint, json_array_length(value, '$.docs') AS docs, json_extract(value, '$.warnings') AS warnings
     FROM meta WHERE key = ? AND json_valid(value)`,
    CACHE_KEY,
  );
  if (!row || typeof row.fingerprint !== 'string' || typeof row.docs !== 'number' || typeof row.warnings !== 'string') return undefined;
  return { fingerprint: row.fingerprint, docs: row.docs, warnings: JSON.parse(row.warnings) as CacheHead['warnings'] };
}

/**
 * 의도 문서(Markdown 원본)를 인덱스에 반영하고 연결 상태를 다시 계산한다. 코드 인덱스 갱신 뒤에 불러야 해시가 맞는다.
 * 모든 hook이 부르므로 증분으로 한다:
 * - 문서·검토 기록의 지문이 같고 코드도 안 바뀌었으면 아무것도 하지 않는다.
 * - 지문이 같으면 Markdown을 다시 읽지 않고 캐시한 문서로 연결만 다시 계산한다.
 * 캐시에는 읽지 못한 문서 수도 들어 있어, 깨진 문서가 있을 때 검토 기록을 정리하지 않는 규칙(DEC-012)이 그대로 지켜진다.
 */

const fingerprintOf = (paths: WikiPaths) => `r${INTENT_RULES_VERSION}:${docsFingerprint(paths)}`;

export function syncIntent(ctx: IntentContext, now: Date, options: SyncOptions = {}): SyncResult {
  const fingerprint = fingerprintOf(ctx.paths);
  const head = readCacheHead(ctx.db);
  if (head?.fingerprint === fingerprint && options.codeChanged === false) {
    ctx.db.transaction(() => snapshotReviewed(ctx.db, ctx.paths.root));
    // 이 기능 전에 만든 위키: 문서가 바뀌기 전에 기준점을 잡아야, 그 뒤의 직접 수정이 기준점에 묻히지 않는다
    if (!existsSync(ctx.paths.approvals) && !newerFormat(ctx.paths.dir)) syncApprovals(approvalCtx(ctx), now);
    return resultFromIndex(ctx.db, head);
  }

  // 문서가 그대로면 캐시한 문서 전체를 쓴다. 머리를 읽은 뒤 다른 프로세스가 캐시를 바꿨으면 지문을 다시 보고, 다르면 문서를 읽는다
  const cache = head?.fingerprint === fingerprint ? readCache(ctx.db) : undefined;
  const docsSame = cache?.fingerprint === fingerprint;
  const loaded: LoadedDocs = docsSame ? cache! : loadDocs(ctx.paths);
  // 더 새 판이 고친 위키면 읽기만 한다: 모르는 기록을 정리하지도, 검토 기록·승인 기준점을 쓰지도 않는다 (DEC-114)
  const older = newerFormat(ctx.paths.dir) !== null;
  const { rows, reviewsChanged } = updateFile(ctx.paths.reviews, () => {
    const reviews = loadReviewsGuarded(ctx);
    const computed = computeLinks(ctx.db, loaded.docs, reviews, localDate(now), !older && loaded.unreadable === 0);
    if (computed.reviewsChanged && !older) saveReviews(ctx.paths.reviews, reviews, ctx.t('reviews.header'));
    return { ...computed, reviewsChanged: computed.reviewsChanged && !older };
  });
  // 검토 기록을 방금 썼으면 지문이 바뀌므로, 저장한 뒤의 지문을 캐시에 남긴다.
  const stored: DocsCache = { ...loaded, fingerprint: reviewsChanged ? fingerprintOf(ctx.paths) : fingerprint };
  ctx.db.transaction(() => {
    if (!docsSame) writeDocsIndex(ctx.db, loaded.docs);
    writeLinks(ctx.db, rows);
    pruneSnapshots(ctx.db);
    snapshotReviewed(ctx.db, ctx.paths.root);
    ctx.db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', CACHE_KEY, JSON.stringify(stored));
  });
  if (!older) syncApprovals(approvalCtx(ctx), now);
  return {
    docs: loaded.docs.length,
    warnings: loaded.warnings,
    links: rows.length,
    stale: rows.filter(r => r.state === 'stale').length,
    broken: rows.filter(r => r.state === 'broken').length,
  };
}

/**
 * 검토 기록을 읽는다. 파일은 있는데 비어 있고 인덱스에는 기준점이 잡힌 연결이 있으면 멈춘다.
 * 그대로 두면 모든 연결의 기준점을 지금 코드로 다시 잡아 stale과 검토 기록이 조용히 사라진다 (DEC-093).
 * 기준점을 정말 다시 잡으려면 파일을 지우면 된다.
 */
function loadReviewsGuarded(ctx: IntentContext): ReturnType<typeof loadReviews> {
  const reviews = loadReviews(ctx.paths.reviews);
  if (Object.keys(reviews).length || !existsSync(ctx.paths.reviews)) return reviews;
  const linked = ctx.db.get<{ n: number }>("SELECT count(*) AS n FROM links WHERE state != 'broken'")?.n ?? 0;
  if (linked > 0) throw new DevWikiError('reviews.emptyFile', { file: ctx.paths.reviews, links: linked });
  return reviews;
}

const approvalCtx = (ctx: IntentContext) => ({ db: ctx.db, paths: ctx.paths, header: ctx.t('approvals.header') });

/** 건너뛸 때의 결과. 연결 수는 인덱스에 남아 있는 값으로 센다. */
function resultFromIndex(db: Db, head: CacheHead): SyncResult {
  const count = (state?: string) =>
    db.get<{ n: number }>(`SELECT count(*) AS n FROM links${state ? ' WHERE state = ?' : ''}`, ...(state ? [state] : []))?.n ?? 0;
  return { docs: head.docs, warnings: head.warnings, links: count(), stale: count('stale'), broken: count('broken') };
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
  const doc = loaded.docs.find(d => d.id === docId);
  if (!doc) throw new DevWikiError('intent.notFound', { id: docId });
  // 대상을 틀리게 적으면 "0개 해소"로 끝나 AI가 해소된 줄 안다. covers에 없으면 적힌 목록과 함께 거절한다
  const coverKey = input.coverKey === undefined ? undefined : parseCover(input.coverKey)?.key;
  // 본문에 적은 코드와 값도 이 문서의 연결이라, covers에 없어도 연결 목록에 있으면 받는다
  const linked = (key: string) => doc.covers.some(c => c.key === key) || ctx.db.get('SELECT 1 FROM links WHERE doc_id = ? AND target = ?', docId, key) !== undefined;
  if (input.coverKey !== undefined && (coverKey === undefined || !linked(coverKey))) {
    throw new DevWikiError('intent.resolveNotCovered', { id: docId, target: input.coverKey, covers: doc.covers.map(c => c.key).join(', ') || '-' });
  }
  const today = localDate(now);
  const { reviews, before, resolved } = updateFile(ctx.paths.reviews, () => {
    const reviews = loadReviewsGuarded(ctx);
    const { rows, reviewsChanged } = computeLinks(ctx.db, loaded.docs, reviews, today, loaded.unreadable === 0);
    const before = new Map(Object.entries(reviews[docId] ?? {}).map(([key, e]) => [key, { hash: e.hash, unseen: e.reviewed_by === 'ai' && !e.confirmed_at }]));
    const resolved = resolveLinks(rows, reviews, docId, today, {
      reviewer: input.reviewer,
      ...(note ? { note } : {}),
      ...(coverKey !== undefined ? { coverKey } : {}),
    });
    if (reviewsChanged || resolved > 0) saveReviews(ctx.paths.reviews, reviews, ctx.t('reviews.header'));
    return { reviews, before, resolved };
  });
  // 해소 근거 diff의 앞쪽 판. 동기화의 스냅샷 정리보다 먼저 남겨야 그 판의 내용이 지워지지 않는다
  for (const [key, e] of Object.entries(reviews[docId] ?? {})) {
    const prev = before.get(key);
    if (prev === undefined || prev.hash === e.hash) continue;
    // 사람이 확인하지 않은 AI 해소를 AI가 덮으면, 그 해소가 근거로 삼던 앞쪽 판을 이어받는다. 새로 잡으면 사람이 본 적 없는 변경이 근거에서 빠진다 (DEC-187)
    const seen = input.reviewer === 'ai' && prev.unseen ? resolutionBase(ctx.db, docId, key, prev.hash) : undefined;
    recordResolution(ctx.db, docId, key, seen ?? prev.hash, e.hash);
  }
  syncIntent(ctx, now);
  return resolved;
}

export interface AiResolution {
  docId: string;
  target: string;
  reviewedAt: string;
  note: string | null;
  /** 지금 연결 상태 (해소 뒤 다시 바뀌었으면 stale) */
  state: string | null;
}

/**
 * AI가 해소했고 사람이 아직 확인하지 않은 검토 기록. 최근 것부터.
 * 주요 코드(watch)를 주면 거기에 걸린 것만 준다. 나머지는 기록만 남고 확인을 기다리지 않는다 (DEC-091)
 */
export function aiResolutions(ctx: IntentContext, watch: readonly string[] = []): AiResolution[] {
  const reviews = loadReviews(ctx.paths.reviews);
  const out: AiResolution[] = [];
  for (const [docId, targets] of Object.entries(reviews)) {
    for (const [target, e] of Object.entries(targets)) {
      if (e.reviewed_by !== 'ai' || e.confirmed_at) continue;
      if (watch.length && !inWatch(target, watch)) continue;
      const state = ctx.db.get<{ state: string }>('SELECT state FROM links WHERE doc_id = ? AND target = ?', docId, target)?.state ?? null;
      out.push({ docId, target, reviewedAt: String(e.reviewed_at), note: e.note ?? null, state });
    }
  }
  return out.sort((a, b) => b.reviewedAt.localeCompare(a.reviewedAt) || a.docId.localeCompare(b.docId) || a.target.localeCompare(b.target));
}

export interface ReviewKey {
  docId: string;
  target: string;
}

/**
 * 사람이 AI의 해소를 확인했다고 기록한다. AI 메모는 그대로 둔다.
 * 여러 건이면 모두 AI 해소인지 먼저 확인하고, 하나라도 아니면 아무것도 기록하지 않는다.
 * @returns 새로 확인한 수 (이미 확인한 것은 세지 않는다)
 */
export function confirmResolutions(ctx: IntentContext, keys: readonly ReviewKey[], now: Date): number {
  return updateFile(ctx.paths.reviews, () => {
    const reviews = loadReviews(ctx.paths.reviews);
    const entries = keys.map(({ docId, target }) => {
      const entry = reviews[docId]?.[target];
      if (!entry || entry.reviewed_by !== 'ai') throw new DevWikiError('reviews.notAiResolved', { id: docId, target });
      return entry;
    });
    const fresh = entries.filter(e => !e.confirmed_at);
    for (const e of fresh) e.confirmed_at = localDate(now);
    if (fresh.length) saveReviews(ctx.paths.reviews, reviews, ctx.t('reviews.header'));
    return fresh.length;
  });
}

/**
 * AI의 해소가 맞지 않다고 보고 다시 stale로 돌린다. 기준 해시를 비워 지금 코드와 다르게 만든다.
 * 다음에 누군가 해소하면 그때의 해시가 기준이 된다.
 * 여러 건이면 모두 AI 해소인지 먼저 확인한 뒤 한 번에 쓴다. 일부만 되돌려진 채 실패하지 않게 하기 위해서다.
 * @returns 되돌린 수 (같은 키는 한 번)
 */
export function reopenResolutions(ctx: IntentContext, keys: readonly ReviewKey[], now: Date): number {
  const unique = [...new Map(keys.map(k => [`${k.docId}\0${k.target}`, k])).values()];
  updateFile(ctx.paths.reviews, () => {
    const reviews = loadReviews(ctx.paths.reviews);
    for (const { docId, target } of unique) {
      const entry = reviews[docId]?.[target];
      if (!entry || entry.reviewed_by !== 'ai') throw new DevWikiError('reviews.notAiResolved', { id: docId, target });
    }
    for (const { docId, target } of unique) reviews[docId]![target] = { hash: '', reviewed_at: localDate(now) };
    saveReviews(ctx.paths.reviews, reviews, ctx.t('reviews.header'));
  });
  syncIntent(ctx, now);
  return unique.length;
}

function writeDocsIndex(db: Db, docs: readonly IntentDoc[]): void {
  db.run('DELETE FROM intent_docs');
  db.run('DELETE FROM fts_docs');
  db.run('DELETE FROM doc_refs');
  for (const d of docs) {
    db.run(
      `INSERT INTO intent_docs (id, type, status, path, title, decided_at, last_confirmed, strength, body, file_hash, covers, parent, implementation, supersedes, plan, applicability, aliases, codeless)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      d.id, d.type, d.status, d.path, d.title, d.decidedAt, d.lastConfirmed, d.strength, d.body, d.fileHash, JSON.stringify(d.covers),
      d.parent, d.implementation, d.supersedes, d.milestone ? JSON.stringify(d.milestone) : null,
      d.applicability.length ? JSON.stringify(d.applicability) : null,
      d.aliases.length ? JSON.stringify(d.aliases) : null,
      d.codelessConfirmed,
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
  /** 서로 다른 문서가 많이 직접 건 심볼 (기능이 몰린 코드) */
  crowded: CrowdedSymbol[];
}

/**
 * 문서 자체의 경고와 본문 값 인용 경고 (색인과 코드 파일이 필요해 loadDocs 밖에서 더한다).
 * 동기화 결과(SyncResult)의 경고에는 넣지 않는다. 동기화는 편집마다 hook에서 돌아 코드 파일을 읽을 여유가 없다.
 */
export function docWarnings(db: Db, root: string, loaded: LoadedDocs): DocWarning[] {
  return docWarningsChecked(db, root, loaded).warnings;
}

/** 경고와 함께, 그림 검사가 확인한 저장소 경로를 준다 (그 파일들은 색인 밖일 수 있어 캐시 열쇠에 따로 넣는다) */
function docWarningsChecked(db: Db, root: string, loaded: LoadedDocs): { warnings: DocWarning[]; images: string[] } {
  const images = imageWarnings(root, loaded.docs);
  return {
    warnings: [...loaded.warnings, ...constRefWarnings(db, root, loaded.docs), ...unknownCodeNameWarnings(db, root, loaded.docs), ...broadBodyLinkWarnings(db, loaded.docs), ...images.warnings],
    images: images.checked,
  };
}

const warningsCache = new WeakMap<Db, { key: string; images: string[]; imageState: string; warnings: DocWarning[] }>();

/**
 * 문서 경고의 입력 열쇠: 문서·검토 기록의 지문, 색인 파일의 경로·해시와 추출 규칙 판, 색인 제외 목록, 루트와 .devwiki 아래 파일 이름.
 * 경고는 이것들로만 정해진다(시각·설정을 보지 않는다). 그래서 열쇠가 같으면 지난 결과를 그대로 쓴다
 */
function warningsKey(db: Db, paths: WikiPaths): string {
  const hash = createHash('sha1').update(fingerprintOf(paths));
  for (const key of ['extractor_version', 'index_exclude']) hash.update(`\n${db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)?.value ?? ''}`);
  for (const r of db.all<{ path: string; hash: string }>('SELECT path, hash FROM files ORDER BY path')) hash.update(`\n${r.path}\0${r.hash}`);
  // 코드 이름 검사가 이 파일 이름들도 코드에 있는 이름으로 본다 (codeNames.ts의 baseNames)
  for (const dir of [paths.root, join(paths.root, '.devwiki')]) {
    if (existsSync(dir)) hash.update(`\n${(readdirSync(dir, { recursive: dir !== paths.root }) as string[]).sort().join('\n')}`);
  }
  return hash.digest('hex');
}

/**
 * docWarnings를 입력이 그대로면 다시 계산하지 않는다. 경고는 GUI의 개요·현황·할 일마다 쓰여, 매번 문서를 읽고
 * 본문 코드 이름을 코드와 맞추면 문서 200개 저장소에서 요청마다 40ms쯤 들었다. 돌려준 값은 사본이다
 */
export function docWarningsFor(db: Db, paths: WikiPaths): DocWarning[] {
  const key = warningsKey(db, paths);
  const hit = warningsCache.get(db);
  if (hit?.key === key && hit.imageState === imageState(paths.root, hit.images)) return structuredClone(hit.warnings);
  takeCodeReadFailure(db);
  const { warnings, images } = docWarningsChecked(db, paths.root, loadDocs(paths));
  if (takeCodeReadFailure(db)) warningsCache.delete(db);
  else warningsCache.set(db, { key, images, imageState: imageState(paths.root, images), warnings: structuredClone(warnings) });
  return warnings;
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
    warnings: docWarningsFor(ctx.db, ctx.paths),
    crowded: crowdedSymbols(ctx.db),
  };
}
