// 모든 인터페이스(CLI·MCP·hook·GUI)가 쓰는 단일 진입점. 인터페이스 계층에는 로직을 두지 않는다.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { ensureLine, existsLocal, guardWikiLinks, guardWikiReads, leadsOutside, NetworkLinkError, offDisk, realpathLocal, updateFile, writeFileAtomic } from './fsx.ts';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { readUserSettings, writeUserSettings } from './home.ts';
import { diskCase, indexStatus, indexUntrackedFolders, rulesNewer, scanGaveUp, untouchedIndex, updateIndex, type IndexStatus, type UpdateOptions, type UpdateSummary } from './code/indexer.ts';
import { readDiskPath, readSource, readUntrackedSource, type SourceFile } from './code/source.ts';
import { findUsages, type UsageResult } from './code/usages.ts';
import { findCalls, type CallResult } from './code/calls.ts';
import { callNeighbors, type CallNeighbors } from './code/callGraph.ts';
import { docsAt, renderCandidates, renderSymbolRefs, resolveRefTarget } from './render/symbolRefs.ts';
import { BOOTSTRAP_PARTS, TASK_KINDS, countTasks, enqueue, findTask, loadTasks, nextTask, saveTasks, type BootstrapPart, type Task, type TaskKind, type TaskSource } from './tasks/queue.ts';
import { acceptExplanations, currentExplanationHash, explainedHashes, explanationsOfFile, isUnreviewed, loadExplanations, renderExplainTask, saveExplanations, selectExplainTargets, staleExplainTargets, type Explanations } from './tasks/explain.ts';
import { acquireRunLock, explainRequest, requestTokens } from './tasks/run.ts';
import { acceptAliases, DOC_KEY, mergeAliases, renderAliasTask, selectAliasTargets, TERM_KEY } from './tasks/alias.ts';
import { effectiveModel, loadProvider, type ExplainRequest, type LlmModel, type LlmProvider, type LlmUsage } from './llm/provider.ts';
import { FORMAT_FILE, formatFile, hasConflictMarkers, newerFormat } from './format.ts';
import { keyStatus, removeKey, saveKey, type KeyStatus, type KeyStoreOptions } from './llm/keystore.ts';
import { bootstrapParts, renderBootstrapTask, topicTaskInputs } from './tasks/bootstrap.ts';
import { cacheGlossary, loadGlossary, missingTerms, removeTerm, renderTerms, saveGlossary, setTerm, termsIn, termLocations, untermedNames, type Glossary, type TermEntry, type TermLocation } from './glossary/glossary.ts';
import { bodyCodeNames, codeNameChecker } from './wiki/codeNames.ts';
import { dirDeps, dirGraph, dirGraphFiles, fileDeps, packageGraph, packageList, type DirDeps, type DirGraph, type FileDeps, type PackageGraph, type PackageList, type PackageView } from './code/deps.ts';
import { loadPackages } from './code/packages.ts';
import { adoptReviewTexts, changedParts, REPEAT_RESOLVES, resolutionDiff, reviewDiff, type ReviewDiff } from './link/snapshots.ts';
import { searchCodeText, type TextSearch, type TextSearchOptions } from './code/grep.ts';
import { codeActivity, fileBlame, lastCodeChanges, recentInDir, symbolChangesOfTexts, symbolHistory, symbolPatch, symbolRangesOfText, workingLineChanges, workingSymbolCounts, type LineChanges, type SymbolCommit, type WorkingSymbolCounts, symbolChanges, type SymbolChanges, type CodeActivity, type FileBlame, type LastCodeChange } from './code/history.ts';
import { fileCommitPatch, fileHistory, workingChanges, workingPatch, type FileHistory, type FilePatch, type WorkingChanges } from './code/history.ts';
import { errorLines, isWasmDeath, loadParsers, withTree } from './code/parser.ts';
import { parseLangOf } from './code/lang.ts';
import { languageById } from './code/languages/index.ts';
import { DEFAULT_CONFIG, LLM_EFFORTS, LLM_PROVIDERS, loadConfig, renderConfigTemplate, writeConfigSection, type Config, type LoadedConfig, type PushMode } from './config/index.ts';
import type { Db } from './db/adapter.ts';
import { mergeOwnIndexes, openIndex } from './db/open.ts';
import { DevWikiError, isUnreadableFile, orIfUnreadable } from './errors.ts';
import { createTranslator, LANGS, resolveLang, type Lang, type LangSetting, type Translate } from './i18n/index.ts';
import { acceptProposal, createDoc, rejectProposal, type DocInput, type WrittenDoc } from './intent/proposals.ts';
import { aiResolutions, assertRecordsReadable, confirmResolutions, docWarnings, deferSync, docWarningsFor, intentStatus, isSyncDeferred, lastDocWarnings, reopenResolutions, resolveStale, resolveStaleItems, syncIntent, type AiResolution, type IntentStatus, type ResolveInput, type ResolveItem, type ResolvedItem, type ReviewKey, type SyncResult } from './intent/sync.ts';
import { inGraph, wikiGraph, type WikiGraph } from './wiki/graph.ts';
import { localDate } from './time.ts';
import { toRepoRelative, wikiPaths, type WikiPaths } from './paths.ts';
import { brokenFilesText, brokenKeys, lastSeenHead, NOTICE_ITEMS_MAX, onAfterEdit, onBrokenFiles, onCommits, markSessionStarted, onAgentCompacted, onBeforeEdit, onBeforeShell, onCodeNamesRemoved, onDocEdited, onFilesChanged, onPrompt, onRead, onSessionStart, onStop, unhandledCommits, type BrokenFile, type EditTarget, type PushAction, type PushContext } from './push/push.ts';
import { looksLikeWrite, mentionedPaths } from './push/shell.ts';
import { editsSince, loadSession, pruneSessions, updateSession } from './push/session.ts';
import { addRequest, closeRequest, loadArchived, loadRequests, reopenRequest, type Closer, type RequestItem } from './requests/requests.ts';
import { listReports, loadReport, writeReport, type Report as WikiReport, type ReportInput, type ReportSummary } from './report/report.ts';
import { excludeFilter, gitChangedFiles, gitStatusAtAsync, gitTrackedFiles, gitWriting, globEscape, isExcluded, listFiles, matchesPattern, untrackedFolderOf } from './code/files.ts';
import { broadCover, coverIssue, coversPath, keepSameContent, pairSameContent, targetHash, type BroadCover, type CoverIssue } from './link/links.ts';
import type { Change, TextEdit } from './link/near.ts';
export {
  devwikiHome,
  findProject,
  GUI_PORT_MAX,
  GUI_PORT_MIN,
  HUB_PORT,
  hubAccessLogFile,
  hubCli,
  byRecentUse,
  isWikiRoot,
  parentWikiRoot,
  listProjects,
  markProjectUsed,
  portForKey,
  REMOTE_PORT_MAX,
  REMOTE_PORT_MIN,
  projectGuiPort,
  registerProject,
  registerRemote,
  remoteRoot,
  rootKey,
  setHubCli,
  unregisterProject,
  type RegisteredProject,
  type RemoteInfo,
} from './registry.ts';
export { DOC_ASSETS_DIR, DOC_IMAGE_TYPES } from './wiki/images.ts';
export { CROWDED_SYMBOL_DOCS, describeBroadCover, describeCoverIssue, type BroadCover, type CoverIssue, type CrowdedSymbol } from './link/links.ts';
export { envEndpoint, windowsPowerShellEnv } from './llm/keystore.ts';
export { activateVersion, currentVersion, installVersion, isVersion, launcherEntry, nodeBelowRequired, nodeEntry, RELEASE_REPO, releaseAssetUrl, versionCli, versionPaths, type InstallVersionResult, type VersionPaths } from './versions.ts';
export { checkForUpdate, compareVersions, installedVersions, KEEP_VERSIONS, pickLatest, pruneVersions, readUpdateState, setAutoCheck, UPDATE_CHECK_INTERVAL_MS, updateCheckDue, type ReleaseInfo, type UpdateState } from './updates.ts';
export { ensureLine, existsLocal, insideRepo, leadsOutside, readJsonFile, writeFileAtomic } from './fsx.ts';
export { committable } from './code/files.ts';
export { realInside } from './code/source.ts';
export { ACCESS_LOG_MAX_BYTES, appendAccessLog, formatAccessLine, readAccessLog, type AccessEntry, type AccessKind } from './usage/access.ts';
import { readAccessLog } from './usage/access.ts';
import { findProject, hubAccessLogFile, isWikiRoot, parentWikiRoot, registerProject } from './registry.ts';
import { updateDocFile } from './intent/doclog.ts';
import { ALIAS_TYPES, cleanAliases, CODELESS_TYPES, coverScope, ENDED_STATUSES, NARRATIVE_TYPES, NARRATIVE_TYPES_SQL, parseCover, STRUCTURE_PREFIX, TYPE_INFO, type CoverTarget, type DocStatus, type DocType } from './intent/model.ts';
import { renderBrief, type Brief } from './render/brief.ts';
import { renderFileContext, SHOULD_CHARS_MAX, type FileContext } from './render/context.ts';
import { searchCode, searchDocs, searchGlossary, searchRecords, similarTargets, type CodeHit, type DocHit, type RecordHit, type TermHit } from './search.ts';
import { INCIDENT_KINDS, logUsage, type IncidentKind, type UsageEvent } from './usage/log.ts';
import { watchWiki as watchWikiFiles, type WikiWatch } from './watch.ts';
import { renderWikiPage } from './render/page.ts';
import { activityFeed, decisionLog, docTimeline, frontmatterOf, rejectionOf, type Timeline, type TimelineEvent } from './wiki/timeline.ts';
import { bodyHash, codeEntryStats, codeGaps, codeView, decisionList, describes, folderLinks, linksByFile, type CodeUntrackedView, docEdits, docGitStatus, docTable, git, gitAsync, pageExtras, recentPagesStatus, recentPages, topicsOfFiles, topicTreeOf, type CodeDirView, type CodeEntryStats, type CodeFileView, type CodeGapsView, type DecisionRow, type DocRow, type PageExtras, type RecentPage } from './wiki/page.ts';
import type { TreeNode } from './wiki/tree.ts';
export { gitAt } from './wiki/page.ts';
import { applyMigration, planFile, planMigration, readPlan, renderPlan, type MigratePlan, type MigrateResult } from './wiki/migrate.ts';
import { loadDocs, missingDoc } from './intent/store.ts';
import { clipText, estimateTokens, summaryOf } from './render/text.ts';
import {
  aiReconfirm,
  decideArea,
  keepDecision,
  reconfirmBriefLines,
  reconfirmStatus,
  requestRevise,
  retireDecision,
  reviewAiRecord,
  submitTriage,
  triageBatch,
  type AiAction,
  type AiRecord,
  type LifecycleCtx,
  type QueueItem,
} from './lifecycle/reconfirm.ts';
import { adoptApprovedTexts, approvalChanges, confirmApprovalChange, forgetApprovals, hasApprovalChange, loadApprovalsGuarded, rebaseApproval, revertApprovalChange, withoutLogs, type ApprovalChange } from './intent/approvals.ts';
import { changeLinks, loadLinkProposals, needsLinkApproval, planAccept, takeLinkProposal, writeCovers, type LinkChangeInput, type LinkProposal } from './intent/linkProposals.ts';
import { guideDecisions, isLinkedFile, renderFallback, writeFallbackFile } from './render/fallback.ts';
import { confirmMilestone, currentMilestoneId, milestoneRows, updateMilestone, type MilestoneRow, type MilestoneUpdate } from './intent/milestones.ts';
import type { MilestoneProgress } from './intent/model.ts';
import { isUnreadable, type DocWarning } from './intent/parse.ts';
import { computeReport, modeAt, parsePeriodBound, readUsage, THRESHOLDS, type CurrentState, type Period, type Report } from './usage/report.ts';

export const INIT_MODES = ['full', 'light', 'code-only'] as const;
export type InitMode = (typeof INIT_MODES)[number];

export interface Wiki {
  root: string;
  paths: WikiPaths;
  config: Config;
  /** 설정 파일에서 무시된 알 수 없는 키 */
  unknownConfigKeys: string[];
  /** config를 읽을 때의 설정 파일 시각·크기. 다른 프로세스가 고치면 달라져 다시 읽는다 (syncConfig) */
  configStamp?: string;
  /** 설정 파일을 읽지 못해 마지막으로 읽은 설정으로 도는 중이면 그 이유 (configErrorNotice가 알린다) */
  configError?: string;
  lang: Lang;
  t: Translate;
  db: Db;
  /**
   * 코드 전체 확인을 요청마다 하지 않고 따로(주기적으로·버튼으로) 한다. GUI 서버가 켠다. 켜져 있으면 refreshWiki는
   * 경로를 받지 않은 호출에서 코드 확인을 건너뛰고 문서만 맞춘다. 파일이 많은 저장소에서 페이지마다 몇 초씩 걸렸다
   */
  deferCodeScan?: boolean;
  /** 마지막 갱신에서 형식이 깨져 읽지 못한 상태 파일 (절대 경로). 실패하지 않고 마지막 색인으로 답한 것이라, 이 목록으로 알린다 */
  broken?: Set<string>;
  /** MCP 결과에 이미 알린 읽지 못한 위키 파일 (brokenFilesNotice) */
  toldBroken?: Set<string>;
  /** 이 위키에서 마지막으로 줄 선 색인 갱신. 갱신이 중간에 양보하므로 겹쳐 돌지 않게 줄을 세운다 */
  indexQueue?: Promise<unknown>;
  close(): void;
}

/** 대상 프로젝트의 .gitignore와 무관하게 재생성 가능한 산출물이 커밋되지 않도록 .devwiki/ 안에 둔다. */
// *.lock·*.tmp: 상태 파일을 저장하는 동안만 생기는 잠금·임시 파일 (DEC-093)
const WIKI_GITIGNORE = ['index.db', 'index.db-*', 'usage.log', 'access.log*', 'sessions/', 'reports/', 'tasks.yaml', '*.lock', '*.tmp', ''].join('\n');

export interface SkeletonResult {
  created: string[];
  kept: string[];
}

export interface InitResult extends SkeletonResult, RefreshResult {
  /** 관리 구역을 쓴 AI 지시 파일 (루트 기준) */
  fallback: string[];
  /** 저장소 밖을 가리키는 링크라 쓰지 않은 AI 지시 파일 */
  fallbackOutside: string[];
  /** 저장소 안의 다른 파일로 가는 링크라 쓰지 않은 AI 지시 파일 */
  fallbackLinked: string[];
}

/**
 * .devwiki/ 골격을 만들고 첫 전체 스캔과 의도 문서 동기화를 한다.
 * 같은 저장소의 위쪽 폴더에 위키가 있으면 멈춘다: 모르고 하나 더 만들면 그 위키의 결정이 여기서 보이지 않는다.
 * 일부러 따로 만들 때(모노레포의 패키지 등)는 nested를 준다
 */
export async function initWiki(root: string, options: { nested?: boolean } = {}): Promise<InitResult> {
  guardWikiReads(root);
  if (!options.nested && !isWikiRoot(root)) refuseNested(root);
  // 정해진 언어를 적어 둔다. auto로 두면 커밋하는 AGENTS.md가 사람마다 다른 언어로 번갈아 바뀐다
  const skeleton = createWikiSkeleton(root, resolveLang(DEFAULT_CONFIG.language));
  const wiki = openWiki(root);
  try {
    const refreshed = await refreshWiki(wiki);
    return { ...skeleton, ...refreshed, fallback: syncFallbackFiles(wiki), fallbackOutside: outsideFallbackFiles(wiki), fallbackLinked: linkedFallbackFiles(wiki) };
  } finally {
    wiki.close();
  }
}

function refuseNested(root: string): void {
  const parent = parentWikiRoot(root);
  if (parent) throw new DevWikiError('init.parentExists', { parent });
}

/** .devwiki/ 골격만 만든다. 이미 있는 파일은 건드리지 않는다. language는 새 설정 파일에 적을 언어다 (기본 auto) */
export function createWikiSkeleton(root: string, language?: LangSetting): SkeletonResult {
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
    writeFileAtomic(file, content);
    result.created.push(file);
  };
  writeOnce(paths.config, renderConfigTemplate(t, language));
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
  // 갱신은 파일을 확인하는 동안 양보한다(INDEX_YIELD_MS). 그 틈에 같은 위키의 다른 갱신이 끼면 처음에 읽은 기록으로 덮어쓸 수 있어, 한 번에 하나씩 돌린다
  const rewriting = (write: () => void, changed: readonly string[]) => {
    const explanations = loadExplanations(wiki.paths.explanations);
    keepSameContent(wiki.db, write, changed, () => explainedHashes(wiki.db, explanations));
  };
  const run = (wiki.indexQueue ?? Promise.resolve()).then(() => updateIndex({ root: wiki.root, db: wiki.db, exclude: indexExclude(wiki) }, { rewriting, ...options }));
  wiki.indexQueue = run.catch(() => undefined);
  return run;
}

/**
 * 색인과 hook이 다루지 않는 경로: 설정의 제외에 파일 폴백의 지시 파일을 더한다.
 * 지시 파일은 DevWiki가 문서를 쓸 때 고치므로, 색인하면 그 직후의 hook이 셸이 바꾼 파일로 잡아 회고를 요구한다 (DEC-103)
 */
const indexExclude = (wiki: Wiki): string[] => [...wiki.config.exclude, ...wiki.config.fallback.files];

/** 더 새 판이 index.db의 스키마를 올려 이 판이 따로 쓰는 색인 (루트 기준 경로). index.db를 쓰면 null */
export const ownIndex = (wiki: Wiki): string | null => (wiki.db.path === wiki.paths.db ? null : toRepoRelative(wiki.root, wiki.db.path));

export function getIndexStatus(wiki: Wiki): IndexStatus {
  return indexStatus(wiki.db);
}

// ── 의도 문서 ──────────────────────────────────────────────

export type { DocHit, DocInput, IntentStatus, ResolvedItem, ResolveInput, SyncResult, WrittenDoc };

const intentCtx = (wiki: Wiki) => ({ paths: wiki.paths, db: wiki.db, t: wiki.t });
const approvalCtx = (wiki: Wiki) => ({ paths: wiki.paths, db: wiki.db, header: wiki.t('approvals.header') });

export interface RefreshResult {
  code: UpdateSummary;
  intent: SyncResult;
}

/**
 * 코드 인덱스 갱신 → 의도 문서 동기화. stale 판정이 최신 코드 해시를 써야 하므로 이 순서를 지킨다.
 * 코드나 문서가 바뀌었을 때 인터페이스는 이 함수를 부른다.
 */
export async function refreshWiki(wiki: Wiki, options: UpdateOptions & { scanCode?: boolean; fromHook?: boolean } = {}): Promise<RefreshResult> {
  // 떠 있는 동안 받은 커밋(git pull)이 문서 폴더를 밖으로 가는 링크로 바꿀 수 있다
  guardWikiReads(wiki.root);
  syncConfig(wiki);
  const deferred = wiki.deferCodeScan === true && options.paths === undefined && options.scanCode !== true;
  // 더 새 판이 만든 색인이면 읽기만 한다. 옛 규칙으로 고쳐 쓰면 새 판의 hook이 바뀌지 않은 연결까지 바뀌었다고 알린다 (DEC-114).
  // 옛 판으로 일부러 되돌린 위키(format.yaml까지)는 전체 확인이 옛 규칙으로 다시 만든다. 따로 둔 색인은 이 판만 쓰므로 언제나 고친다
  const readOnly = ownIndex(wiki) === null && rulesNewer(wiki.db) && (options.paths !== undefined || newerFormat(wiki.paths.dir) !== null);
  const code = readOnly || deferred ? untouchedIndex(wiki.db) : await updateCodeIndex(wiki, options);
  // git이 작업 트리를 바꾸는 동안의 검토 기록은 잠깐 옛것일 수 있다. 그것에 맞춰 옮기면 지금 기록의 근거를 빠뜨린다 (DEC-220)
  if (code.full && !code.gaveUp && !gitWriting(wiki.root)) mergeOwnIndexes(wiki.db, wiki.paths.db, options.now ?? new Date(), from => adoptRecords(wiki, from));
  // 코드가 안 바뀌었으면, 의도 문서도 그대로일 때 동기화를 건너뛴다 (매 hook의 고정 비용을 줄이기 위해)
  const codeChanged = code.changed + code.removed > 0;
  await waitForGit(wiki.root);
  wiki.broken = new Set();
  const intent = syncOrLast(wiki, () => syncIntent(intentCtx(wiki), options.now ?? new Date(), { codeChanged }), options.fromHook);
  if (!cacheGlossary(wiki.db, wiki.paths.glossary)) wiki.broken.add(wiki.paths.glossary);
  return { code, intent };
}

/** 따로 둔 색인에만 있는 기록을 지금 색인으로 옮긴다. 하나라도 실패하면 모두 되돌리고 다음 전체 확인이 다시 한다 (mergeOwnIndexes) */
function adoptRecords(wiki: Wiki, from: Db): void {
  assertRecordsReadable(intentCtx(wiki));
  // 앞서 다시 볼 것으로 판정한 연결이 그대로인 것으로 드러날 수 있다. 옮긴 것과 함께 적어, 동기화 전에 프로세스가 끝나도 다음이 다시 본다
  deferSync(wiki.db);
  const explanations = loadExplanations(wiki.paths.explanations);
  pairSameContent(wiki.db, from, db => explainedHashes(db, explanations));
  adoptReviewTexts(wiki.db, from, wiki.paths.reviews);
  adoptApprovedTexts(approvalCtx(wiki), from);
  // 그 판이 먼저 본 폴더다. 두면 이미 있던 폴더를 새 영역으로 묻는다
  for (const d of from.all<{ path: string; first_seen: string }>('SELECT path, first_seen FROM dirs')) wiki.db.run('UPDATE dirs SET first_seen = ? WHERE path = ? AND first_seen > ?', d.first_seen, d.path, d.first_seen);
}

/**
 * git status도 index.lock을 10ms쯤 쥔다. 다른 도구가 부른 git status와 겹쳤다고 바로 미루면 편집 뒤 hook이 그 편집의 stale을 놓친다.
 * 이만큼 기다려도 남아 있으면 브랜치 이동처럼 오래 걸리는 일로 보고 syncIntent가 동기화를 미룬다
 */
const GIT_WAIT_MS = 100;

async function waitForGit(root: string): Promise<void> {
  for (const until = Date.now() + GIT_WAIT_MS; gitWriting(root) && Date.now() < until; ) await new Promise(done => setTimeout(done, 10));
}

/**
 * 동기화한다. 검토 기록·승인 기준점의 형식이 깨져 있으면(병합 충돌 표시 등) 실패하지 않고 마지막 색인으로 답하며, 그 파일을 wiki.broken에 적는다.
 * 문서 목록을 읽는 사이에 파일이 사라졌을 때도(git이 막 바꾸기 시작했다) 마지막 색인으로 답한다.
 * 읽기 전의 갱신에만 쓴다. 문서를 쓴 뒤의 동기화(syncAfterWrite)는 색인에 반영됐는지가 결과라 그대로 실패한다
 * @param fromHook 빈 검토 기록(다른 자리에서는 되살리라는 오류로 멈춘다, DEC-093)과 풀리지 않는 잠금(죽은 프로세스가 남긴 것 등)에도 마지막 색인으로 답한다.
 *   hook이 실패하면 결정이 하나도 가지 않고, 오류를 보일 자리도 다시 불러 줄 쪽도 없다
 */
function syncOrLast(wiki: Wiki, sync: () => SyncResult, fromHook = false): SyncResult {
  try {
    return sync();
  } catch (e) {
    const hookKey = fromHook && e instanceof DevWikiError ? e.key : undefined;
    const unreadable = isUnreadableFile(e) || hookKey === 'reviews.emptyFile';
    if (unreadable) noteBroken(wiki, e as DevWikiError);
    // 실패로 알리더라도 다음 동기화는 다시 계산하게 한다. 코드 색인은 이미 갱신돼, 그냥 던지면 그 코드의 stale이 끝내 뜨지 않는다
    const deferred = deferSync(wiki.db);
    if (!unreadable && (e as NodeJS.ErrnoException).code !== 'ENOENT' && hookKey !== 'fs.lockTimeout') throw e;
    return deferred;
  }
}

/** 읽지 못한 파일을 알림 목록에 적는다 */
const noteBroken = (wiki: Wiki, e: DevWikiError): void => void (wiki.broken ??= new Set()).add(String(e.params['file']));

/** 결정과 함께 보일 부가 정보를 읽는다. 파일이 깨졌으면 other로 보되, 조용히 빠지지 않게 그 파일을 알림 목록에 적는다 */
const orIfBroken = <T, U = T>(wiki: Wiki, read: () => T, other: U): T | U => orIfUnreadable(read, other, e => noteBroken(wiki, e));

/** 다시 확인할 범위 (GUI의 ↻): 코드 경로(폴더·파일, 빈 문자열은 루트) 하나나, 문서 하나가 연결한 코드 */
export type RefreshScope = { code: string } | { doc: string };

/**
 * 범위 안의 파일만 다시 확인한다. 범위 밖 변경은 GUI 서버의 주기 확인이 잡는다.
 * 폴더는 지금 디스크의 파일과 색인에 있던 파일을 합쳐 넘겨, 새로 생긴 파일과 지운 파일도 잡는다. 루트는 전체 확인이다.
 */
export function refreshScope(wiki: Wiki, scope: RefreshScope): Promise<RefreshResult> {
  const paths = scopePaths(wiki, scope);
  return refreshWiki(wiki, paths === undefined ? { scanCode: true } : { paths });
}

/** 범위가 다루는 파일 경로. 루트면 undefined(전체) */
function scopePaths(wiki: Wiki, scope: RefreshScope): string[] | undefined {
  let known: string[] | undefined;
  const files = () => (known ??= [...new Set([...listFiles(wiki.root, indexExclude(wiki)), ...wiki.db.all<{ path: string }>('SELECT path FROM files').map(r => r.path)])]);
  const under = (path: string) => files().filter(f => f === path || f.startsWith(`${path}/`));
  if ('code' in scope) {
    const clean = scope.code.replace(/^\/+|\/+$/g, '');
    return clean ? under(clean) : undefined;
  }
  const out = new Set<string>();
  for (const l of wiki.db.all<{ target_kind: string; target: string }>('SELECT target_kind, target FROM links WHERE doc_id = ?', scope.doc)) {
    const { path, isGlob } = coverScope(l.target_kind, l.target);
    for (const f of isGlob ? files().filter(f => matchesPattern(f, path)) : under(path)) out.add(f);
  }
  return [...out];
}

