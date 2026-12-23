// 로컬 웹 GUI 서버. JSON API와 빌드된 정적 UI(web-dist/)를 제공한다. 동작은 core/api에 맡긴다 (DEC-017).
// 보안: GUI에는 승인·거절 같은 쓰기 동작이 있어, 사용자가 연 다른 사이트가 localhost로 요청을 보내는 공격(CSRF)과
// DNS rebinding을 막아야 한다. 그래서 127.0.0.1에만 열고, Host·Origin을 확인하고, 쓰기 요청에는 시작할 때마다 새로 만드는 토큰을 요구한다.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CROWDED_SYMBOL_DOCS,
  acceptIntentDoc,
  appendAccessLog,
  formatAccessLine,
  getLanguageSettings,
  setLanguage,
  prepareAccessLog,
  type AccessKind,
  closeUserRequest,
  confirmApprovalEdit,
  confirmWikiMilestone,
  revertApprovalEdit,
  humanReconfirm,
  type HumanReconfirm,
  confirmAiResolutions,
  setReviewWatch,
  setCodeTracked,
  getCodeEntryStats,
  refreshScope,
  getCodeView,
  getSourceFile,
  getSymbolUsages,
  getCallNeighbors,
  getSymbolCalls,
  getGlossary,
  addTasks,
  clearTasks,
  listTasks,
  estimateRun,
  getLlmSettings,
  setLlmProvider,
  saveLlmKey,
  removeLlmKey,
  checkLlm,
  listLlmModels,
  setLlmModel,
  reviewExplanation,
  runTasks,
  type RunTasksResult,
  TASK_KINDS,
  type TaskKind,
  getFileDeps,
  getDirDeps,
  getReviewDiff,
  getFileHistory,
  getWorkingChanges,
  getResolutionDiff,
  getFileBlame,
  getCodeActivity,
  getLastCodeChanges,
  getSymbolChanges,
  getRecentInDir,
  getSymbolHistory,
  getSymbolPatch,
  getWorkingLineChanges,
  getWorkingSymbolCounts,
  searchCodeLines,
  getWorkingPatch,
  getDirGraph,
  getDirGraphFiles,
  getPackageGraph,
  getPackages,
  getFileCommitPatch,
  getCodeGaps,
  getDocTable,
  getDecisionLog,
  getDocTimeline,
  getIntentDoc,
  getOverview,
  getRecentFeed,
  getTodo,
  getWork,
  getWikiGraph,
  getWikiReport,
  getWikiReportBody,
  listWikiReports,
  listDecisions,
  listIntentDocs,
  findProject,
  hubCli,
  listRequests,
  recordUsage,
  rejectIntentDoc,
  reopenAiResolutions,
  reopenUserRequest,
  searchCodeNames,
  searchGlossaryTerms,
  searchIntentDocs,
  searchWorkRecords,
  movedTargets,
  setDocAliases,
  confirmCodeless,
  setTermAliases,
  suggestAliases,
  refreshWiki,
  writeTerm,
  resolveStaleLinks,
  watchWiki,
  type WikiWatch,
  type RefreshResult,
  type Wiki,
  acceptLinkProposal,
  rejectLinkProposal,
  DOC_IMAGE_TYPES,
  realInside,
} from '../core/api.ts';
import { DevWikiError } from '../core/errors.ts';
import { en } from '../core/i18n/en.ts';
import { describeProjects, ensureHub, FROM_SOURCE, markUsed, openProject } from './launch.ts';
import { escapeHtml, REPORT_FRAME_CSP, reportFramePage } from './report-frame.ts';
import { createUpdateApi } from './update-api.ts';

// src/web/와 dist/web/ 모두 두 단계 위가 패키지 루트다.
export const STATIC_DIR = fileURLToPath(new URL('../../web-dist/', import.meta.url));
const MAX_BODY = 64 * 1024;
/** GUI 서버가 코드 전체를 다시 확인하는 간격. 사용자가 1분으로 정했다 (DEC-137 제안) */
export const CODE_SCAN_INTERVAL_MS = 60_000;
export const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};


export interface ServeOptions {
  port: number;
  host?: string;
  /** 요청 한 줄을 받을 곳 (devwiki serve를 실행한 터미널). 런처·허브가 띄운 서버는 출력을 버린다 */
  log?: (line: string) => void;
  /** 보는 화면(SSE 연결)이 하나도 없는 채로 이만큼 지나면 onIdle을 부른다. 런처가 띄운 서버만 쓴다 */
  idleExitMs?: number;
  onIdle?: () => void;
  /** 화면의 프로젝트 메뉴가 허브·다른 프로젝트 서버를 띄울 때 쓸 DevWiki CLI. 없으면 그 메뉴를 숨긴다 */
  selfCli?: string;
  /** 프로젝트 메뉴에서 새 창으로 열 때 쓸 창. 기본은 앱 창 (테스트용) */
  openWindow?: (url: string) => void;
  /** 감독 아래(supervise.ts)면 서버를 끝내고 새 판으로 다시 띄우는 함수. 없으면 업데이트 뒤 다시 시작하라고 안내만 한다 */
  restart?: () => void;
  /** 내 PC 허브가 원격으로 띄운 서버(DEC-144): 화면이 프로젝트 메뉴 대신 이 허브로 가는 링크를 보인다 */
  hubUrl?: string;
}

/** --hub-url로 받을 수 있는 주소: 루프백 이름의 http 첫 페이지만 (원격 화면에 다른 사이트 링크를 심지 못하게) */
export function isHubUrl(url: string): boolean {
  return /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}\/$/.test(url);
}

// src/web/server.ts와 dist/web/server.js 모두 두 단계 위에 package.json이 있다
const PACKAGE = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string; engines?: { node?: string } };
/** 이 서버의 판 */
export const PACKAGE_VERSION = PACKAGE.version;
/** 이 판이 요구하는 Node 범위 (engines.node) */
export const REQUIRED_NODE = PACKAGE.engines?.node ?? '';

