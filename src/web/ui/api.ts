// 서버 JSON API 호출. 쓰기 요청에는 서버가 페이지에 심어 둔 토큰을 붙인다 (다른 사이트가 보낸 요청을 막기 위한 것).
let token = document.querySelector('meta[name="devwiki-token"]')?.getAttribute('content') ?? '';
/** 이 페이지를 낸 서버의 프로젝트 루트. 같은 포트에 다른 프로젝트 서버가 떴는지 가리는 데 쓴다 */
export const pageRoot = document.querySelector('meta[name="devwiki-project"]')?.getAttribute('data-root') ?? '';

async function handle<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as { error?: string; key?: string };
  if (!res.ok) throw Object.assign(new Error(data.error ?? res.statusText), data.key ? { key: data.key } : {});
  return data as T;
}

/** 날짜·시각을 적을 언어. 화면 언어를 따르되, 브라우저에 그 언어의 지역 설정이 있으면(en-GB 등) 그것을 쓴다 */
export const dateLocale = (): string | undefined => {
  const lang = document.documentElement.lang;
  return lang ? (navigator.languages.find(l => l.split('-')[0] === lang) ?? lang) : undefined;
};

/** 서버가 DevWikiError로 답했으면 그 메시지 키 (같은 오류를 문구가 아니라 키로 가리기 위해) */
export const errorKey = (e: unknown): string | undefined => (e as { key?: unknown } | null)?.key as string | undefined;

let unreachable = '';
/** 서버에 닿지 못했을 때 보일 문구. 문구 자체를 서버에서 받으므로 받은 뒤에 넣는다 */
export const setUnreachableText = (text: string): void => void (unreachable = text);

/** fetch는 서버에 닿지 못하면 브라우저마다 다른 영어 TypeError를 던진다. 거둔 요청(AbortError)은 그대로 둔다 */
const reach = (request: Promise<Response>): Promise<Response> =>
  request.catch((e: unknown) => {
    throw e instanceof TypeError && unreachable ? new Error(unreachable) : e;
  });

export function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  return reach(fetch(`/api/${path}`, { signal })).then(r => handle<T>(r));
}

/** 서버가 토큰이 틀렸을 때 내는 오류 (server.ts·hub.ts의 HttpError 문구와 같아야 한다) */
const TOKEN_ERROR = 'missing or wrong token';

/**
 * 쓰기 요청. 서버가 다시 떠서 토큰이 바뀌었는데 SSE가 아직 다시 이어지지 않아 옛 토큰을 보냈으면,
 * 같은 프로젝트의 서버일 때만 새 토큰을 받아 한 번 다시 보낸다. 다른 프로젝트의 서버면 페이지를 새로 고친다.
 */
