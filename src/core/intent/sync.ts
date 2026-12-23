import { gitWriting } from '../code/files.ts';
import type { Db } from '../db/adapter.ts';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DevWikiError, orIfUnreadable } from '../errors.ts';
import { namesUnder, sleep, updateFile } from '../fsx.ts';
import { INTENT_RULES_VERSION, newerFormat } from '../format.ts';
import { approvedDocs, loadApprovals, loadApprovalsGuarded, syncApprovals } from './approvals.ts';
import type { Translate } from '../i18n/index.ts';
import { computeLinks, crowdedSymbols, inWatch, resolveLinks, writeLinks, type CrowdedSymbol } from '../link/links.ts';
import { loadReviews, saveReviews, type Reviewer } from '../link/reviews.ts';
import { countRepeat, pruneSnapshots, recordResolution, snapshotReviewed } from '../link/snapshots.ts';
import type { WikiPaths } from '../paths.ts';
import { broadBodyLinkWarnings, constRefWarnings, extractDocRefs, quotedDrift, resolveRef } from '../wiki/refs.ts';
import { takeCodeReadFailure, unknownCodeNameWarnings } from '../wiki/codeNames.ts';
import { imageState, imageWarnings } from '../wiki/images.ts';
import { localDate } from '../time.ts';
import { DOC_STATUSES, parseCover, type DocStatus, type IntentDoc } from './model.ts';
import type { DocWarning } from './parse.ts';
import { docsFingerprint, loadDocs, missingDoc, type LoadedDocs } from './store.ts';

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
  /** 지금은 읽지 못해 지난번 내용으로 색인한 문서. 옛 캐시에는 없다 */
  kept?: IntentDoc[];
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

/** 마지막 동기화의 문서 경고. 문서를 다시 읽지 않는다 */
export const lastDocWarnings = (db: Db): DocWarning[] => readCacheHead(db)?.warnings ?? [];

/**
 * 이번 동기화를 미루고 마지막 색인으로 답한다. 캐시의 지문을 비워, 다음 동기화가 반드시 다시 계산하게 한다:
 * 코드 색인은 이미 갱신돼 있어, 문서가 그대로면 다음 동기화가 건너뛰고 그 코드의 stale이 끝내 뜨지 않는다
 */
export function deferSync(db: Db): SyncResult {
  const head = readCacheHead(db);
  if (head?.fingerprint) db.run("UPDATE meta SET value = json_set(value, '$.fingerprint', '') WHERE key = ?", CACHE_KEY);
  return resultFromIndex(db, head ?? { fingerprint: '', docs: 0, warnings: [] });
}

/**
 * 기록은 있는데 문서가 없으면 이만큼 기다린 뒤 기록을 정리한다. git stash pop은 검토 기록을 먼저 되돌리고 새 문서는 나중에 되돌리며,
 * 그 사이 몇십 ms는 잠금도 없어 사람이 지운 문서와 똑같아 보인다. 그새 돌아왔으면 쓰기 직전 확인(outdated)이 알아챈다
 */
const GONE_WAIT_MS = 200;

/** 마지막 동기화를 미뤘는가 (deferSync나 쓰기 직전 확인이 지문을 비웠다) */
export const isSyncDeferred = (db: Db): boolean => readCacheHead(db)?.fingerprint === '';

const fingerprintOf = (paths: WikiPaths) => `r${INTENT_RULES_VERSION}:${docsFingerprint(paths)}`;

/**
 * 의도 문서(Markdown 원본)를 인덱스에 반영하고 연결 상태를 다시 계산한다. 코드 인덱스 갱신 뒤에 불러야 해시가 맞는다.
 * 모든 hook이 부르므로 증분으로 한다:
 * - 문서·검토 기록의 지문이 같고 코드도 안 바뀌었으면 아무것도 하지 않는다.
 * - 지문이 같으면 Markdown을 다시 읽지 않고 캐시한 문서로 연결만 다시 계산한다.
 * 캐시에는 읽지 못한 문서 수도 들어 있어, 깨진 문서가 있을 때 검토 기록을 정리하지 않는 규칙(DEC-012)이 그대로 지켜진다.
 */