/** 응답 공통 헤더. 허브 서버도 같이 쓴다 */
/** 앱 페이지와 API의 CSP: 페이지가 외부 리소스를 불러오거나 다른 곳으로 요청을 보내지 못하게 한다 */
const APP_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'";
/**
 * 문서 그림의 CSP. SVG는 스크립트를 품을 수 있다. 문서 안에서는 img로만 그려 스크립트가 돌지 않지만, 주소를 바로 열면
 * 이 서버의 출처로 돌 수 있으므로 sandbox로 출처를 떼고 스크립트·외부 불러오기를 막는다
 */
const IMAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

export function send(res: ServerResponse, status: number, body: unknown, type = 'application/json; charset=utf-8', csp = APP_CSP): void {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': csp,
  });
  // 문자열과 파일 바이트는 그대로, 나머지(API 결과)만 JSON으로 보낸다.
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

/** 요청 경로를 빌드 폴더 안의 파일로 바꾼다. 폴더 밖이거나 없으면 undefined (경로 조작 방지) */
export function staticFile(path: string, indexName = 'index.html'): { file: string; rel: string } | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    // 깨진 퍼센트 인코딩(%E0%A4%A)은 없는 파일이다. 던지면 500이 된다
    return undefined;
  }
  const rel = path === '/' ? indexName : normalize(decoded).replace(/^[\\/]+/, '');
  const file = join(STATIC_DIR, rel);
  // 폴더(/assets)는 읽으면 EISDIR로 500이 된다
  if (!file.startsWith(STATIC_DIR.endsWith(sep) ? STATIC_DIR : STATIC_DIR + sep) || !statSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
  return { file, rel };
}

/** 이 포트의 서버가 어느 프로젝트의 DevWiki인지 런처가 확인하는 응답 (GET /api/hello) */
export interface HelloInfo {
  app: 'devwiki';
  root: string;
  /** 진단용: 런처가 띄운 서버를 찾아 끌 때 쓴다. 화면은 이 값이 바뀌면 서버가 다시 뜬 것으로 안다 */
  pid: number;
  /** dev 감시(devwatch) 아래에서 도는지. 그러면 화면은 서버가 다시 뜰 때 스스로 새로 고친다 */
  dev: boolean;
  /** 서버의 판. 화면은 이 값이 바뀌면(업데이트) 새 화면 코드를 받으려고 새로 고친다 */
  version: string;
}

export interface ServeHandle {
  url: string;
  token: string;
  close(): Promise<void>;
}

/**
 * 이 PC 안의 주소로 온 요청인가(DNS 바꿔치기 막기). 이름만 보고 포트는 보지 않는다:
 * SSH 포워딩은 로컬 포트를 서버와 다르게 잡을 수 있고, 서버는 127.0.0.1에만 열려 있어 포트는 이미 정해져 있다
 */
export function isLoopbackHost(host: string | undefined): boolean {
  return /^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/i.test(host ?? '');
}

/** 설치되면 바로 자기 등록을 지우는 서비스 워커 */
const RETIRE_WORKER = "addEventListener('install',()=>skipWaiting());addEventListener('activate',e=>e.waitUntil(registration.unregister()));";

/**
 * 서비스 워커 스크립트 요청이면 스스로 지워지는 워커를 준다. DevWiki는 워커를 쓰지 않으므로, 이 요청은 이 포트를 전에 쓴 다른 웹 앱이
 * 심은 워커를 브라우저가 새로 고치려는 것이다. 404로 답하면 옛 워커가 그대로 남아 화면을 가로챈다. 이 요청은 옛 워커를 거치지 않는다
 */
export function retireServiceWorker(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.headers['service-worker'] !== 'script') return false;
  // 하위 폴더에서 넓은 범위로 등록한 워커도 범위 검사에 걸리지 않고 바뀌게 한다
  res.setHeader('service-worker-allowed', '/');
  send(res, 200, RETIRE_WORKER, TYPES['.js']);
  return true;
}

