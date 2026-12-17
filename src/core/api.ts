// 모든 인터페이스(CLI·MCP·hook·GUI)가 쓰는 단일 진입점. 인터페이스 계층에는 로직을 두지 않는다.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { indexStatus, updateIndex, type IndexStatus, type UpdateOptions, type UpdateSummary } from './code/indexer.ts';
import { DEFAULT_CONFIG, loadConfig, renderConfigTemplate, type Config } from './config/index.ts';
import { Db } from './db/adapter.ts';
import { migrate } from './db/schema.ts';
import { DevWikiError } from './errors.ts';
import { createTranslator, resolveLang, type Lang, type Translate } from './i18n/index.ts';
import { acceptProposal, createDoc, rejectProposal, type DocInput, type WrittenDoc } from './intent/proposals.ts';
import { intentStatus, resolveStale, syncIntent, type IntentStatus, type SyncResult } from './intent/sync.ts';
import { toRepoRelative, wikiPaths, type WikiPaths } from './paths.ts';
import { renderBrief, type Brief } from './render/brief.ts';
import { renderFileContext, type FileContext } from './render/context.ts';
import { searchDocs, type DocHit } from './search.ts';
import { logUsage, type UsageEvent } from './usage/log.ts';

export const INIT_MODES = ['full', 'light', 'code-only'] as const;
export type InitMode = (typeof INIT_MODES)[number];

export interface Wiki {
  root: string;
  paths: WikiPaths;
  config: Config;
  /** 설정 파일에서 무시된 알 수 없는 키 */
  unknownConfigKeys: string[];
  lang: Lang;
  t: Translate;
  db: Db;
  close(): void;
}

/** 대상 프로젝트의 .gitignore와 무관하게 재생성 가능한 산출물이 커밋되지 않도록 .devwiki/ 안에 둔다. */
const WIKI_GITIGNORE = ['index.db', 'index.db-*', 'usage.log', 'sessions/', ''].join('\n');

export interface SkeletonResult {
  created: string[];
  kept: string[];
}

export interface InitResult extends SkeletonResult, RefreshResult {}

/** .devwiki/ 골격을 만들고 첫 전체 스캔과 의도 문서 동기화를 한다. */
export async function initWiki(root: string): Promise<InitResult> {
  const skeleton = createWikiSkeleton(root);
  const wiki = openWiki(root);
  try {
    return { ...skeleton, ...(await refreshWiki(wiki)) };
  } finally {
    wiki.close();
  }
}

/** .devwiki/ 골격만 만든다. 이미 있는 파일은 건드리지 않는다. */
export function createWikiSkeleton(root: string): SkeletonResult {
  const paths = wikiPaths(root);
  const result: SkeletonResult = { created: [], kept: [] };
  // 설정 파일이 아직 없으므로 언어는 환경 변수나 시스템 로캘로 정한다.
  const t = createTranslator(resolveLang(DEFAULT_CONFIG.language));

  mkdirSync(paths.dir, { recursive: true });
  const writeOnce = (file: string, content: string) => {
    if (existsSync(file)) {
      result.kept.push(file);
      return;
    }
    writeFileSync(file, content, 'utf8');
    result.created.push(file);
  };
  writeOnce(paths.config, renderConfigTemplate(t));
  writeOnce(paths.gitignore, WIKI_GITIGNORE);

  const hadDb = existsSync(paths.db);
  const wiki = openWiki(root);
  wiki.close();
  (hadDb ? result.kept : result.created).push(paths.db);
  return result;
}

export type { IndexStatus, UpdateOptions, UpdateSummary };

/** 코드 인덱스를 갱신한다. paths가 없으면 전체 스캔이다. */
export function updateCodeIndex(wiki: Wiki, options: UpdateOptions = {}): Promise<UpdateSummary> {
  return updateIndex({ root: wiki.root, db: wiki.db, exclude: wiki.config.exclude }, options);
}

export function getIndexStatus(wiki: Wiki): IndexStatus {
  return indexStatus(wiki.db);
}

// ── 의도 문서 ──────────────────────────────────────────────

export type { DocHit, DocInput, IntentStatus, SyncResult, WrittenDoc };

const intentCtx = (wiki: Wiki) => ({ paths: wiki.paths, db: wiki.db, t: wiki.t });

export interface RefreshResult {
  code: UpdateSummary;
  intent: SyncResult;
}