export function syncIntent(ctx: IntentContext, now: Date, options: SyncOptions = {}): SyncResult {
  // git이 파일을 하나씩 바꾸는 중이면 반쯤 바뀐 문서를 읽지 않는다. 문서를 쓴 뒤의 동기화(codeChanged 없음)는 미루지 않는다:
  // 방금 쓴 것이 색인에 없으면 바로 이어지는 승인 기준점 옮기기가 옛 내용을 기준으로 잡는다
  if (options.codeChanged !== undefined && gitWriting(ctx.paths.root) && readCacheHead(ctx.db)) return deferSync(ctx.db);
  const fingerprint = fingerprintOf(ctx.paths);
  const head = readCacheHead(ctx.db);
  if (head?.fingerprint === fingerprint && options.codeChanged === false) {
    ctx.db.transaction(() => snapshotReviewed(ctx.db, ctx.paths.root));
    // 이 기능 전에 만든 위키: 문서가 바뀌기 전에 기준점을 잡아야, 그 뒤의 직접 수정이 기준점에 묻히지 않는다
    if (!existsSync(ctx.paths.approvals) && !newerFormat(ctx.paths.dir)) syncApprovals(approvalCtx(ctx), approvedDocs(ctx.db), now, false, () => gitWriting(ctx.paths.root));
    return resultFromIndex(ctx.db, head);
  }

  // 문서가 그대로면 캐시한 문서 전체를 쓴다. 머리를 읽은 뒤 다른 프로세스가 캐시를 바꿨으면 지문을 다시 보고, 다르면 문서를 읽는다
  const cache = head?.fingerprint === fingerprint ? readCache(ctx.db) : undefined;
  const docsSame = cache?.fingerprint === fingerprint;
  const loaded: LoadedDocs = docsSame ? cache! : loadDocs(ctx.paths);
  const kept = docsSame ? (cache!.kept ?? []) : lastVersions(ctx.db, loaded);
  const docs = [...loaded.docs, ...kept];
  // 더 새 판이 고친 위키면 읽기만 한다: 모르는 기록을 정리하지도, 검토 기록·승인 기준점을 쓰지도 않는다 (DEC-114)
  const older = newerFormat(ctx.paths.dir) !== null;
  if (!docsSame && !older && loaded.unreadable === 0) {
    const ids = new Set(docs.map(d => d.id));
    // 깨진 기록은 여기서 멈추지 않는다: 승인 기준점만 깨졌으면 문서와 연결은 아래에서 갱신된다
    const records = [() => loadReviews(ctx.paths.reviews), () => loadApprovals(ctx.paths.approvals)].map(read => orIfUnreadable<object>(read, {}));
    if (records.some(r => Object.keys(r).some(id => !ids.has(id)))) sleep(GONE_WAIT_MS);
  }
  // 기록을 쓰기 직전에 본다. 문서를 읽은 뒤 git이 시작했거나 문서가 또 바뀌었으면, 옛 모습을 보고 "사라진 문서"의 기록을 지우게 된다.
  // 잠금을 나중에 본다: 확인과 쓰기 사이가 짧아야 그 틈에 시작한 git이 이 파일을 다시 쓰므로 안전하다
  const outdated = (from: string): boolean => {
    try {
      return fingerprintOf(ctx.paths) !== from || gitWriting(ctx.paths.root);
    } catch {
      return true; // 목록을 읽는 사이에 파일이 사라졌다
    }
  };
  const { rows, reviewsChanged, held } = updateFile(ctx.paths.reviews, () => {
    const reviews = loadReviewsGuarded(ctx);
    const computed = computeLinks(ctx.db, docs, reviews, localDate(now), !older && loaded.unreadable === 0);
    const write = computed.reviewsChanged && !older;
    const saved = write && saveReviews(ctx.paths.reviews, reviews, ctx.t('reviews.header'), () => outdated(fingerprint));
    return { ...computed, reviewsChanged: saved, held: write && !saved };
  });
  // 검토 기록을 방금 썼으면 지문이 바뀌므로, 저장한 뒤의 지문을 캐시에 남긴다. 쓰기를 미뤘으면 비워, 다음 동기화가 건너뛰지 않게 한다
  const stored: DocsCache = { ...loaded, kept, fingerprint: held ? '' : reviewsChanged ? fingerprintOf(ctx.paths) : fingerprint };
  const approved = ctx.db.transaction(() => {
    // 캐시를 읽은 뒤 다른 프로세스가 색인을 옛 브랜치의 문서로 바꿨으면 문서가 그대로여도 다시 쓴다. 건너뛰면 지문만 지금 것이라 틀린 색인이 굳는다
    if (!docsSame || readCacheHead(ctx.db)?.fingerprint !== fingerprint) writeDocsIndex(ctx.db, docs);
    writeLinks(ctx.db, rows);
    pruneSnapshots(ctx.db);
    snapshotReviewed(ctx.db, ctx.paths.root);
    ctx.db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', CACHE_KEY, JSON.stringify(stored));
    return approvedDocs(ctx.db);
  });
  // 머리가 깨진 문서(병합 충돌)는 잠깐 사라진 것으로 보인다. 그동안 기준점을 지우면, 고친 뒤의 본문이 사람 확인 없이 새 기준점이 된다 (DEC-012)
  if (!older && !held && syncApprovals(approvalCtx(ctx), approved, now, loaded.unreadable === 0, () => outdated(stored.fingerprint))) deferSync(ctx.db);
  return {
    docs: loaded.docs.length,
    warnings: loaded.warnings,
    links: rows.length,
    stale: rows.filter(r => r.state === 'stale').length,
    broken: rows.filter(r => r.state === 'broken').length,
  };
}