/** 의도 문서만 다시 읽어 인덱스와 연결 상태를 갱신한다. */
export function syncIntentDocs(wiki: Wiki, now = new Date()): SyncResult {
  const result = syncIntent(intentCtx(wiki), now);
  // 지시 파일의 방향 요약도 함께 맞춘다. 문서를 쓰는 동작은 못 써도 넘어가는 syncAfterWrite를 쓴다
  syncFallbackFiles(wiki);
  return result;
}

/**
 * 위키 파일을 쓴 뒤의 동기화. 쓰기는 이미 끝났으므로, 다른 DevWiki 작업(GUI 서버·hook 등)이 검토 기록 잠금을 쥐고 있어
 * 동기화만 못 한 경우는 실패로 돌려주지 않는다. 실패로 돌려주면 다시 시도해 같은 문서가 하나 더 생긴다 (REQ-117).
 * 문서 지문이 바뀌었으니 다음 동기화(hook·GUI·update)가 반영한다.
 * @returns 동기화를 미뤘는지
 */
function syncAfterWrite(wiki: Wiki, now: Date): boolean {
  try {
    syncIntent(intentCtx(wiki), now);
  } catch (e) {
    if (e instanceof DevWikiError && e.key === 'fs.lockTimeout') return true;
    throw e;
  }
  tryFallbackFiles(wiki);
  return false;
}

/** 지시 파일(AGENTS.md)을 맞춘다. 못 써도(읽기 전용, 편집기가 쥐고 있음) 넘어간다: 다음 쓰기나 update가 맞추고, update는 오류를 보인다 (DEC-228) */
function tryFallbackFiles(wiki: Wiki): void {
  try {
    syncFallbackFiles(wiki);
  } catch {
    // 위 설명대로 넘어간다
  }
}

/**
 * 파일 폴백 (DEC-103): 설정한 AI 지시 파일(기본 AGENTS.md)의 관리 구역을 지금 승인 문서로 맞춘다.
 * 내용이 같으면 쓰지 않는다. hook을 부르는 일마다가 아니라 update와 문서를 쓰는 동작 때만 부른다.
 * @returns 쓴 파일 (루트 기준)
 */
export function syncFallbackFiles(wiki: Wiki): string[] {
  const files = wiki.config.fallback.files;
  // 더 새 판이 고친 위키면 지시 파일도 두고 본다. 커밋할 때마다 판이 다른 두 사람의 글이 번갈아 바뀐다 (DEC-114)
  if (!files.length || newerFormat(wiki.paths.dir)) return [];
  const section = renderFallback(wiki.db, wiki.t);
  const skipped = [...outsideFallbackFiles(wiki), ...linkedFallbackFiles(wiki)];
  return files.filter(f => !skipped.includes(f) && writeFallbackFile(join(wiki.root, f), section));
}

/** 저장소 밖을 가리키는 링크를 지나는 지시 파일. 밖의 파일을 고치거나 그 내용을 저장소로 옮기지 않게 쓰지 않는다 */
export const outsideFallbackFiles = (wiki: Wiki): string[] => wiki.config.fallback.files.filter(f => leadsOutside(wiki.root, join(wiki.root, f)));

/** 저장소 안의 다른 파일로 가는 링크인 지시 파일. 가리키는 파일(CLAUDE.md 등)은 사용자가 고르지 않은 자리라 대신 쓰지 않는다 */
export const linkedFallbackFiles = (wiki: Wiki): string[] =>
  wiki.config.fallback.files.filter(f => !leadsOutside(wiki.root, join(wiki.root, f)) && isLinkedFile(join(wiki.root, f)));

// ── 연결 제안 (DEC-102) ────────────────────────────────────

export type { LinkChangeInput, LinkProposal };

/** 연결 제안 ID(LINK-NNN)인가. CLI의 accept·reject가 문서 ID와 가른다 */
export const isLinkProposalId = (id: string): boolean => /^LINK-\d+$/.test(id);

export interface LinkChangeResult {
  docId: string;
  /** applied: 바로 반영함, proposed: 사람의 승인을 기다림 */
  status: 'applied' | 'proposed';
  proposalId?: string;
  added: string[];
  removed: string[];
  /** 이미 있어 더하지 않은 대상 */
  skipped: string[];
  /** 더한 대상 중 지금 코드에서 찾지 못한 것 */
  coverIssues: CoverIssue[];
  /** 더한 대상 중 넓은 연결 */
  broadCovers: BroadCover[];
}

/**
 * 문서의 연결 대상(covers)을 더하거나 뺀다. 사람이 승인한 비전·목표·비목표·결정·마일스톤은 제안으로 담아
 * 검토 탭에서 사람이 승인할 때 반영하고, 주제 페이지·미결 결정·아직 제안인 문서 등은 바로 반영한다.
 */
export function proposeLinkChange(wiki: Wiki, input: LinkChangeInput, now = new Date(), source = 'api'): LinkChangeResult {
  assertRecordsReadable(intentCtx(wiki));
  const { change, proposal } = changeLinks(wiki.paths, input, now, wiki.t('links.header'));
  if (!proposal) syncAfterWrite(wiki, now);
  logUsage(wiki.paths.usageLog, { type: 'link', action: proposal ? 'propose' : 'apply', id: change.doc.id, ...(proposal && { proposal: proposal.id }), source }, now);
  return {
    docId: change.doc.id,
    status: proposal ? 'proposed' : 'applied',
    ...(proposal && { proposalId: proposal.id }),
    added: change.add.map(c => c.key),
    removed: change.remove.map(c => c.key),
    skipped: change.skipped,
    coverIssues: change.add.flatMap(c => coverIssue(wiki.db, c) ?? []),
    broadCovers: change.add.flatMap(c => broadCover(wiki.db, c, NARRATIVE_TYPES.includes(change.doc.type)) ?? []),
  };
}

export interface LinkProposalView extends LinkProposal {
  title: string;
  /** 문서가 대체·거절·폐기됐거나 없어져 승인할 수 없다 (거절만 할 수 있음) */
  stale: boolean;
  /** 더할 대상 중 지금 코드에서 찾지 못한 것 */
  missing: string[];
}

export function listLinkProposals(wiki: Wiki): LinkProposalView[] {
  const proposals = loadLinkProposals(wiki.paths.linkProposals);
  if (!proposals.length) return [];
  const docs = new Map(loadDocs(wiki.paths).docs.map(d => [d.id, d]));
  return proposals.map(p => {
    const doc = docs.get(p.doc);
    return {
      ...p,
      title: doc?.title ?? p.doc,
      stale: !doc || !needsLinkApproval(doc),
      missing: p.add.filter(raw => { const c = parseCover(raw); return !c || !!coverIssue(wiki.db, c); }),
    };
  });
}

/**
 * 사람이 연결 제안을 승인한다: 문서의 covers를 바꾸고 승인 기준점을 옮긴다.
 * 그 문서에 확인하지 않은 직접 수정이 있으면 먼저 그것을 처리하게 한다 (기준점을 옮기면 그 수정이 묻히므로).
 */
export function acceptLinkProposal(wiki: Wiki, id: string, now = new Date(), source = 'api'): void {
  assertRecordsReadable(intentCtx(wiki));
  const item = loadLinkProposals(wiki.paths.linkProposals).find(x => x.id === id);
  if (!item) throw new DevWikiError('links.noProposal', { id });
  // 직접 수정이 있는지는 색인으로 본다. 동기화하지 않으면 방금 git으로 받은 수정이나 hook 없이 고친 글이 새 기준점에 묻힌다
  syncIntent(intentCtx(wiki), now);
  if (hasApprovalChange(approvalCtx(wiki), item.doc)) throw new DevWikiError('links.pendingEdit', { id: item.doc });
  const change = planAccept(wiki.paths, item);
  if (change.add.length || change.remove.length) writeCovers(wiki.paths, change.doc, change.next);
  takeLinkProposal(wiki.paths, id, wiki.t('links.header'));
  syncAfterWrite(wiki, now);
  rebaseApproval(approvalCtx(wiki), item.doc, now);
  logUsage(wiki.paths.usageLog, { type: 'link', action: 'accept', id: item.doc, proposal: id, source }, now);
}

export function rejectLinkProposal(wiki: Wiki, id: string, reason: string, now = new Date(), source = 'api'): void {
  const item = takeLinkProposal(wiki.paths, id, wiki.t('links.header'));
  logUsage(wiki.paths.usageLog, { type: 'link', action: 'reject', id: item.doc, proposal: id, reason, source }, now);
}

/** 승인이 필요한 종류는 제안으로, 나머지는 바로 기록한다. 기록 후 동기화한다. */
/** 문서 하나의 경고 (형식·크기·본문 값 인용). 쓰는 시점에 AI에게 바로 알리는 데 쓴다 */
function warningsFor(wiki: Wiki, docPath: string): DocWarning[] {
  return docWarningsFor(wiki.db, wiki.paths).filter(w => w.path === docPath);
}

export function writeIntentDoc(
  wiki: Wiki,
  input: DocInput,
  now = new Date(),
  source = 'api',
): WrittenDoc & { coverIssues: CoverIssue[]; broadCovers: BroadCover[]; warnings: DocWarning[]; syncDeferred?: true } {
  assertRecordsReadable(intentCtx(wiki));
  const written = createDoc(wiki.paths, input, now);
  const syncDeferred = syncAfterWrite(wiki, now);
  // 제안 시각은 "제안 처리 지연"(축적 지표)을 재는 데 쓴다.
  logUsage(wiki.paths.usageLog, { type: 'intent', action: written.status === 'proposed' ? 'propose' : written.status === 'open' ? 'open' : 'record', id: written.id, docType: input.type, source }, now);
  const covers = (input.covers ?? []).flatMap(raw => parseCover(raw) ?? []);
  // 적은 대로 저장하되(앞으로 만들 코드일 수 있다) 고칠 수 있게 이유와 후보를 알린다 (DEC-054)
  return {
    ...written,
    coverIssues: covers.flatMap(c => coverIssue(wiki.db, c) ?? []),
    broadCovers: covers.flatMap(c => broadCover(wiki.db, c, NARRATIVE_TYPES.includes(input.type)) ?? []),
    warnings: warningsFor(wiki, written.path),
    ...(syncDeferred && { syncDeferred: true as const }),
  };
}

const REVISION_COLUMNS = 'title, body, covers, strength, supersedes';
type RevisionRow = { title: string | null; body: string; covers: string; strength: string | null; supersedes: string | null };
/** 사람이 읽고 판정하는 내용의 지문. 승인할 때 읽은 글이 그대로인지 견준다 */
const revisionOf = (r: RevisionRow): string => bodyHash(JSON.stringify([r.title, r.body, r.covers, r.strength, r.supersedes]));

/**
 * 승인·거절은 사람의 사용 지표(M1-PLAN.md §3.1 "사람 사용")라 기록한다. source는 cli·gui 등이다.
 * revision: 사람이 읽은 글의 지문(DocDetail.revision). 주면 지금 글과 다를 때 거절한다
 */
export function acceptIntentDoc(wiki: Wiki, id: string, now = new Date(), source = 'api', revision?: string): WrittenDoc {
  if (revision !== undefined) {
    // 화면을 읽는 동안 AI가 제안을 고쳤을 수 있다. 사람이 읽지 않은 글이 승인되지 않게, 읽은 글과 지금 글이 같을 때만 받는다
    syncIntent(intentCtx(wiki), now);
    const row = wiki.db.get<RevisionRow>(`SELECT ${REVISION_COLUMNS} FROM intent_docs WHERE id = ?`, id);
    if (row && revisionOf(row) !== revision) throw new DevWikiError('intent.changedSinceRead', { id });
  }
  assertRecordsReadable(intentCtx(wiki));
  const written = acceptProposal(wiki.paths, id, now);
  // 승인으로 내용이 바뀐 문서(비전 개정)는 기준점을 새로 잡는다 (DEC-095)
  forgetApprovals(approvalCtx(wiki), [written.id]);
  syncAfterWrite(wiki, now);
  logUsage(wiki.paths.usageLog, { type: 'intent', action: 'accept', id, source }, now);
  return written;
}

export function rejectIntentDoc(wiki: Wiki, id: string, reason: string, now = new Date(), source = 'api'): void {
  assertRecordsReadable(intentCtx(wiki));
  rejectProposal(wiki.paths, id, reason, now);
  syncAfterWrite(wiki, now);
  logUsage(wiki.paths.usageLog, { type: 'intent', action: 'reject', id, source }, now);
}

export interface DocSummary {
  id: string;
  type: string;
  status: string;
  title: string;
  path: string;
  /** 제안만: 초기 적재 작업이 만든 제안이면 'bootstrap' (머리말 origin) */
  origin?: string;
}

export interface DocDetail extends DocSummary {
  body: string;
  strength: string | null;
  decidedAt: string | null;
  lastConfirmed: string | null;
  /**
   * 문서가 적어 둔 covers와 그 상태. 승인·미결 문서는 ok | stale | broken이다.
   * 제안은 아직 추적하지 않으므로 pending(대상이 있음) | missing(대상이 없음)이다.
   * 대체·거절된 문서는 앞으로도 추적하지 않으므로 untracked다("승인 후 추적"이라고 하면 틀린 말이 된다).
   */
  /** symbolDoc: 심볼 연결이면 그 심볼의 문서 주석. 결정이 다루는 코드가 무엇을 하는지 문서 화면에서 바로 읽게 한다 */
  links: { kind: string; target: string; state: string; source: string; symbolDoc?: string }[];
  /** 본문 백틱의 코드 이름 → 그 심볼 자리 (한 곳으로 정해진 것만). 파일 이름이면 symbol이 없다 */
  codeNames: Record<string, { path: string; symbol?: string }>;
  implementation: string | null;
  /** 파일 내용의 해시. 화면이 "마지막으로 본 뒤 바뀜"을 판단하는 데 쓴다 */
  /** 본문 해시: "본 뒤 바뀜"의 기준 (frontmatter만 바뀐 승인 등은 제외) */
  bodyHash: string;
  /** 목차·[[링크]]·역링크·같은 코드를 다루는 결정 (보여줄 때 합성, PLAN.md §13.2) */
  wiki: PageExtras;
  /** 관계 그래프에 나오는 문서인가 */
  inGraph: boolean;
  /** 거절된 문서의 사유와 날짜 (거절 때 필수로 받은 것). 거절된 문서가 아니면 없다 */
  rejection?: { reason: string; at: string | null };
  /** 마일스톤만: 진행 (planned·active·review·done). 완료 확인 대기(review)면 문서 페이지에서 바로 확정한다 */
  progress?: MilestoneRow['progress'];
  /** 검색용 별칭. 별칭을 쓰는 종류(주제·자료)만 있고(빈 목록 포함), 화면은 이것이 있을 때 고치는 칸을 보인다 */
  aliases?: string[];
  /** 코드를 걸지 않은(covers: []) 승인된 목표·비목표만: 사람이 "코드와 무관함"을 확인한 날(아직이면 null) */
  codeless?: { confirmed: string | null };
  /** 승인 뒤 직접 바뀌어 사람의 확인을 기다리는 내용 (DEC-095). 본문이 승인받지 않은 글이라는 뜻이라 문서 페이지에서도 알리고 판정한다 (DEC-105) */
  edited?: ApprovalChange;
  /** 재확인·진행 기록 절이 있으면 그것을 뺀 본문. 대체 제안과 견줄 때 쓴다 (기록은 규칙이 아니라서 지워지는 것처럼 보이면 안 된다) */
  bodyWithoutLogs?: string;
  /** 제안만: 지금 글의 지문. 승인할 때 되돌려 보내 그사이 바뀌지 않았는지 본다 */
  revision?: string;
}

function docSummaries(wiki: Wiki): DocSummary[] {
  // 출처는 DB에 두지 않고 제안 파일 머리말에서 읽는다. 제안은 몇 개뿐이라 읽는 값이 작다
  return wiki.db.all<DocSummary>('SELECT id, type, status, title, path FROM intent_docs ORDER BY type, id').map(d => {
    if (d.status !== 'proposed') return d;
    const origin = frontmatterOf(wiki.root, d.path)['origin'];
    return typeof origin === 'string' ? { ...d, origin } : d;
  });
}

/** 문서 목록. 화면은 파일이 바뀐 뒤(서버 푸시) 부르므로 인덱스를 먼저 갱신한다 */
export async function listIntentDocs(wiki: Wiki): Promise<DocSummary[]> {
  await refreshWiki(wiki);
  return docSummaries(wiki);
}

/** 문서 상세. 인덱스를 먼저 갱신해 방금 고친 문서도 새 내용으로 보여준다 */
/** 심볼 연결(경로#이름)의 문서 주석. 오버로드처럼 같은 이름이 여럿이면 주석이 있는 첫 것 */
function symbolDocOf(db: Db, kind: string, key: string): { symbolDoc?: string } {
  if (kind !== 'symbol') return {};
  const at = key.indexOf('#');
  const doc = db.get<{ doc: string }>(
    'SELECT doc FROM symbols WHERE file = ? AND qualified_name = ? AND doc IS NOT NULL ORDER BY start_line LIMIT 1',
    key.slice(0, at),
    key.slice(at + 1),
  )?.doc;
  return doc ? { symbolDoc: doc } : {};
}

/**
 * 본문에 적힌 코드 이름의 심볼 자리. 화면에서 이름을 눌러 코드로 가게 한다. 잘못 잇느니 잇지 않는다:
 * 문서가 다루는 파일 안의 것을 먼저 보고 한 곳으로 정해질 때만 주며, 소문자 한 낱말(open·parent)은 그 파일들 안에 있을 때만 준다
 */
function bodySymbols(wiki: Wiki, body: string, links: DocDetail['links']): DocDetail['codeNames'] {
  const names = bodyCodeNames(body, true);
  if (!names.length) return {};
  const found = termLocations(wiki.db, Object.fromEntries(names.map(n => [n, { term: '', def: '' }])), wiki.config.describe.exclude);
  const out: DocDetail['codeNames'] = {};
  for (const [name, all] of found) {
    const spots: { path: string; symbol?: string }[] = all.length || !name.includes('.') ? all.map(l => ({ path: l.path, symbol: l.symbol }))
      : wiki.db.all<{ path: string }>("SELECT path FROM files WHERE path = ? OR path LIKE '%/' || ?", name, name).filter(f => f.path === name || f.path.endsWith(`/${name}`)).map(f => ({ path: f.path }));
    const own = spots.filter(l => links.some(k => coversPath(k.kind as CoverTarget['kind'], k.target, l.path)));
    const picked = own.length ? own : /^[a-z]+$/.test(name) ? [] : spots;
    if (new Set(picked.map(l => `${l.path}#${l.symbol ?? ''}`)).size === 1) out[name] = picked[0]!;
  }
  return out;
}

/** 문서 상세: 본문, 적어 둔 covers와 그 상태(제안·대체 문서 포함), 위키 관계(부모·자식·링크·대체) */
export async function getIntentDoc(wiki: Wiki, id: string): Promise<DocDetail> {
  await refreshWiki(wiki);
  const row = wiki.db.get<DocSummary & { body: string; strength: string | null; decided_at: string | null; last_confirmed: string | null; covers: string; implementation: string | null; file_hash: string; aliases: string | null; codeless: string | null; supersedes: string | null }>(
    'SELECT id, type, status, title, path, body, strength, decided_at, last_confirmed, covers, implementation, file_hash, aliases, codeless, supersedes FROM intent_docs WHERE id = ?',
    id,
  );
  if (!row) throw new DevWikiError('intent.notFound', { id });
  // links 테이블에는 승인·미결 문서만 있다. 화면은 문서가 적은 covers 전체를 보여줘야 제안을 검토할 수 있다.
  const tracked = new Map(
    wiki.db.all<{ target: string; state: string }>('SELECT target, state FROM links WHERE doc_id = ?', id).map(r => [r.target, r.state]),
  );
  const covers = JSON.parse(row.covers) as CoverTarget[];
  const retired = ENDED_STATUSES.includes(row.status as DocStatus);
  const links: DocDetail['links'] = covers.map(c => ({
    kind: c.kind,
    target: c.key,
    state: tracked.get(c.key) ?? (retired ? 'untracked' : targetHash(wiki.db, c) === null ? 'missing' : 'pending'),
    source: 'covers',
    ...symbolDocOf(wiki.db, c.kind, c.key),
  }));
  // 주제 페이지 본문에서 읽은 코드 링크는 covers에 없으므로 links 테이블에서 더한다.
  for (const b of wiki.db.all<{ target_kind: string; target: string; state: string; source: string }>("SELECT target_kind, target, state, source FROM links WHERE doc_id = ? AND source <> 'covers' ORDER BY source, target", id)) {
    links.push({ kind: b.target_kind as CoverTarget['kind'], target: b.target, state: b.state, source: b.source, ...symbolDocOf(wiki.db, b.target_kind, b.target) });
  }
  const rejection = row.status === 'rejected' || row.status === 'retired' ? rejectionOf(wiki.paths.root, row.path, row.status) : null;
  const progress = row.type === 'milestone' ? milestoneRows(wiki.db).find(m => m.id === row.id)?.progress : undefined;
  const edited = row.status === 'accepted' ? approvalChanges(approvalCtx(wiki)).find(c => c.docId === row.id) : undefined;
  const plain = withoutLogs(row.body);
  return {
    id: row.id, type: row.type, status: row.status, title: row.title, path: row.path, body: row.body,
    strength: row.strength, decidedAt: row.decided_at, lastConfirmed: row.last_confirmed, links,
    codeNames: bodySymbols(wiki, row.body, links),
    implementation: row.implementation, bodyHash: bodyHash(row.body), wiki: pageExtras(wiki.db, row.id), inGraph: inGraph(row),
    ...(rejection ? { rejection } : {}),
    ...(progress ? { progress } : {}),
    ...(ALIAS_TYPES.includes(row.type as DocType) && { aliases: row.aliases ? (JSON.parse(row.aliases) as string[]) : [] }),
    ...(isCodeless(row) && { codeless: { confirmed: row.codeless } }),
    ...(edited && { edited }),
    ...(plain !== row.body.trim() && { bodyWithoutLogs: plain }),
    ...(row.status === 'proposed' && { revision: revisionOf(row) }),
  };
}

/** 코드를 걸지 않은 승인된 목표·비목표인가: 이 문서만 "코드와 무관함" 확인을 받는다 */
const isCodeless = (row: { type: string; status: string; covers: string }) =>
  row.status === 'accepted' && CODELESS_TYPES.includes(row.type as DocType) && (JSON.parse(row.covers) as unknown[]).length === 0;

/** 코드를 걸지 않았고 사람이 아직 "코드와 무관함"을 확인하지 않은 목표·비목표 */
function unconfirmedCodeless(wiki: Wiki): DocSummary[] {
  return wiki.db
    .all<DocSummary & { covers: string }>(
      `SELECT id, type, status, title, path, covers FROM intent_docs WHERE codeless IS NULL AND status = 'accepted' AND type IN (${CODELESS_TYPES.map(() => '?').join(', ')}) ORDER BY type, id`,
      ...CODELESS_TYPES,
    )
    .filter(isCodeless)
    .map(({ covers: _covers, ...d }) => d);
}

/**
 * 사람이 코드를 걸지 않은 목표·비목표를 "코드와 무관함"으로 확인한다 (GUI 버튼만 부른다. AI 도구에는 없다).
 * 확인일은 승인 기준점에 들어가므로, 승인 뒤 바뀐 내용이 확인을 기다리는 문서는 그것부터 처리하게 한다
 */
export function confirmCodeless(wiki: Wiki, id: string, now = new Date()): { id: string; confirmed: string } {
  assertRecordsReadable(intentCtx(wiki));
  syncIntent(intentCtx(wiki), now); // acceptLinkProposal과 같은 까닭
  const row = wiki.db.get<{ type: string; status: string; covers: string; path: string }>('SELECT type, status, covers, path FROM intent_docs WHERE id = ?', id);
  if (!row) throw new DevWikiError('intent.notFound', { id });
  if (!isCodeless(row)) throw new DevWikiError('intent.codelessNotApplicable', { id });
  if (hasApprovalChange(approvalCtx(wiki), id)) throw new DevWikiError('links.pendingEdit', { id });
  const confirmed = localDate(now);
  updateDocFile(wiki.paths.root, row.path, { codeless_confirmed: confirmed });
  syncAfterWrite(wiki, now);
  rebaseApproval(approvalCtx(wiki), id, now);
  logUsage(wiki.paths.usageLog, { type: 'approval', action: 'codeless', id }, now);
  return { id, confirmed };
}

/**
 * 주제·자료의 검색용 별칭을 바꾼다 (GUI). 문서 머리의 aliases만 고치고, 비면 필드를 지운다.
 * 두 종류는 승인 없이 쓰는 서술 문서라 사람이 바로 고쳐도 승인 기준점과 상관없다
 */
export function setDocAliases(wiki: Wiki, id: string, aliases: readonly unknown[], now = new Date()): { id: string; aliases: string[] } {
  const row = wiki.db.get<{ type: string; path: string }>('SELECT type, path FROM intent_docs WHERE id = ?', id);
  if (!row) throw new DevWikiError('intent.notFound', { id });
  if (!ALIAS_TYPES.includes(row.type as DocType)) throw new DevWikiError('intent.aliasesNotForType', { id, types: ALIAS_TYPES.join(', ') });
  assertRecordsReadable(intentCtx(wiki));
  const list = cleanAliases(aliases);
  updateDocFile(wiki.paths.root, row.path, { aliases: list.length ? list : undefined });
  syncAfterWrite(wiki, now);
  return { id, aliases: list };
}