/** 쓰기 요청의 Origin: 있으면 요청을 받은 주소(Host)와 같은 출처여야 한다 (같은 PC의 다른 포트 페이지도 막는다) */
/** 쓰기 토큰 비교. 비교 시간으로 토큰을 한 글자씩 맞혀 보지 못하게 길이가 같으면 일정한 시간으로 견준다 */
export function tokenMatches(given: string | string[] | undefined, token: string): boolean {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function isSameOrigin(origin: string | undefined, host: string | undefined): boolean {
  return origin === undefined || origin.replace(/^https?:\/\//, '').toLowerCase() === (host ?? '').toLowerCase();
}

/**
 * 문서가 보여주는 저장소 안의 그림 (/files/<루트 기준 경로>). 읽기 전용이고 그림 종류(`DOC_IMAGE_TYPES`)만 준다.
 * 링크를 따라가도 저장소 밖으로 나가지 않도록 실제 경로로 확인하고(`realInside`), SVG를 바로 열어도 스크립트가 돌지 않게 IMAGE_CSP를 붙인다
 */
export function serveRepoImage(repoRoot: string, path: string, res: ServerResponse): void {
  let rel: string;
  try {
    rel = decodeURIComponent(path.slice('/files/'.length));
  } catch {
    throw new HttpError(400, 'bad path');
  }
  const type = DOC_IMAGE_TYPES[extname(rel).toLowerCase()];
  const real = type ? realInside(repoRoot, rel) : null;
  if (!real || !statSync(real).isFile()) {
    send(res, 404, 'not found', 'text/plain; charset=utf-8');
    return;
  }
  send(res, 200, readFileSync(real), type!, IMAGE_CSP);
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** 요청 주소를 푼다. 깨진 주소(`//`, 잘못된 퍼센트 인코딩)는 서버 오류(500)가 아니라 잘못된 요청(400)이다 */
export function parsePath<T>(parse: () => T): T {
  try {
    return parse();
  } catch {
    throw new HttpError(400, 'bad path');
  }
}

const accessReasons = new WeakMap<ServerResponse, string>();

/** 거절 응답을 보내기 전에 부른다. 접근 기록에 거절 이유로 남는다 */
export function noteAccessReason(res: ServerResponse, reason: string): void {
  accessReasons.set(res, reason);
}

/**
 * 접근 기록에 남길 요청인가: 거절(401·403), 쓰기(GET 외), 화면 열기(API·저장소 파일·보고서 본문이 아니고 확장자 없는 주소나 .html).
 * 읽기 API·정적 파일(assets)·SSE는 남기지 않는다. 응답 헤더는 writeHead로 보내면 읽을 수 없어 요청 경로로 가린다
 */
export function accessKind(method: string, status: number, path: string): AccessKind | undefined {
  if (status === 401 || status === 403) return 'reject';
  if (method !== 'GET' && method !== 'HEAD') return 'write';
  if (status === 200 && !/^\/(api|files|reports)\//.test(path) && (!/\.[A-Za-z0-9]+$/.test(path) || path.endsWith('.html'))) return 'page';
  return undefined;
}

const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s);

/** 터미널에 찍을 요청인가: API(SSE 연결 빼고)와 화면 열기, 그리고 어디든 거절. 정적 파일(assets·이미지)은 찍지 않는다 */
export function isLoggedRequest(method: string, status: number, path: string): boolean {
  if (status === 401 || status === 403) return true;
  if (path === '/api/events') return false;
  return path.startsWith('/api/') || accessKind(method, status, path) === 'page';
}

/**
 * 응답이 끝나면 남길 요청(isLoggedRequest)을 한 줄로 접근 기록 파일에 쓰고, log가 있으면 터미널에도 같은 줄을 찍는다.
 * GUI 서버와 허브가 요청마다 맨 먼저 부른다
 */
export function trackAccess(req: IncomingMessage, res: ServerResponse, file: string, log?: (line: string) => void): void {
  const started = performance.now();
  res.once('finish', () => {
    let path = '?';
    try {
      path = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      // 경로를 읽지 못해도 거절은 남긴다
    }
    const method = req.method ?? '';
    if (!isLoggedRequest(method, res.statusCode, path)) return;
    const h = req.headers;
    const site = h['sec-fetch-site'];
    const reason = accessReasons.get(res);
    const line = formatAccessLine({
      ts: new Date().toISOString(),
      method,
      path: clip(path, 300),
      status: res.statusCode,
      host: clip(h.host ?? '', 100),
      ms: Math.round(performance.now() - started),
      ...(h.origin !== undefined && { origin: clip(h.origin, 100) }),
      ...(typeof site === 'string' && { site: clip(site, 20) }),
      ...(reason !== undefined && { reason }),
    });
    appendAccessLog(file, line);
    log?.(line);
  });
}

/** GUI가 쓰는 메시지(gui.*)만 현재 언어로 내려준다 (DEC-010). */
function guiMessages(wiki: Wiki): Record<string, string> {
  return Object.fromEntries(
    (Object.keys(en) as (keyof typeof en)[]).filter(k => k.startsWith('gui.') || k.startsWith('update.') || k.startsWith('llm.backend.') || k.startsWith('link.reason.') || k.startsWith('reconfirm.trigger.')).map(k => [k, wiki.t(k)]),
  );
}

export async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
/** 글자 목록 (별칭 등). 목록이 아니거나 글자가 아닌 항목이 있으면 받지 않는다 */
const stringList = (v: unknown): string[] => {
  if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) throw new HttpError(400, 'expected a list of strings');
  return v as string[];
};

/** HTML 본문·속성에 넣을 글자 */
export function startServer(wiki: Wiki, options: ServeOptions): Promise<ServeHandle> {
  const host = options.host ?? '127.0.0.1';
  const token = randomBytes(24).toString('hex');
  const accessFile = prepareAccessLog(wiki);
  // 코드 전체 확인은 요청마다 하지 않고, 보는 화면이 있는 동안 CODE_SCAN_INTERVAL_MS마다와 새로고침 버튼으로 한다
  wiki.deferCodeScan = true;

  /**
   * 실행기 (MS-003): 몇 분 걸릴 수 있어 요청은 바로 돌려주고, 화면은 진행 상태를 물어 본다.
   * 서버 하나에 하나만 돌고, 다른 프로세스(CLI)와는 실행 잠금이 막는다. 바로 호출만 한다(묶음은 CLI)
   */
  let taskRun: { running: boolean; index?: number; total?: number; current?: string; result?: RunTasksResult; error?: string } = { running: false };

  /** 쓰기 API. 성공하면 결과 객체를 돌려준다. */
  const mutate = async (method: string, parts: string[], req: IncomingMessage): Promise<unknown> => {
    if (method !== 'POST') throw new HttpError(405, 'method not allowed');
    const body = await readJson(req);
    const [resource, id, action] = parts;
    if (resource === 'update' && !action) return updates.post(id, body);
    if (resource === 'hub' && !id) {
      if (options.selfCli === undefined) throw new HttpError(404, 'not found');
      return { url: (await ensureHub(hubCli() ?? options.selfCli)).url };
    }
    // 프로젝트 메뉴: 허브를 거치지 않고 등록된 다른 프로젝트로 간다. 허브와 같은 함수를 쓴다
    if (resource === 'switch' && !id) {
      if (options.selfCli === undefined) throw new HttpError(404, 'not found');
      const project = findProject(str(body['root']) ?? '');
      if (!project) throw new HttpError(404, 'not registered');
      return openProject(project, hubCli() ?? options.selfCli, body['newWindow'] === true, options.openWindow);
    }
    if (resource === 'docs' && id && action === 'accept') return acceptIntentDoc(wiki, id, new Date(), 'gui', str(body['revision']));
    if (resource === 'docs' && id && action === 'aliases') return setDocAliases(wiki, id, stringList(body['aliases']), new Date());
    if (resource === 'docs' && id && action === 'codeless') return confirmCodeless(wiki, id, new Date());
    if (resource === 'glossary' && id === 'aliases' && !action) return setTermAliases(wiki, str(body['code']) ?? '', stringList(body['aliases']));
    if (resource === 'glossary' && id === 'shared' && !action) return writeTerm(wiki, { code: str(body['code']) ?? '', shared: body['shared'] === true });
    if (resource === 'aliases' && id === 'suggest' && !action) return suggestAliases(wiki, str(body['target']) ?? '');
    if (resource === 'docs' && id && action === 'reject') {
      rejectIntentDoc(wiki, id, str(body['reason']) ?? '', new Date(), 'gui');
      return { ok: true };
    }
    if (resource === 'docs' && id && action === 'resolve') {
      const target = str(body['target']);
      const note = str(body['note']);
      const base = { reviewer: 'human' as const, ...(note ? { note } : {}) };
      // targets: 화면에 보인 대상 여러 개를 한 요청으로 (중간에 끊겨 일부만 처리되지 않게)
      // targets를 주면 그것만 해소한다. 비었거나 문자열이 아니면 문서 전체로 넘어가지 않고 거부한다
      if (body['targets'] !== undefined) {
        const raw = body['targets'];
        const targets = Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
        if (!targets.length || targets.length !== (raw as unknown[]).length) throw new HttpError(400, 'targets must be non-empty strings');
        return { resolved: targets.reduce((n, t) => n + resolveStaleLinks(wiki, id, { ...base, coverKey: t }), 0) };
      }
      return { resolved: resolveStaleLinks(wiki, id, { ...base, ...(target ? { coverKey: target } : {}) }) };
    }
    // AI 작업 큐: 담기(설명 요청 버튼)와 비우기. 처리는 AI가 한다 (DEC-087)
    if (resource === 'tasks' && !id) {
      const kind = str(body['kind']);
      if (!TASK_KINDS.includes(kind as TaskKind)) throw new HttpError(400, 'kind must be explain or bootstrap');
      const path = str(body['path']);
      return addTasks(wiki, { kind: kind as TaskKind, ...(path !== undefined && { path }), source: 'gui' });
    }
    if (resource === 'tasks' && id === 'clear') return { cleared: clearTasks(wiki) };
    if (resource === 'tasks' && id === 'run') {
      if (taskRun.running) throw new HttpError(409, 'already running');
      const limit = body['limit'];
      if (limit !== undefined && !(Number.isInteger(limit) && (limit as number) > 0)) throw new HttpError(400, 'limit must be a positive integer');
      // 확인(await) 전에 실행 중으로 표시한다: 그 사이 두 번째 요청이 검사를 통과하면, 실행 잠금에 걸린 그 요청이
      // 첫 실행이 도는 중에 상태를 "끝남·오류"로 덮었다
      const before = taskRun;
      taskRun = { running: true };
      try {
        if (!(await estimateRun(wiki)).enabled) throw new DevWikiError('llm.disabled');
      } catch (e) {
        taskRun = before;
        throw e;
      }
      runTasks(wiki, {
        source: 'gui',
        ...(typeof limit === 'number' && { limit }),
        onProgress: p => Object.assign(taskRun, { index: p.index, total: p.total, current: p.path }),
      }).then(
        result => (taskRun = { running: false, result }),
        e => (taskRun = { running: false, error: e instanceof DevWikiError ? e.format(wiki.t) : (e as Error).message }),
      );
      return { started: true };
    }
    // 설정 화면: 실행기 켜기·끄기와 API 키 보관. 키 값은 응답·로그에 남기지 않는다
    if (resource === 'settings' && id === 'llm') {
      const provider = str(body['provider']);
      if (!provider) throw new HttpError(400, 'provider required');
      setLlmProvider(wiki, provider, 'gui');
      return getLlmSettings(wiki);
    }
    // 새로고침 버튼: 보는 화면의 범위(코드 경로나 문서)를 주면 그 코드만, 없으면 코드 전체를 지금 다시 확인한다.
    // 전체는 주기 확인이 돌고 있으면 그 뒤에 한 번 더 한다(그 확인이 방금 고친 파일을 지나쳤을 수 있다)
    if (resource === 'refresh' && !id) {
      const code = str(body['code']);
      const doc = str(body['doc']);
      if (doc || code) {
        const r = await refreshScope(wiki, doc ? { doc } : { code: code! });
        watching?.check();
        return { changed: r.code.changed, removed: r.code.removed, scanned: r.code.scanned, durationMs: r.code.durationMs };
      }
      await scanning?.catch(() => undefined);
      const r = await scanCode();
      return { changed: r.code.changed, removed: r.code.removed, scanned: r.code.scanned, durationMs: r.code.durationMs };
    }
    if (resource === 'settings' && id === 'language') {
      const language = str(body['language']);
      if (!language) throw new HttpError(400, 'language required');
      return setLanguage(wiki, language, 'gui');
    }
    if (resource === 'settings' && id === 'model') {
      const model = body['model'];
      const effort = body['effort'];
      setLlmModel(wiki, { ...(typeof model === 'string' && { model }), ...(typeof effort === 'string' && { effort }) }, 'gui');
      return getLlmSettings(wiki);
    }
    if (resource === 'settings' && id === 'key') {
      if (body['action'] === 'remove') return removeLlmKey(wiki);
      const key = str(body['key']);
      if (!key) throw new HttpError(400, 'key required');
      return saveLlmKey(wiki, key, { allowPlaintext: body['allowPlaintext'] === true });
    }
    if (resource === 'settings' && id === 'check') {
      if (taskRun.running) throw new HttpError(409, 'runner is running');
      return checkLlm(wiki);
    }
    // 사람이 실행기가 쓴 설명을 본다: 확인·고치기·지우기 (MS-003)
    if (resource === 'explanations' && !id) {
      const key = str(body['key']);
      const action = str(body['action']);
      if (!key) throw new HttpError(400, 'key required');
      if (action === 'accept' || action === 'remove') reviewExplanation(wiki, key, { action });
      else if (action === 'edit') reviewExplanation(wiki, key, { action, text: str(body['text']) ?? '' });
      else throw new HttpError(400, 'action must be accept, edit or remove');
      return { ok: true };
    }
    if (resource === 'requests' && id && action === 'close') {
      const status = str(body['status']);
      if (status !== 'done' && status !== 'deferred') throw new HttpError(400, 'status must be done or deferred');
      const note = str(body['note']);
      return closeUserRequest(wiki, id, { status, by: 'human', ...(note ? { note } : {}) });
    }
    if (resource === 'requests' && id && action === 'reopen') return reopenUserRequest(wiki, id);
    // 연결 제안: 승인하면 문서의 covers가 바뀐다 (DEC-102)
    if (resource === 'links' && id && action === 'accept') {
      acceptLinkProposal(wiki, id, new Date(), 'gui');
      return { ok: true };
    }
    if (resource === 'links' && id && action === 'reject') {
      rejectLinkProposal(wiki, id, str(body['reason']) ?? '', new Date(), 'gui');
      return { ok: true };
    }
    // 승인 뒤 직접 바뀐 문서: 받아들이거나 되돌린다 (DEC-095)
    if (resource === 'approvals' && id && (action === 'confirm' || action === 'revert')) {
      if (action === 'confirm') confirmApprovalEdit(wiki, id, new Date(), str(body['revision']));
      else revertApprovalEdit(wiki, id);
      return { ok: true };
    }
    if (resource === 'milestones' && id && action === 'confirm') {
      if (typeof body['accept'] !== 'boolean') throw new HttpError(400, 'accept must be a boolean');
      const reason = str(body['reason']);
      return { progress: confirmWikiMilestone(wiki, id, body['accept'], reason) };
    }
    if (resource === 'reconfirm' && id && action) {
      const reason = str(body['reason']) ?? '';
      const area = str(body['area']) ?? '';
      const record = str(body['record']);
      let input: HumanReconfirm;
      if (action === 'keep') input = { action, note: str(body['note']) ?? '' };
      else if (action === 'revise' || action === 'retire') input = { action, reason };
      else if (action === 'applies' || action === 'excepts') {
        if (!area) throw new HttpError(400, 'area is required');
        input = { action, area, reason };
      } else if (action === 'confirmAi' || action === 'revertAi') {
        if (record !== 'keep' && record !== 'applies' && record !== 'excepts') throw new HttpError(400, 'record must be keep, applies or excepts');
        input = { action, record, ...(area ? { area } : {}) };
      } else throw new HttpError(404, 'not found');
      humanReconfirm(wiki, id, input);
      return { ok: true };
    }
    if (resource === 'reviews' && id === 'watch' && !action) {
      // 코드 탭의 주요 코드 토글 (DEC-091): {path, on}
      const path = str(body['path']);
      if (!path || typeof body['on'] !== 'boolean') throw new HttpError(400, 'path and on are required');
      return { watch: setReviewWatch(wiki, path, body['on']) };
    }
    if (resource === 'code' && id === 'track' && !action) {
      // 코드 탭의 폴더 추적 해제·다시 추적 (REQ-112): {path, tracked}. 설정을 바꾼 뒤 코드 전체 확인으로 색인에 반영하고 돌려준다
      const path = str(body['path']);
      if (!path || typeof body['tracked'] !== 'boolean') throw new HttpError(400, 'path and tracked are required');
      const exclude = setCodeTracked(wiki, path, body['tracked']);
      await scanning?.catch(() => undefined);
      await scanCode();
      return { exclude };
    }
    if (resource === 'reviews' && (id === 'confirm' || id === 'reopen') && !action) {
      // 한 건은 {docId, target}, 여러 건(한번에 확인·묶음 되돌리기)은 {items: [{docId, target}, ...]}
      const raw = Array.isArray(body['items']) ? (body['items'] as unknown[]) : [body];
      const keys = raw.map(item => {
        const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
        const docId = str(rec['docId']);
        const target = str(rec['target']);
        if (!docId || !target) throw new HttpError(400, 'docId and target are required');
        return { docId, target };
      });
      if (!keys.length) throw new HttpError(400, 'items is empty');
      if (id === 'confirm') return { confirmed: confirmAiResolutions(wiki, keys) };
      return { reopened: reopenAiResolutions(wiki, keys) };
    }
    throw new HttpError(404, 'not found');
  };

  const query = async (parts: string[], params: URLSearchParams): Promise<unknown> => {
    if (parts[0] === 'projects' && parts.length === 1) {
      if (options.selfCli === undefined) throw new HttpError(404, 'not found');
      return { current: wiki.paths.root, projects: await describeProjects() };
    }
    const [resource, id, sub] = parts;
    if (resource === 'hello' && !id) return { app: 'devwiki', root: wiki.paths.root, pid: process.pid, dev: process.env['DEVWIKI_DEV'] === '1', version: PACKAGE_VERSION } satisfies HelloInfo;
    if (resource === 'update' && !id) return updates.get();
    if (resource === 'messages') return { lang: wiki.lang, messages: guiMessages(wiki), hub: options.selfCli !== undefined, source: FROM_SOURCE, llm: wiki.config.llm.provider !== 'none', ...(options.hubUrl && { hubUrl: options.hubUrl }) };
    if (resource === 'overview') {
      recordUsage(wiki, { type: 'gui.view', page: 'home' });
      return getOverview(wiki);
    }
    if (resource === 'work' && !id) {
      recordUsage(wiki, { type: 'gui.view', page: 'work' });
      return getWork(wiki);
    }
    if (resource === 'todo' && !id) {
      recordUsage(wiki, { type: 'gui.view', page: 'todo' });
      const todo = await getTodo(wiki);
      return { ...todo, warnings: todo.warnings.map(w => ({ path: w.path, message: wiki.t(w.key, w.params), ...(w.doc && { doc: w.doc }) })), crowdedMin: CROWDED_SYMBOL_DOCS };
    }
    if (resource === 'graph' && !id) {
      recordUsage(wiki, { type: 'gui.view', page: 'graph' });
      return getWikiGraph(wiki);
    }
    if (resource === 'recent' && !id) {
      recordUsage(wiki, { type: 'gui.view', page: 'recent' });
      return getRecentFeed(wiki);
    }
    if (resource === 'doc-table' && !id) {
      recordUsage(wiki, { type: 'gui.view', page: 'doc-table' });
      return getDocTable(wiki);
    }
    if (resource === 'reports' && !id) {
      recordUsage(wiki, { type: 'gui.view', page: 'reports' });
      return listWikiReports(wiki);
    }
    if (resource === 'reports' && id && !sub) {
      recordUsage(wiki, { type: 'gui.view', page: 'report', id });
      return getWikiReport(wiki, id);
    }
    if (resource === 'search' && id === 'text' && !sub) return searchCodeLines(wiki, params.get('q') ?? '', { path: params.get('path') ?? '', word: params.get('word') === '1', caseSensitive: params.get('case') === '1' });
    if (resource === 'search' && id === 'code' && !sub) return searchCodeNames(wiki, params.get('q') ?? '', 8);
    if (resource === 'search' && id === 'moved' && !sub) return movedTargets(wiki, params.get('target') ?? '');
    if (resource === 'search' && id === 'records' && !sub) return searchWorkRecords(wiki, params.get('q') ?? '', 5);
    if (resource === 'search' && id === 'terms' && !sub) return searchGlossaryTerms(wiki, params.get('q') ?? '', 5);
    if (resource === 'search' && !id) {
      const q = params.get('q') ?? '';
      recordUsage(wiki, { type: 'gui.view', page: 'search' });
      return searchIntentDocs(wiki, q, 20);
    }
    if (resource === 'docs' && !id) {
      recordUsage(wiki, { type: 'gui.view', page: 'docs' });
      return listIntentDocs(wiki);
    }
    if (resource === 'docs' && id && sub === 'timeline') {
      recordUsage(wiki, { type: 'gui.view', page: 'timeline', id });
      return getDocTimeline(wiki, id);
    }
    if (resource === 'docs' && id && !sub) {
      recordUsage(wiki, { type: 'gui.view', page: 'doc', id });
      return getIntentDoc(wiki, id);
    }
    if (resource === 'requests') {
      recordUsage(wiki, { type: 'gui.view', page: 'requests' });
      return listRequests(wiki);
    }
    if (resource === 'decisions' && id === 'log') {
      recordUsage(wiki, { type: 'gui.view', page: 'decisionLog' });
      return getDecisionLog(wiki);
    }
    if (resource === 'decisions' && !id) {
      recordUsage(wiki, { type: 'gui.view', page: 'decisions' });
      return listDecisions(wiki);
    }
    if (resource === 'code-gaps') {
      // 코드 탭 안의 보기 전환이라 코드 화면을 본 기록(gui.view)에 이미 들어간다
      return getCodeGaps(wiki, params.get('path') ?? '');
    }
    if (resource === 'changes-symbols') {
      return getWorkingSymbolCounts(wiki);
    }
    if (resource === 'line-changes') {
      return getWorkingLineChanges(wiki, params.get('path') ?? '');
    }
    if (resource === 'symbol-history') {
      return getSymbolHistory(wiki, params.get('path') ?? '', params.get('symbol') ?? '');
    }
    if (resource === 'symbol-patch') {
      return getSymbolPatch(wiki, params.get('path') ?? '', params.get('symbol') ?? '', params.get('commit') || null, params.get('at') || undefined);
    }
    if (resource === 'code-recent') {
      return getRecentInDir(wiki, params.get('path') ?? '');
    }
    if (resource === 'symbol-changes') {
      return getSymbolChanges(wiki, params.get('path') ?? '', params.get('commit') || null, params.get('at') || undefined);
    }
    if (resource === 'code-changed') {
      return getLastCodeChanges(wiki);
    }
    if (resource === 'code-activity') {
      return getCodeActivity(wiki, params.get('doc') ?? '');
    }
    if (resource === 'blame') {
      return getFileBlame(wiki, params.get('path') ?? '');
    }
    if (resource === 'resolution-diff') {
      return getResolutionDiff(wiki, params.get('doc') ?? '', params.get('target') ?? '');
    }
    if (resource === 'changes') {
      return getWorkingChanges(wiki);
    }
    if (resource === 'changes-patch') {
      return getWorkingPatch(wiki, params.get('path') ?? '');
    }
    if (resource === 'dir-graph') {
      return getDirGraph(wiki, Number(params.get('depth') ?? 2));
    }
    if (resource === 'dir-graph-files') {
      return getDirGraphFiles(wiki, Number(params.get('depth') ?? 2), params.get('from') ?? '', params.get('to') ?? '');
    }
    if (resource === 'packages') return getPackages(wiki);
    if (resource === 'package-graph') return getPackageGraph(wiki);
    if (resource === 'history') {
      return getFileHistory(wiki, params.get('path') ?? '');
    }
    if (resource === 'history-patch') {
      return getFileCommitPatch(wiki, params.get('path') ?? '', params.get('commit') || null, params.get('at') || undefined);
    }
    if (resource === 'review-diff') {
      return getReviewDiff(wiki, params.get('doc') ?? '', params.get('target') ?? '');
    }
    if (resource === 'dir-deps') {
      return getDirDeps(wiki, params.get('path') ?? '');
    }
    if (resource === 'deps') {
      return getFileDeps(wiki, params.get('path') ?? '');
    }
    if (resource === 'usages') {
      return getSymbolUsages(wiki, params.get('path') ?? '', params.get('symbol') ?? '');
    }
    if (resource === 'tasks' && id === 'estimate') return estimateRun(wiki);
    if (resource === 'settings' && !id) return getLlmSettings(wiki);
    if (resource === 'settings' && id === 'language') return getLanguageSettings(wiki);
    if (resource === 'settings' && id === 'models') return listLlmModels(wiki);
    if (resource === 'tasks' && id === 'run') return taskRun;
    if (resource === 'tasks') {
      return listTasks(wiki);
    }
    if (resource === 'glossary') {
      return getGlossary(wiki);
    }
    if (resource === 'call-graph') {
      return getCallNeighbors(wiki, params.get('path') ?? '', params.get('symbol') ?? '');
    }
    if (resource === 'calls') {
      return getSymbolCalls(wiki, params.get('path') ?? '', params.get('symbol') ?? '');
    }
    if (resource === 'source') {
      // 소스 보기는 코드 화면을 본 기록(gui.view)에 이미 들어가므로 따로 남기지 않는다
      return getSourceFile(wiki, params.get('path') ?? '');
    }
    if (resource === 'code') {
      // 경로에 '/'가 들어 있어 쿼리 문자열로 받는다.
      const path = params.get('path') ?? '';
      recordUsage(wiki, { type: 'gui.view', page: 'code', path });
      return getCodeView(wiki, path, { shallow: params.get('shallow') === '1' });
    }
    if (resource === 'code-stats') {
      // 얕게 읽은 코드 화면이 하위 디렉터리마다 부른다. 코드 화면을 본 기록에 이미 들어간다
      return getCodeEntryStats(wiki, params.get('path') ?? '');
    }
    throw new HttpError(404, 'not found');
  };

  // 서버 푸시(SSE): 위키가 바뀌면 열린 화면에 알려 다시 불러오게 한다. 보는 화면이 있을 때만 파일을 지켜본다.
  const listeners = new Set<ServerResponse>();
  let watching: WikiWatch | undefined;
  let ping: NodeJS.Timeout | undefined;
  const broadcast = (chunk: string) => {
    for (const res of listeners) res.write(chunk);
  };
  const notifyChange = () => broadcast('event: change\ndata: {}\n\n');
  const updates = createUpdateApi({ version: PACKAGE_VERSION, t: wiki.t, broadcast, remote: options.hubUrl !== undefined, ...(options.restart && { restart: options.restart }) });
  // 코드 전체 확인: 한 번에 하나만 돈다. 끝나면 위키 지문을 견줘 달라졌을 때 열린 화면에 알린다
  let scanning: Promise<RefreshResult> | undefined;
  let lastScan = 0;
  // 확인하는 동안 화면 상단에 알린다(끝나면 내용이 바뀔 수 있어서). 새로 붙은 화면에도 지금 상태를 보낸다
  const scanEvent = (running: boolean) => `event: scan\ndata: {"running":${running}}\n\n`;
  const scanCode = (): Promise<RefreshResult> => {
    if (!scanning) broadcast(scanEvent(true));
    scanning ??= refreshWiki(wiki, { scanCode: true })
      .then(r => {
        lastScan = Date.now();
        // 이 확인이 찾은 것뿐 아니라, 그사이 다른 프로세스가 색인해 여기서는 "안 바뀜"인 것도 알린다
        watching?.check();
        return r;
      })
      .finally(() => {
        scanning = undefined;
        broadcast(scanEvent(false));
      });
    return scanning;
  };
  const scanTimer = setInterval(() => {
    if (listeners.size > 0) scanCode().catch(() => undefined);
  }, CODE_SCAN_INTERVAL_MS);
  scanTimer.unref();
  // 화면이 하나도 없으면 유휴 타이머를 돌린다. 새로 고침은 끊겼다 바로 다시 이어지므로 타이머가 곧 취소된다.
  let idle: NodeJS.Timeout | undefined;
  const armIdle = () => {
    if (options.idleExitMs === undefined || !options.onIdle) return;
    clearTimeout(idle);
    idle = setTimeout(options.onIdle, options.idleExitMs);
  };
  const stopEvents = () => {
    watching?.stop();
    clearInterval(ping);
    watching = undefined;
    ping = undefined;
  };
  const openEvents = (req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.write('retry: 2000\n\n');
    if (scanning) res.write(scanEvent(true));
    listeners.add(res);
    clearTimeout(idle);
    // 화면이 없던 동안 확인을 쉬었으면, 붙자마자 한 번 확인한다
    if (Date.now() - lastScan > CODE_SCAN_INTERVAL_MS) setImmediate(() => scanCode().catch(() => undefined));
    if (!watching) {
      try {
        watching = watchWiki(wiki, notifyChange);
      } catch {
        // 감시를 못 걸면(리눅스 inotify 한도 등) 바뀜 알림 없이 계속한다. 서버가 죽으면 원격 터널까지 끊긴다
        watching = { check: () => undefined, stop: () => undefined };
      }
      // 연결이 오래 조용하면 중간에서 끊길 수 있어 주석 줄을 흘려 보낸다.
      ping = setInterval(() => broadcast(': ping\n\n'), 25_000);
    }
    req.on('close', () => {
      listeners.delete(res);
      if (listeners.size === 0) {
        stopEvents();
        armIdle();
      }
    });
  };

  // 어느 프로젝트의 위키인지: 저장소 폴더 이름. 여러 프로젝트의 GUI를 함께 띄워도 탭과 상단에서 가린다
  const project = basename(wiki.paths.root) || wiki.paths.root;
  const serveStatic = (path: string, res: ServerResponse) => {
    const index = join(STATIC_DIR, 'index.html');
    if (!existsSync(index)) {
      send(res, 503, `<!doctype html><meta charset="utf-8"><p>${wiki.t('gui.notBuilt')}</p>`, TYPES['.html']);
      return;
    }
    const found = staticFile(path);
    if (!found) {
      send(res, 404, 'not found', 'text/plain; charset=utf-8');
      return;
    }
    const { file, rel } = found;
    if (rel === 'index.html') {
      // 쓰기 요청용 토큰을 페이지에 심는다. 다른 출처의 페이지는 이 값을 읽을 수 없다.
      // 폴더 이름은 HTML 특수 문자를 가질 수 있어 escape한다 (DEC-020)
      const html = readFileSync(file, 'utf8')
        .replace('<title>DevWiki</title>', () => `<title>${project === 'DevWiki' ? project : `${escapeHtml(project)} · DevWiki`}</title>`)
        .replace('</head>', () => `<meta name="devwiki-token" content="${token}" />\n<meta name="devwiki-project" content="${escapeHtml(project)}" data-root="${escapeHtml(wiki.paths.root)}" />\n</head>`);
      send(res, 200, html, TYPES['.html']);
      // 북마크·바로가기로 바로 연 것도 최근에 쓴 것으로 센다 (허브·메뉴는 여는 쪽에서도 적는다: 고정본 서버는 이것을 모른다).
      // 원격으로 띄운 serve(selfCli 없음)는 원격 PC의 목록이라 적지 않는다. 내 PC 허브가 열 때 적는다
      if (options.selfCli !== undefined) markUsed(wiki.paths.root);
      return;
    }
    send(res, 200, readFileSync(file), TYPES[extname(file)] ?? 'application/octet-stream');
  };

  /**
   * 보고서 본문 (/reports/<ID>): AI가 쓴 HTML을 격리된 페이지로 준다 (DEC-048). 앱 페이지와 달리
   * CSP sandbox로 출처를 없애고 바깥 요청을 막는다(문서 이동은 CSP로 못 막아 앱이 되돌린다). 앱은 이 주소를 iframe으로만 연다.
   */
  const serveReportFrame = (path: string, res: ServerResponse) => {
    let id: string;
    try {
      id = decodeURIComponent(path.slice('/reports/'.length));
    } catch {
      throw new HttpError(400, 'bad path');
    }
    const body = getWikiReportBody(wiki, id);
    // 본문을 먼저 만든다: 헤더를 보낸 뒤 깨진 보고서 파일로 예외가 나면 오류 응답을 보낼 수 없다
    const page = reportFramePage(body.title, body.html, wiki.lang);
    res.writeHead(200, {
      'content-type': TYPES['.html'],
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': REPORT_FRAME_CSP,
    });
    res.end(page);
  };

  /** 사람이 여는 화면 주소인지. API·저장소 파일·보고서 본문은 화면이 아니다 */
  const isPageRoute = (path: string) => !/^\/(api|files|reports)\//.test(path);

  const server = createServer(async (req, res) => {
    trackAccess(req, res, accessFile, options.log);
    try {
      // DNS rebinding 방지: 이 서버의 주소로 들어온 요청만 받는다.
      if (!isLoopbackHost(req.headers.host)) throw new HttpError(403, 'forbidden host');
      const url = parsePath(() => new URL(req.url ?? '/', 'http://localhost'));
      // 다른 사이트의 페이지가 보낸 요청은 읽기도 받지 않는다 (이미지·스크립트로 읽기 API·파일을 부르거나 사용 기록을 부풀리지 못하게).
      // 바깥에서 GUI 화면으로 옮겨 오는 이동만 받는다. 브라우저가 아닌 호출(헤더 없음)과 같은 사이트(허브의 다른 포트)는 그대로 받는다
      if (req.headers['sec-fetch-site'] === 'cross-site' && !(req.headers['sec-fetch-mode'] === 'navigate' && isPageRoute(url.pathname))) {
        throw new HttpError(403, 'cross-site request');
      }
      if (retireServiceWorker(req, res)) return;
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET') throw new HttpError(405, 'method not allowed');
        if (url.pathname.startsWith('/files/')) serveRepoImage(wiki.paths.root, url.pathname, res);
        else if (url.pathname.startsWith('/reports/')) serveReportFrame(url.pathname, res);
        else serveStatic(url.pathname, res);
        return;
      }
      const parts = parsePath(() => url.pathname.slice('/api/'.length).split('/').filter(Boolean).map(decodeURIComponent));
      if (req.method === 'GET' && parts.length === 1 && parts[0] === 'events') {
        openEvents(req, res);
        return;
      }
      if (req.method === 'GET') {
        send(res, 200, await query(parts, url.searchParams));
        return;
      }
      // 쓰기 요청: 다른 사이트에서 보낸 요청(CSRF)을 막는다.
      const origin = req.headers.origin;
      if (!isSameOrigin(origin, req.headers.host)) throw new HttpError(403, 'forbidden origin');
      if (!tokenMatches(req.headers['x-devwiki-token'], token)) throw new HttpError(403, 'missing or wrong token');
      send(res, 200, await mutate(req.method ?? '', parts, req));
    } catch (e) {
      // 응답을 보내기 시작한 뒤의 예외는 오류로 답할 수 없다. 다시 보내려 하면 처리 안 된 예외로 서버가 죽는다
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof HttpError) {
        noteAccessReason(res, e.message);
        send(res, e.status, { error: e.message });
      } else if (e instanceof DevWikiError) send(res, e.key === 'intent.notFound' || e.key === 'requests.notFound' || e.key === 'code.notFound' || e.key === 'workReport.notFound' ? 404 : 400, { error: e.format(wiki.t), key: e.key });
      else send(res, 500, { error: (e as Error).message });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => {
      const { port } = server.address() as AddressInfo;
      // 띄운 뒤 창이 한 번도 붙지 않아도 끝나게, 시작할 때부터 잰다
      armIdle();
      resolve({
        url: `http://127.0.0.1:${port}/`,
        token,
        close: () =>
          new Promise(done => {
            // 열린 SSE 연결은 끝나지 않으므로 먼저 닫아야 server.close가 끝난다.
            for (const res of listeners) res.end();
            listeners.clear();
            stopEvents();
            clearTimeout(idle);
            clearInterval(scanTimer);
            server.close(() => done());
          }),
      });
    });
  });
}