/**
 * 지금 읽지 못한 문서의 지난번 내용. 병합 충돌이 풀릴 때까지 그 결정이 AI에게서 사라지지 않게 색인에 남긴다.
 * 그 ID를 이제 다른 파일이 쓰면 그쪽을 따른다
 */
function lastVersions(db: Db, loaded: LoadedDocs): IntentDoc[] {
  if (!loaded.lost.length) return [];
  const before = readCache(db);
  const last = new Map([...(before?.docs ?? []), ...(before?.kept ?? [])].map(d => [d.path, d]));
  const ids = new Set(loaded.docs.map(d => d.id));
  return loaded.lost.flatMap(path => last.get(path) ?? []).filter(d => !ids.has(d.id));
}

/**
 * 검토 기록을 읽는다. 파일은 있는데 비어 있고 인덱스에는 기준점이 잡힌 연결이 있으면 멈춘다.
 * 그대로 두면 모든 연결의 기준점을 지금 코드로 다시 잡아 stale과 검토 기록이 조용히 사라진다 (DEC-093).
 * 기준점을 정말 다시 잡으려면 파일을 지우면 된다.
 */
function loadReviewsGuarded(ctx: IntentContext): ReturnType<typeof loadReviews> {
  const reviews = loadReviews(ctx.paths.reviews);
  if (Object.keys(reviews).length || !existsSync(ctx.paths.reviews)) return reviews;
  // 연결된 문서가 모두 사라졌거나 폐기된 커밋으로 옮긴 것이면 지킬 기준점이 없다. 못 읽은 문서가 있으면 알 수 없으므로 색인대로 센다
  const { docs, unreadable } = loadDocs(ctx.paths);
  const kept = new Set(docs.filter(d => d.status === 'accepted' || d.status === 'open').map(d => d.id));
  // 다른 판이나 다른 PC가 마지막 연결을 뺐으면 기록이 비는 것이 맞다. 색인이 아직 옛것일 수 있어, 문서가 지금도 적고 있는 연결만 센다
  const covers = new Set(docs.flatMap(d => d.covers.map(c => `${d.id}\0${c.key}`)));
  const linked = ctx.db
    .all<{ doc_id: string; target: string; source: string }>("SELECT doc_id, target, source FROM links WHERE state != 'broken'")
    .filter(l => unreadable > 0 || (kept.has(l.doc_id) && (l.source !== 'covers' || covers.has(`${l.doc_id}\0${l.target}`)))).length;
  if (linked > 0) throw new DevWikiError('reviews.emptyFile', { file: ctx.paths.reviews, links: linked });
  return reviews;
}