export interface Overview {
  vision: DocSummary | undefined;
  goals: DocSummary[];
  nonGoals: DocSummary[];
  open: DocSummary[];
  proposals: DocSummary[];
  /** 번호만으로는 무슨 결정인지 모르므로 제목을 함께 준다 */
  stale: (IntentStatus['stale'][number] & { title: string })[];
  broken: (IntentStatus['broken'][number] & { title: string })[];
  requests: RequestItem[];
  warnings: number;
  /** 주제 페이지 목차 (parent 트리) */
  topics: TreeNode[];
  /** 최근 바뀐 주제·자료 페이지. AI가 승인 없이 고친 서술을 사람이 확인하는 입구다 */
  recent: RecentPage[];
  /** 주제 페이지 수 (목차 트리의 모든 단계) */
  topicCount: number;
  /** AI가 해소했고 사람이 아직 확인하지 않은 검토 수 */
  aiUnconfirmed: number;
  /** 승인 뒤 직접 바뀐 문서 수 (DEC-095) */
  edited: number;
  /** 사람의 승인을 기다리는 연결 제안 수 */
  linkProposals: number;
  milestonesReview: number;
  /** 재확인함 항목과 사람 확인을 기다리는 AI 재확인 기록 수 */
  reconfirm: number;
  /** 대시보드 지표 */
  health: {
    links: { ok: number; stale: number; broken: number };
    /** 승인·미결 결정 중 코드 연결이 하나라도 있는 것 */
    decisions: { total: number; linked: number };
    lastScan: string | null;
    /** 더 새 판과 같은 위키를 쓰느라 따로 둔 색인 (ownIndex) */
    ownIndex: string | null;
  };
  /** 최근 문서 상태 변화와 검토 (git 제외) */
  activity: TimelineEvent[];
  /** 최근 보고서 (새 보고서 알림용, DEC-048) */
  reports: ReportSummary[];
}

/** 번호가 겹쳐 빠진 제안. 두 브랜치가 같은 번호를 쓰고 한쪽만 승인되면 git은 충돌 없이 합치지만, 이 제안은 목록에도 승인 자리에도 없다 */
export interface SkippedProposal {
  id: string;
  title: string;
  path: string;
  /** 같은 번호를 쓰는 문서의 경로 */
  other: string;
}

const skippedProposals = (warnings: readonly DocWarning[]): SkippedProposal[] =>
  warnings
    .filter(w => w.key === 'intent.warn.duplicateId' && w.path.startsWith('.devwiki/proposals/') && w.params['status'] === 'proposed')
    .map(w => ({ id: String(w.params['id']), title: String(w.params['title']), path: w.path, other: String(w.params['other']) }));

/** 홈 "할 일" 탭: 사람이 처리할 것을 한곳에 */
export interface Todo {
  proposals: DocSummary[];
  /** docs의 문서와 번호가 겹쳐 색인에서 빠진 제안. proposals에는 없다 */
  skipped: SkippedProposal[];
  /** 사람이 확인할 AI 해소. 주요 코드(aiWatch)가 있으면 거기에 걸린 것만 (DEC-091) */
  ai: (AiResolution & { title: string })[];
  /** 주요 코드(review.watch). 비었으면 모든 AI 해소를 확인한다 */
  aiWatch: string[];
  /** 주요 코드 밖이라 확인을 기다리지 않는 AI 해소 수 */
  aiOutside: number;
  stale: { docId: string; title: string; target: string }[];
  /** 본문에 숫자까지 적은 상수의 값이 바뀐 것. stale 수에는 들지 않는다 */
  drift: { docId: string; title: string; target: string }[];
  /** 왜 끊겼는지와 이름을 바꾸거나 옮긴 곳일 수 있는 후보 (CoverIssue) */
  broken: ({ docId: string; title: string; target: string } & Pick<CoverIssue, 'reason' | 'lang' | 'candidates'>)[];
  open: DocSummary[];
  /** AI가 완료를 제안해 사람의 확정을 기다리는 마일스톤 */
  milestones: WorkMilestone[];
  /**
   * 문서 경고. 메시지 키 그대로이고, 보여주는 쪽(GUI 서버)이 번역한다 (DEC-010).
   * doc: 그 파일로 색인된 문서. 파일 이름이 아닌 색인 경로로 찾아, 머리가 깨졌거나 ID가 겹쳐 빠진 파일은 없다
   */
  warnings: (IntentStatus['warnings'][number] & { doc?: { id: string; title: string } })[];
  /** 기능이 몰린 심볼. 서로 다른 문서 여럿이 직접 건 함수·타입 */
  crowded: IntentStatus['crowded'];
  /** 점검에 걸린 용어(코드 없음·흔한 이름). 용어집 표의 점검 필터와 같은 판정이다 */
  terms: GlossaryItem[];
  /** 재확인함과 사람 확인을 기다리는 AI 재확인 기록 (DEC-084) */
  reconfirm: ReconfirmView;
  /** 승인 뒤 제목·본문이 직접 바뀐 문서 (DEC-095) */
  edited: ApprovalChange[];
  /** 사람의 승인을 기다리는 연결 제안 (DEC-102) */
  links: LinkProposalView[];
  /** 실행기가 써서 사람이 아직 안 본 설명 (MS-003) */
  explanations: UnreviewedExplanation[];
  /** 코드를 걸지 않았고(covers: []) 사람이 "코드와 무관함"을 확인하지 않은 목표·비목표 */
  codeless: DocSummary[];
}

/** 사람이 처음 보는 화면의 요약 (GUI 홈). AI가 받는 brief와 같은 인덱스·같은 요청 목록을 쓴다 (GOAL-004). */
export async function getOverview(wiki: Wiki): Promise<Overview> {
  // 문서 폴더의 git status(Windows에서 40ms쯤)는 색인 확인·아래 계산과 함께 돌게 먼저 띄운다
  const docStatus = recentPagesStatus(wiki.root, wiki.db);
  await refreshWiki(wiki);
  const docs = docSummaries(wiki);
  const pick = (type: string, status: string) => docs.filter(d => d.type === type && d.status === status);
  const status = getIntentStatus(wiki);
  const titles = new Map(docs.map(d => [d.id, d.title]));
  const titled = (l: IntentStatus['stale'][number]) => ({ ...l, title: titles.get(l.docId) ?? l.docId });
  return {
    vision: pick('vision', 'accepted')[0],
    goals: pick('goal', 'accepted'),
    nonGoals: pick('non-goal', 'accepted'),
    open: docs.filter(d => d.status === 'open'),
    proposals: docs.filter(d => d.status === 'proposed'),
    stale: status.stale.map(titled),
    broken: status.broken.map(titled),
    requests: openRequests(wiki),
    warnings: status.warnings.length,
    topics: topicTreeOf(wiki.db),
    topicCount: docs.filter(d => d.type === 'topic' && d.status === 'accepted').length,
    aiUnconfirmed: aiResolutions(intentCtx(wiki), wiki.config.review.watch).length,
    edited: approvalChanges(approvalCtx(wiki)).length,
    linkProposals: loadLinkProposals(wiki.paths.linkProposals).length,
    milestonesReview: milestoneRows(wiki.db).filter(m => m.status === 'accepted' && m.progress === 'review').length,
    reconfirm: (r => r.queue.length + r.ai.length)(getReconfirm(wiki)),
    health: healthOf(wiki),
    activity: activityFeed(wiki.paths, wiki.db, HOME_SHOWN),
    // 안 읽은 것은 브라우저가 안다. 여기서 자르면 그 뒤의 안 읽은 보고서를 알릴 수 없다
    reports: listReports(wiki.paths),
    recent: recentPages(wiki.root, wiki.db, undefined, await docStatus),
  };
}

/** 홈이 할 일·최근 바뀐 페이지·최근 활동을 각각 몇 개씩 보여주는지 (나머지는 할 일·최근 탭) */
const HOME_SHOWN = 3;

/** 최근 탭의 한 줄: 페이지 변경(시각까지 앎) 또는 문서 상태 변화·검토(날짜만 앎) */
export type RecentEvent =
  | TimelineEvent
  | { kind: 'page'; day: string; at: string; page: RecentPage }
  | { kind: 'report'; day: string; at: string; report: ReportSummary };

/**
 * 최근 탭: 페이지 변경과 문서 상태 변화·검토를 한 줄로. 최신이 위이고,
 * 같은 날 안에서는 시각을 아는 페이지 변경을 먼저 둔다 (타임라인과 같은 규칙, DEC-039).
 */
export async function getRecentFeed(wiki: Wiki, limit = 300): Promise<RecentEvent[]> {
  const docStatus = recentPagesStatus(wiki.root, wiki.db);
  const edits = docStatus.then(s => (s?.entries.length ? docEdits(wiki.root) : undefined));
  await refreshWiki(wiki);
  const feed = activityFeed(wiki.paths, wiki.db, limit);
  const pages: RecentEvent[] = recentPages(wiki.root, wiki.db, limit, await docStatus, await edits).map(p => ({ kind: 'page', day: p.changedAt ? localDate(new Date(p.changedAt)) : '', at: p.changedAt, page: p }));
  const reports: RecentEvent[] = listReports(wiki.paths).map(r => ({ kind: 'report', day: localDate(new Date(r.createdAt)), at: r.createdAt, report: r }));
  const events: RecentEvent[] = [...reports, ...pages, ...feed];
  // 같은 날 안에서는 시각을 아는 것(보고서·페이지 수정)을 먼저, 그 안에서는 최신 순
  const timed = (e: RecentEvent) => (e.kind === 'page' || e.kind === 'report' ? e.at : null);
  return events
    .map((e, i) => ({ e, i }))
    .sort((a, b) => {
      const ta = timed(a.e);
      const tb = timed(b.e);
      return b.e.day.localeCompare(a.e.day) || (ta && tb ? tb.localeCompare(ta) : ta ? -1 : tb ? 1 : a.i - b.i);
    })
    .map(x => x.e)
    .slice(0, limit);
}

/** 문서 탭의 표 */
export async function getDocTable(wiki: Wiki): Promise<DocRow[]> {
  const docStatus = docGitStatus(wiki.root);
  await refreshWiki(wiki);
  return docTable(wiki.root, wiki.db, await docStatus);
}

function healthOf(wiki: Wiki): Overview['health'] {
  const count = (state: string) => wiki.db.get<{ n: number }>('SELECT count(*) AS n FROM links WHERE state = ?', state)?.n ?? 0;
  const decisions = wiki.db.get<{ total: number; linked: number }>(
    `SELECT count(*) AS total, sum(EXISTS (SELECT 1 FROM links l WHERE l.doc_id = d.id)) AS linked
     FROM intent_docs d WHERE d.type = 'decision' AND d.status IN ('accepted', 'open')`,
  );
  return {
    links: { ok: count('ok'), stale: count('stale'), broken: count('broken') },
    decisions: { total: decisions?.total ?? 0, linked: decisions?.linked ?? 0 },
    lastScan: indexStatus(wiki.db).lastFullScan,
    ownIndex: ownIndex(wiki),
  };
}

export async function getTodo(wiki: Wiki): Promise<Todo> {
  await refreshWiki(wiki);
  const docs = docSummaries(wiki);
  const titles = new Map(docs.map(d => [d.id, d.title]));
  const byPath = new Map(docs.map(d => [d.path, { id: d.id, title: d.title }]));
  const status = getIntentStatus(wiki);
  const watch = wiki.config.review.watch;
  const ai = aiResolutions(intentCtx(wiki), watch);
  return {
    proposals: docs.filter(d => d.status === 'proposed'),
    skipped: skippedProposals(status.warnings),
    ai: ai.map(r => ({ ...r, title: titles.get(r.docId) ?? r.docId })),
    aiWatch: watch,
    aiOutside: aiResolutions(intentCtx(wiki)).length - ai.length,
    stale: status.stale.map(l => ({ ...l, title: titles.get(l.docId) ?? l.docId })),
    drift: status.drift.map(l => ({ ...l, title: titles.get(l.docId) ?? l.docId })),
    broken: status.broken.map(l => {
      const cover = parseCover(l.target);
      // 인덱스가 갱신돼 대상이 생겼는데 아직 다시 판정하기 전이면 이유를 모른다. 후보만 준다
      const issue = (cover && coverIssue(wiki.db, cover)) ?? { reason: 'noSymbol' as const, lang: null, candidates: similarTargets(wiki.db, l.target) };
      return { ...l, title: titles.get(l.docId) ?? l.docId, reason: issue.reason, lang: issue.lang, candidates: issue.candidates };
    }),
    open: docs.filter(d => d.status === 'open'),
    milestones: workMilestones(wiki).filter(m => m.status === 'accepted' && m.progress === 'review'),
    warnings: status.warnings.map(w => {
      const doc = byPath.get(w.path);
      return doc ? { ...w, doc } : w;
    }),
    crowded: status.crowded,
    terms: getGlossary(wiki).filter(g => g.issue),
    reconfirm: getReconfirm(wiki),
    edited: approvalChanges(approvalCtx(wiki)),
    links: listLinkProposals(wiki),
    explanations: listUnreviewedExplanations(wiki),
    codeless: unconfirmedCodeless(wiki),
  };
}

/** 승인 뒤 직접 바뀐 문서를 사람이 받아들인다: 지금 내용이 새 기준점이 된다 (DEC-095) */
export function confirmApprovalEdit(wiki: Wiki, id: string, now = new Date(), revision?: string): void {
  confirmApprovalChange(approvalCtx(wiki), id, now, revision);
  logUsage(wiki.paths.usageLog, { type: 'approval', action: 'confirm', id }, now);
}

/** 승인 뒤 직접 바뀐 문서를 승인 때의 제목·본문으로 되돌린다 */
export function revertApprovalEdit(wiki: Wiki, id: string, now = new Date()): void {
  assertRecordsReadable(intentCtx(wiki));
  revertApprovalChange(approvalCtx(wiki), id);
  syncAfterWrite(wiki, now);
  logUsage(wiki.paths.usageLog, { type: 'approval', action: 'revert', id }, now);
}

/**
 * 사람이 AI의 stale 해소를 확인했다고 기록한다. GUI의 "한번에 확인"은 화면에 보인 항목만 넘긴다
 * (그사이 새로 생긴 해소가 보지도 않고 확인되지 않게).
 * @returns 새로 확인한 수
 */
export function confirmAiResolutions(wiki: Wiki, keys: readonly ReviewKey[], now = new Date()): number {
  const count = confirmResolutions(intentCtx(wiki), keys, now);
  logUsage(wiki.paths.usageLog, { type: 'resolve.confirm', count }, now);
  return count;
}

/** AI의 stale 해소가 맞지 않다고 보고 다시 stale로 돌린다. 하나라도 AI 해소가 아니면 아무것도 바꾸지 않는다 */
export function reopenAiResolutions(wiki: Wiki, keys: readonly ReviewKey[], now = new Date()): number {
  const count = reopenResolutions(intentCtx(wiki), keys, now);
  for (const { docId, target } of keys) logUsage(wiki.paths.usageLog, { type: 'resolve.reopen', doc: docId, target }, now);
  return count;
}

/** 구조 탭의 관계 그래프 */
export async function getWikiGraph(wiki: Wiki): Promise<WikiGraph> {
  await refreshWiki(wiki);
  return wikiGraph(wiki.db);
}

/**
 * stale 연결을 검토 완료로 처리한다. AI가 해소할 때는 note(무엇을 확인했는지)가 필수다.
 * 누가 몇 개를 해소했는지 사용 기록에 남긴다 (AI가 스스로 해소하는 빈도는 신뢰 지표다).
 * @returns 해소한 연결 수
 */
export function resolveStaleLinks(wiki: Wiki, docId: string, input: ResolveInput, now = new Date()): number {
  const resolved = resolveStale(intentCtx(wiki), docId, now, input);
  logUsage(wiki.paths.usageLog, { type: 'resolve', doc: docId, reviewer: input.reviewer, count: resolved }, now);
  return resolved;
}

/** 문서들이 건 코드만 다시 확인한다 */
const refreshDocs = (wiki: Wiki, ids: readonly string[], now: Date) => refreshWiki(wiki, { paths: [...new Set(ids.flatMap(doc => scopePaths(wiki, { doc }) ?? []))], now });

const leftIn = (wiki: Wiki, docId: string): NonNullable<ResolvedItem['left']> =>
  wiki.db
    .all<{ target: string; state: string }>("SELECT target, state FROM links WHERE doc_id = ? AND state IN ('stale', 'drift') ORDER BY target", docId)
    .map(l => ({ target: l.target, drift: l.state === 'drift' }));

/** 해소한 뒤 그 문서의 코드를 다시 확인해, 아직 확인이 필요한 연결. 편집기에서 고친 뒤라 색인이 낡았을 때 "0개"로 끝나지 않게 한다 */
export async function linksLeft(wiki: Wiki, docId: string, now = new Date()): Promise<NonNullable<ResolvedItem['left']>> {
  await refreshDocs(wiki, [docId], now);
  return leftIn(wiki, docId);
}

export const leftText = (left: NonNullable<ResolvedItem['left']>, t: Translate): string => left.map(l => (l.drift ? `${l.target} (${t('resolve.drift')})` : l.target)).join(', ');

/**
 * AI가 확인한 연결들을 해소한다. 색인은 해소한 뒤에 갱신한다: 먼저 갱신하면 AI가 확인한 뒤 바뀐 코드까지 검토 완료가 된다.
 * 갱신으로 새로 드러난 것은 left로 알려 다시 확인하게 한다
 */
export async function resolveStaleByAi(wiki: Wiki, items: readonly Omit<ResolveItem, 'reviewer'>[], now = new Date()): Promise<ResolvedItem[]> {
  const out = resolveStaleItems(intentCtx(wiki), items.map(i => ({ ...i, reviewer: 'ai' as const })), now);
  for (const r of out) if (!r.error) logUsage(wiki.paths.usageLog, { type: 'resolve', doc: r.docId, reviewer: 'ai', count: r.targets.length, targets: r.targets, ...(r.repeated && { repeated: r.repeated }) }, now);
  await refreshDocs(wiki, out.map(r => r.docId), now);
  return out.map(r => ({ ...r, left: leftIn(wiki, r.docId) }));
}

/** 좁힐 후보로 싣는 이름 수 */
const NARROW_NAMES = 5;

/**
 * 본문 그대로 거듭 해소된 파일 연결을 심볼로 좁히라는 안내 한 줄. 문서가 본문에 적은 이름(좁힐 후보)과 사람이 본 뒤 바뀐 이름을 함께 대어 고르게 한다.
 * 주제 본문에 적은 경로는 wiki_propose_link로 바꿀 수 없어 본문을 고치라고 한다
 */
export function narrowHint(wiki: Wiki, docId: string, target: string): string {
  const { db, t } = wiki;
  const doc = db.get<{ body: string; source: string }>('SELECT d.body, l.source FROM links l JOIN intent_docs d ON d.id = l.doc_id WHERE l.doc_id = ? AND l.target = ?', docId, target);
  if (!doc) return '';
  const inFile = db.all<{ name: string }>('SELECT DISTINCT name FROM link_names WHERE file = ?', target).map(r => r.name);
  const written = new Set(bodyCodeNames(doc.body, true));
  const names = inFile.filter(n => written.has(n) || written.has(n.split(/::|\./).at(-1)!)).slice(0, NARROW_NAMES);
  const changed = changedParts(db, wiki.root, wiki.paths.reviews, [{ docId, target }], [target], 1).parts[0]?.names.slice(0, NARROW_NAMES) ?? [];
  return [
    t(doc.source === 'body' ? 'resolve.repeatedBody' : 'resolve.repeated', { id: docId, target, count: REPEAT_RESOLVES }),
    ...(names.length ? [t('resolve.repeatedNames', { names: names.map(n => `${target}#${n}`).join(', ') })] : []),
    ...(changed.length ? [t('resolve.repeatedChanged', { names: changed.join(', ') })] : []),
  ].join(' ');
}

/** 결정 섹션: 모든 결정을 최근 결정 순으로, 구현 상태·대체 관계·링크한 주제와 함께 */
export async function listDecisions(wiki: Wiki): Promise<DecisionRow[]> {
  await refreshWiki(wiki);
  return decisionList(wiki.db);
}

/** 한 페이지의 타임라인: 결정의 변화·검토·연결 코드와 서술의 커밋을 시간순으로 (git에서 만든다) */
export async function getDocTimeline(wiki: Wiki, id: string): Promise<Timeline> {
  await refreshWiki(wiki);
  const timeline = docTimeline(wiki.paths, wiki.db, id);
  if (!timeline) throw new DevWikiError('intent.notFound', { id });
  return timeline;
}

/** 결정 섹션의 시간순 보기 (결정 로그) */
export async function getDecisionLog(wiki: Wiki): Promise<TimelineEvent[]> {
  await refreshWiki(wiki);
  return decisionLog(wiki.paths, wiki.db);
}

/** 코드 탭의 "설명 없는 파일만": 경로 아래에서 주제·자료 페이지가 설명하지 않는 파일 */
export async function getCodeGaps(wiki: Wiki, path: string): Promise<CodeGapsView> {
  await refreshWiki(wiki);
  const view = codeGaps(wiki.db, path, wiki.config.describe.exclude, untrackedOf(wiki));
  if (!view) throw new DevWikiError('code.notFound', { path });
  return view;
}

/** 얕게 읽은 코드 화면의 하위 디렉터리 하나(그 아래 파일 전부)의 파일·문서·설명 수 */
export async function getCodeEntryStats(wiki: Wiki, path: string): Promise<CodeEntryStats> {
  await refreshWiki(wiki);
  const stats = codeEntryStats(wiki.db, path, wiki.config.describe.exclude, untrackedOf(wiki));
  if (!stats) throw new DevWikiError('code.notFound', { path });
  return stats;
}

/** 코드 페이지: 디렉터리(빈 문자열은 루트)면 바로 아래 항목, 파일이면 심볼과 걸린 문서. shallow면 하위 디렉터리 수는 getCodeEntryStats로 따로 받는다 */
export async function getCodeView(wiki: Wiki, path: string, options: { shallow?: boolean } = {}): Promise<CodeDirView | CodeFileView | CodeUntrackedView> {
  await refreshWiki(wiki);
  const untracked = untrackedOf(wiki);
  const clean = path.replace(/^\/+|\/+$/g, '');
  const folder = untrackedFolderOf(untracked, clean);
  if (folder) {
    const disk = readDiskPath(wiki.paths.root, clean);
    if (!disk) throw new DevWikiError('code.notFound', { path });
    // 폴더 전체를 가리키는 연결에 더해, 지금 보는 안쪽 하위 폴더·파일을 가리키는 연결도 보인다 (REQ-119)
    const here = clean === folder ? [] : (disk.kind === 'dir' ? folderLinks(wiki.db, [clean]) : linksByFile(wiki.db, [clean])).get(clean) ?? [];
    const seen = new Set<string>();
    const whole = folderLinks(wiki.db, [folder]).get(folder) ?? [];
    const docs = [...whole, ...here].filter(l => !seen.has(`${l.id}|${l.target}`) && !!seen.add(`${l.id}|${l.target}`));
    return { kind: 'untracked', path: clean, folder, docs, described: whole.some(describes), ...(disk.kind === 'dir' && { entries: disk.entries, total: disk.total }) };
  }
  const view = codeView(wiki.db, path, wiki.config.describe.exclude, { ...options, untracked });
  if (!view) throw new DevWikiError('code.notFound', { path });
  const watched = watchStateOf(wiki, view.kind, view.path);
  if (view.kind !== 'file') return { ...view, ...(watched && { watched }) };
  const ex = explanationsOfFile(wiki.db, loadExplanations(wiki.paths.explanations), view.path);
  const parseErrors = view.parseStatus === 'partial' ? await parseErrorsOf(wiki, view.path) : undefined;
  const parse = view.lang ? languageById(view.lang)?.parse : undefined;
  return {
    ...view,
    ...(parseErrors && { parseErrors }),
    ...(watched && { watched }),
    ...(parse?.basic && !parse.ratesExported && { basicSupport: true as const }),
    ...(ex.size && { symbols: view.symbols.map(s => (ex.has(s.qualifiedName) ? { ...s, explanation: ex.get(s.qualifiedName)! } : s)) }),
  };
}

/** 주요 코드로 저장하는 꼴: 디렉터리는 그 아래 전부, 파일은 그 경로. `app/(auth)` 같은 이름의 특수 문자는 글자로 읽히게 한다 */
const watchPatternOf = (kind: 'dir' | 'file', path: string) => (kind === 'dir' ? `${globEscape(path)}/**` : globEscape(path));

/** 코드 화면의 주요 코드 표시: 스스로 골랐는지(self), 위 디렉터리가 골라졌는지(ancestor) */
function watchStateOf(wiki: Wiki, kind: 'dir' | 'file', path: string): 'self' | 'ancestor' | undefined {
  if (!path) return undefined;
  const watch = wiki.config.review.watch;
  const self = watchPatternOf(kind, path);
  if (watch.includes(self)) return 'self';
  return isExcluded(kind === 'dir' ? `${path}/_` : path, watch) ? 'ancestor' : undefined;
}

/**
 * 코드 탭에서 디렉터리·파일을 주요 코드로 켜고 끈다 (DEC-091). 설정 파일(review.watch)에 쓰므로 커밋된다.
 * 디렉터리를 켜면 그 아래에 따로 고른 항목은 지운다 (이미 포함되므로). 저장소 루트는 고를 수 없다
 * @returns 바뀐 주요 코드 목록
 */
/** 마지막 색인 기준의 추적 해제 폴더 중 지금 디스크에 있는 것 */
function untrackedOf(wiki: Wiki): string[] {
  return indexUntrackedFolders(wiki.db).filter(f => {
    try {
      return statSync(realpathLocal(join(wiki.paths.root, f))).isDirectory();
    } catch (e) {
      return e instanceof NetworkLinkError;
    }
  });
}

/**
 * 코드 탭의 폴더 추적 해제·다시 추적 (REQ-112): 설정 exclude에 `폴더/**`를 더하거나 뺀다. 커밋되는 설정이라 팀과 다른 PC가 같이 쓴다.
 * 색인 반영은 부르는 쪽이 코드 전체 확인으로 한다. 바뀐 exclude 목록을 돌려준다
 */
export function setCodeTracked(wiki: Wiki, path: string, tracked: boolean): string[] {
  const clean = path.replace(/^\/+|\/+$/g, '');
  if (!clean) throw new DevWikiError('code.notFound', { path });
  const pattern = `${globEscape(clean)}/**`;
  if (!tracked && !wiki.db.get('SELECT 1 FROM files WHERE substr(path, 1, ?) = ? LIMIT 1', clean.length + 1, `${clean}/`)) throw new DevWikiError('code.notFound', { path });
  return updateConfig(wiki, 'exclude', current => {
    if (!tracked) return current.includes(pattern) ? current : [...current, pattern];
    if (!current.includes(pattern)) throw new DevWikiError('code.notUntracked', { path: clean });
    return current.filter(p => p !== pattern);
  });
}