/**
 * 코드 인덱스 갱신 → 의도 문서 동기화. stale 판정이 최신 코드 해시를 써야 하므로 이 순서를 지킨다.
 * 코드나 문서가 바뀌었을 때 인터페이스는 이 함수를 부른다.
 */
export async function refreshWiki(wiki: Wiki, options: UpdateOptions = {}): Promise<RefreshResult> {
  const code = await updateCodeIndex(wiki, options);
  return { code, intent: syncIntent(intentCtx(wiki), options.now ?? new Date()) };
}

/** 의도 문서만 다시 읽어 인덱스와 연결 상태를 갱신한다. */
export function syncIntentDocs(wiki: Wiki, now = new Date()): SyncResult {
  return syncIntent(intentCtx(wiki), now);
}

/** 승인이 필요한 종류는 제안으로, 나머지는 바로 기록한다. 기록 후 동기화한다. */
export function writeIntentDoc(wiki: Wiki, input: DocInput, now = new Date()): WrittenDoc {
  const written = createDoc(wiki.paths, input, now);
  syncIntentDocs(wiki, now);
  return written;
}

export function acceptIntentDoc(wiki: Wiki, id: string, now = new Date()): WrittenDoc {
  const written = acceptProposal(wiki.paths, id, now);
  syncIntentDocs(wiki, now);
  return written;
}

export function rejectIntentDoc(wiki: Wiki, id: string, reason: string, now = new Date()): void {
  rejectProposal(wiki.paths, id, reason, now);
  syncIntentDocs(wiki, now);
}

/** stale 연결을 검토 완료로 처리한다. @returns 해소한 연결 수 */
export function resolveStaleLinks(wiki: Wiki, docId: string, coverKey?: string, now = new Date()): number {
  return resolveStale(intentCtx(wiki), docId, now, coverKey);
}

export function searchIntentDocs(wiki: Wiki, query: string, limit?: number): DocHit[] {
  return searchDocs(wiki.db, query, limit);
}

export function getIntentStatus(wiki: Wiki): IntentStatus {
  return intentStatus(intentCtx(wiki));
}

// ── AI에게 주는 텍스트 ──────────────────────────────────────

export type { Brief, FileContext };

export interface ServeOptions {
  /** 렌더링 전에 인덱스를 갱신할지 (기본 true). 증분이라 변경이 없으면 수십 ms다 */
  refresh?: boolean;
  /** 사용 기록에 남길 호출 주체 (mcp, hook, cli 등) */
  source: string;
}

/** 세션 시작 brief. 갱신 → 렌더링 → 사용 기록. */
export async function getBrief(wiki: Wiki, options: ServeOptions): Promise<Brief> {
  if (options.refresh !== false) await refreshWiki(wiki);
  const brief = renderBrief(wiki.db, wiki.t, { tokens: wiki.config.brief.tokens, staleTop: wiki.config.brief.staleTop });
  logUsage(wiki.paths.usageLog, { type: 'brief', source: options.source, tokens: brief.tokens, docs: brief.docIds.length, omitted: brief.omittedDecisions });
  return brief;
}

/** 파일들에 걸린 결정. 그 파일들만 갱신한 뒤 렌더링한다. paths는 루트 기준이거나 절대 경로다. */
export async function getFileContext(wiki: Wiki, paths: readonly string[], options: ServeOptions): Promise<FileContext> {
  const rel = paths.map(p => toRepoRelative(wiki.root, resolve(wiki.root, p)));
  if (options.refresh !== false) await refreshWiki(wiki, { paths: rel });
  const context = renderFileContext(wiki.db, wiki.t, rel);
  logUsage(wiki.paths.usageLog, { type: 'context', source: options.source, files: rel, docs: context.docIds });
  return context;
}

export function recordUsage(wiki: Wiki, event: UsageEvent): void {
  logUsage(wiki.paths.usageLog, event);
}

export function openWiki(root: string): Wiki {
  const paths = wikiPaths(root);
  if (!existsSync(paths.dir)) throw new DevWikiError('wiki.notInitialized', { root });

  const { config, unknownKeys } = loadConfig(paths.config);
  const lang = resolveLang(config.language);
  const db = new Db(paths.db);
  try {
    migrate(db);
  } catch (e) {
    db.close();
    throw e;
  }
  return {
    root,
    paths,
    config,
    unknownConfigKeys: unknownKeys,
    lang,
    t: createTranslator(lang),
    db,
    close: () => db.close(),
  };
}