/**
 * 문서나 검토 기록을 쓰기 전에 부른다. 검토 기록이나 승인 기준점이 깨졌으면 쓴 뒤의 동기화가 실패하는데, 쓴 것은 이미 남아 있다:
 * 실패로 답을 받은 AI가 다시 써서 같은 문서가 하나 더 생긴다 (DEC-153). 그래서 아무것도 쓰지 않고 먼저 멈춘다
 */
export function assertRecordsReadable(ctx: IntentContext): void {
  loadReviewsGuarded(ctx);
  loadApprovalsGuarded(approvalCtx(ctx));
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
  const [r] = resolveStaleItems(ctx, [{ docId, ...input }], now);
  if (r!.error) throw r!.error;
  return r!.targets.length;
}

export interface ResolveItem extends ResolveInput {
  docId: string;
}

export interface ResolvedItem {
  docId: string;
  /** 이번에 해소한 연결 대상. 비었으면 stale인 것이 없었다 */
  targets: string[];
  /** 해소한 뒤에도 확인이 필요한 연결. 그사이 바뀐 코드나, 대상을 적지 않아 남긴 값 바뀜 */
  left?: { target: string; drift: boolean }[];
  /** 본문 그대로 거듭 해소돼, 심볼로 좁히라고 이번에 한 번 알릴 파일 연결 */
  repeated?: string[];
  error?: DevWikiError;
}

/** 여러 문서의 stale을 검토 기록 쓰기와 동기화 한 번으로 해소한다. 틀린 항목은 이유와 함께 건너뛴다 */
export function resolveStaleItems(ctx: IntentContext, items: readonly ResolveItem[], now: Date): ResolvedItem[] {
  assertRecordsReadable(ctx);
  const loaded = loadDocs(ctx.paths);
  const checked = items.map(item => {
    try {
      return { item, ...checkResolve(ctx, loaded, item) };
    } catch (e) {
      if (e instanceof DevWikiError) return { item, error: e };
      throw e;
    }
  });
  const today = localDate(now);
  const { reviews, before, resolved } = updateFile(ctx.paths.reviews, () => {
    const reviews = loadReviewsGuarded(ctx);
    // 사라진 문서의 기록은 아래 syncIntent가 확인을 거쳐 정리한다. 여기서 지우면 git이 되돌리는 중인 문서의 메모를 잃는다
    const { rows, reviewsChanged } = computeLinks(ctx.db, loaded.docs, reviews, today, false);
    const before = new Map(checked.map(({ item }) => [item.docId, new Map(Object.entries(reviews[item.docId] ?? {}).map(([key, e]) => [key, { hash: e.hash, unseen: e.reviewed_by === 'ai' && !e.confirmed_at }]))]));
    const hadStale = new Set(rows.filter(r => r.state === 'stale' && r.current !== null).map(r => r.docId));
    const resolved = checked.map(c => {
      if ('error' in c) return [];
      return resolveLinks(rows, reviews, c.item.docId, today, {
        reviewer: c.item.reviewer,
        hadStale: hadStale.has(c.item.docId),
        ...(c.note ? { note: c.note } : {}),
        ...(c.coverKey !== undefined ? { coverKey: c.coverKey } : {}),
      });
    });
    if (reviewsChanged || resolved.some(r => r.length > 0)) saveReviews(ctx.paths.reviews, reviews, ctx.t('reviews.header'));
    return { reviews, before, resolved };
  });
  const repeated = checked.map((): string[] => []);
  // 해소 근거 diff의 앞쪽 판. 동기화의 스냅샷 정리보다 먼저 남겨야 그 판의 내용이 지워지지 않는다
  for (const [i, { item }] of checked.entries()) {
    for (const key of resolved[i]!) {
      const prev = before.get(item.docId)?.get(key);
      const hash = reviews[item.docId]![key]!.hash;
      if (prev === undefined || prev.hash === hash) continue;
      recordResolution(ctx.db, ctx.paths.root, item.docId, key, { prev: prev.hash, next: hash, inherit: item.reviewer === 'ai' && prev.unseen });
      const body = loaded.docs.find(d => d.id === item.docId)!.body;
      if (item.reviewer === 'ai' && countRepeat(ctx.db, item.docId, key, { prev: prev.hash, next: hash, unseen: prev.unseen, body }, now)) repeated[i]!.push(key);
    }
  }
  syncIntent(ctx, now);
  return checked.map((c, i) => ({ docId: c.item.docId, targets: resolved[i]!, ...(repeated[i]!.length ? { repeated: repeated[i]! } : {}), ...('error' in c && c.error ? { error: c.error } : {}) }));
}