export function setReviewWatch(wiki: Wiki, path: string, on: boolean): string[] {
  const clean = path.replace(/^\/+|\/+$/g, '');
  if (!clean) throw new DevWikiError('code.notFound', { path });
  const isFile = !!wiki.db.get('SELECT 1 FROM files WHERE path = ?', clean);
  if (!isFile && !wiki.db.get('SELECT 1 FROM files WHERE path LIKE ? LIMIT 1', `${clean}/%`)) throw new DevWikiError('code.notFound', { path });
  const pattern = watchPatternOf(isFile ? 'file' : 'dir', clean);
  return updateConfig(wiki, 'review', review => {
    const next = on
      ? [...review.watch.filter(p => isFile || ![clean, globEscape(clean)].some(at => p === at || p.startsWith(`${at}/`))), pattern]
      : review.watch.filter(p => p !== pattern && p !== (isFile ? clean : `${clean}/**`));
    return { ...review, watch: [...new Set(next)].sort() };
  }).watch;
}

/** 코드 화면에 보일 못 읽은 줄 수. 문법 하나가 파일 끝까지 번지면 많아지므로 앞만 보인다 */
const PARSE_ERROR_LINES = 20;

/**
 * 일부만 파싱된 파일의 못 읽은 줄. 색인에는 저장하지 않고 화면을 열 때 다시 파싱한다
 * (그런 파일은 드물고, 스키마를 늘리지 않으려고)
 */
async function parseErrorsOf(wiki: Wiki, path: string): Promise<{ lines: number[]; total: number } | undefined> {
  const lang = parseLangOf(path);
  if (!lang) return undefined;
  let source: string;
  try {
    source = readFileSync(join(wiki.paths.root, path), 'utf8');
  } catch {
    return undefined;
  }
  const parsers = await loadParsers();
  try {
    const lines = withTree(parsers, lang, source, errorLines);
    return { lines: lines.slice(0, PARSE_ERROR_LINES), total: lines.length };
  } catch (e) {
    // 파서가 견디지 못하는 파일도 소스는 보인다
    if (isWasmDeath(e)) return { lines: [], total: 0 };
    throw e;
  }
}

/** 코드 탭 디렉터리 화면의 의존 요약: 이 디렉터리 밖으로·밖에서 오는 연결을 상대 디렉터리별로 */
export async function getDirDeps(wiki: Wiki, path: string): Promise<DirDeps> {
  return dirDeps(wiki.db, path);
}

/** 코드 화면의 의존 관계: 이 파일이 쓰는 파일(import·use·mod)과 이 파일을 쓰는 파일 */
/** 구조 탭의 디렉터리 의존 그래프 (경로 앞 depth 단계로 묶음) */
export async function getDirGraph(wiki: Wiki, depth: number): Promise<DirGraph> {
  return dirGraph(wiki.db, depth);
}

/** 디렉터리 의존 표의 칸 하나: 어느 파일이 어느 파일을 쓰는지 */
export async function getDirGraphFiles(wiki: Wiki, depth: number, from: string, to: string): Promise<{ from: string; to: string[] }[]> {
  return dirGraphFiles(wiki.db, depth, from, to);
}

/** 저장소의 패키지(워크스페이스 멤버, 단일 패키지 저장소의 루트)와 패키지 사이 연결 */
export async function getPackages(wiki: Wiki): Promise<PackageList> {
  return packageList(wiki.db);
}

/** 구조 탭의 패키지 의존 그래프 */
export async function getPackageGraph(wiki: Wiki): Promise<PackageGraph> {
  return packageGraph(wiki.db);
}

/** AI·CLI용 패키지 목록 글 (wiki_packages, devwiki packages) */
export function renderPackageList(list: PackageList, t: Translate): string {
  if (!list.packages.length && !list.errors.length) return t('packages.none');
  const names = (edges: PackageView['uses']) => edges.map(e => `${e.name || e.dir || t('packages.root')} (${e.links})`).join(', ') || '-';
  const lines = list.packages.map(p => {
    const head = `- ${p.name || t('packages.unnamed')} [${p.ecosystem}${p.version ? ` ${p.version}` : ''}] ${p.dir || t('packages.root')}`;
    const desc = p.description ? ` — ${p.description}` : '';
    return `${head}${desc}\n  ${t('packages.detail', { entry: p.entry ?? '-', files: p.files, uses: names(p.uses), usedBy: names(p.usedBy) })}`;
  });
  if (list.errors.length) lines.push('', t('packages.errors', { list: list.errors.map(e => `${e.path}: ${e.message}`).join('; ') }));
  return lines.join('\n');
}

/** wiki_context_for 끝에 붙이는 한 줄: 파일들이 속한 패키지와 그 패키지가 쓰는·쓰이는 패키지. 패키지가 둘 이상일 때만 */
function packageContext(wiki: Wiki, paths: readonly string[]): string | null {
  // 패키지 하나인 저장소는 패키지 사이 연결(저장소 전체 import 풀이)을 구하지 않는다. 파일 문맥마다 5ms쯤 들었다
  if (loadPackages(wiki.db).packages.length < 2) return null;
  const list = packageList(wiki.db);
  const deepest = (path: string) => list.packages.filter(p => !p.dir || path === p.dir || path.startsWith(`${p.dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0];
  const hits = [...new Map(paths.map(deepest).filter((p): p is PackageView => !!p).map(p => [p.key, p])).values()];
  if (!hits.length) return null;
  const names = (edges: PackageView['uses']) => edges.map(e => e.name || e.dir || wiki.t('packages.root')).join(', ') || '-';
  return hits.map(p => wiki.t('context.package', { name: p.name || p.dir || wiki.t('packages.root'), dir: p.dir || '.', uses: names(p.uses), usedBy: names(p.usedBy) })).join('\n');
}

/** 코드 본문 검색: 낱말이 든 줄을 파일·줄 번호로 (대소문자 무시, 정규식 아님). path로 범위를 좁힌다 */
export async function searchCodeLines(wiki: Wiki, query: string, opts: TextSearchOptions = {}): Promise<TextSearch & { about: Record<string, string[]> }> {
  await refreshWiki(wiki);
  const found = searchCodeText(wiki.db, wiki.paths.root, query, opts);
  return { ...found, about: topicsOfFiles(wiki.db, [...new Set(found.hits.map(h => h.path))]) };
}

/** 한 심볼을 추가·수정·삭제한 커밋 */
export async function getSymbolHistory(wiki: Wiki, path: string, symbol: string): Promise<{ available: boolean; commits: SymbolCommit[]; more: boolean }> {
  await refreshWiki(wiki);
  return symbolHistory(wiki.db, await loadParsers(), wiki.paths.root, path, symbol);
}

/** 코드 탭 디렉터리의 항목별 최근 변경 */
export function getRecentInDir(wiki: Wiki, dir: string): { available: boolean; entries: Record<string, LastCodeChange> } {
  return recentInDir(wiki.paths.root, dir);
}

/** 한 파일의 바뀐 심볼 (commit이 null이면 커밋 전 변경) */
export async function getSymbolChanges(wiki: Wiki, path: string, commit: string | null, at?: string): Promise<SymbolChanges> {
  return symbolChanges(await loadParsers(), wiki.paths.root, path, commit, at, wiki.config.exclude);
}

/** 심볼 이력의 커밋 하나에서 그 심볼이 바뀌기 전과 뒤의 코드 */
export async function getSymbolPatch(wiki: Wiki, path: string, symbol: string, commit: string | null, at?: string): Promise<{ before: string | null; after: string | null }> {
  return symbolPatch(await loadParsers(), wiki.paths.root, path, symbol, commit, at, wiki.config.exclude);
}

/** 문서마다 다루는 코드가 마지막으로 바뀐 때 (결정 표의 '최근 코드 변경') */
export async function getLastCodeChanges(wiki: Wiki): Promise<{ available: boolean; docs: Record<string, LastCodeChange> }> {
  await refreshWiki(wiki);
  return lastCodeChanges(wiki.db, wiki.paths.root);
}

/** 문서(주제면 정한 결정까지)가 다루는 코드의 최근 커밋 */
export async function getCodeActivity(wiki: Wiki, docId: string): Promise<CodeActivity> {
  await refreshWiki(wiki);
  return codeActivity(wiki.db, wiki.paths.root, docId);
}

/** 소스 보기의 줄별 마지막 커밋 */
export function getFileBlame(wiki: Wiki, path: string): FileBlame {
  return fileBlame(wiki.db, wiki.paths.root, path);
}

/** 커밋 전 변경 목록의 파일별 바뀐 심볼 수 */
export async function getWorkingSymbolCounts(wiki: Wiki): Promise<Record<string, WorkingSymbolCounts>> {
  return workingSymbolCounts(await loadParsers(), wiki.paths.root, wiki.config.exclude);
}

/** 소스 보기에 표시할 커밋 전 바뀐 줄 */
export function getWorkingLineChanges(wiki: Wiki, path: string): LineChanges {
  return workingLineChanges(wiki.db, wiki.paths.root, path);
}

/** AI 해소의 근거: 해소 직전 검토한 판 → 해소한 판에서 바뀐 내용 */
export async function getResolutionDiff(wiki: Wiki, docId: string, target: string): Promise<ReviewDiff> {
  return withSymbols(resolutionDiff(wiki.db, wiki.paths.root, wiki.paths.reviews, docId, target), target);
}

/** 커밋 전 변경 검토: 바뀐 파일, 줄 수, 그 파일에 걸린 문서 */
export async function getWorkingChanges(wiki: Wiki): Promise<WorkingChanges> {
  await refreshWiki(wiki);
  return workingChanges(wiki.db, wiki.paths.root, wiki.config.exclude);
}

/** 커밋 전 변경 한 파일의 diff (바뀐 파일 목록에 있는 경로만) */
export function getWorkingPatch(wiki: Wiki, path: string): FilePatch {
  return workingPatch(wiki.paths.root, path, wiki.config.exclude);
}

/** 코드 화면의 변경 이력: 이 파일을 바꾼 커밋(이름 바뀐 앞쪽 포함)과 커밋 전 변경 */
export function getFileHistory(wiki: Wiki, path: string): FileHistory {
  return fileHistory(wiki.db, wiki.paths.root, path, wiki.config.exclude);
}

/** 커밋 하나(commit이 null이면 커밋 전 변경)가 이 파일을 어떻게 바꿨나. at은 그 커밋 당시 경로 */
export function getFileCommitPatch(wiki: Wiki, path: string, commit: string | null, at?: string): FilePatch {
  return fileCommitPatch(wiki.db, wiki.paths.root, path, commit, at, wiki.config.exclude);
}

/** 문서의 연결 하나가 마지막 검토 뒤 어떻게 바뀌었나 (stale을 검토할 때 무엇을 봐야 하는지) */
export async function getReviewDiff(wiki: Wiki, docId: string, target: string): Promise<ReviewDiff> {
  await refreshWiki(wiki);
  return withSymbols(reviewDiff(wiki.db, wiki.paths.root, wiki.paths.reviews, docId, target), target);
}

/** 검토 diff의 파일마다 바뀐 심볼 요약과, 심볼 연결이면 그 심볼의 자리를 붙인다. 내용을 못 읽은 쪽(이진·큰 파일)이 있으면 붙이지 않는다 */
async function withSymbols(diff: ReviewDiff, target: string): Promise<ReviewDiff> {
  if (diff.files.length === 0) return diff;
  const parsers = await loadParsers();
  for (const f of diff.files) {
    // 구조 연결의 가상 파일(구조 글)은 코드가 아니다
    if (f.path.startsWith(STRUCTURE_PREFIX)) continue;
    if ((f.before === null && f.change !== 'added') || (f.after === null && f.change !== 'removed')) continue;
    f.symbols = symbolChangesOfTexts(parsers, f.path, f.before ?? '', f.after ?? '');
    const symbol = target.startsWith(`${f.path}#`) ? target.slice(f.path.length + 1) : null;
    if (symbol) f.focus = { symbol, before: symbolRangesOfText(parsers, f.path, f.before ?? '', symbol), after: symbolRangesOfText(parsers, f.path, f.after ?? '', symbol) };
  }
  return diff;
}

/** 파일 의존과, 상대 파일마다 무엇을 하는 파일인지(설명하는 주제의 제목) */
export async function getFileDeps(wiki: Wiki, path: string): Promise<FileDeps & { about: Record<string, string[]> }> {
  const deps = fileDeps(wiki.db, wiki.paths.root, await loadParsers(), path);
  return { ...deps, about: topicsOfFiles(wiki.db, [...new Set([...deps.uses, ...deps.usedBy].map(d => d.path))]) };
}

/** 코드 화면의 "이름이 같은 곳": 심볼 이름이 쓰인 줄과 그 줄을 품은 심볼 (이름으로만 맞춘다) */
export async function getSymbolUsages(wiki: Wiki, path: string, symbol: string): Promise<UsageResult> {
  return findUsages(wiki.db, wiki.paths.root, await loadParsers(), path, symbol);
}

/** 코드 화면의 "부르는 것": 심볼 본문에 쓰인 이름 중 같은 파일·import한 파일의 심볼과 이름이 맞는 것 */
export async function getSymbolCalls(wiki: Wiki, path: string, symbol: string): Promise<CallResult> {
  return findCalls(wiki.db, wiki.paths.root, await loadParsers(), path, symbol);
}

/** 코드 화면의 호출 그래프: 심볼 하나를 부르는 심볼과 그 심볼이 부르는 심볼(한 단계). 노드에 용어집 말과 걸린 결정을 붙인다 */
export async function getCallNeighbors(wiki: Wiki, path: string, symbol: string): Promise<CallNeighbors> {
  const docs = docsAt(wiki.db);
  const glossary = readableGlossary(wiki);
  const terms = new Map<string, string>();
  for (const [code, locs] of termLocations(wiki.db, glossary, wiki.config.describe.exclude)) for (const l of locs) if (!terms.has(`${l.path}#${l.symbol}`)) terms.set(`${l.path}#${l.symbol}`, glossary[code]!.term);
  return callNeighbors(wiki.db, wiki.paths.root, await loadParsers(), path, symbol, { docs, term: (p, s) => terms.get(`${p}#${s}`) ?? null });
}

/**
 * AI용 wiki_refs: 심볼 하나를 누가 부르고(import로 확인된 곳과 이름만 같은 곳을 나눔) 무엇을 부르는지, 그 자리들에 걸린 결정.
 * 대상은 '경로#심볼' 또는 심볼 이름이다. 이름이 여러 심볼에 맞으면 후보를 돌려준다.
 */
export async function getSymbolRefs(wiki: Wiki, input: string, options: ServeOptions): Promise<string> {
  if (options.refresh !== false) await refreshWiki(wiki);
  const hash = input.indexOf('#');
  const normalized = hash > 0 ? `${toRepoRelative(wiki.root, resolve(wiki.root, input.slice(0, hash).trim()))}#${input.slice(hash + 1).trim()}` : input;
  const resolved = resolveRefTarget(wiki.db, normalized, readableGlossary(wiki));
  if ('candidates' in resolved) return renderCandidates(wiki.t, input, resolved.candidates);
  const { path, symbol } = resolved.target;
  const parsers = await loadParsers();
  const usages = findUsages(wiki.db, wiki.paths.root, parsers, path, symbol);
  const calls = findCalls(wiki.db, wiki.paths.root, parsers, path, symbol);
  logUsage(wiki.paths.usageLog, { type: 'refs', source: options.source, target: `${path}#${symbol}` });
  return renderSymbolRefs(wiki.db, wiki.t, resolved.target, usages, calls);
}

/** 코드 화면의 소스 보기: 인덱스에 있는 파일의 지금 내용 */
export function getSourceFile(wiki: Wiki, path: string): SourceFile {
  // 추적 해제 폴더 안의 파일은 색인에 없다. 그 폴더 안일 때만 디스크에서 읽는다 (REQ-112)
  if (untrackedFolderOf(indexUntrackedFolders(wiki.db), path)) return readUntrackedSource(wiki.paths.root, path);
  return readSource(wiki.db, wiki.paths.root, path);
}

/** 문서 검색: 용어집의 말·다른 말로 찾으면 그 코드 이름을 쓴 문서도 찾는다 */
export function searchIntentDocs(wiki: Wiki, query: string, limit?: number): DocHit[] {
  return searchDocs(wiki.db, query, limit, readableGlossary(wiki));
}

/** 용어집 검색 (GUI 검색창·wiki_search) */
export function searchGlossaryTerms(wiki: Wiki, query: string, limit?: number): TermHit[] {
  const glossary = readableGlossary(wiki);
  const hits = searchGlossary(glossary, query, limit);
  const locs = termLocations(wiki.db, Object.fromEntries(hits.map(h => [h.code, glossary[h.code]!])), wiki.config.describe.exclude);
  return hits.map(h => {
    const at = locs.get(h.code)?.[0];
    return at ? { ...h, location: { path: at.path, symbol: at.symbol } } : h;
  });
}

/** GUI 검색창의 코드 결과: 파일·심볼 이름으로 찾는다 */
export function searchCodeNames(wiki: Wiki, query: string, limit?: number): CodeHit[] {
  return searchCode(wiki.db, query, limit);
}

/** 링크가 가리킨 파일·심볼(`경로`나 `경로#심볼`)이 지금 없을 때, 옮겨 갔을 만한 곳 */
export function movedTargets(wiki: Wiki, target: string): string[] {
  return similarTargets(wiki.db, target);
}

/** GUI 검색창의 요청·보고서 결과 */
export function searchWorkRecords(wiki: Wiki, query: string, limit?: number): RecordHit[] {
  return searchRecords(
    [
      ...orIfBroken(wiki, () => listRequests(wiki), []).map(r => ({ kind: 'request' as const, id: r.id, title: r.text, status: r.status, at: r.at })),
      ...listWikiReports(wiki).map(r => ({ kind: 'report' as const, id: r.id, title: r.title, at: r.createdAt })),
    ],
    query,
    limit,
  );
}

/** 승인 뒤 직접 바뀌어 사람의 확인을 기다리는 문서 ID */
export const editedAfterApproval = (wiki: Wiki): string[] => orIfBroken(wiki, () => approvalChanges(approvalCtx(wiki)), []).map(c => c.docId);

export function getIntentStatus(wiki: Wiki): IntentStatus {
  const found = intentStatus(intentCtx(wiki));
  checkApprovals(wiki);
  orIfBroken(wiki, () => loadLinkProposals(wiki.paths.linkProposals), []);
  // 읽지 못한 상태 파일은 맨 앞에 둔다: 이것부터 풀어야 나머지가 맞고, CLI status는 경고를 앞에서부터 몇 개만 보인다
  const broken = brokenStateFiles(wiki).map(f =>
    f.notice === undefined
      ? { path: f.path, key: f.conflict ? ('wiki.broken.warning' as const) : f.empty ? ('wiki.broken.emptyWarning' as const) : ('wiki.broken.syntaxWarning' as const), params: { path: f.path } }
      : { path: f.path, key: 'wiki.configErrorNotice' as const, params: { reason: configErrorReason(wiki)! } });
  // 설정 키 오타는 기본값으로 조용히 돌아가 사람도 AI도 모른다. 문서 경고와 같은 자리(status·검토 탭)에, 묻히지 않게 문서 경고보다 앞에 보인다
  const file = relative(wiki.root, wiki.paths.config).replaceAll('\\', '/');
  const config = wiki.unknownConfigKeys.map(key => ({ path: file, key: 'config.unknownKey' as const, params: { key, file } }));
  return { ...found, warnings: [...broken, ...config, ...found.warnings] };
}

/**
 * 승인 기준점은 문서나 코드가 바뀐 동기화만 읽는다. 상태 조회와 brief에서는 여기서 읽어 보고, 깨졌거나 비었으면 알림 목록에 적는다.
 * 그때는 다음 동기화가 건너뛰지 않게 한다: 건너뛰면 고친 것으로 보여 같은 알림이 되풀이된다
 */
function checkApprovals(wiki: Wiki): void {
  if (!orIfBroken(wiki, () => loadApprovalsGuarded(approvalCtx(wiki)), null)) deferSync(wiki.db);
}

/** 결정과 함께 보일 용어집. 용어는 부르는 말이지 결정이 아니라서, 파일이 깨졌으면 빈 용어집으로 본다. 고치는 자리와 용어집 화면은 loadGlossary를 쓴다 */
const readableGlossary = (wiki: Wiki): Glossary => orIfBroken(wiki, () => loadGlossary(wiki.paths.glossary, wiki.db), {});

const readText = (file: string): string => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};