export async function post<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
  const send = () =>
    reach(fetch(`/api/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-devwiki-token': token },
      body: JSON.stringify(body),
    }));
  let res = await send();
  if (res.status === 403) {
    const data = (await res.clone().json().catch(() => ({}))) as { error?: string };
    if (data.error === TOKEN_ERROR && (await renewToken())) res = await send();
  }
  return handle<T>(res);
}

export const enc = encodeURIComponent;

/** 메시지 카탈로그에서 문구를 찾아 {이름} 자리를 채운다. 없는 키는 키를 그대로 보인다 */
export function format(messages: Record<string, string>, key: string, params: Record<string, string | number> = {}): string {
  return (messages[key] ?? key).replace(/\{(\w+)\}/g, (m, k: string) => (k in params ? String(params[k]) : m));
}

/** 허브와 프로젝트 메뉴가 받는 프로젝트 항목 (서버의 ProjectEntry) */
export interface ProjectItem {
  root: string;
  name: string;
  exists: boolean;
  running: boolean;
  pinned: boolean;
  /** 원격 프로젝트의 ssh 대상 */
  remote?: string;
  usedAt?: string;
}

let serverPid: number | undefined;
/** 처음 본 서버의 판. 다시 뜬 서버의 판이 다르면(업데이트) 새 화면 코드를 받으려고 페이지를 새로 고친다 */
let serverVersion: string | undefined;

/** 새 서버가 페이지에 심은 쓰기 토큰을 다시 받는다 */
async function refreshToken(): Promise<boolean> {
  const html = await fetch('/').then(r => (r.ok ? r.text() : ''), () => '');
  const fresh = new DOMParser().parseFromString(html, 'text/html').querySelector('meta[name="devwiki-token"]')?.getAttribute('content');
  if (!fresh) return false;
  token = fresh;
  return true;
}

/**
 * 서버가 다시 떴으면 따라간다. SSE가 이어질 때마다 부른다. 처음에는 서버를 기억만 한다. 보던 주소(#...)는 새로 고쳐도 남는다.
 * - 같은 포트에 다른 프로젝트의 서버가 떴거나, dev 감시가 다시 띄웠으면(화면 코드가 바뀌었을 수 있다) 페이지를 새로 고친다.
 * - 그 밖의 재시작은 새로 고치지 않고 토큰만 다시 받는다(쓰던 입력을 잃지 않게). 새 서버는 토큰이 달라 그대로면 쓰기가 실패한다.
 */
export async function reloadIfServerRestarted(): Promise<boolean> {
  const hello = await get<{ pid: number; dev?: boolean; root?: string; version?: string }>('hello').catch(() => undefined);
  if (!hello) return false;
  const otherProject = !!pageRoot && !!hello.root && hello.root !== pageRoot;
  // 다시 뜬 서버의 판이 다르면(업데이트) 화면 코드도 바뀌었으니 토큰만 받지 않고 새로 고친다
  const newVersion = !!serverVersion && !!hello.version && hello.version !== serverVersion;
  serverVersion ??= hello.version;
  if (!otherProject && !newVersion && (serverPid === undefined || hello.pid === serverPid)) {
    serverPid ??= hello.pid;
    return false;
  }
  if (!otherProject && !newVersion && !hello.dev && (await refreshToken())) {
    serverPid = hello.pid;
    return false;
  }
  location.reload();
  return true;
}

/**
 * 쓰기가 토큰 오류로 거절됐을 때 새 토큰을 받는다. 같은 프로젝트의 서버면 받고 true.
 * dev 서버여도 토큰만 받는다(누른 동작을 잃지 않게). 화면 코드 새로 고침은 SSE가 다시 이어질 때 그대로 한다(serverPid를 옮기지 않음).
 */
async function renewToken(): Promise<boolean> {
  const hello = await get<{ pid: number; dev?: boolean; root?: string }>('hello').catch(() => undefined);
  if (!hello) return false;
  if (!!pageRoot && !!hello.root && hello.root !== pageRoot) {
    location.reload();
    return false;
  }
  if (!(await refreshToken())) return false;
  if (!hello.dev) serverPid = hello.pid;
  return true;
}

// 서버 푸시: 위키가 바뀌면 서버가 알려 준다. 이 서버를 보는 탭 모두가 연결 하나를 같이 쓴다. 브라우저는 한 서버에 연결을 여섯까지만
// 열어서, 탭마다 하나씩 붙들면 여섯째 탭부터 불러오기와 승인이 모두 멈춘다. 잠금을 얻은 탭만 연결하고 나머지에는 전해 준다.
// 끊겼다가 다시 이어지면 그사이 놓친 변경이 있을 수 있어 그때도 알린다.
const changeListeners = new Set<() => void>();
const scanListeners = new Set<(running: boolean) => void>();
const updateListeners = new Set<() => void>();
const connectionListeners = new Set<(connected: boolean) => void>();
type ServerEvent = { type: 'change' } | { type: 'update' } | { type: 'scan'; running: boolean } | { type: 'connection'; connected: boolean; again: boolean };
let listening = false;

/** 이 탭의 화면을 모두 다시 불러온다 */
export function reloadViews(): void {
  for (const l of changeListeners) l();
}

/** 위키가 바뀔 때마다 fn을 부른다. 구독을 끝내는 함수를 돌려준다. */
export function onWikiChange(fn: () => void): () => void {
  changeListeners.add(fn);
  openEvents();
  return () => changeListeners.delete(fn);
}

/** 서버가 코드를 다시 확인하기 시작하고 끝낼 때마다 fn을 부른다. 구독을 끝내는 함수를 돌려준다 */
export function onCodeScan(fn: (running: boolean) => void): () => void {
  scanListeners.add(fn);
  openEvents();
  return () => scanListeners.delete(fn);
}

/** 서버가 업데이트 확인·설치 상태가 바뀌었다고 알릴 때마다 fn을 부른다. 구독을 끝내는 함수를 돌려준다 */
export function onUpdateEvent(fn: () => void): () => void {
  updateListeners.add(fn);
  openEvents();
  return () => updateListeners.delete(fn);
}

/** 서버와의 연결이 끊기고 이어질 때마다 fn을 부른다. 구독을 끝내는 함수를 돌려준다 */
export function onConnection(fn: (connected: boolean) => void): () => void {
  connectionListeners.add(fn);
  openEvents();
  return () => connectionListeners.delete(fn);
}

/** 서버의 알림 하나를 이 탭에 전한다 */
function deliver(ev: ServerEvent): void {
  if (ev.type === 'change') reloadViews();
  else if (ev.type === 'update') for (const l of updateListeners) l();
  else if (ev.type === 'scan') for (const l of scanListeners) l(ev.running);
  else {
    // 끊긴 동안 확인이 끝났을 수 있다. 다시 이어지면 서버가 진행 중일 때만 다시 알린다
    if (!ev.connected) for (const l of scanListeners) l(false);
    for (const l of connectionListeners) l(ev.connected);
    if (ev.connected) void reloadIfServerRestarted().then(reloaded => {
      if (ev.again && !reloaded) reloadViews();
    });
  }
}

/** 서버에 연결해 알림을 send로 넘긴다. again: 앞서 다른 탭이 쥐던 연결을 이어받아 그사이 놓친 것이 있을 수 있다 */
function connect(send: (ev: ServerEvent) => void, again: boolean): void {
  const events = new EventSource('/api/events');
  let opened = again;
  events.addEventListener('change', () => send({ type: 'change' }));
  events.addEventListener('update', () => send({ type: 'update' }));
  events.addEventListener('scan', e => send({ type: 'scan', running: (JSON.parse((e as MessageEvent<string>).data) as { running?: boolean }).running === true }));
  events.addEventListener('error', () => send({ type: 'connection', connected: false, again: false }));
  events.addEventListener('open', () => {
    send({ type: 'connection', connected: true, again: opened });
    opened = true;
  });
}

const EVENTS_CHANNEL = 'devwiki-events';

function openEvents(): void {
  if (listening) return;
  listening = true;
  if (!navigator.locks || !('BroadcastChannel' in window)) {
    connect(deliver, false);
    return;
  }
  const channel = new BroadcastChannel(EVENTS_CHANNEL);
  channel.onmessage = e => deliver(e.data as ServerEvent);
  // 끝나지 않는 약속이라 잠금은 탭이 닫힐 때 풀리고, 기다리던 다음 탭이 이어받는다
  const lead = (again: boolean) => new Promise<never>(() => connect(ev => {
    deliver(ev);
    channel.postMessage(ev);
  }, again));
  void navigator.locks.request(EVENTS_CHANNEL, { ifAvailable: true }, lock => (lock ? lead(false) : undefined)).then(() => {
    // 연결 소식을 직접 받지 못하는 탭도 지금 서버를 적어 둬야 나중에 서버가 다시 뜬 것을 알아챈다
    void reloadIfServerRestarted();
    return navigator.locks.request(EVENTS_CHANNEL, () => lead(true));
  });
}

// 서버(core/api)가 돌려주는 모양. UI는 Node 코드를 불러올 수 없어 여기에 다시 적는다.
export interface DocSummary {
  id: string;
  type: string;
  status: string;
  title: string;
  path: string;
  /** 제안만: 초기 적재 작업이 만든 제안이면 'bootstrap' */
  origin?: string;
}

export interface DocDetail extends DocSummary {
  body: string;
  strength: string | null;
  decidedAt: string | null;
  lastConfirmed: string | null;
  links: { kind: string; target: string; state: string; source: string; symbolDoc?: string }[];
  codeNames: Record<string, { path: string; symbol?: string }>;
  implementation: string | null;
  bodyHash: string;
  wiki: PageExtras;
  /** 관계 그래프에 나오는 문서인가 */
  inGraph: boolean;
  rejection?: { reason: string; at: string | null };
  /** 마일스톤만: 진행 */
  progress?: WorkMilestone['progress'];
  /** 검색용 별칭. 별칭을 쓰는 종류(주제·자료)만 있다 */
  aliases?: string[];
  /** 코드를 걸지 않은 승인된 목표·비목표만: 사람이 "코드와 무관함"을 확인한 날 */
  codeless?: { confirmed: string | null };
  /** 승인 뒤 직접 바뀌어 확인을 기다리는 내용 */
  edited?: Todo['edited'][number];
  bodyWithoutLogs?: string;
  revision?: string;
}

export interface DocBrief {
  id: string;
  title: string;
  type: string;
  status: string;
}

export interface RefInfo {
  target: string;
  doc: (DocBrief & { strength: string | null; decidedAt: string | null; lastConfirmed: string | null; implementation: string | null; summary: string; supersededBy: DocBrief | null }) | null;
}

export interface PageExtras {
  parent: DocBrief | null;
  children: DocBrief[];
  refs: RefInfo[];
  mentions: { id: string; title: string }[];
  backlinks: DocBrief[];
  related: (DocBrief & { shared: string[] })[];
  supersedes: (DocBrief & { summary: string; strength: string | null }) | null;
  supersededBy: DocBrief | null;
}

export interface TreeNode {
  id: string;
  title: string;
  summary?: string;
  children: TreeNode[];
}

export interface RecentPage extends DocBrief {
  bodyHash: string;
  changedAt: string;
  author: string | null;
  uncommitted: boolean;
  subject?: string;
  edits?: { isNew: boolean; added: number; removed: number; sections: string[] };
}

export interface DecisionRow extends DocBrief {
  strength: string | null;
  decidedAt: string | null;
  implementation: string | null;
  supersedes: string | null;
  supersededBy: string | null;
  topics: DocBrief[];
  summary: string;
  links: number;
  stale: number;
  broken: number;
}

export interface DocRow extends DocBrief {
  parent: DocBrief | null;
  links: number;
  stale: number;
  broken: number;
  changedAt: string;
  author: string | null;
  uncommitted: boolean;
}

/** 최근 탭의 한 줄: 보고서·페이지 변경(시각까지 앎) 또는 문서 상태 변화·검토 */
export type RecentEvent =
  | TimelineEvent
  | { kind: 'page'; day: string; at: string; page: RecentPage }
  | { kind: 'report'; day: string; at: string; report: ReportSummary };

export interface ReportSummary {
  id: string;
  title: string;
  createdAt: string;
  verification: { ran: { command: string; ok: boolean; result: string }[]; notRun: { what: string; reason: string }[] };
  session?: { id: string; from: string; files: string[] };
}

/** 보고서 머리·꼬리에 붙는 사실 (DEC-048) */
export interface ReportFacts {
  from: string;
  to: string;
  requests: RequestItem[];
  files: { path: string; indexed: boolean }[];
  commits: { hash: string; author: string; at: string; subject: string }[];
  docEvents: TimelineEvent[];
  pending: DocSummary[];
  open: DocSummary[];
  ai: AiResolution[];
  stale: { docId: string; title: string; target: string }[];
}

export interface ReportView extends ReportSummary {
  facts: ReportFacts | null;
}

export interface CodeEntry {
  kind: 'dir' | 'file';
  path: string;
  name: string;
  files: number;
  docs: number;
  stale: number;
  /** 설명 대상 파일 수 (이진 파일·describe.exclude 제외) */
  describable: number;
  described: number;
  about: { id: string; title: string }[];
  /** 얕게 읽어 문서·설명 수를 아직 세지 않은 디렉터리 (code-stats로 따로 받는다) */
  pending?: boolean;
  /** 추적 해제한 폴더: 색인하지 않고 폴더 하나를 설명 대상 하나로 센다 */
  untracked?: true;
}

/** 추적 해제 폴더 화면이 디스크에서 바로 읽은 항목 */
export interface DiskEntry {
  kind: 'dir' | 'file';
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
}

export type CodeEntryStats = Pick<CodeEntry, 'path' | 'files' | 'docs' | 'stale' | 'describable' | 'described' | 'about'>;

export interface CodeLinkInfo extends DocBrief {
  target: string;
  state: string;
  source: string;
}

export type CodeView =
  | { kind: 'dir'; path: string; entries: CodeEntry[]; watched?: 'self' | 'ancestor'; docs: CodeLinkInfo[] }
  | { kind: 'untracked'; path: string; folder: string; entries?: DiskEntry[]; total?: number; docs: CodeLinkInfo[]; described: boolean }
  | {
      kind: 'file';
      path: string;
      lang: string | null;
      parseStatus: string;
      /** 일부만 파싱된 파일에서 파서가 읽지 못한 줄 (앞 몇 개와 전체 수) */
      parseErrors?: { lines: number[]; total: number };
      /** 공개 여부를 모르는 기본 지원 언어: 심볼이 모두 비공개다 */
      basicSupport?: true;
      /** 주요 코드로 골랐는지: self는 스스로, ancestor는 위 디렉터리가 */
      watched?: 'self' | 'ancestor';
      symbols: {
        name: string;
        qualifiedName: string;
        kind: string;
        signature: string | null;
        doc: string | null;
        exported: boolean;
        startLine: number;
        endLine: number;
        /** 쉬운 말 설명. stale이면 쓴 뒤 코드가 바뀜, unreviewed면 실행기가 써서 사람이 아직 안 봄 */
        explanation?: { text: string; stale: boolean; unreviewed: boolean };
      }[];
      /** JSON 파일의 최상위 키. 연결한 자리를 짚는 데만 쓴다 */
      keys?: { qualifiedName: string; startLine: number; endLine: number }[];
      docs: CodeLinkInfo[];
      crowded: { name: string; docs: number }[];
    };

export interface RequestItem {
  id: string;
  text: string;
  status: 'open' | 'done' | 'deferred';
  at: string;
  closedAt?: string;
  note?: string;
  files?: string[];
  by?: 'ai' | 'human';
  milestone?: string;
}

export interface WorkMilestone {
  id: string;
  title: string;
  type?: string;
  status: string;
  path: string;
  progress: 'planned' | 'active' | 'review' | 'done';
  order: number | null;
  due: string | null;
  doneAt: string | null;
  summary: string;
  requests: RequestItem[];
}

export interface WorkView {
  milestones: WorkMilestone[];
  unlinked: RequestItem[];
}

export interface LinkIssue {
  docId: string;
  target: string;
  /** 할 일·보고서처럼 여러 문서를 섞어 보이는 곳에서만 온다 */
  title?: string;
}

export interface Overview {
  vision?: DocSummary;
  goals: DocSummary[];
  nonGoals: DocSummary[];
  open: DocSummary[];
  proposals: DocSummary[];
  stale: LinkIssue[];
  broken: LinkIssue[];
  requests: RequestItem[];
  warnings: number;
  topics: TreeNode[];
  recent: RecentPage[];
  topicCount: number;
  aiUnconfirmed: number;
  /** 승인 뒤 직접 바뀐 문서 수 */
  edited: number;
  /** 사람의 승인을 기다리는 연결 제안 수 */
  linkProposals: number;
  /** AI가 완료를 제안해 확정을 기다리는 마일스톤 수 */
  milestonesReview: number;
  reconfirm: number;
  health: {
    links: { ok: number; stale: number; broken: number };
    decisions: { total: number; linked: number };
    lastScan: string | null;
    ownIndex: string | null;
  };
  activity: TimelineEvent[];
  reports: ReportSummary[];
}

export interface AiResolution {
  docId: string;
  title: string;
  target: string;
  reviewedAt: string;
  note: string | null;
  state: string | null;
}

export interface Todo {
  proposals: DocSummary[];
  /** 사람이 확인할 AI 해소. 주요 코드(aiWatch)가 있으면 거기에 걸린 것만 */
  ai: AiResolution[];
  /** 주요 코드(review.watch glob). 비었으면 모든 AI 해소를 확인한다 */
  aiWatch: string[];
  /** 주요 코드 밖이라 확인을 기다리지 않는 AI 해소 수 */
  aiOutside: number;
  stale: LinkIssue[];
  /** 본문에 숫자까지 적은 상수의 값이 바뀐 것 */
  drift: LinkIssue[];
  /** candidates: 이름을 바꾸거나 옮긴 곳일 수 있는 후보 (covers 표기) */
  broken: (LinkIssue & { reason: string; lang: string | null; candidates: string[] })[];
  open: DocSummary[];
  milestones: WorkMilestone[];
  /** doc: 그 파일로 색인된 문서 (없으면 머리가 깨졌거나 ID가 겹친 파일) */
  warnings: { path: string; message: string; doc?: { id: string; title: string } }[];
  crowded: { target: string; docs: string[] }[];
  crowdedMin: number;
  /** 점검에 걸린 용어(코드 없음·흔한 이름) */
  terms: GlossaryItem[];
  reconfirm: ReconfirmView;
  /** 승인 뒤 제목·본문·covers가 직접 바뀐 문서. before가 null이면 승인 때 본문을 인덱스에서 잃었다 */
  edited: {
    docId: string;
    title: string;
    type: string;
    approvedAt: string;
    before: ApprovedContent | null;
    after: ApprovedContent;
    revision: string;
  }[];
  /** 사람의 승인을 기다리는 연결 제안 (DEC-102) */
  links: LinkProposalView[];
  /** 실행기가 써서 사람이 아직 안 본 설명 */
  explanations: UnreviewedExplanation[];
  codeless: DocSummary[];
}

/** 실행기가 쓴 설명 하나 (서버 UnreviewedExplanation). key는 "파일#심볼" */
export interface UnreviewedExplanation {
  key: string;
  path: string;
  symbol: string;
  text: string;
  stale: boolean;
}

/** 실행하기 전 어림 (서버 RunEstimate) */
export interface RunEstimate {
  provider: string;
  model: string;
  enabled: boolean;
  tasks: number;
  symbols: number;
  staleSymbols: number;
  aliasTargets: number;
  inputTokens: number;
  waitingBatches: number;
}

/** 언어 설정 (서버 LanguageSettings) */
export interface LanguageSettings {
  setting: 'auto' | 'ko' | 'en';
  lang: 'ko' | 'en';
  env?: 'ko' | 'en';
}

/** 설정 화면 (서버 LlmSettings). 키 값은 오지 않고 끝 4자리만 온다 */
export interface LlmSettings {
  provider: string;
  model: string;
  configuredModel: string;
  defaultModel: string;
  effort: string;
  key: { stored: boolean; last4?: string; backend?: string; secureAvailable: boolean; secureProblem?: string; env: string | null; endpoint: string | null };
}

/** 고를 수 있는 모델 (서버 LlmModels) */
export interface LlmModels {
  models: { id: string; name: string }[];
  source: 'api' | 'builtin';
  error?: string;
}

/** GUI 서버가 들고 있는 실행 상태 (GET tasks/run) */
export interface TaskRunState {
  running: boolean;
  index?: number;
  total?: number;
  current?: string;
  result?: {
    saved: number;
    done: string[];
    partial: string[];
    failed: { id: string; error: string }[];
    usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
    remaining: number;
  };
  error?: string;
}

/** 승인 때(또는 지금)의 제목·본문·covers. covers가 없으면 covers를 넣기 전에 담은 기준점이다 */
export interface ApprovedContent {
  title: string;
  body: string;
  covers?: string[];
  codeless?: string | null;
}

export interface LinkProposalView {
  id: string;
  doc: string;
  title: string;
  add: string[];
  remove: string[];
  reason: string;
  at: string;
  /** 문서가 대체·폐기돼 승인할 수 없다 */
  stale: boolean;
  /** 더할 대상 중 지금 코드에서 찾지 못한 것 */
  missing: string[];
}

interface LifeDocInfo {
  title: string;
  strength: string;
  type: string;
  lastConfirmed: string | null;
  decidedAt: string | null;
}

export interface ReconfirmView {
  days: number;
  queue: (LifeDocInfo & {
    doc: string;
    trigger: 'triage' | 'use' | 'floor' | 'new_area' | 'human';
    reason: string;
    at: string;
    by: 'ai' | 'program' | 'human';
    area?: string;
    revise?: { reason: string; at: string };
    proposal?: { id: string; title: string };
  })[];
  ai: (LifeDocInfo & { doc: string; action: 'keep' | 'applies' | 'excepts'; note: string; at: string; prev?: string | null; area?: string })[];
  triage: { count: number; oldest: string | null };
}

export interface GraphNode {
  id: string;
  title: string;
  type: string;
  status: string;
  stale: number;
}

export interface WikiGraph {
  nodes: GraphNode[];
  edges: { from: string; to: string; kind: 'parent' | 'ref' | 'code'; both?: true }[];
}

export interface CodeHit {
  path: string;
  symbol: string | null;
  kind: string;
  line: number | null;
  doc: string | null;
}

/** 검색창의 요청·보고서 결과 (src/core/search.ts의 RecordHit) */
export interface RecordHit {
  kind: 'request' | 'report';
  id: string;
  title: string;
  status?: string;
  at: string;
}

export interface DocHit {
  id: string;
  type: string;
  status: string;
  title: string;
  snippet: string;
  /** 용어집의 말로 맞은 경우 그 말 */
  via?: string[];
  /** 검색 별칭으로만 맞은 경우 그 별칭 */
  alias?: string[];
  /** 연결(covers)한 코드 이름으로만 맞은 경우 그 연결 대상 */
  covers?: string[];
}

/** 검색창의 용어 결과 (core/search.ts) */
export interface TermHit {
  code: string;
  term: string;
  def: string;
  aliases?: string[];
  location?: { path: string; symbol: string };
}

/** 타임라인 한 줄. day는 현지 날짜, 커밋만 시각(at)을 안다 (core/wiki/timeline.ts) */
export type TimelineEvent =
  | { kind: 'doc'; day: string; doc: DocBrief; change: 'proposed' | 'deferred' | 'created' | 'accepted' | 'rejected' | 'superseded' | 'retired'; by?: string; reason?: string }
  | { kind: 'review'; day: string; doc: DocBrief; target: string; by: string | null; note: string | null; targets?: string[] }
  | { kind: 'commit'; day: string; at: string; hash: string; author: string; subject: string; files: string[]; pages: DocBrief[]; unreviewed: string[] }
  | { kind: 'uncommitted'; day: string; at: string; files: string[]; pages: DocBrief[]; unreviewed: string[] };

export interface Timeline {
  events: TimelineEvent[];
  truncated: boolean;
  git: boolean;
}

export interface SourceFile {
  path: string;
  lang: string | null;
  text: string;
}

export interface UsageResult {
  name: string;
  usages: { path: string; line: number; text: string; inside: string | null; confirmed: boolean }[];
  total: number;
  confirmed: number;
  /** 심볼을 읽지 못하는 파일(.vue 등) 가운데 이 이름이 적힌 것 */
  unread: string[];
}

/** AI 작업 큐의 작업 하나 (서버 TaskView) */
export interface TaskView {
  id: string;
  kind: 'explain' | 'bootstrap' | 'alias';
  part?: 'intent' | 'decisions' | 'topics';
  path?: string;
  count: number;
  source: string;
  createdAt: string;
}

/** 용어집 항목: 코드 이름 → 사람이 읽는 말 (서버 getGlossary) */
export interface GlossaryItem {
  code: string;
  term: string;
  def: string;
  aliases?: string[];
  /** 맞는 심볼 자리 전체 수 (locations는 앞 5곳만) */
  count: number;
  locations: { path: string; symbol: string; line: number }[];
  /** 점검에 걸린 까닭: missing(코드 없음), ambiguous(흔한 이름) */
  issue?: 'missing' | 'ambiguous';
  /** 같은 뜻으로 묶을 때 확인한 곳 수 */
  shared?: number;
}

export interface CallResult {
  supported: boolean;
  calls: { name: string; lines: number[]; targets: { path: string; symbol: string; line: number }[] }[];
}

export interface CallNode {
  path: string;
  symbol: string;
  line: number;
  kind: string;
  callable: boolean;
  term: string | null;
  docs: string[];
}

export interface CallLink {
  node: CallNode;
  lines: number[];
  confirmed: boolean;
}

export interface CallNeighbors {
  center: CallNode;
  supported: boolean;
  callers: CallLink[];
  callees: CallLink[];
  callersMore: { callable: number; other: number };
  calleesMore: { callable: number; other: number };
  topLevel: number;
  truncated: boolean;
}

export interface CodeGapsView {
  path: string;
  total: number;
  gaps: { path: string; lang: string | null; symbols: number; size: number; otherDocs: number; untracked?: true }[];
}

export interface FileDeps {
  supported: boolean;
  uses: { path: string; lines: number[] }[];
  external: { spec: string; lines: number[] }[];
  usedBy: { path: string; lines: number[] }[];
  /** 상대 파일을 설명하는 주제의 제목들 */
  about: Record<string, string[]>;
}

export interface DirDeps {
  uses: { dir: string; files: number; links: number }[];
  usedBy: { dir: string; files: number; links: number }[];
  scanned: number;
}

export interface ReviewDiff {
  base: 'snapshot' | 'git' | null;
  reopened?: boolean;
  partial?: boolean;
  reviewedAt: string | null;
  reviewedBy: string | null;
  note: string | null;
  files: { path: string; change: 'changed' | 'added' | 'removed'; before: string | null; after: string | null; symbols?: SymbolChanges; focus?: { symbol: string; before: [number, number][]; after: [number, number][] } }[];
  more: number;
}

export interface LineChanges {
  available: boolean;
  added: [number, number][];
  modified: [number, number][];
  deletedAfter: number[];
  before: { line: number; text: string }[];
}

export interface FileHistory {
  available: boolean;
  commits: { hash: string | null; author: string | null; date: string | null; subject: string | null; path: string }[];
  more: boolean;
  untracked: boolean;
}

export interface FilePatch {
  patch: string;
  truncated: boolean;
}

export interface DirGraph {
  depth: number;
  nodes: { dir: string; files: number }[];
  edges: { from: string; to: string; links: number; files: number }[];
  scanned: number;
}

/** 패키지 사이 연결 하나 (src/core/code/deps.ts의 PackageEdge) */
export interface PackageEdge {
  key: string;
  name: string;
  dir: string;
  files: number;
  links: number;
}

export interface PackageView {
  key: string;
  ecosystem: string;
  dir: string;
  name: string;
  manifest: string;
  version?: string;
  description?: string;
  entry: string | null;
  files: number;
  uses: PackageEdge[];
  usedBy: PackageEdge[];
}

export interface PackageList {
  packages: PackageView[];
  errors: { path: string; message: string }[];
}

export interface PackageGraph {
  nodes: { key: string; name: string; dir: string; ecosystem: string; files: number }[];
  edges: { from: string; to: string; links: number; files: number }[];
}

export interface WorkingChanges {
  available: boolean;
  files: {
    path: string;
    status: 'M' | 'A' | 'D' | 'R' | '?';
    from: string | null;
    added: number | null;
    removed: number | null;
    indexed: boolean;
    hash: string | null;
    docs: { id: string; title: string; type: string; state: string; symbols: string[] }[];
  }[];
  wikiFiles: number;
}

export interface WorkingSymbolCounts {
  added: number;
  modified: number;
  removed: number;
  names: string[];
}

export interface TextSearch {
  hits: { path: string; line: number; text: string; at: number; inside: string | null }[];
  /** 파일을 설명하는 주제의 제목들 */
  about: Record<string, string[]>;
  files: number;
  more: boolean;
  scanned: number;
}

export interface FileBlame {
  available: boolean;
  untracked: boolean;
  runs: { start: number; end: number; hash: string | null }[];
  commits: Record<string, { author: string; date: string; subject: string }>;
}

export interface CodeActivity {
  available: boolean;
  docs: string[];
  commits: { hash: string; author: string; date: string; subject: string; files: { path: string; docs: string[] }[] }[];
  more: boolean;
}

export interface LastCodeChanges {
  available: boolean;
  docs: Record<string, { at: string | null; uncommitted: boolean }>;
}

export interface SymbolChanges {
  supported: boolean;
  added: { name: string; kind: string; line: number }[];
  modified: { name: string; kind: string; line: number }[];
  removed: { name: string; kind: string; line: number }[];
}