function checkResolve(ctx: IntentContext, loaded: LoadedDocs, { docId, ...input }: ResolveItem): { note?: string; coverKey?: string } {
  const note = input.note?.trim();
  if (input.reviewer === 'ai' && !note) throw new DevWikiError('intent.resolveNoteRequired');
  const doc = loaded.docs.find(d => d.id === docId);
  if (!doc) throw missingDoc(loaded, docId);
  // 대상을 틀리게 적으면 "0개 해소"로 끝나 AI가 해소된 줄 안다. covers에 없으면 적힌 목록과 함께 거절한다
  const coverKey = input.coverKey === undefined ? undefined : parseCover(input.coverKey)?.key;
  // 본문에 적은 코드와 값도 이 문서의 연결이라, covers에 없어도 연결 목록에 있으면 받는다
  const linked = (key: string) => doc.covers.some(c => c.key === key) || ctx.db.get('SELECT 1 FROM links WHERE doc_id = ? AND target = ?', docId, key) !== undefined;
  if (input.coverKey !== undefined && (coverKey === undefined || !linked(coverKey))) {
    throw new DevWikiError('intent.resolveNotCovered', { id: docId, target: input.coverKey, covers: doc.covers.map(c => c.key).join(', ') || '-' });
  }
  return { ...(note ? { note } : {}), ...(coverKey !== undefined ? { coverKey } : {}) };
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
  assertRecordsReadable(ctx);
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
  /** 본문에 숫자까지 적은 값 바뀜. stale 수에는 세지 않는다 (DEC-081) */
  drift: LinkIssue[];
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
    if (existsSync(dir)) hash.update(`\n${(dir === paths.root ? readdirSync(dir) : namesUnder(dir)).sort().join('\n')}`);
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
  let loaded: LoadedDocs;
  try {
    loaded = loadDocs(paths);
  } catch (e) {
    // 목록을 읽은 뒤 git이 지운 문서가 있다. 색인과 같이 마지막 동기화의 것으로 답한다
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return lastDocWarnings(db);
  }
  const { warnings, images } = docWarningsChecked(db, paths.root, loaded);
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
    drift: quotedDrift(ctx.db),
    warnings: docWarningsFor(ctx.db, ctx.paths),
    crowded: crowdedSymbols(ctx.db),
  };
}