/** YAML은 머리 주석만 남은 것도 빈 파일이다 */
const brokenFile = (path: string, text: string): BrokenFile => ({ path, conflict: hasConflictMarkers(text), ...(!(path.endsWith('.yaml') ? text.replace(/^#.*$/gm, '') : text).trim() && { empty: true }) });

/**
 * 읽지 못한 상태 파일: .devwiki 바로 아래의 YAML과 요청 목록 가운데 병합 충돌 표시가 남았거나, 글이 아니거나(UTF-16·0), 마지막 갱신이 읽지 못한 것.
 * 판 기록(format.yaml)은 충돌해도 읽고 다음 쓰기가 정리하므로 뺀다. 고치라고 하면 낮은 판을 골라 옛 판 막기가 풀릴 수 있다 (DEC-114)
 */
function brokenStateFiles(wiki: Wiki): BrokenFile[] {
  const configNotice = configErrorNotice(wiki);
  return readdirSync(wiki.paths.dir)
    .filter(name => (name.endsWith('.yaml') && name !== FORMAT_FILE) || name === 'requests.md')
    .map(name => join(wiki.paths.dir, name))
    .flatMap(file => {
      const path = toRepoRelative(wiki.root, file);
      // 설정은 글을 보지 않고 읽은 결과로만 정한다: 값이 틀린 것도 읽지 못한 것이고, 그 알림 글이 따로 있다
      if (file === wiki.paths.config) return configNotice === null ? [] : [{ ...brokenFile(path, readText(file)), notice: configNotice }];
      const text = readText(file);
      return hasConflictMarkers(text) || text.includes('\0') || wiki.broken?.has(file) ? [brokenFile(path, text)] : [];
    });
}

// 번호 없는 이름은 비전뿐이다. goal.md·spec.md 같은 이름은 사람이 둔 글일 수 있다
const DOC_FILE_NAME = new RegExp(`^(?:${TYPE_INFO.vision.prefix}|(?:${Object.values(TYPE_INFO).map(i => i.prefix).join('|')})-\\d+)\\.md$`, 'i');

/**
 * 마지막 동기화가 읽지 못한 의도 문서의 경고. 머리 블록을 해석하지 못했거나, 파일 이름이 문서 ID 꼴이거나, 지난번 내용이 색인에 있는 것만이다:
 * 문서 폴더에 둔 README처럼 머리가 없는 파일은 결정이 아니라서, 알리면 모든 답에 헛알림이 붙는다
 */
const unreadableDocs = (wiki: Wiki): DocWarning[] =>
  lastDocWarnings(wiki.db).filter(w =>
    isUnreadable(w) && (w.key === 'intent.warn.badFrontmatter' || DOC_FILE_NAME.test(basename(w.path)) || wiki.db.get('SELECT 1 FROM intent_docs WHERE path = ?', w.path) !== undefined));

/** 읽지 못한 위키 파일: 충돌 표시가 남은 상태 파일과 색인에서 빠진 문서 */
export function brokenWikiFiles(wiki: Wiki): BrokenFile[] {
  const docs = [...new Set(unreadableDocs(wiki).map(w => w.path))];
  return [...brokenStateFiles(wiki), ...docs.map(path => brokenFile(path, readText(join(wiki.root, path))))];
}

/**
 * MCP 결과에 붙이는, 읽지 못한 위키 파일 알림. MCP는 세션을 모르므로 이 서버가 떠 있는 동안 파일마다 한 번만 알린다.
 * 설정 파일은 뺀다: configErrorNotice가 고칠 때까지 결과마다 알리므로, 여기에도 넣으면 한 결과에 두 번 나온다
 */
export function brokenFilesNotice(wiki: Wiki): string | null {
  const files = brokenWikiFiles(wiki).filter(f => f.notice === undefined);
  const told = wiki.toldBroken ?? new Set();
  const fresh = files.filter(f => !told.has(f.path));
  // 고친 파일은 빠지므로, 또 깨지면 다시 알린다
  wiki.toldBroken = new Set(files.map(f => f.path));
  return fresh.length ? brokenFilesText(wiki.t, fresh) : null;
}

// ── AI에게 주는 텍스트 ──────────────────────────────────────

export type { Brief, FileContext };

export interface ServeOptions {
  /** 렌더링 전에 인덱스를 갱신할지 (기본 true). 증분이라 변경이 없으면 수십 ms다 */
  refresh?: boolean;
  /** 사용 기록에 남길 호출 주체 (mcp, hook, cli 등) */
  source: string;
}

/** 용어집의 코드 이름 중 지금 코드에서 찾지 못한 것. 색인에 없어도 필드·enum 값·모듈 경로로 코드에 있으면 뺀다 */
function termsNotInCode(wiki: Wiki): string[] {
  const missing = missingTerms(wiki.db, readableGlossary(wiki));
  if (!missing.length) return [];
  const checker = codeNameChecker(wiki.db, wiki.root);
  return missing.filter(code => !checker.exists(code));
}

/** 색인되는 describe.exclude 범위를 추적 해제하라고 권할 파일 수. 폴더째 데이터·사본이 걸린 경우만 잡는다 */
export const UNTRACK_HINT_FILES = 100;

/**
 * describe.exclude 규칙 가운데 색인된 파일이 UNTRACK_HINT_FILES개 이상 걸린 것.
 * describe.exclude를 색인 제외로 잘못 쓴 경우를 AI가 고치게 brief와 status에 알린다 (REQ-115)
 */
export function indexedDescribeExcludes(wiki: Wiki): { pattern: string; n: number }[] {
  const patterns = wiki.config.describe.exclude;
  if (!patterns.length) return [];
  const paths = wiki.db.all<{ path: string }>('SELECT path FROM files').map(r => r.path);
  return patterns
    // 규칙마다 파일 수천 개를 대므로 폴더 답을 기억하는 판정기를 쓴다 (matchesPattern과 같은 답)
    .map(pattern => ({ pattern, n: paths.filter(excludeFilter([pattern])).length }))
    .filter(x => x.n >= UNTRACK_HINT_FILES);
}

/** brief 렌더링. MCP·CLI와 세션 시작 hook이 같은 내용을 보도록 한 곳에서 만든다. */
function renderBriefFor(wiki: Wiki): Brief {
  checkApprovals(wiki);
  const tasks = taskBriefLine(wiki);
  // 큰 저장소의 첫 세션은 색인을 다 만들지 못할 수 있다. 그러면 코드에 있는지 알 수 없어, 멀쩡한 용어를 지우라거나 결정이 끊겼다고 하지 않는다
  const unindexed = !indexStatus(wiki.db).lastFullScan;
  const brief = renderBrief(wiki.db, wiki.t, {
    tokens: wiki.config.brief.tokens,
    staleTop: wiki.config.brief.staleTop,
    openRequests: openRequests(wiki),
    inGuide: guideDecisions(wiki.root, wiki.config.fallback.files),
    reconfirm: orIfBroken(wiki, () => reconfirmBriefLines(reconfirmStatus(lifeCtx(wiki)), wiki.t, wiki.config.brief.reconfirmTop), []),
    unindexed,
    missingTerms: unindexed ? [] : termsNotInCode(wiki),
    notices: indexedDescribeExcludes(wiki).map(x => wiki.t('brief.untrackHint', x)),
    ...(tasks && { tasks }),
  });
  // 본문 예산 때문에 잘리지 않게 앞에 붙인다. 번호 겹침은 병합 뒤에만 생겨 보통은 없다
  const skipped = skippedProposals(lastDocWarnings(wiki.db));
  if (!skipped.length) return brief;
  const items = skipped.slice(0, NOTICE_ITEMS_MAX).map(p => `- ${p.id} "${p.title}" [${p.path}] ↔ ${p.other}`);
  const text = `${wiki.t('brief.skippedProposals', { items: items.join('\n') })}\n\n${brief.text}`;
  return { ...brief, text, tokens: estimateTokens(text) };
}

// ── AI 작업 큐 (DEC-087) ───────────────────────────────────

export { BOOTSTRAP_PARTS, TASK_KINDS, type BootstrapPart, type TaskKind, type TaskSource };

export interface TaskView {
  id: string;
  kind: TaskKind;
  part?: BootstrapPart;
  path?: string;
  /** 설명은 심볼 수, 주제 적재는 파일 수, 나머지 적재는 1 */
  count: number;
  source: TaskSource;
  createdAt: string;
}

const taskItems = (x: Pick<Task, 'symbols' | 'files' | 'targets'>) => x.symbols?.length ?? x.files?.length ?? x.targets?.length ?? 1;
const taskView = (x: Task): TaskView => ({
  id: x.id,
  kind: x.kind,
  ...(x.part && { part: x.part }),
  ...(x.path !== undefined && { path: x.path }),
  count: taskItems(x),
  source: x.source,
  createdAt: x.created_at,
});

/** GUI 접근 기록의 최근 limit줄. root를 주면 그 프로젝트 GUI 서버, 없으면 허브의 기록이다 (위키를 열지 않는다) */
export function readGuiAccessLog(root: string | undefined, limit: number): string[] {
  return readAccessLog(root === undefined ? hubAccessLogFile() : wikiPaths(root).accessLog, limit);
}

/**
 * GUI 서버의 접근 기록 파일. 커밋하지 않게, 예전에 만든 위키에도 .gitignore 줄을 더한다.
 * 줄을 더하지 못해도(읽기 전용, 더 새 판이 고친 위키) 서버는 띄운다
 */
export function prepareAccessLog(wiki: Wiki): string {
  try {
    ensureLine(wiki.paths.gitignore, 'access.log*');
  } catch {
    // 기록은 부가 기능이다
  }
  return wiki.paths.accessLog;
}

/** 큐 파일은 커밋하지 않는다. 골격을 만든 뒤에 생긴 줄이라, 예전에 만든 위키에도 처음 쓸 때 더한다 */
function saveQueue(wiki: Wiki, tasks: readonly Task[]): void {
  ensureLine(wiki.paths.gitignore, 'tasks.yaml');
  saveTasks(wiki.paths.tasks, tasks, wiki.t('tasks.header'));
}

function taskBriefLine(wiki: Wiki): string | null {
  const { bootstrap, explain, alias } = orIfBroken(wiki, () => countTasks(wiki.paths.tasks), { bootstrap: 0, explain: 0, alias: 0 });
  const n = bootstrap + explain + alias;
  return n ? wiki.t('brief.tasksLine', { n, bootstrap, explain, alias }) : null;
}

export interface AddTasksInput {
  kind: TaskKind;
  /** explain: 파일·디렉터리('' 전체)·'파일#심볼' / bootstrap topics: 디렉터리 / alias: 대상 하나('' 별칭 없는 것 모두) */
  path?: string;
  /** bootstrap만. 없으면 세 갈래 모두 */
  part?: BootstrapPart;
  source: TaskSource;
}

/**
 * 큐에 작업을 담는다. 디렉터리(전체 포함)를 담으면 자동 선별(export·주석 기준)이고,
 * 파일이나 심볼을 집어 담으면 그것이 곧 요청이라 설명이 최신인 것만 뺀다. 이미 담긴 것은 합친다.
 */
/** items: 새로 담은 대상 수, waiting: 요청했지만 이미 큐에서 기다리던 대상 수 */
export async function addTasks(wiki: Wiki, input: AddTasksInput, now = new Date()): Promise<{ added: TaskView[]; items: number; waiting: number }> {
  if (!TASK_KINDS.includes(input.kind)) throw new DevWikiError('tasks.badKind', { kind: String(input.kind), kinds: TASK_KINDS.join(', ') });
  if (input.part && !BOOTSTRAP_PARTS.includes(input.part)) throw new DevWikiError('tasks.badPart', { part: String(input.part), parts: BOOTSTRAP_PARTS.join(', ') });
  await refreshWiki(wiki);
  return updateFile(wiki.paths.tasks, () => {
    const tasks = loadTasks(wiki.paths.tasks);
    const exclude = wiki.config.describe.exclude;
    const path = (input.path ?? '').trim().replace(/^\/+|\/+$/g, '');
    let fresh: Omit<Task, 'id' | 'created_at'>[];
    if (input.kind === 'explain') {
      const pinned = path.includes('#') || !!wiki.db.get('SELECT 1 FROM files WHERE path = ?', path);
      const targets = selectExplainTargets(wiki.db, loadExplanations(wiki.paths.explanations), wiki.lang, exclude, { path, auto: !pinned });
      fresh = [...targets].map(([file, symbols]) => ({ kind: 'explain' as const, path: file, symbols, source: input.source }));
    } else if (input.kind === 'alias') {
      fresh = [{ kind: 'alias' as const, targets: selectAliasTargets(wiki.db, loadGlossary(wiki.paths.glossary, wiki.db), path), source: input.source }];
    } else {
      const parts = input.part ? [input.part] : bootstrapParts('all');
      fresh = parts.flatMap((part): Omit<Task, 'id' | 'created_at'>[] =>
        part === 'topics'
          ? topicTaskInputs(wiki.db, exclude, path).map(g => ({ kind: 'bootstrap' as const, part, path: g.path, files: g.files, source: input.source }))
          : [{ kind: 'bootstrap' as const, part, source: input.source }],
      );
    }
    const before = tasks.reduce((n, x) => n + taskItems(x), 0);
    const added = enqueue(tasks, fresh, now);
    saveQueue(wiki, tasks);
    const items = tasks.reduce((n, x) => n + taskItems(x), 0) - before;
    return { added: added.map(taskView), items, waiting: fresh.reduce((n, x) => n + taskItems(x), 0) - items };
  });
}

/** init의 light·full: 초기 적재를 담고, full은 자동 선별한 설명도 담는다. 처리는 사용자가 AI에게 요청할 때 한다 */
export async function queueInitTasks(wiki: Wiki, mode: 'light' | 'full', now = new Date()): Promise<{ bootstrap: number; explain: number }> {
  let bootstrap = 0;
  for (const part of bootstrapParts(mode)) bootstrap += (await addTasks(wiki, { kind: 'bootstrap', part, source: 'init' }, now)).added.length;
  const explain = mode === 'full' ? (await addTasks(wiki, { kind: 'explain', path: '', source: 'init' }, now)).items : 0;
  return { bootstrap, explain };
}

export function listTasks(wiki: Wiki): TaskView[] {
  return loadTasks(wiki.paths.tasks).map(taskView);
}

export function clearTasks(wiki: Wiki): number {
  return updateFile(wiki.paths.tasks, () => {
    const n = loadTasks(wiki.paths.tasks).length;
    saveQueue(wiki, []);
    return n;
  });
}

/** 다음 작업과 AI에게 줄 내용. 초기 적재를 먼저 꺼낸다 */
export async function nextTaskFor(wiki: Wiki, kind?: TaskKind): Promise<{ task: TaskView; text: string; remaining: number } | null> {
  await refreshWiki(wiki);
  const tasks = loadTasks(wiki.paths.tasks);
  const task = nextTask(tasks, kind);
  if (!task) return null;
  let text =
    task.kind === 'explain' ? renderExplainTask(wiki.db, wiki.root, wiki.t, task)
    : task.kind === 'alias' ? renderAliasTask(wiki.db, loadGlossary(wiki.paths.glossary, wiki.db), wiki.t, task)
    : renderBootstrapTask(wiki.db, wiki.t, wiki.config.describe.exclude, task);
  if (task.kind === 'explain') {
    // AI 세션에는 작업 코드에 나온 용어만 붙인다: 용어집 전체는 세션 맥락을 크게 먹는다 (실행기는 전체를 캐시로 넣는다)
    const glossary = loadGlossary(wiki.paths.glossary, wiki.db);
    const codes = termsIn(glossary, text);
    if (codes.length) text += `\n\n${wiki.t('tasks.explain.terms', { terms: renderTerms(glossary, codes) })}`;
  }
  return { task: taskView(task), text, remaining: tasks.length };
}

export interface SubmitTaskInput {
  /** explain: 심볼(qualified_name) → 설명 */
  explanations?: Record<string, string>;
  /** bootstrap: 무엇을 제안했는지 한 줄 */
  note?: string;
  /** alias: 대상 열쇠 → 더할 말 */
  aliases?: Record<string, string[]>;
}

/** 작업 결과를 받는다. 설명은 저장하고, 빠진 심볼이 있으면 그것만 남긴 채 작업을 둔다 */
export async function submitTask(wiki: Wiki, id: string, input: SubmitTaskInput): Promise<{ done: boolean; saved: number; missing: string[]; unknown: string[]; remaining: number }> {
  await refreshWiki(wiki);
  return updateFile(wiki.paths.tasks, () => {
    const tasks = loadTasks(wiki.paths.tasks);
    const task = findTask(tasks, id);
    if (task.kind === 'explain') {
      if (!input.explanations || !Object.keys(input.explanations).length) throw new DevWikiError('tasks.needExplanations', { id });
      return saveExplainResult(wiki, tasks, task, input.explanations);
    }
    if (task.kind === 'alias') {
      if (!input.aliases || !Object.keys(input.aliases).length) throw new DevWikiError('tasks.needAliases', { id });
      return saveAliasResult(wiki, tasks, task, input.aliases);
    }
    if (!input.note?.trim()) throw new DevWikiError('tasks.needNote', { id });
    const rest = tasks.filter(x => x.id !== id);
    saveQueue(wiki, rest);
    return { done: true, saved: 0, missing: [], unknown: [], remaining: rest.length };
  });
}

const withoutBatch = ({ batch: _batch, ...task }: Task): Task => task;

/**
 * 설명 작업의 결과를 저장하고 큐를 줄인다 (tasks 잠금 안에서 부른다). 빠진 심볼은 작업에 남긴다.
 * by가 runner면 사람이 볼 때까지 미검토로 둔다 (MS-003)
 */
function saveExplainResult(wiki: Wiki, tasks: readonly Task[], task: Task, submitted: Record<string, string>, by?: 'runner') {
  const r = acceptExplanations(wiki.db, task, submitted);
  const entries: Explanations = by ? Object.fromEntries(Object.entries(r.entries).map(([k, e]) => [k, { ...e, by, reviewed: false }])) : r.entries;
  const saved = Object.keys(entries).length;
  if (saved) updateFile(wiki.paths.explanations, () => saveExplanations(wiki.paths.explanations, { ...loadExplanations(wiki.paths.explanations), ...entries }, wiki.t('explanations.header')));
  const rest = r.missing.length ? tasks.map(x => (x.id === task.id ? withoutBatch({ ...x, symbols: r.missing }) : x)) : tasks.filter(x => x.id !== task.id);
  saveQueue(wiki, rest);
  return { done: !r.missing.length, saved, missing: r.missing, unknown: r.unknown, remaining: rest.length };
}

/**
 * 별칭 작업의 결과를 지금 말에 더해 저장하고 큐를 줄인다 (tasks 잠금 안에서 부른다). 답이 없는 대상은 작업에 남긴다.
 * saved는 말이 실제로 늘어난 대상 수다
 */
function saveAliasResult(wiki: Wiki, tasks: readonly Task[], task: Task, submitted: Record<string, string | readonly string[]>, now = new Date()) {
  const r = acceptAliases(task, submitted);
  const saved = applyAliases(wiki, r.entries, now);
  const rest = r.missing.length ? tasks.map(x => (x.id === task.id ? withoutBatch({ ...x, targets: r.missing }) : x)) : tasks.filter(x => x.id !== task.id);
  saveQueue(wiki, rest);
  return { done: !r.missing.length, saved, missing: r.missing, unknown: r.unknown, remaining: rest.length };
}

/** 대상 하나의 지금 별칭 (용어의 다른 말, 문서의 검색 별칭) */
function currentAliases(wiki: Wiki, key: string): string[] {
  if (key.startsWith(TERM_KEY)) return loadGlossary(wiki.paths.glossary, wiki.db)[key.slice(TERM_KEY.length)]?.aliases ?? [];
  const row = wiki.db.get<{ aliases: string | null }>('SELECT aliases FROM intent_docs WHERE id = ?', key.slice(DOC_KEY.length));
  return row?.aliases ? (JSON.parse(row.aliases) as string[]) : [];
}

/**
 * 만든 말을 대상의 지금 말에 더한다 (사람·AI가 넣은 말은 그대로). 그 사이 지워졌거나 효력이 끝난 대상은 건너뛴다.
 * 말이 늘어난 대상 수를 돌려준다
 */
function applyAliases(wiki: Wiki, entries: ReadonlyMap<string, readonly string[]>, now: Date): number {
  if ([...entries.keys()].some(key => key.startsWith(DOC_KEY))) assertRecordsReadable(intentCtx(wiki));
  let changed = 0;
  const terms = [...entries].filter(([key, added]) => key.startsWith(TERM_KEY) && added.length);
  if (terms.length) {
    updateFile(wiki.paths.glossary, () => {
      let glossary = loadGlossary(wiki.paths.glossary, wiki.db);
      let dirty = false;
      for (const [key, added] of terms) {
        const code = key.slice(TERM_KEY.length);
        const e = Object.hasOwn(glossary, code) ? glossary[code]! : undefined;
        if (!e) continue;
        const merged = mergeAliases(e.aliases ?? [], added, [e.term, code]);
        if (merged.length === (e.aliases?.length ?? 0)) continue;
        glossary = setTerm(glossary, code, { ...e, aliases: merged });
        dirty = true;
        changed++;
      }
      if (dirty) saveGlossary(wiki.paths.glossary, glossary, wiki.t('glossary.header'));
    });
  }
  let docsChanged = false;
  for (const [key, added] of entries) {
    if (!key.startsWith(DOC_KEY) || !added.length) continue;
    const row = wiki.db.get<{ type: string; status: string; path: string; title: string; aliases: string | null }>('SELECT type, status, path, title, aliases FROM intent_docs WHERE id = ?', key.slice(DOC_KEY.length));
    if (!row || !ALIAS_TYPES.includes(row.type as DocType) || ENDED_STATUSES.includes(row.status as DocStatus)) continue;
    const current = row.aliases ? (JSON.parse(row.aliases) as string[]) : [];
    const merged = mergeAliases(current, added, [row.title]);
    if (merged.length === current.length) continue;
    updateDocFile(wiki.paths.root, row.path, { aliases: merged });
    docsChanged = true;
    changed++;
  }
  if (docsChanged) syncAfterWrite(wiki, now);
  return changed;
}

/** 작업 하나를 실행기에 보낼 글. 설명은 용어집 전체를 참고 자료로, 별칭은 작업 글에 지금 말을 싣는다 */
function taskRequest(wiki: Wiki, task: Task, glossary: Glossary): ExplainRequest {
  if (task.kind !== 'alias') return explainRequest(wiki.db, wiki.root, wiki.t, task, glossary);
  return { id: task.id, system: wiki.t('llm.alias.system'), prompt: renderAliasTask(wiki.db, glossary, wiki.t, task, false) };
}

/**
 * GUI의 "별칭 제안": 대상 하나(`term:코드 이름`·`doc:문서 ID`)의 별칭을 실행기로 바로 만들어 지금 말에 더한다 (REQ-126).
 * 큐를 거치지 않고, 실행기 잠금으로 다른 실행과 겹치지 않게 한다
 */
export async function suggestAliases(wiki: Wiki, target: string, options: { provider?: LlmProvider } = {}, now = new Date()): Promise<{ key: string; aliases: string[]; added: number }> {
  if (!target.trim()) throw new DevWikiError('tasks.aliasTargetNotFound', { target });
  const provider = options.provider ?? loadProvider(wiki.config.llm);
  const release = acquireRunLock(wiki.paths.runLock);
  try {
    const glossary = loadGlossary(wiki.paths.glossary, wiki.db);
    const key = selectAliasTargets(wiki.db, glossary, target)[0]!;
    const task: Task = { id: 'GUI', kind: 'alias', targets: [key], source: 'gui', created_at: now.toISOString() };
    const before = currentAliases(wiki, key).length;
    const reply = await provider.explain(taskRequest(wiki, task, glossary));
    applyAliases(wiki, acceptAliases(task, reply.explanations).entries, now);
    const aliases = currentAliases(wiki, key);
    recordUsage(wiki, { type: 'llm.alias', provider: provider.name, model: provider.model, source: 'gui', added: aliases.length - before, input: reply.usage.input, output: reply.usage.output });
    return { key, aliases, added: aliases.length - before };
  } finally {
    release();
  }
}

/** 낡은 설명을 큐에 담을 작업 모양으로 (이미 담긴 심볼은 enqueue가 건너뛴다) */
function staleExplainInputs(wiki: Wiki, source: TaskSource): Omit<Task, 'id' | 'created_at'>[] {
  const stale = staleExplainTargets(wiki.db, loadExplanations(wiki.paths.explanations), wiki.config.describe.exclude);
  return [...stale].map(([path, symbols]) => ({ kind: 'explain' as const, path, symbols, source }));
}

const pendingExplain = (tasks: readonly Task[]) => tasks.filter(x => x.kind === 'explain' && !x.batch);
/** 실행기가 맡는 작업(설명·별칭) 중 묶음으로 기다리지 않는 것 */
const pendingRun = (tasks: readonly Task[]) => tasks.filter(x => x.kind !== 'bootstrap' && !x.batch);

export interface RunEstimate {
  provider: Config['llm']['provider'];
  model: string;
  /** 이 설정으로 실행할 수 있는지 (provider가 none이면 false) */
  enabled: boolean;
  /** 실행하면 보낼 설명 작업 수와 심볼 수 (낡은 설명 포함) */
  tasks: number;
  symbols: number;
  /** 그중 실행할 때 새로 담길 낡은 설명 수 */
  staleSymbols: number;
  /** 보낼 별칭 작업의 대상 수 (tasks에 별칭 작업도 들어 있다) */
  aliasTargets: number;
  /** 보낼 글 길이로 어림한 입력 토큰. 출력과 생각 토큰은 들어 있지 않다 */
  inputTokens: number;
  /** 결과를 기다리는 묶음 수 */
  waitingBatches: number;
}

/** 실행하기 전에 보여줄 어림: 무엇을 얼마나 보내는지. 큐는 바꾸지 않는다 */
export async function estimateRun(wiki: Wiki, now = new Date()): Promise<RunEstimate> {
  await refreshWiki(wiki);
  const tasks = loadTasks(wiki.paths.tasks);
  const glossary = loadGlossary(wiki.paths.glossary, wiki.db);
  const before = pendingExplain(tasks).reduce((n, x) => n + taskItems(x), 0);
  enqueue(tasks, staleExplainInputs(wiki, 'cli'), now);
  const pending = pendingRun(tasks);
  const symbols = pendingExplain(tasks).reduce((n, x) => n + taskItems(x), 0);
  return {
    provider: wiki.config.llm.provider,
    model: effectiveModel(wiki.config.llm),
    enabled: wiki.config.llm.provider !== 'none',
    tasks: pending.length,
    symbols,
    staleSymbols: symbols - before,
    aliasTargets: pending.reduce((n, x) => n + (x.kind === 'alias' ? taskItems(x) : 0), 0),
    inputTokens: pending.reduce((n, x) => n + requestTokens(taskRequest(wiki, x, glossary)), 0),
    waitingBatches: new Set(tasks.flatMap(x => (x.batch ? [x.batch] : []))).size,
  };
}

export interface RunTasksInput {
  /** 보낼 작업 수 상한. 없으면 모두 */
  limit?: number;
  /** 묶음(batch)으로 보내고 결과는 다음 실행에서 거둔다 */
  batch?: boolean;
  source: TaskSource;
  /** 시험용: 설정 대신 쓸 제공자 */
  provider?: LlmProvider;
  onProgress?: (p: { index: number; total: number; id: string; path: string }) => void;
}

export interface RunTasksResult {
  provider: string;
  model: string;
  /** 거둔 묶음 결과 중 저장한 작업 수 */
  collected: number;
  /** 새로 담은 낡은 설명 수 */
  staleQueued: number;
  done: string[];
  /** 일부 심볼이 빠져 남은 작업 */
  partial: string[];
  failed: { id: string; error: string }[];
  saved: number;
  submitted?: { batch: string; tasks: number };
  waitingBatches: number;
  usage: Required<LlmUsage>;
  /** 남은 설명·별칭 작업 수 (묶음으로 기다리는 것 제외) */
  remaining: number;
}

/** 이 오류는 다음 작업도 똑같이 실패하니 거기서 멈춘다 */
const FATAL_LLM_ERRORS = new Set(['llm.auth', 'llm.noAuth', 'llm.sdkMissing', 'llm.disabled']);

/**
 * 실행기 (MS-003): 설명·별칭 작업을 설정의 LLM 제공자로 처리한다. 사람이 CLI나 GUI에서 요청할 때만 돈다.
 * 순서: 끝난 묶음 거두기 → 낡은 설명 담기 → 보내기(바로 또는 묶음) → 저장. 저장한 설명은 미검토로 표시하고,
 * 별칭은 지금 말에 더해 바로 쓴다(엉뚱한 말은 검색 결과에 붙어 보여 AI 세션이 고친다, REQ-126)
 */
export async function runTasks(wiki: Wiki, input: RunTasksInput, now = new Date()): Promise<RunTasksResult> {
  const provider = input.provider ?? loadProvider(wiki.config.llm);
  if (input.batch && !provider.submitBatch) throw new DevWikiError('llm.noBatch', { provider: provider.name });
  const release = acquireRunLock(wiki.paths.runLock);
  try {
    await refreshWiki(wiki);
    const fmt = (e: unknown) => (e instanceof DevWikiError ? e.format(wiki.t) : e instanceof Error ? e.message : String(e));
    const res: RunTasksResult = { provider: provider.name, model: provider.model, collected: 0, staleQueued: 0, done: [], partial: [], failed: [], saved: 0, waitingBatches: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, remaining: 0 };
    const addUsage = (u: LlmUsage) => {
      res.usage.input += u.input;
      res.usage.output += u.output;
      res.usage.cacheRead += u.cacheRead ?? 0;
      res.usage.cacheWrite += u.cacheWrite ?? 0;
    };
    // 실행 중에는 같은 용어집을 쓴다: 작업마다 참고 자료가 같아야 캐시가 맞는다
    const glossary = loadGlossary(wiki.paths.glossary, wiki.db);
    const save = (id: string, explanations: Record<string, string>) =>
      updateFile(wiki.paths.tasks, () => {
        const tasks = loadTasks(wiki.paths.tasks);
        const task = tasks.find(x => x.id === id);
        // 그 사이 사람이 큐를 비웠으면 버린다
        if (!task || task.kind === 'bootstrap') return false;
        const r = task.kind === 'alias' ? saveAliasResult(wiki, tasks, task, explanations, now) : saveExplainResult(wiki, tasks, task, explanations, 'runner');
        res.saved += r.saved;
        (r.done ? res.done : res.partial).push(id);
        return true;
      });
    const unbatch = (batchId: string) =>
      updateFile(wiki.paths.tasks, () => saveQueue(wiki, loadTasks(wiki.paths.tasks).map(x => (x.batch === batchId ? withoutBatch(x) : x))));

    // 1. 끝난 묶음 거두기. 결과가 없거나 실패한 작업은 묶음 표시를 지워 다시 보낼 수 있게 한다
    for (const batchId of new Set(loadTasks(wiki.paths.tasks).flatMap(x => (x.batch ? [x.batch] : [])))) {
      if (!provider.collectBatch) {
        unbatch(batchId);
        continue;
      }
      try {
        const c = await provider.collectBatch(batchId);
        if (!c.ended) {
          res.waitingBatches++;
          continue;
        }
        for (const [taskId, reply] of c.replies) {
          if ('error' in reply) res.failed.push({ id: taskId, error: fmt(reply.error) });
          else if (save(taskId, reply.explanations)) {
            addUsage(reply.usage);
            res.collected++;
          }
        }
        unbatch(batchId);
      } catch (e) {
        res.failed.push({ id: batchId, error: fmt(e) });
        if (e instanceof DevWikiError && FATAL_LLM_ERRORS.has(e.key)) throw e;
      }
    }

    // 2. 코드가 바뀌어 낡은 설명을 다시 쓰려고 담는다
    res.staleQueued = updateFile(wiki.paths.tasks, () => {
      const tasks = loadTasks(wiki.paths.tasks);
      const count = () => tasks.reduce((n, x) => n + (x.kind === 'explain' ? taskItems(x) : 0), 0);
      const before = count();
      enqueue(tasks, staleExplainInputs(wiki, input.source), now);
      if (count() !== before) saveQueue(wiki, tasks);
      return count() - before;
    });

    // 3. 보내기
    const pick = pendingRun(loadTasks(wiki.paths.tasks)).slice(0, input.limit ?? Infinity);
    if (input.batch) {
      if (pick.length) {
        const batchId = await provider.submitBatch!(pick.map(x => taskRequest(wiki, x, glossary)));
        const ids = new Set(pick.map(x => x.id));
        updateFile(wiki.paths.tasks, () => saveQueue(wiki, loadTasks(wiki.paths.tasks).map(x => (ids.has(x.id) ? { ...x, batch: batchId } : x))));
        res.submitted = { batch: batchId, tasks: pick.length };
        res.waitingBatches++;
      }
    } else {
      for (const [index, task] of pick.entries()) {
        input.onProgress?.({ index, total: pick.length, id: task.id, path: task.path ?? '' });
        try {
          const reply = await provider.explain(taskRequest(wiki, task, glossary));
          addUsage(reply.usage);
          save(task.id, reply.explanations);
        } catch (e) {
          res.failed.push({ id: task.id, error: fmt(e) });
          if (e instanceof DevWikiError && FATAL_LLM_ERRORS.has(e.key)) break;
        }
      }
    }
    res.remaining = pendingRun(loadTasks(wiki.paths.tasks)).length;
    recordUsage(wiki, {
      type: 'llm.run',
      provider: provider.name,
      model: provider.model,
      source: input.source,
      batch: !!input.batch,
      done: res.done.length + res.partial.length,
      failed: res.failed.length,
      saved: res.saved,
      input: res.usage.input,
      output: res.usage.output,
      cacheRead: res.usage.cacheRead,
      cacheWrite: res.usage.cacheWrite,
    });
    return res;
  } finally {
    release();
  }
}

/**
 * 이 위키를 더 새 판 DevWiki가 고쳤으면 다시 시작하라는 한 줄 (DEC-114). 이 프로세스는 그동안 위키를 읽기만 한다.
 * MCP 결과와 hook 출력 앞에 붙인다
 */
export function olderVersionNotice(wiki: Wiki): string | null {
  const newer = newerFormat(wiki.paths.dir);
  return newer ? wiki.t('wiki.olderVersionNotice', newer) : null;
}

/**
 * 위키를 열지 못했거나 처리 중 실패했을 때의 옛 판 알림. 더 새 판이 문서를 고친 위키에서(wiki.olderVersion 등) 옛 판 hook이 실패로 끝나도
 * AI가 다시 시작을 안내하도록 알린다 (DEC-114). 색인만 새것이면 이 판의 색인을 따로 두고 도므로(db/open.ts) 여기로 오지 않는다. 언어는 시스템 언어를 쓴다
 */
export function olderVersionNoticeAt(root: string): string | null {
  if (leadsOutside(root, formatFile(wikiPaths(root).dir))) return null;
  const newer = newerFormat(wikiPaths(root).dir);
  return newer ? createTranslator(resolveLang('auto'))('wiki.olderVersionNotice', newer) : null;
}

/** 키를 보관하는 제공자. 지금은 Claude 하나다 (실행기가 꺼져 있어도 키를 넣고 확인할 수 있다) */
const KEY_PROVIDER = 'claude';

export interface LlmSettings {
  provider: Config['llm']['provider'];
  /** 실제로 쓸 모델 (설정이 비면 제공자 기본) */
  model: string;
  /** 설정에 적은 모델. 비면 기본 모델(defaultModel)을 쓴다 */
  configuredModel: string;
  defaultModel: string;
  effort: Config['llm']['effort'];
  key: KeyStatus;
}

/** 설정 화면: 실행기를 켰는지와 보관한 키 상태. 키 값은 내보내지 않는다 */
export async function getLlmSettings(wiki: Wiki, options: KeyStoreOptions = {}): Promise<LlmSettings> {
  const llm = wiki.config.llm;
  return {
    provider: llm.provider,
    model: effectiveModel({ ...llm, provider: KEY_PROVIDER }),
    configuredModel: llm.model,
    defaultModel: effectiveModel({ ...llm, model: '', provider: KEY_PROVIDER }),
    effort: llm.effort,
    key: await keyStatus(KEY_PROVIDER, options),
  };
}

export interface LlmModels {
  models: LlmModel[];
  /** api: 이 인증으로 조회한 목록, builtin: 조회가 안 돼 코드에 둔 목록 */
  source: 'api' | 'builtin';
  /** 조회가 실패한 이유 (키 없음·SDK 없음 등) */
  error?: string;
}

/** 고를 수 있는 모델. 키가 있으면 요금 없는 모델 조회로, 안 되면 제공자가 아는 목록으로 */
export async function listLlmModels(wiki: Wiki, provider?: LlmProvider): Promise<LlmModels> {
  const p = provider ?? loadProvider({ ...wiki.config.llm, provider: KEY_PROVIDER });
  const builtin = [...(p.knownModels ?? [])];
  if (!p.listModels) return { models: builtin, source: 'builtin' };
  try {
    return { models: await p.listModels(), source: 'api' };
  } catch (e) {
    return { models: builtin, source: 'builtin', error: e instanceof DevWikiError ? e.format(wiki.t) : (e as Error).message };
  }
}

/** 모델 ID 글자: 소문자·숫자·.·- 만 (설정 파일에 그대로 쓴다) */
const MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,99}$/;

/** 이 프로젝트의 실행기 모델·effort. model ''은 제공자 기본으로 되돌린다 */
export function setLlmModel(wiki: Wiki, change: { model?: string; effort?: string }, source: 'cli' | 'gui'): void {
  const model = change.model?.trim();
  if (model && !MODEL_ID.test(model)) throw new DevWikiError('llm.badModel', { model });
  if (change.effort !== undefined && !(LLM_EFFORTS as readonly string[]).includes(change.effort)) throw new DevWikiError('llm.badEffort', { effort: change.effort, allowed: LLM_EFFORTS.join(', ') });
  const next = updateConfig(wiki, 'llm', llm => ({
    ...llm,
    ...(model !== undefined ? { model } : {}),
    ...(change.effort !== undefined ? { effort: change.effort as Config['llm']['effort'] } : {}),
  }));
  logUsage(wiki.paths.usageLog, { type: 'llm.model', model: next.model, effort: next.effort, source });
}

/** 언어 설정 화면: 설정값(config.yaml language), 지금 쓰는 언어, 환경 변수 DEVWIKI_LANG이 덮고 있으면 그 값 */
export interface LanguageSettings {
  setting: LangSetting;
  lang: Lang;
  env?: Lang;
}

export function getLanguageSettings(wiki: Wiki): LanguageSettings {
  const env = process.env['DEVWIKI_LANG'];
  return { setting: wiki.config.language, lang: wiki.lang, ...((env === 'en' || env === 'ko') && { env }) };
}

/** 사용자 전체 언어 (허브 설정 화면). 언어를 auto로 둔 프로젝트와 허브가 따른다 */
export function getUserLanguage(): LanguageSettings {
  const env = process.env['DEVWIKI_LANG'];
  return { setting: readUserSettings().language, lang: resolveLang('auto'), ...((env === 'en' || env === 'ko') && { env }) };
}

/** 사용자 전체 언어를 바꾼다. 이미 떠 있는 프로젝트 서버·MCP는 다시 띄워야 바뀐다(허브는 부른 쪽이 문구를 바꾼다) */
export function setUserLanguage(setting: string): LanguageSettings {
  if (setting !== 'auto' && !(LANGS as readonly string[]).includes(setting)) throw new DevWikiError('settings.badLanguage', { value: setting, allowed: ['auto', ...LANGS].join(', ') });
  writeUserSettings({ ...readUserSettings(), language: setting as LangSetting });
  return getUserLanguage();
}

export interface AddedLocalProject {
  root: string;
  name: string;
  /** 이번에 DevWiki를 만들었으면 true */
  initialized: boolean;
  /** 목록에 새로 넣었으면 true (이미 있었으면 false) */
  added: boolean;
}

/**
 * 이 PC의 폴더를 사용자 전체 목록에 넣는다 (허브의 "로컬 프로젝트 추가"). DevWiki 프로젝트가 아니면 `hub.notWiki`(위쪽 폴더에 위키가 있으면 `init.parentExists`)를 던지고,
 * init을 주면 CLI의 `devwiki init`(기본 full)과 같게 위키를 만들고 초기 적재 작업을 담은 뒤 넣는다.
 * 절대 경로만 받는다: 상대 경로는 허브를 띄운 폴더 기준이라 사람이 짐작하기 어렵다.
 */
export async function addLocalProject(path: string, options: { init?: boolean } = {}): Promise<AddedLocalProject> {
  const given = path.trim();
  if (!given || !isAbsolute(given)) throw new DevWikiError('hub.pathNotAbsolute', { path: given });
  const root = resolve(given);
  let folder = false;
  try {
    folder = statSync(root).isDirectory();
  } catch {
    folder = false;
  }
  if (!folder) throw new DevWikiError('hub.pathNotFolder', { path: root });
  let initialized = false;
  if (!isWikiRoot(root)) {
    // CLI init처럼 위쪽에 위키가 있으면 멈춘다. 만들지 묻기 전에 알린다: 묻고 나서 거절하면 창에 만들기 단추만 남는다
    refuseNested(root);
    if (!options.init) throw new DevWikiError('hub.notWiki', { path: root });
    await initWiki(root);
    const wiki = openWiki(root);
    try {
      // 문서가 이미 든 위키를 받은 폴더면 담지 않는다 (CLI init과 같다, DEC-209)
      if (!wiki.db.get('SELECT 1 FROM intent_docs LIMIT 1')) await queueInitTasks(wiki, 'full');
    } finally {
      wiki.close();
    }
    initialized = true;
  }
  const added = registerProject(root);
  return { root, name: findProject(root)?.name ?? (basename(root) || root), initialized, added };
}

/**
 * 이 프로젝트의 언어(GUI·CLI·AI에게 보내는 글)를 바꾼다. config.yaml에 쓰고, 이 프로세스의 문구도 바로 바꾼다.
 * 이미 떠 있는 다른 프로세스(MCP 서버 등)는 다시 띄워야 바뀐다
 */
export function setLanguage(wiki: Wiki, setting: string, source: 'cli' | 'gui'): LanguageSettings {
  if (setting !== 'auto' && !(LANGS as readonly string[]).includes(setting)) throw new DevWikiError('settings.badLanguage', { value: setting, allowed: ['auto', ...LANGS].join(', ') });
  updateConfig(wiki, 'language', () => setting as LangSetting);
  wiki.lang = resolveLang(wiki.config.language);
  wiki.t = createTranslator(wiki.lang);
  logUsage(wiki.paths.usageLog, { type: 'language', setting, source });
  return getLanguageSettings(wiki);
}

/** 실행기 켜기·끄기. 이 프로젝트의 코드를 외부 API로 보내는 데 대한 동의라 사람이 고른다 (CLI·GUI 설정 화면) */
export function setLlmProvider(wiki: Wiki, provider: string, source: 'cli' | 'gui'): void {
  if (!(LLM_PROVIDERS as readonly string[]).includes(provider)) throw new DevWikiError('llm.unknownProvider', { provider, allowed: LLM_PROVIDERS.join(', ') });
  updateConfig(wiki, 'llm', llm => ({ ...llm, provider: provider as Config['llm']['provider'] }));
  logUsage(wiki.paths.usageLog, { type: 'llm.provider', provider, source });
}

/** API 키를 OS 보관소에 넣는다 (사용자 전체, 위키 밖). 로그에는 끝 4자리도 남기지 않는다 */
export async function saveLlmKey(wiki: Wiki, key: string, options: KeyStoreOptions & { allowPlaintext?: boolean } = {}): Promise<KeyStatus> {
  const status = await saveKey(KEY_PROVIDER, key, options);
  logUsage(wiki.paths.usageLog, { type: 'llm.key', action: 'save', backend: status.backend ?? '' });
  return status;
}

export async function removeLlmKey(wiki: Wiki, options: KeyStoreOptions = {}): Promise<KeyStatus> {
  const status = await removeKey(KEY_PROVIDER, options);
  logUsage(wiki.paths.usageLog, { type: 'llm.key', action: 'remove' });
  return status;
}

/** 인증·연결만 확인한다(요금 없는 호출, 코드를 보내지 않음). 실행기가 꺼져 있어도 켜기 전에 확인할 수 있다 */
export async function checkLlm(wiki: Wiki, provider?: LlmProvider): Promise<{ provider: string; model: string }> {
  const p = provider ?? loadProvider({ ...wiki.config.llm, provider: KEY_PROVIDER });
  await p.check?.();
  return { provider: p.name, model: p.model };
}

export interface UnreviewedExplanation {
  key: string;
  path: string;
  symbol: string;
  text: string;
  /** 쓴 뒤 코드가 또 바뀌었는지 */
  stale: boolean;
}

/** 실행기가 써서 사람이 아직 안 본 설명 (검토 탭) */
export function listUnreviewedExplanations(wiki: Wiki): UnreviewedExplanation[] {
  const all = loadExplanations(wiki.paths.explanations);
  return Object.entries(all)
    .filter(([, e]) => isUnreviewed(e))
    .map(([key, e]) => {
      const cut = key.indexOf('#');
      const path = key.slice(0, cut);
      const symbol = key.slice(cut + 1);
      return { key, path, symbol, text: e.text, stale: explanationsOfFile(wiki.db, { [key]: e }, path).get(symbol)?.stale === true };
    });
}

export type ExplanationReview = { action: 'accept' } | { action: 'remove' } | { action: 'edit'; text: string };

/** 사람이 설명을 본다: 맞으면 확인, 고치면 사람이 쓴 설명(지금 코드 기준), 틀리면 지운다 */
export function reviewExplanation(wiki: Wiki, key: string, review: ExplanationReview): void {
  updateFile(wiki.paths.explanations, () => {
    const all = loadExplanations(wiki.paths.explanations);
    const e = all[key];
    if (!e) throw new DevWikiError('explain.notFound', { key });
    if (review.action === 'remove') delete all[key];
    else if (review.action === 'accept') all[key] = { text: e.text, hash: e.hash, ...(e.by && { by: e.by }) };
    else {
      const text = review.text.trim();
      if (!text) throw new DevWikiError('explain.emptyText');
      const cut = key.indexOf('#');
      all[key] = { text, hash: currentExplanationHash(wiki.db, key.slice(0, cut), key.slice(cut + 1)) ?? e.hash, by: 'human' };
    }
    saveExplanations(wiki.paths.explanations, all, wiki.t('explanations.header'));
  });
  logUsage(wiki.paths.usageLog, { type: 'explanation.review', action: review.action, key });
}

/** wiki_propose에 넘긴 작업 ID가 초기 적재 작업이면 제안에 출처 표시를 단다 */
export function proposalOrigin(wiki: Wiki, taskId: string): 'bootstrap' | undefined {
  return findTask(loadTasks(wiki.paths.tasks), taskId).kind === 'bootstrap' ? 'bootstrap' : undefined;
}

/** GUI용 용어집: 코드 이름마다 말·정의와 그 코드의 자리(코드 보기 링크) */
export interface GlossaryItem extends TermEntry {
  code: string;
  /** 맞는 심볼 자리 전체 수 (locations는 앞 5곳만) */
  count: number;
  locations: TermLocation[];
  /** 점검에 걸린 까닭. missing: 코드를 못 찾음, ambiguous: 구분자 없는 이름이 심볼 여러 곳에 맞음 */
  issue?: 'missing' | 'ambiguous';
}

/**
 * 용어의 점검 결과. 구분자(::·.)로 좁힌 이름은 여러 곳에 맞아도 사람이 고른 범위라 흔한 이름으로 보지 않는다.
 * 같은 뜻으로 묶은 용어(shared)는 지금 곳 수가 묶을 때보다 늘었을 때만 흔한 이름이다
 */
function termIssue(code: string, count: number, shared?: number): GlossaryItem['issue'] {
  if (count === 0) return 'missing';
  return count > 1 && !/::|\./.test(code) && !sharedCovers(count, shared) ? 'ambiguous' : undefined;
}

/** 같은 뜻으로 묶을 때 확인한 곳 수가 지금 곳 수를 덮는지 */
const sharedCovers = (count: number, shared?: number) => shared !== undefined && count <= shared;

export function getGlossary(wiki: Wiki): GlossaryItem[] {
  const glossary = loadGlossary(wiki.paths.glossary, wiki.db);
  const locs = termLocations(wiki.db, glossary, wiki.config.describe.exclude);
  // count: 맞는 심볼 자리 전체 수. 0이면 코드를 못 찾는 용어, 구분자 없는 이름이 여럿이면 흔한 이름이다
  return Object.entries(glossary).map(([code, e]) => {
    const count = locs.get(code)?.length ?? 0;
    const issue = termIssue(code, count, e.shared);
    return { code, ...e, count, locations: (locs.get(code) ?? []).slice(0, 5), ...(issue ? { issue } : {}) };
  });
}

export interface TermInput {
  code: string;
  term?: string;
  def?: string;
  aliases?: string[];
  /** true면 지금 맞는 곳 수를 같은 뜻으로 묶었다고 기록하고(2곳 이상만), false면 묶음 표시를 뗀다. 생략하면 지금 값을 둔다 */
  shared?: boolean;
  remove?: boolean;
}

/** 용어 하나를 쓴 결과. locations는 그 코드 이름이 가리키는 심볼 자리다 */
export interface TermResult {
  code: string;
  term: string;
  found: boolean;
  removed: boolean;
  locations: TermLocation[];
  /** 흔한 이름 경고가 필요한지: 여러 곳에 맞고, 같은 뜻으로 묶은 곳 수가 지금 곳 수를 덮지 못한다 */
  ambiguous: boolean;
}

/**
 * 용어 하나를 넣거나 고치거나 지운다.
 * 없으면(색인에 없음) 경고하되 적은 대로 저장하고, 여럿이면(흔한 이름) 다른 코드를 가리킨 백틱까지 같은 말로 바뀌므로 좁히라고 경고한다
 */
export function writeTerm(wiki: Wiki, input: TermInput): TermResult {
  const r = writeTerms(wiki, [input]);
  if (r.failed.length) throw r.failed[0]!.error;
  return r.saved[0]!;
}

/**
 * 용어 여러 개를 용어집 파일 한 번 쓰기로 넣거나 고치거나 지운다 (wiki_terms). 순서대로 적용한다.
 * 틀린 항목(새 용어인데 정의가 없음, 없는 용어 지우기 등)은 건너뛰고 이유를 돌려주며 나머지는 저장한다:
 * 용어 정리처럼 수십 개를 한 번에 보낼 때 하나 때문에 모두 다시 보내지 않게 한다
 */
export function writeTerms(wiki: Wiki, inputs: readonly TermInput[]): { saved: TermResult[]; failed: { code: string; error: DevWikiError }[] } {
  const failed: { code: string; error: DevWikiError }[] = [];
  const applied: (TermInput & { code: string })[] = [];
  const next = updateFile(wiki.paths.glossary, () => {
    let glossary = loadGlossary(wiki.paths.glossary, wiki.db);
    for (const input of inputs) {
      const code = input.code.trim();
      try {
        // 생략한 칸은 지금 값을 둔다: 말·정의만 고치는 호출이 사람이 GUI에서 넣은 다른 말을 지우지 않게.
        // aliases는 넘기면 목록 전체를 바꾸고, 빈 배열이면 지운다
        const prev = Object.hasOwn(glossary, code) ? glossary[code] : undefined;
        const aliases = input.aliases !== undefined ? cleanAliases(input.aliases) : (prev?.aliases ?? []);
        const shared = input.shared === undefined ? prev?.shared : input.shared ? sharedCount(wiki, code) : undefined;
        glossary = input.remove
          ? removeTerm(glossary, code)
          : setTerm(glossary, code, {
              term: input.term ?? prev?.term ?? '',
              def: input.def ?? prev?.def ?? '',
              ...(aliases.length && { aliases }),
              ...(shared !== undefined && { shared }),
            });
        applied.push({ ...input, code });
      } catch (e) {
        if (!(e instanceof DevWikiError)) throw e;
        failed.push({ code, error: e });
      }
    }
    if (applied.length) saveGlossary(wiki.paths.glossary, glossary, wiki.t('glossary.header'));
    return glossary;
  });
  const kept = applied.filter(i => !i.remove && Object.hasOwn(next, i.code));
  const locs = termLocations(wiki.db, Object.fromEntries(kept.map(i => [i.code, next[i.code]!])), wiki.config.describe.exclude);
  let checker: ReturnType<typeof codeNameChecker> | undefined;
  // 색인 심볼이 아니어도(필드·enum 값·모듈 경로) 코드에 있으면 찾은 것으로 본다. 경고가 정말 없는 이름에만 나와야 무시되지 않는다
  const exists = (code: string) => (checker ??= codeNameChecker(wiki.db, wiki.root)).exists(code);
  const saved = applied.map((i): TermResult => {
    // 같은 호출 안에서 나중 항목이 지웠으면 지운 것으로 본다
    const removed = !!i.remove || !Object.hasOwn(next, i.code);
    const locations = removed ? [] : (locs.get(i.code) ?? []);
    const ambiguous = !removed && locations.length > 1 && !sharedCovers(locations.length, next[i.code]!.shared);
    return { code: i.code, term: removed ? '' : next[i.code]!.term, found: removed || locations.length > 0 || exists(i.code), removed, locations, ambiguous };
  });
  return { saved, failed };
}

/** 같은 뜻으로 묶을 곳 수: 지금 그 이름이 맞는 심볼 자리 수. 한 곳 이하면 묶을 것이 없어 거절한다 */
function sharedCount(wiki: Wiki, code: string): number {
  const n = termLocations(wiki.db, { [code]: { term: '', def: '' } }, wiki.config.describe.exclude).get(code)?.length ?? 0;
  if (n < 2) throw new DevWikiError('glossary.sharedSingle', { code, n });
  return n;
}

/** 용어의 다른 말(검색 별칭)만 바꾼다 (GUI). 말과 정의는 그대로 두고, 비면 필드를 지운다 */
export function setTermAliases(wiki: Wiki, code: string, aliases: readonly unknown[]): { code: string; aliases: string[] } {
  const name = code.trim();
  const list = cleanAliases(aliases);
  updateFile(wiki.paths.glossary, () => {
    const glossary = loadGlossary(wiki.paths.glossary, wiki.db);
    if (!Object.hasOwn(glossary, name)) throw new DevWikiError('glossary.notFound', { code: name });
    const { aliases: _old, ...rest } = glossary[name]!;
    saveGlossary(wiki.paths.glossary, setTerm(glossary, name, { ...rest, ...(list.length && { aliases: list }) }), wiki.t('glossary.header'));
  });
  return { code: name, aliases: list };
}

/** 문서 본문의 코드 이름 중 색인에 있는데 용어가 없는 것 (wiki_propose가 AI에게 등록을 권한다) */
export function untermedCodeNames(wiki: Wiki, body: string): string[] {
  // 용어집을 읽지 못했으면 권하지 않는다: 빈 것으로 보면 이미 등록한 이름까지 등록하라고 한다
  const glossary = orIfBroken(wiki, () => loadGlossary(wiki.paths.glossary, wiki.db), null);
  return glossary ? untermedNames(wiki.db, glossary, body) : [];
}

/** 세션 시작 brief. 갱신 → 렌더링 → 사용 기록. */
export async function getBrief(wiki: Wiki, options: ServeOptions): Promise<Brief> {
  if (options.refresh !== false) await refreshWiki(wiki);
  const brief = renderBriefFor(wiki);
  logUsage(wiki.paths.usageLog, { type: 'brief', source: options.source, tokens: brief.tokens, docs: brief.docIds.length, omitted: brief.omittedDecisions });
  return brief;
}

/**
 * 이 파일들의 심볼에 걸렸지만 그 심볼을 찾지 못해 본문이 실리지 않는 결정. 말하지 않으면 AI가 걸린 결정이 이것뿐인 줄 알고 고친다.
 * 값 인용 연결은 뺀다: 파일을 물을 때 싣지 않는 연결이다 (DEC-081)
 * @param rendered 다른 연결로 이미 본문이 실린 결정
 */
function brokenRulesNote(wiki: Wiki, paths: readonly string[], rendered: readonly string[]): string | null {
  const rows = wiki.db
    .all<{ id: string; target: string; title: string; strength: string | null }>(
      `SELECT l.doc_id AS id, l.target, d.title, d.strength FROM links l JOIN intent_docs d ON d.id = l.doc_id
       WHERE l.state = 'broken' AND l.target_kind = 'symbol' AND l.source != 'value' AND d.type NOT IN (${NARRATIVE_TYPES_SQL}) ORDER BY l.doc_id, l.target`,
    )
    .filter(r => !rendered.includes(r.id) && paths.some(p => coversPath('symbol', r.target, p)));
  return rows.length ? wiki.t('context.broken', { items: rows.map(r => `- ${r.id} [${r.strength ?? 'should'}] ${r.title} → ${r.target}`).join('\n') }) : null;
}

/**
 * 파일들에 걸린 결정. 그 파일들만 갱신한 뒤 렌더링한다. paths는 루트 기준이거나 절대 경로다.
 * covers 표기(`경로#이름`)나 줄(`경로:12`)이 붙어 있으면 그 파일로 본다. 폴더는 안의 파일에 걸린 결정을 제목만 보인다.
 * 색인에 없는 경로는 따로 알린다: 틀린 경로에 "걸린 결정이 없다"고 답하면 AI가 그대로 믿고 고친다
 */
export async function getFileContext(wiki: Wiki, paths: readonly string[], options: ServeOptions): Promise<FileContext> {
  const indexed = (path: string) => wiki.db.get('SELECT 1 FROM files WHERE path = ?', path) !== undefined;
  const rel = [...new Set(paths.map(p => {
    const at = (path: string) => storedCase(wiki, toRepoRelative(wiki.root, resolve(wiki.root, path)));
    const plain = at(p);
    return indexed(plain) ? plain : at(p.replace(/#.*$|:\d+(?::\d+)?$/, ''));
  }))];
  if (options.refresh !== false) await refreshWiki(wiki, { paths: rel });
  const context = renderFileContext(wiki.db, wiki.t, rel, { reconfirmDays: wiki.config.lifecycle.reconfirmDays, glossary: readableGlossary(wiki), budget: SHOULD_CHARS_MAX });
  logUsage(wiki.paths.usageLog, { type: 'context', source: options.source, files: rel, docs: context.docIds });
  const notes: string[] = [];
  const unknown: string[] = [];
  for (const path of rel) {
    if (indexed(path) || untrackedFolderOf(indexUntrackedFolders(wiki.db), path) !== undefined) continue;
    const inside = wiki.db.all<{ path: string }>('SELECT path FROM files').map(f => f.path).filter(f => f.startsWith(`${path}/`));
    const titles = inside.length ? renderFileContext(wiki.db, wiki.t, inside, { titlesOnly: true }).text : null;
    if (inside.length) notes.push(`${wiki.t('context.folder', { path })}${titles ? `\n\n${titles}` : ''}`);
    else unknown.push(path);
  }
  if (unknown.length) {
    const similar = [...new Set(unknown.flatMap(p => similarTargets(wiki.db, p)))].slice(0, 3);
    notes.unshift(wiki.t('context.notFound', { paths: unknown.join(', '), hint: similar.length ? ` (${similar.join(', ')}?)` : '' }));
  }
  // 편집 전 주입(push)에는 넣지 않는다: 편집마다 토큰을 쓰고, 패키지 경계는 결정처럼 지킬 규칙이 아니다
  const pkg = packageContext(wiki, rel);
  const text = [...notes, context.text, brokenRulesNote(wiki, rel, context.docIds), pkg].filter(Boolean).join('\n\n');
  return text ? { ...context, text } : context;
}

/** 위키 페이지 전문(서술 + 합성한 자동 부분). AI용 wiki_page 도구가 쓴다 */
export async function getWikiPage(wiki: Wiki, id: string, options: ServeOptions): Promise<string> {
  if (options.refresh !== false) await refreshWiki(wiki);
  const text = renderWikiPage(wiki.db, wiki.t, id);
  if (text === null) {
    const warnings = unreadableDocs(wiki);
    throw missingDoc({ warnings, lost: warnings.map(w => w.path) }, id);
  }
  logUsage(wiki.paths.usageLog, { type: 'page', source: options.source, id });
  return text;
}

export function recordUsage(wiki: Wiki, event: UsageEvent): void {
  logUsage(wiki.paths.usageLog, event);
}

export type { Report };
export { parsePeriodBound, THRESHOLDS };

export type { WikiWatch };

/** 화면에 보이는 위키 상태가 바뀌면 onChange를 부른다 (GUI 서버 푸시) */
export function watchWiki(wiki: Wiki, onChange: () => void): WikiWatch {
  return watchWikiFiles(wiki.paths, wiki.db, onChange);
}

/** 효과 지표 보고서 (M1-PLAN.md §3.1). 위키를 갱신한 뒤 usage.log와 지금 상태로 계산한다. */
export async function getReport(wiki: Wiki, period: Period = {}, now = new Date()): Promise<Report> {
  await refreshWiki(wiki, { now });
  const count = (sql: string) => wiki.db.get<{ n: number }>(sql)?.n ?? 0;
  const current: CurrentState = {
    decisions: count("SELECT count(*) AS n FROM intent_docs WHERE type = 'decision' AND status = 'accepted'"),
    linkedDecisions: count(
      "SELECT count(DISTINCT l.doc_id) AS n FROM links l JOIN intent_docs d ON d.id = l.doc_id WHERE d.type = 'decision' AND d.status = 'accepted'",
    ),
    proposals: wiki.db.all<{ id: string }>("SELECT id FROM intent_docs WHERE status = 'proposed' ORDER BY id").map(r => r.id),
    // 측정 지표는 결정 쪽 stale만 센다 (주제 페이지 stale이 섞이면 검증 기간 전후 비교가 어긋난다).
    stale: count(`SELECT count(*) AS n FROM links l JOIN intent_docs d ON d.id = l.doc_id WHERE l.state = 'stale' AND d.type NOT IN (${NARRATIVE_TYPES_SQL})`),
    openRequests: openRequests(wiki).length,
  };
  return computeReport(readUsage(wiki.paths.usageLog), current, period, now);
}

export interface IncidentOptions {
  /** 일이 일어난 시각. 대화 기록을 나중에 검토해 남길 때 준다 (기본: 지금) */
  at?: Date;
  /** 그때의 push 모드. 주지 않으면 그 시각 직전의 hook 기록에서 찾고, 없으면 지금 설정을 쓴다 */
  mode?: PushMode;
  /** 근거를 다시 찾아갈 단서 (대화 기록의 세션 ID, 검토 장면 번호 등) */
  ref?: string;
}

/**
 * 사람이 본 사건을 기록한다. 그때의 push 모드를 함께 남겨, 관찰 기간과 push 기간을 나눠 비교할 수 있게 한다.
 */
export function recordIncident(wiki: Wiki, kind: string, note: string, options: IncidentOptions = {}): { mode: PushMode } {
  if (!INCIDENT_KINDS.includes(kind as IncidentKind)) throw new DevWikiError('log.badKind', { kind, kinds: INCIDENT_KINDS.join(', ') });
  if (!note.trim()) throw new DevWikiError('log.noteRequired');
  const at = options.at ?? new Date();
  const mode = options.mode ?? (options.at ? modeAt(readUsage(wiki.paths.usageLog), at) : undefined) ?? wiki.config.push.mode;
  const event = { ts: at.toISOString(), type: 'incident', kind, note: note.trim(), mode, ...(options.ref ? { ref: options.ref } : {}) };
  // 기록 실패를 삼키는 logUsage와 달리, 사람이 직접 남긴 기록이 조용히 사라지면 안 되므로 쓰기 오류를 그대로 알린다.
  guardWikiLinks(wiki.paths.usageLog);
  appendFileSync(wiki.paths.usageLog, JSON.stringify(event) + '\n', 'utf8');
  return { mode };
}

// ── push (AI 도구 hook이 부른다) ─────────────────────────────

export type { Change, EditTarget, PushAction, TextEdit };

/** hook을 부른 곳. 하위 에이전트 안이면 그 번호를 함께 준다 (DEC-193) */
export type PushSession = string | { id: string; agent?: string | undefined };

const pushCtx = (wiki: Wiki, session: PushSession, now: Date): PushContext => ({
  paths: wiki.paths,
  db: wiki.db,
  t: wiki.t,
  mode: wiki.config.push.mode,
  ...(typeof session === 'string' ? { sessionId: session } : { sessionId: session.id, ...(session.agent ? { agent: session.agent } : {}) }),
  now,
  reconfirmDays: wiki.config.lifecycle.reconfirmDays,
});

/**
 * hook이 넘긴 경로를 루트 기준 '/' 표기로 바꾼다. 프로젝트 밖이거나 제외 대상이면 undefined다.
 * 추적 해제 폴더 안은 제외 대상이어도 돌려준다: 색인은 갱신이 알아서 건너뛰고, 그 안에 건 결정은 읽기·편집 때 AI에게 가야 한다 (REQ-119).
 * Claude Code는 Windows에서 역슬래시 절대 경로를 넘긴다 (P0 실측).
 */
function projectFile(wiki: Wiki, path: string): string | undefined {
  const raw = toRepoRelative(wiki.root, resolve(wiki.root, path));
  // '/'로 시작하면 다른 드라이브·UNC(\\host\share) 경로다
  if (!raw || raw.startsWith('../') || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return undefined;
  const rel = storedCase(wiki, raw);
  if (isExcluded(rel, indexExclude(wiki)) && untrackedFolderOf(indexUntrackedFolders(wiki.db), rel) === undefined) return undefined;
  return rel;
}

/** 대소문자를 가리지 않는 파일 시스템(Windows·macOS) */
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

/**
 * 경로를 색인(없으면 디스크)의 대소문자 표기로 맞춘다. Windows·macOS에서는 `SRC/a.ts`로도 `src/a.ts`를 고칠 수 있는데,
 * 연결 판정은 글자 그대로 비교해 편집 전 결정 차단·편집 뒤 알림이 통째로 빠졌다. 대소문자를 가리는 파일 시스템에서는 다른 파일이라 그대로 둔다
 */
function storedCase(wiki: Wiki, rel: string): string {
  if (!CASE_INSENSITIVE_FS || wiki.db.get('SELECT 1 FROM files WHERE path = ?', rel)) return rel;
  const hits = wiki.db.all<{ path: string }>('SELECT path FROM files WHERE lower(path) = lower(?)', rel);
  return hits.length === 1 ? hits[0]!.path : diskCase(wiki.root, rel);
}

/** 읽지 못한 위키 파일 알림을 판단 앞에 붙인다. 보일 글이 있을 때만 받는 자리(편집 전·셸 앞 막기, 응답 끝)는 onlyWithText로 부르고, 못 붙인 알림은 다음 hook이 한다 */
function withBrokenFiles(wiki: Wiki, ctx: PushContext, action: PushAction, onlyWithText = false, again = false): PushAction {
  if (onlyWithText && !action.text) return action;
  // onlyWithText인 자리는 갱신하지 않아, 형식만 깨진 파일을 모른다
  const notice = onBrokenFiles(ctx, brokenWikiFiles(wiki), { again, complete: !onlyWithText });
  if (notice.kind === 'none') return action;
  const text = [notice.text, action.text].filter(Boolean).join('\n\n');
  return { kind: action.kind === 'none' ? notice.kind : action.kind, ...(text && { text }) };
}

/** 승인된 문서가 하나도 없는데 제안이 기다리면 그 수. 승인된 것이 있으면 0이다: 세션마다 승인을 재촉하지 않는다 */
function proposalsBeforeFirstAccept(wiki: Wiki): number {
  const count = (status: DocStatus) => wiki.db.get<{ n: number }>('SELECT count(*) AS n FROM intent_docs WHERE status = ?', status)?.n ?? 0;
  return count('accepted') ? 0 : count('proposed');
}

/** source: AI 도구가 알려 준 시작 까닭. 'compact'면 대화 압축 뒤다 */
export async function pushSessionStart(wiki: Wiki, sessionId: PushSession, now = new Date(), source?: string): Promise<PushAction> {
  // 커밋 알림의 기준점: 세션을 시작할 때의 HEAD (첫 셸 명령의 커밋도 잡게). 색인 확인과 함께 띄워 git을 따로 기다리지 않는다
  const head = gitAsync(wiki.root, ['rev-parse', 'HEAD']).then(out => out?.trim() || undefined);
  pruneSessions(wiki.paths, now);
  const ctx = pushCtx(wiki, sessionId, now);
  markSessionStarted(ctx, source === 'compact');
  const { code } = await refreshWiki(wiki, { now, giveUpAt: Date.now() + SESSION_SCAN_MS, fromHook: true });
  onCommits(ctx, await head, () => []);
  const action = withBrokenFiles(wiki, ctx, onSessionStart(ctx, renderBriefFor(wiki), proposalsBeforeFirstAccept(wiki)), false, true);
  return code.gaveUp && action.text ? { ...action, text: `${wiki.t('push.indexTooSlow', { seconds: SESSION_SCAN_MS / 1000 })}\n\n${action.text}` } : action;
}

/**
 * hook이 코드 전체를 확인하는 데 쓰는 시간. 넘으면 있는 색인으로 답한다: 판이 올라 전체를 다시 읽는 큰 저장소에서 hook이 제한 시간(15초)에 끊기면
 * 방향 요약이 통째로 빠지고, 읽은 것도 저장되지 않아 다음 세션도 처음부터 되풀이한다. 남은 시간은 색인 쓰기와 동기화의 몫이다
 */
const SESSION_SCAN_MS = 8000;

/** from 이후(그 커밋 제외), since 시각 이후에 만든 커밋. 브랜치만 옮긴 경우는 예전 커밋이라 빠진다 */
function commitsSince(wiki: Wiki, from: string, since: string): string[] {
  const out = git(wiki.root, ['log', '--format=%h %s', `--since=@${Math.floor(Date.parse(since) / 1000)}`, '-n', '10', `${from}..HEAD`, '--', '.']);
  return (out ?? '').split('\n').map(l => l.trim()).filter(Boolean);
}

/**
 * from 이후(그 커밋 제외), since 시각 이후에 만든 커밋이 바꾼 파일 (루트 기준, 루트 밖은 빠진다).
 * 병합 커밋은 뺀다: pull로 들어온 다른 사람의 변경을 이번 세션의 편집으로 세지 않게. 이름 바꿈은 옛 경로와 새 경로를 모두 낸다
 */
function committedFilesSince(wiki: Wiki, from: string, since: string): string[] {
  const out = git(wiki.root, ['log', '--relative', '--no-merges', '--no-renames', '--name-only', '--format=', `--since=@${Math.floor(Date.parse(since) / 1000)}`, `${from}..HEAD`, '--', '.']);
  return [...new Set((out ?? '').split('\n').map(l => l.trim()).filter(Boolean))];
}

/** 두 알림을 하나로 (셸 명령 뒤의 연결 알림과 커밋 알림) */
function combineNotices(a: PushAction, b: PushAction): PushAction {
  if (b.kind === 'none') return a;
  if (a.kind === 'none') return b;
  return { kind: 'notice', ...(a.text || b.text ? { text: [a.text, b.text].filter(Boolean).join('\n\n') } : {}) };
}

/** 사용자가 메시지를 보낼 때 요청 기록 지시를 주입한다. 보고서를 요청하는 말이면 그 세션에 표시해 둔다 (DEC-048). */
export function pushPrompt(wiki: Wiki, sessionId: PushSession, prompt = '', now = new Date()): PushAction {
  return onPrompt(pushCtx(wiki, sessionId, now), prompt);
}

export async function pushRead(wiki: Wiki, sessionId: PushSession, path: string, now = new Date()): Promise<PushAction> {
  const file = projectFile(wiki, path);
  if (!file) return { kind: 'none' };
  // 사람이 밖에서 고친 파일일 수 있으니 그 파일만 갱신하고 판단한다.
  await refreshWiki(wiki, { paths: [file], now, fromHook: true });
  const ctx = pushCtx(wiki, sessionId, now);
  return withBrokenFiles(wiki, ctx, onRead(ctx, file));
}

/** 편집 직전에는 갱신하지 않는다. 내용은 아직 그대로이고, 연결은 인덱스로 충분하다. */
export function pushBeforeEdit(wiki: Wiki, sessionId: PushSession, target: string | readonly EditTarget[], now = new Date()): PushAction {
  const targets = (typeof target === 'string' ? [{ path: target }] : target).flatMap(t => {
    const path = projectFile(wiki, t.path);
    return path ? [{ ...t, path }] : [];
  });
  if (!targets.length) return { kind: 'none' };
  const ctx = pushCtx(wiki, sessionId, now);
  return withBrokenFiles(wiki, ctx, onBeforeEdit(ctx, targets), true);
}

/** 하위 에이전트의 대화가 압축된 뒤 (Codex의 PostCompact). 본 대화의 압축은 pushSessionStart가 받는다 */
export function pushAgentCompacted(wiki: Wiki, sessionId: PushSession, now = new Date()): void {
  onAgentCompacted(pushCtx(wiki, sessionId, now));
}

/** 이 세션에 처음 보내는 알림인가. 보낸 것으로 적는다. 대화 압축·이어하기도 같은 세션이다 */
export function firstInSession(wiki: Wiki, sessionId: string, key: string): boolean {
  return updateSession(wiki.paths, sessionId, state => {
    const first = !state.notified[key];
    state.notified[key] = 'sent';
    return first;
  });
}

/** 셸 명령 직전. cwd: 명령이 도는 폴더 (상대 경로를 푼다). 갱신하지 않는다: 연결은 인덱스로 충분하다 */
export function pushBeforeShell(wiki: Wiki, sessionId: PushSession, command: string, cwd = wiki.root, now = new Date()): PushAction {
  if (!looksLikeWrite(command)) return { kind: 'none' };
  const indexed = (rel: string) => wiki.db.get('SELECT 1 FROM files WHERE path = ?', rel) !== undefined;
  // 아직 없는 파일은 그 자리에 미리 건 결정이 기다릴 때만 본다
  const awaiting = wiki.db.all<{ kind: CoverTarget['kind']; target: string }>("SELECT target_kind AS kind, target FROM links WHERE state = 'broken' AND target_kind != 'symbol'");
  const known = (rel: string) => indexed(rel) || awaiting.some(l => coversPath(l.kind, l.target, rel));
  // Git Bash의 /d/work/… 표기
  const native = (path: string) => (process.platform === 'win32' ? path.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:') : path);
  // 옮겨 간 폴더의 상대 경로는 거기서만 푼다: 임시 폴더에 새로 만드는 package.json은 아직 디스크에 없어, 루트에서도 찾으면 프로젝트의 것이 된다
  const outside = /^(?:\.\.(?:\/|$)|\/|[A-Za-z]:)/.test(toRepoRelative(wiki.root, resolve(cwd)));
  const files = new Set<string>();
  for (const { path, dir } of mentionedPaths(command)) {
    for (const base of dir || outside ? [resolve(cwd, native(dir))] : new Set([cwd, wiki.root])) {
      const at = resolve(base, native(path));
      const file = projectFile(wiki, at);
      if (file && known(file)) {
        files.add(file);
        break;
      }
      // 그 폴더에 정말 있는 다른 파일이다 (프로젝트 밖 사본 등). 이 hook은 사용자가 명령을 승인하기 전에 돌므로, 명령에 적힌 네트워크 경로는 묻지 않는다
      if (offDisk(at, wiki.root) || existsLocal(at)) break;
    }
  }
  const ctx = pushCtx(wiki, sessionId, now);
  return withBrokenFiles(wiki, ctx, onBeforeShell(ctx, [...files], command), true);
}

/** path: 고친 파일. 한 편집이 함께 고친 것(Codex의 patch)이면 모두 준다: 파일마다 부르면 갱신과 같은 안내문이 파일 수만큼 되풀이된다 */
export async function pushAfterEdit(wiki: Wiki, sessionId: PushSession, path: string | readonly string[], now = new Date()): Promise<PushAction> {
  const paths = typeof path === 'string' ? [path] : path;
  const files = [...new Set(paths.flatMap(p => projectFile(wiki, p) ?? []))];
  // 의도 문서(.devwiki/docs)를 고친 경우 등: 코드 인덱스 대상은 아니지만 문서 동기화는 필요하다.
  // 위키 폴더 밖(프로젝트 밖의 임시 파일, dist/ 같은 제외 경로)은 문서와 관계없어 동기화하지 않는다
  const docs = paths.filter(p => !projectFile(wiki, p)).map(p => toRepoRelative(wiki.root, resolve(wiki.root, p))).filter(rel => rel.toLowerCase().startsWith('.devwiki/'));
  if (!files.length && !docs.length) return { kind: 'none' };
  const brokenBefore = brokenKeys(wiki.db);
  const namesBefore = symbolNames(wiki, files);
  const created = files.length ? (await refreshWiki(wiki, { paths: files, now, fromHook: true })).code.createdPaths : [];
  if (docs.length) {
    syncOrLast(wiki, () => syncIntent(intentCtx(wiki), now), true);
    tryFallbackFiles(wiki);
  }
  const ctx = pushCtx(wiki, sessionId, now);
  const changed = files.length ? combineNotices(onAfterEdit(ctx, files, brokenBefore, created), removedNameNotices(wiki, ctx, namesBefore, files)) : ({ kind: 'none' } as const);
  return withBrokenFiles(wiki, ctx, combineNotices(changed, docEditNotices(wiki, ctx, docs)));
}

/**
 * 셸 명령(Bash 등)이 끝난 뒤: 셸이 바꾼 파일을 찾아 편집과 같이 처리한다.
 * git이 바뀌었다고 하는 파일만 인덱스와 비교한다(전체 스캔보다 훨씬 싸다). git 저장소가 아니면 전체 증분 스캔을 한다.
 * 셸 명령 사이에 사람이 편집기로 고친 파일도 함께 잡히는 근사다.
 */
export async function pushAfterShell(wiki: Wiki, sessionId: PushSession, now = new Date()): Promise<PushAction> {
  const ctx = pushCtx(wiki, sessionId, now);
  // 같은 셸 명령 안에서 고치고 커밋한 파일은 status에 없다. 지난번 본 HEAD 이후 새 커밋이 바꾼 파일도 바뀐 파일로 친다.
  // 색인 비교에 맡기지 않는 이유: post-commit hook의 update가 먼저 색인을 갱신하면 바뀐 것으로 잡히지 않는다
  // status와 HEAD를 git 한 번으로 받고, 추적 파일 목록(ls-files)과 루트 접두는 그 git과 함께 띄운다.
  // 셸 명령마다 도는 hook의 고정 비용이라, 차례로 부르면 Windows에서 git 셋이 100ms를 넘는다
  const [repo, tracked] = await Promise.all([gitStatusAtAsync(wiki.root), gitTrackedFiles(wiki.root)]);
  const head = repo?.head;
  const seen = lastSeenHead(ctx);
  const committed = head && seen && seen.head !== head ? committedFilesSince(wiki, seen.head, seen.at).flatMap(p => projectFile(wiki, p) ?? []) : [];
  const status = repo && gitChangedFiles(wiki.root, wiki.db.all<{ path: string }>('SELECT path FROM files').map(r => r.path), repo.entries, tracked);
  // 고쳤다가 되돌린 파일(git checkout·stash)은 status에 없다. 이번 차례에 바꾼 것은 다시 봐야 회고가 이미 되돌린 코드를 stale이라고 하지 않는다
  const candidates = status ? [...new Set([...status, ...committed, ...loadSession(wiki.paths, ctx.sessionId).changed])] : undefined;
  const brokenBefore = brokenKeys(wiki.db);
  // 스크립트·sed로 고친 의도 문서도 Edit로 고친 것과 같이 알린다. 문서는 코드 색인 밖이라 색인의 문서 해시로 바뀐 것을 찾는다
  const docsBefore = docHashes(wiki);
  const namesBefore = symbolNames(wiki, candidates);
  // git 저장소가 아니면 전체를 본다. 세션 시작이 시간 안에 다 읽지 못한 저장소면 셸 명령마다 되풀이하지 않고 그 색인으로 답한다
  const giveUpAt = Date.now() + (scanGaveUp(wiki.db) ? 0 : SESSION_SCAN_MS);
  const { code } = await refreshWiki(wiki, { ...(candidates ? { paths: candidates, gitNames: true } : { giveUpAt }), now, fromHook: true });
  const changed = onFilesChanged(ctx, [...new Set([...code.changedPaths, ...code.removedPaths, ...unhandledCommits(ctx, committed)])], 'shell', brokenBefore, code.createdPaths);
  const docs = docEditNotices(wiki, ctx, [...docHashes(wiki)].filter(([path, hash]) => docsBefore.get(path) !== hash).map(([path]) => path));
  const names = removedNameNotices(wiki, ctx, namesBefore, candidates);
  return withBrokenFiles(wiki, ctx, [names, docs, onCommits(ctx, head, (from, since) => commitsSince(wiki, from, since))].reduce(combineNotices, changed));
}

/** 파일들(없으면 전체)의 심볼 이름과 한정 이름. 코드 갱신 전후를 비교해 사라진 이름을 찾는다 */
function symbolNames(wiki: Wiki, files?: readonly string[]): Set<string> {
  const rows = files
    ? wiki.db.all<{ name: string; qualified_name: string }>('SELECT name, qualified_name FROM symbols WHERE file IN (SELECT value FROM json_each(?))', JSON.stringify(files))
    : wiki.db.all<{ name: string; qualified_name: string }>('SELECT name, qualified_name FROM symbols');
  return new Set(rows.flatMap(r => [r.name, r.qualified_name]));
}

/**
 * 코드 편집으로 사라진 심볼 이름을 쓰는 문서 본문을 알린다. 연결(covers) 없이 본문 백틱으로만 가리킨 이름은
 * stale·끊김으로 잡히지 않아, 이름을 바꾼 AI가 모른 채 넘어가고 문서 경고로만 남았다.
 * 사라진 이름이 없으면(대부분의 편집) 문서를 읽지 않는다. 다른 곳에 같은 이름이 있으면 알리지 않는다
 */
function removedNameNotices(wiki: Wiki, ctx: PushContext, before: ReadonlySet<string>, files?: readonly string[]): PushAction {
  if (!before.size) return { kind: 'none' };
  const after = symbolNames(wiki, files);
  const gone = new Set([...before].filter(n => !after.has(n)));
  if (!gone.size) return { kind: 'none' };
  const checker = codeNameChecker(wiki.db, wiki.root);
  const items: { docId: string; title: string; name: string }[] = [];
  for (const d of wiki.db.all<{ id: string; title: string | null; status: string; body: string }>('SELECT id, title, status, body FROM intent_docs ORDER BY id')) {
    if (ENDED_STATUSES.includes(d.status as DocStatus)) continue;
    for (const name of bodyCodeNames(d.body)) {
      if (!gone.has(name) && !gone.has(name.split(/::|\./).at(-1)!)) continue;
      if (!checker.exists(name)) items.push({ docId: d.id, title: d.title ?? d.id, name });
    }
  }
  return onCodeNamesRemoved(ctx, items);
}

/** 색인에 담긴 의도 문서의 경로 → 파일 해시 */
function docHashes(wiki: Wiki): Map<string, string> {
  return new Map(wiki.db.all<{ path: string; file_hash: string }>('SELECT path, file_hash FROM intent_docs').map(r => [r.path, r.file_hash]));
}

/**
 * 직접 고친 의도 문서의 경고(틀린 상수 이름 등)와 용어가 없는 코드 이름을 알린다. 막지는 않는다.
 * 주제 페이지는 wiki_propose 없이 파일을 바로 고치는 일이 많아, 제안 응답에만 두면 새로 쓴 코드 이름이 용어 없이 남는다.
 * 셸 명령이 문서를 한꺼번에 바꿔도(브랜치 이동 등) 알림이 문맥을 덮지 않게 NOTICE_ITEMS_MAX개 문서까지만 본다
 */
function docEditNotices(wiki: Wiki, ctx: PushContext, docPaths: readonly string[]): PushAction {
  if (!docPaths.length) return { kind: 'none' };
  const loaded = loadDocs(wiki.paths);
  const warnings = docWarnings(wiki.db, wiki.root, loaded);
  return docPaths.slice(0, NOTICE_ITEMS_MAX).reduce<PushAction>((acc, docPath) => {
    const doc = loaded.docs.find(d => d.path === docPath && !ENDED_STATUSES.includes(d.status));
    const mine = warnings.filter(w => w.path === docPath).map(w => wiki.t(w.key, w.params));
    return combineNotices(acc, onDocEdited(ctx, docPath, mine, doc ? untermedCodeNames(wiki, doc.body) : []));
  }, { kind: 'none' });
}

export function pushStop(wiki: Wiki, sessionId: PushSession, stopActive: boolean, now = new Date()): PushAction {
  const ctx = pushCtx(wiki, sessionId, now);
  // 편집 뒤의 동기화를 미뤘으면(그때 git이나 다른 프로세스가 잠금을 쥐고 있었다) 그 편집의 stale을 알릴 마지막 자리가 여기다
  if (isSyncDeferred(wiki.db)) syncOrLast(wiki, () => syncIntent(intentCtx(wiki), now, { codeChanged: false }), true);
  return withBrokenFiles(wiki, ctx, onStop(ctx, stopActive), true);
}

// ── 보고서 (DEC-048) ───────────────────────────────────────

export type { ReportInput, ReportSummary, WikiReport };

/** AI가 쓴 보고서를 저장한다. 보고서를 요청한 세션이 있으면 그 구간에 붙인다 */
export function writeWikiReport(wiki: Wiki, input: ReportInput, now = new Date()): WikiReport {
  return writeReport(wiki.paths, input, now);
}

export function listWikiReports(wiki: Wiki): ReportSummary[] {
  return listReports(wiki.paths);
}

/** 보고서 머리·꼬리에 DevWiki가 붙이는 사실. 구간(보고서를 요청한 때 ~ 쓴 때)으로 모은다 */
export interface ReportFacts {
  from: string;
  to: string;
  /** 구간 안에 받았거나 닫힌 요청 (보류 사유 포함) */
  requests: RequestItem[];
  /** 구간 안에 이 세션이 바꾼 파일. indexed면 코드 페이지가 있다 */
  files: { path: string; indexed: boolean }[];
  commits: { hash: string; author: string; at: string; subject: string }[];
  /** 구간에 걸친 날의 문서 상태 변화·검토. 날짜까지만 알아 구간보다 넓을 수 있다 */
  docEvents: TimelineEvent[];
  /** 구간에 제안된 것 중 아직 승인 대기인 문서 */
  pending: DocSummary[];
  /** 구간에 미결로 남긴 결정 (사용자가 답해야 한다) */
  open: DocSummary[];
  /** 구간에 AI가 해소했고 사람이 아직 확인하지 않은 검토 */
  ai: (AiResolution & { title: string })[];
  /** 바뀐 파일에 걸린 stale 연결 (지금 상태) */
  stale: { docId: string; title: string; target: string }[];
}

export interface ReportView extends Omit<WikiReport, 'html'> {
  /** 요청한 세션을 못 찾은 보고서는 null */
  facts: ReportFacts | null;
}

/** 보고서와 그 구간의 사실. 본문(html)은 GUI가 격리된 페이지로 따로 불러오므로 넣지 않는다 */
export async function getWikiReport(wiki: Wiki, id: string): Promise<ReportView> {
  const { html: _html, ...report } = loadReport(wiki.paths, id);
  if (!report.session) return { ...report, facts: null };
  await refreshWiki(wiki);
  const from = report.session.from;
  const to = report.createdAt;
  const inRange = (at: string | undefined) => !!at && at >= from && at <= to;
  const requests = [...loadRequests(wiki.paths), ...loadArchived(wiki.paths)]
    .filter(r => inRange(r.at) || inRange(r.closedAt))
    .sort((a, b) => a.at.localeCompare(b.at));
  const indexed = new Set(wiki.db.all<{ path: string }>('SELECT path FROM files').map(r => r.path));
  const commits = (git(wiki.root, ['log', `--since=@${Math.floor(Date.parse(from) / 1000)}`, `--until=@${Math.ceil(Date.parse(to) / 1000)}`, '--format=%H%x09%an%x09%aI%x09%s', '--', '.']) ?? '')
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [hash = '', author = '', at = '', ...subject] = line.split('\t');
      return { hash, author, at, subject: subject.join('\t') };
    });
  const fromDay = localDate(new Date(from));
  const toDay = localDate(new Date(to));
  const docEvents = activityFeed(wiki.paths, wiki.db, 500).filter(e => e.day >= fromDay && e.day <= toDay);
  const docs = new Map(docSummaries(wiki).map(d => [d.id, d]));
  const proposed = new Set(docEvents.flatMap(e => (e.kind === 'doc' && (e.change === 'proposed' || e.change === 'deferred') ? [e.doc.id] : [])));
  const created = [...proposed].map(id => docs.get(id)).filter((d): d is DocSummary => !!d);
  const pending = created.filter(d => d.status === 'proposed');
  const open = created.filter(d => d.status === 'open');
  const ai = aiResolutions(intentCtx(wiki), wiki.config.review.watch)
    .filter(r => r.reviewedAt >= fromDay && r.reviewedAt.slice(0, 10) <= toDay)
    .map(r => ({ ...r, title: docs.get(r.docId)?.title ?? r.docId }));
  const files = report.session.files;
  const stale = wiki.db
    .all<{ doc_id: string; title: string; target_kind: CoverTarget['kind']; target: string }>(
      "SELECT l.doc_id, d.title, l.target_kind, l.target FROM links l JOIN intent_docs d ON d.id = l.doc_id WHERE l.state = 'stale' ORDER BY l.doc_id, l.target",
    )
    .filter(l => files.some(f => coversPath(l.target_kind, l.target, f)))
    .map(l => ({ docId: l.doc_id, title: l.title, target: l.target }));
  return {
    ...report,
    facts: { from, to, requests, files: files.map(path => ({ path, indexed: indexed.has(path) })), commits, docEvents, pending, open, ai, stale },
  };
}

/** 격리된 페이지로 그릴 보고서 본문 */
export function getWikiReportBody(wiki: Wiki, id: string): { id: string; title: string; html: string } {
  const { title, html } = loadReport(wiki.paths, id);
  return { id, title, html };
}

// ── 작업: 마일스톤과 요청 (DEC-082) ─────────────────────────

export interface WorkMilestone extends Omit<MilestoneRow, 'body'> {
  summary: string;
  /** 이 마일스톤에 붙은 요청 (대체된 옛 마일스톤에 붙은 것 포함) */
  requests: RequestItem[];
}

export interface WorkView {
  milestones: WorkMilestone[];
  /** 마일스톤에 붙지 않은 요청 (닫힌 것 포함) */
  unlinked: RequestItem[];
}

function workMilestones(wiki: Wiki, requests: readonly RequestItem[] = []): WorkMilestone[] {
  const byMilestone = new Map<string, RequestItem[]>();
  for (const r of requests) {
    if (!r.milestone) continue;
    const id = currentMilestoneId(wiki.db, r.milestone);
    byMilestone.set(id, [...(byMilestone.get(id) ?? []), r]);
  }
  return milestoneRows(wiki.db).map(({ body, ...m }) => ({ ...m, summary: clipText(summaryOf(body), 200), requests: byMilestone.get(m.id) ?? [] }));
}

/** 작업 탭: 마일스톤(진행 순)과 그에 붙은 요청, 마일스톤 없는 요청 */
export async function getWork(wiki: Wiki): Promise<WorkView> {
  await refreshWiki(wiki);
  const requests = listRequests(wiki);
  const milestones = workMilestones(wiki, requests);
  const shown = new Set(milestones.flatMap(m => m.requests.map(r => r.id)));
  return { milestones, unlinked: requests.filter(r => !shown.has(r.id)) };
}

/** AI가 마일스톤 진행을 기록한다. done이면 완료를 제안한다(사람이 확정) */
export function recordMilestoneProgress(wiki: Wiki, id: string, input: MilestoneUpdate, now = new Date()): MilestoneProgress {
  assertRecordsReadable(intentCtx(wiki));
  const progress = updateMilestone(wiki.paths, id, input, wiki.t, now);
  syncAfterWrite(wiki, now);
  logUsage(wiki.paths.usageLog, { type: 'milestone', action: input.done ? 'proposeDone' : 'progress', id }, now);
  return progress;
}

/** 사람이 완료 제안을 확정(accept)하거나 되돌린다 */
export function confirmWikiMilestone(wiki: Wiki, id: string, accept: boolean, reason?: string, now = new Date()): MilestoneProgress {
  assertRecordsReadable(intentCtx(wiki));
  const progress = confirmMilestone(wiki.paths, id, accept, wiki.t, now, reason);
  syncAfterWrite(wiki, now);
  logUsage(wiki.paths.usageLog, { type: 'milestone', action: accept ? 'confirm' : 'reopen', id }, now);
  return progress;
}

// ── 결정 수명 관리 (DEC-084, PLAN.md §7) ─────────────────────

const lifeCtx = (wiki: Wiki, now = new Date()): LifecycleCtx => ({ paths: wiki.paths, db: wiki.db, t: wiki.t, days: wiki.config.lifecycle.reconfirmDays, now });

interface LifeDocInfo {
  title: string;
  strength: string;
  type: string;
  lastConfirmed: string | null;
  decidedAt: string | null;
}

export interface ReconfirmView {
  days: number;
  queue: (QueueItem & LifeDocInfo)[];
  ai: (AiRecord & LifeDocInfo)[];
  /** AI 선별을 기다리는 결정 수와 가장 오래 기다린 날 */
  triage: { count: number; oldest: string | null };
}

/** 검토 탭의 재확인 섹션 */
export function getReconfirm(wiki: Wiki, now = new Date()): ReconfirmView {
  const status = reconfirmStatus(lifeCtx(wiki, now));
  const ids = [...new Set([...status.queue, ...status.ai].map(x => x.doc))];
  const rows = ids.length
    ? wiki.db.all<{ id: string; title: string; strength: string | null; type: string; last_confirmed: string | null; decided_at: string | null }>(
        `SELECT id, title, strength, type, last_confirmed, decided_at FROM intent_docs WHERE id IN (${ids.map(() => '?').join(', ')})`, ...ids,
      )
    : [];
  const info = new Map(rows.map(r => [r.id, { title: r.title, strength: r.strength ?? 'should', type: r.type, lastConfirmed: r.last_confirmed, decidedAt: r.decided_at }]));
  const withInfo = <T extends { doc: string }>(x: T) => ({ ...x, ...info.get(x.doc)! });
  return {
    days: wiki.config.lifecycle.reconfirmDays,
    queue: status.queue.filter(q => info.has(q.doc)).map(withInfo),
    ai: status.ai.filter(a => info.has(a.doc)).map(withInfo),
    triage: { count: status.candidates.length, oldest: status.candidates[0]?.dueSince ?? null },
  };
}

/** AI의 재확인 기록 (wiki_reconfirm) */
export function recordReconfirm(wiki: Wiki, id: string, action: 'keep' | 'raise' | AiAction, note: string, area?: string, now = new Date()): void {
  assertRecordsReadable(intentCtx(wiki));
  aiReconfirm(lifeCtx(wiki, now), id, action, note, area);
  syncAfterWrite(wiki, now);
  logUsage(wiki.paths.usageLog, { type: 'reconfirm', source: 'ai', action, id }, now);
}

/** AI 선별 묶음. 후보가 없으면 null */
export function getTriageBatch(wiki: Wiki, now = new Date()): string | null {
  const batch = triageBatch(lifeCtx(wiki, now));
  if (batch) logUsage(wiki.paths.usageLog, { type: 'reconfirm', source: 'ai', action: 'triageList', count: batch.ids.length }, now);
  return batch?.text ?? null;
}

export function submitWikiTriage(wiki: Wiki, reviewed: readonly string[], picks: readonly { id: string; reason: string }[], now = new Date()) {
  const result = submitTriage(lifeCtx(wiki, now), reviewed, picks);
  logUsage(wiki.paths.usageLog, { type: 'reconfirm', source: 'ai', action: 'triage', reviewed: reviewed.length, picks: picks.map(p => p.id), floor: result.floor }, now);
  return result;
}

export type HumanReconfirm =
  | { action: 'keep'; note?: string }
  | { action: 'revise' | 'retire'; reason: string }
  | { action: 'applies' | 'excepts'; area: string; reason: string }
  | { action: 'confirmAi' | 'revertAi'; record: AiAction; area?: string };

/** 사람의 재확인 판단 (검토 탭). 폐기와 수정 요청은 사람만 한다 */
export function humanReconfirm(wiki: Wiki, id: string, input: HumanReconfirm, now = new Date()): void {
  assertRecordsReadable(intentCtx(wiki));
  const ctx = lifeCtx(wiki, now);
  switch (input.action) {
    case 'keep': keepDecision(ctx, id, input.note); break;
    case 'revise': requestRevise(ctx, id, input.reason); break;
    case 'retire': retireDecision(ctx, id, input.reason); break;
    case 'applies':
    case 'excepts': decideArea(ctx, id, input.area, input.action === 'applies', input.reason); break;
    case 'confirmAi':
    case 'revertAi': reviewAiRecord(ctx, id, input.record, input.action === 'confirmAi', input.area); break;
  }
  syncAfterWrite(wiki, now);
  logUsage(wiki.paths.usageLog, { type: 'reconfirm', source: 'human', action: input.action, id }, now);
}

// ── 요청 목록 (PLAN.md §12.1) ───────────────────────────────

export type { RequestItem };

export function listRequests(wiki: Wiki): RequestItem[] {
  return loadRequests(wiki.paths);
}

/** 열린 요청. 요청 파일에 충돌 표시가 남았으면 비어 있다 (그 파일은 상태 경고와 brokenWikiFiles가 알린다) */
export const openRequests = (wiki: Wiki): RequestItem[] => orIfBroken(wiki, () => listRequests(wiki), []).filter(r => r.status === 'open');

/** milestone: 이 요청이 속한 마일스톤(승인·제안된 것). 장기 계획의 진행률을 보이는 데 쓴다 */
export function addUserRequest(wiki: Wiki, text: string, now = new Date(), milestone?: string): RequestItem {
  if (milestone !== undefined && !milestoneRows(wiki.db).some(m => m.id === milestone)) throw new DevWikiError('requests.badMilestone', { id: milestone });
  const item = addRequest(wiki.paths, text, wiki.t, now, milestone);
  logUsage(wiki.paths.usageLog, { type: 'request', action: 'add', id: item.id }, now);
  return item;
}

export interface CloseRequestInput {
  status: 'done' | 'deferred';
  note?: string;
  by: Closer;
}

/**
 * 요청을 완료·보류한다. 완료할 때는 요청을 받은 뒤 바뀐 파일을 근거로 자동으로 붙인다 (A2b 미결 2).
 * 파일 변경 없이 완료하면 그 사실이 기록에 남아 사람이 눈여겨볼 수 있다.
 */
export function closeUserRequest(wiki: Wiki, id: string, input: CloseRequestInput, now = new Date()): RequestItem {
  const item = loadRequests(wiki.paths).find(r => r.id === id && r.status === 'open');
  const files = input.status === 'done' && item ? editsSince(wiki.paths, item.at) : [];
  const closed = closeRequest(wiki.paths, id, { ...input, files }, wiki.t, now);
  logUsage(wiki.paths.usageLog, { type: 'request', action: input.status, id, by: input.by, files: files.length }, now);
  return closed;
}

/** 사람만 쓴다 (MCP에는 열지 않는다). */
export function reopenUserRequest(wiki: Wiki, id: string, now = new Date()): RequestItem {
  return reopenRequest(wiki.paths, id, wiki.t, now);
}

// ── 기존 문서 이전 (W6, PLAN.md §13.7) ──

/** 이전 계획 파일(.devwiki/migrate-plan.yaml)을 만든다. 이미 있으면 force일 때만 덮어쓴다. */
export function planDocMigration(wiki: Wiki, sourceDir: string, force = false): { plan: MigratePlan; path: string } {
  const file = planFile(wiki.paths);
  const path = toRepoRelative(wiki.paths.root, file);
  if (existsSync(file) && !force) throw new DevWikiError('migrate.planExists', { path });
  const plan = planMigration(wiki.paths, loadDocs(wiki.paths).docs, sourceDir);
  writeFileAtomic(file, renderPlan(plan, wiki.t));
  return { plan, path };
}

/** 계획 파일대로 옮긴다. 옮긴 뒤 인덱스를 갱신해 새 문서와 링크를 바로 읽게 한다. */
export async function applyDocMigration(wiki: Wiki, dryRun: boolean, now = new Date()): Promise<MigrateResult> {
  const result = applyMigration(wiki.paths, loadDocs(wiki.paths).docs, readPlan(wiki.paths), wiki.t, now, dryRun);
  if (!dryRun) await refreshWiki(wiki);
  return result;
}

/** 설정 파일의 지금 판(수정 시각·크기). 없으면 빈 문자열 */
function configStampOf(file: string): string {
  try {
    const s = statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '';
  }
}

/**
 * 다른 프로세스(GUI·AI·사람)가 설정 파일을 고쳤으면 다시 읽는다. 오래 떠 있는 MCP·GUI 서버가 옛 exclude로 색인해
 * 추적 해제를 되돌리지 않게 한다. 고치는 도중이라 못 읽으면 지금 설정을 그대로 쓴다. 언어는 그대로 둔다(다시 띄워야 바뀜)
 */
export function syncConfig(wiki: Wiki): void {
  const stamp = configStampOf(wiki.paths.config);
  if (stamp === wiki.configStamp) {
    // 깨졌던 파일을 백업으로 되돌리면(mv) 수정 시각까지 읽어 둔 판과 같다
    delete wiki.configError;
    return;
  }
  try {
    const { config, unknownKeys, text } = loadConfig(wiki.paths.config);
    wiki.config = config;
    wiki.unknownConfigKeys = unknownKeys;
    wiki.configStamp = stamp;
    delete wiki.configError;
    rememberConfig(wiki.db, text);
  } catch (e) {
    // 다음 갱신 때 다시 읽는다
    if (e instanceof DevWikiError) wiki.configError = e.format(wiki.t);
  }
}

const LAST_CONFIG = 'last_config';
const lastConfig = (db: Db) => db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', LAST_CONFIG)?.value;

/**
 * 제대로 읽은 설정 글을 색인에 남긴다. 설정 파일이 깨졌을 때 새로 뜬 MCP 서버와 hook이 이것으로 돈다.
 * 해석한 값이 아니라 글을 남긴다: 판이 올라 새 설정이 생겨도 다시 읽으면 기본값이 채워진다
 */
function rememberConfig(db: Db, text: string): void {
  try {
    if (lastConfig(db) !== text) db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', LAST_CONFIG, text);
  } catch {
    // 남기지 못해도(다른 프로세스의 쓰기 잠금 등) 위키는 그대로 쓴다
  }
}

/** 설정 파일을 지금 읽지 못하면 그 이유 (고칠 줄이나 설정 이름) */
function configErrorReason(wiki: Wiki): string | null {
  syncConfig(wiki);
  return wiki.configError ? configReason(wiki.paths.config, wiki.configError, wiki.t) : null;
}

/** 설정 파일을 읽지 못해 마지막으로 읽은 설정으로 도는 중이면 고칠 곳을 알리는 한 줄. MCP는 결과마다, hook은 세션에 한 번 붙인다 (brokenWikiFiles) */
export function configErrorNotice(wiki: Wiki): string | null {
  const reason = configErrorReason(wiki);
  return reason === null ? null : wiki.t('wiki.configErrorNotice', { reason });
}

/**
 * 설정 파일을 읽지 못해 hook이 실패했을 때의 알림. 이 세션에는 결정이 전혀 보이지 않는데, 말하지 않으면 AI는 결정이 없는 줄 안다.
 * 언어 설정도 읽지 못했으므로 시스템 언어를 쓴다. 색인을 열지 못한 것(남이 만든 색인, 더 새 판의 색인 곁에 따로 만들지 못함)도 알린다
 */
export function configErrorNoticeAt(root: string, error?: unknown): string | null {
  const t = createTranslator(resolveLang('auto'));
  if (error instanceof DevWikiError && ['db.planted', 'db.ownBlocked', 'db.tooNew'].includes(error.key)) return t('push.planted', { reason: error.format(t) });
  try {
    guardWikiReads(root);
    loadConfig(wikiPaths(root).config);
    return null;
  } catch (e) {
    // 밖을 가리키는 링크는 linkOutsideNotice가 알린다
    if (!(e instanceof DevWikiError) || e.key === 'wiki.linkOutside') return null;
    return t('push.configError', { reason: configReason(wikiPaths(root).config, e.format(t), t) });
  }
}

/**
 * 밖을 가리키는 링크 때문에(guardWikiLinks) hook이 실패했을 때의 알림. 위키 폴더가 그런 링크면 usage.log에도 적지 못해,
 * 말하지 않으면 사람은 AI가 위키 없이 일하는 줄 모른다. 다른 실패면 null이다
 */
export function linkOutsideNotice(error: unknown, lang: Lang = resolveLang('auto')): string | null {
  if (!(error instanceof DevWikiError) || error.key !== 'wiki.linkOutside') return null;
  const t = createTranslator(lang);
  return t('push.linkOutside', { reason: error.format(t) });
}

/**
 * 설정 오류의 한 줄 이유. YAML 오류는 둘째 줄부터 그 자리의 글을 그려 주므로 줄·칸이 적힌 첫 줄만 쓴다.
 * 병합 충돌 표시가 남았으면 그렇게 덧붙인다: YAML 오류 글만 보면 오타로 안다
 */
const configReason = (file: string, error: string, t: Translate): string =>
  `${error.split('\n')[0]!.replace(/:$/, '')}${hasConflictMarkers(readText(file)) ? ` (${t('wiki.broken.conflict')})` : ''}`;

/**
 * 설정 한 절을 고친다. 잠금 안에서 파일을 다시 읽고 그 절의 지금 값에 change를 대므로, 그 사이 다른 프로세스가 고친 줄이 사라지지 않는다
 */
function updateConfig<K extends keyof Config>(wiki: Wiki, section: K, change: (current: Config[K]) => Config[K]): Config[K] {
  return updateFile(wiki.paths.config, () => {
    const { config, unknownKeys } = loadConfig(wiki.paths.config);
    wiki.config = config;
    wiki.unknownConfigKeys = unknownKeys;
    const next = change(config[section]);
    wiki.config[section] = next;
    writeConfigSection(wiki.paths.config, section, next, wiki.t);
    wiki.configStamp = configStampOf(wiki.paths.config);
    // 남겨 두면 다음 syncConfig가 바뀐 것이 없다고 보고 지나가, 고친 설정을 계속 깨졌다고 알린다
    delete wiki.configError;
    rememberConfig(wiki.db, readFileSync(wiki.paths.config, 'utf8'));
    return next;
  });
}

export interface OpenWikiOptions {
  /**
   * 설정 파일을 읽지 못하면 마지막으로 읽은 설정으로 연다. 실패하면 결정이 AI에게 하나도 가지 않는 자리가 켠다: MCP 서버는 오타 하나로
   * 뜨지 않으면 도구가 통째로 사라지고, hook은 빈 출력으로 끝난다.
   * 전에 읽은 설정이 없으면 그대로 실패한다 (기본값으로 돌면 제외한 폴더까지 색인하고, 꺼 둔 push를 켠다).
   * 'unparsable'은 형식이 깨졌을 때(병합 충돌 등)만이다. hook이 쓴다: 값이 틀린 설정은 실패로 남기고 세션 시작에 알린다 (configErrorNoticeAt)
   */
  keepLastConfig?: boolean | 'unparsable';
}

/** 위키가 있는 폴더가 아니면 던진다. 위쪽 폴더에 위키가 있으면 거기서 실행하라고 알린다 */
export function requireWiki(root: string): void {
  if (existsLocal(wikiPaths(root).dir)) return;
  const parent = parentWikiRoot(root);
  throw parent ? new DevWikiError('wiki.inParent', { root, parent }) : new DevWikiError('wiki.notInitialized', { root });
}

export function openWiki(root: string, options: OpenWikiOptions = {}): Wiki {
  guardWikiReads(root);
  requireWiki(root);
  const paths = wikiPaths(root);

  // 뒤에서 도는 git status·diff(GUI의 주기 확인, 셸 명령 뒤 hook)가 index.lock을 쥐면, 그 순간 사용자나 AI가 부른 git 명령이 "다른 git이 도는 중"이라며 실패한다
  process.env['GIT_OPTIONAL_LOCKS'] ??= '0';
  // post-commit이 부르면 git이 커밋한 자리를 환경 변수로 물려준다. 작업트리(worktree)에서 커밋한 것이면 그 작업트리의 색인을 읽고,
  // 하위 폴더 위키는 그 폴더를 저장소 맨 위로 잘못 봐 위쪽 .gitignore를 놓친다. 저장소는 늘 이 위키의 자리에서 .git으로 찾는다 (gitAt)
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete process.env[name];

  let loaded: LoadedConfig | undefined;
  let configError: DevWikiError | undefined;
  try {
    loaded = loadConfig(paths.config);
  } catch (e) {
    if (!options.keepLastConfig || !(e instanceof DevWikiError) || (options.keepLastConfig === 'unparsable' && !isUnreadableFile(e))) throw e;
    configError = e;
  }
  const db = openIndex(paths.db);
  try {
    if (loaded) rememberConfig(db, loaded.text);
    else {
      const last = lastConfig(db);
      if (last === undefined) throw configError;
      loaded = loadConfig(paths.config, last);
    }
  } catch (e) {
    db.close();
    throw e;
  }
  const { config, unknownKeys } = loaded;
  const lang = resolveLang(config.language);
  return {
    root,
    paths,
    config,
    unknownConfigKeys: unknownKeys,
    ...(configError ? { configError: configError.format(createTranslator(lang)) } : { configStamp: configStampOf(paths.config) }),
    lang,
    t: createTranslator(lang),
    db,
    close: () => db.close(),
  };
}
