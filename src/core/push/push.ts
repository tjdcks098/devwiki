// AI 도구에 결정을 밀어 넣는 판단 로직 (PLAN.md §5.3, §6). 특정 AI 도구의 입출력 형식은 모른다.
import type { PushMode } from '../config/index.ts';
import type { Db } from '../db/adapter.ts';
import { orIfUnreadable } from '../errors.ts';
import type { Translate } from '../i18n/index.ts';
import { NARRATIVE_TYPES_SQL, parseCover, TYPE_INFO, type CoverTarget, type DocType } from '../intent/model.ts';
import { sha1 } from '../code/extract.ts';
import { readCodeText } from '../code/source.ts';
import { coverIssue, coversPath, describeCoverIssue, type CoverIssue, type LinkSource } from '../link/links.ts';
import { nearDocs, type Change, type EditedFile, type Near } from '../link/near.ts';
import { changedParts } from '../link/snapshots.ts';
import type { WikiPaths } from '../paths.ts';
import { directWrites, writesDirectly } from './shell.ts';
import { contentHash, renderFileContext, SHOULD_CHARS_MAX, type ContextDoc } from '../render/context.ts';
import { loadGlossary } from '../glossary/glossary.ts';
import { quotesNumber } from '../wiki/refs.ts';
import { estimateTokens } from '../render/text.ts';
import { loadRequests } from '../requests/requests.ts';
import { logUsage } from '../usage/log.ts';
import { agentSessionId, agentSessions, forgetAskedRequests, loadSession, updateSession, type SessionState } from './session.ts';
import { currentMilestones } from '../intent/milestones.ts';
import { NAG_DAYS, takeTriageNag } from '../lifecycle/reconfirm.ts';

export interface PushContext {
  paths: WikiPaths;
  db: Db;
  t: Translate;
  mode: PushMode;
  sessionId: string;
  /** 하위 에이전트 안에서 부른 것이면 그 번호. 문맥이 부모와 달라 "이미 보여 줌"만 따로 센다 (DEC-193) */
  agent?: string;
  now: Date;
  /** lifecycle.reconfirmDays */
  reconfirmDays: number;
}

/**
 * 판단 결과. observe 모드에서는 kind만 기록하고 text를 돌려주지 않는다 (인터페이스는 아무것도 출력하지 않는다).
 * - inject: 세션 시작 문맥 / attach: 읽은 결과에 붙임 / deny: 편집을 한 번 막음
 * - notice: 편집 후 알림. 편집 전에 내면 막지 않고 도구 결과에 붙는다 / block: 응답 끝을 한 번 막음 / none: 할 일 없음
 */
export interface PushAction {
  kind: 'inject' | 'attach' | 'deny' | 'notice' | 'block' | 'none';
  text?: string;
}

const NONE: PushAction = { kind: 'none' };

/** 알림 한 목록에 싣는 최대 항목 수. 포매터처럼 파일 수십 개를 한 번에 바꿔도 알림이 문맥을 덮지 않게 한다 */
export const NOTICE_ITEMS_MAX = 20;

/** 목록을 NOTICE_ITEMS_MAX개로 자르고 남은 수를 덧붙인다 */
/** 알림 한 줄에 싣는 요청 글자 수. 요청은 사용자 메시지 전문이라 길 수 있다 */
const LINE_MAX = 200;
const clipLine = (text: string) => (text.length > LINE_MAX ? `${text.slice(0, LINE_MAX)}…` : text);

function capped(t: Translate, items: string[]): string[] {
  if (items.length <= NOTICE_ITEMS_MAX) return items;
  return [...items.slice(0, NOTICE_ITEMS_MAX), t('cli.andMore', { count: items.length - NOTICE_ITEMS_MAX })];
}

/**
 * 판단을 기록하고, observe 모드면 출력할 내용을 지운다.
 * 주입할 글이 있으면 토큰 수를 함께 남긴다 (마찰 지표: 세션당 주입 토큰). observe에서도 "주입했다면"의 값으로 남긴다.
 */
function decide(ctx: PushContext, event: string, action: PushAction, extra: Record<string, unknown> = {}): PushAction {
  const tokens = action.text ? { tokens: estimateTokens(action.text) } : {};
  logUsage(ctx.paths.usageLog, { type: 'push', event, action: action.kind, mode: ctx.mode, session: ctx.sessionId, ...(ctx.agent ? { agent: ctx.agent } : {}), ...tokens, ...extra }, ctx.now);
  return ctx.mode === 'observe' ? { kind: action.kind } : action;
}

function withSession<T>(ctx: PushContext, fn: (state: SessionState, recorded: boolean) => T): T {
  return updateSession(ctx.paths, ctx.sessionId, fn);
}

/**
 * "이미 보여 줌"을 적는 상태. 하위 에이전트는 자기 파일에 따로 적는다 (DEC-193): 문맥이 부모와 다르고,
 * 부모 상태에 섞으면 에이전트를 많이 띄운 세션의 파일이 커져 hook마다 느려진다
 */
const shownIn = (ctx: PushContext) => (ctx.agent ? agentSessionId(ctx.sessionId, ctx.agent) : ctx.sessionId);

function withShown<T>(ctx: PushContext, fn: (state: SessionState, recorded: boolean) => T): T {
  return updateSession(ctx.paths, shownIn(ctx), fn);
}

/**
 * 세션 시작 시각을 처음 한 번 적는다. 응답 끝의 "이번 세션에 받은 요청" 확인이 이 시각을 기준으로 한다.
 * compacted: 대화 압축 뒤에 불린 것이다.
 * 세션 시작의 색인 갱신보다 먼저 부른다: 갱신이 시간 초과·잠금 실패로 끝나도 그 세션의 요청 확인이 꺼지지 않게
 */
export function markSessionStarted(ctx: PushContext, compacted = false): void {
  withSession(ctx, state => {
    state.startedAt ??= ctx.now.toISOString();
  });
  if (!compacted) return;
  // 하위 에이전트가 압축돼도 부모의 세션 ID로 불리고 누구인지는 오지 않으므로(Claude Code 2.1.283), 부모와 하위 에이전트의 기록을 모두 지운다
  for (const id of [ctx.sessionId, ...agentSessions(ctx.paths, ctx.sessionId)]) forgetRules(ctx, id);
}

/** 대화가 압축되면 결정 본문은 AI의 문맥에서 사라진다. 다음에 그 파일을 고치기 전에 다시 보인다 (DEC-192). 읽을 때의 제목·용어와 주제 요약은 둔다 */
function forgetRules(ctx: PushContext, id: string): void {
  const kept = new RegExp(`^(?:title:|term:|${TYPE_INFO.topic.prefix}-)`);
  updateSession(ctx.paths, id, state => {
    for (const key of Object.keys(state.shown)) if (!kept.test(key)) delete state.shown[key];
    forgetAskedRequests(state);
  });
}

/** 하위 에이전트의 대화만 압축됐다. 누구인지 알려 주는 도구(Codex)에서 그 에이전트의 기록만 지운다 */
export function onAgentCompacted(ctx: PushContext): void {
  if (ctx.agent) forgetRules(ctx, shownIn(ctx));
}

/**
 * 세션 시작: 시작 시각을 기록하고 brief를 주입한다. brief가 비어 있으면(승인된 문서 없음) 주입하지 않되,
 * 첫 승인을 기다리는 제안이 있으면 그 수만 한 줄로 알린다. 아무 말이 없으면 처음 쓰는 사람은 승인해야 하는 줄 모른다.
 * resume·compact로 다시 불려도 처음 시작 시각을 유지한다 (그 사이에 받은 요청도 이번 세션의 것이다).
 */
export function onSessionStart(ctx: PushContext, brief: { text: string; docIds: string[] }, proposals = 0): PushAction {
  markSessionStarted(ctx);
  if (brief.docIds.length === 0) {
    if (proposals === 0) return decide(ctx, 'session_start', NONE);
    return decide(ctx, 'session_start', { kind: 'inject', text: ctx.t('push.firstProposals', { n: proposals }) }, { docs: 0, proposals });
  }
  return decide(ctx, 'session_start', { kind: 'inject', text: brief.text }, { docs: brief.docIds.length });
}

/**
 * 사용자가 메시지를 보낼 때: 바로 다 처리하지 못할 요청은 먼저 요청 목록에 기록하게 한다 (PLAN.md §12.1).
 * 기록 기준을 좁혀(여러 요청이거나 이번 응답에서 못 끝낼 요청) 사소한 요청으로 목록이 불어나는 것을 막는다.
 */
export function onPrompt(ctx: PushContext, prompt = ''): PushAction {
  if (!REPORT_REQUEST.test(prompt)) return decide(ctx, 'prompt', { kind: 'inject', text: ctx.t('push.requestCapture') });
  // 보고서를 요청한 메시지: 이때부터가 보고서의 구간이다. 같은 세션에서 다시 요청하면 새 보고서를 받는다.
  withSession(ctx, state => {
    state.reportRequestedAt = ctx.now.toISOString();
    delete state.reportId;
    delete state.reportNagged;
  });
  return decide(ctx, 'prompt', { kind: 'inject', text: `${ctx.t('push.requestCapture')}\n\n${ctx.t('push.reportRequested')}` }, { report: true });
}

/**
 * 보고서 요청으로 볼 말 (DEC-048). 넓게 잡으므로 "보고서 탭 버그" 같은 말도 걸린다.
 * 그래서 Stop은 요청당 한 번만 막고, AI가 요청이 아니었다고 보면 그대로 끝낼 수 있게 한다.
 */
const REPORT_REQUEST = /보고서|리포트|\breports?\b/i;

/** 읽지 못한 위키 파일 하나 (api.brokenWikiFiles) */
export interface BrokenFile {
  /** 루트 기준 경로 */
  path: string;
  /** git 병합 충돌 표시가 남아 있다 */
  conflict: boolean;
  /** 내용이 하나도 없다 */
  empty?: true;
  /** 목록에 넣지 않고 따로 싣는 글. 설정 파일은 고칠 줄과 마지막 설정으로 돈다는 말을 함께 알린다 (api.configErrorNotice) */
  notice?: string;
}

/** 읽지 못한 위키 파일을 알리는 글. hook과 MCP가 같이 쓴다 */
export function brokenFilesText(t: Translate, files: readonly BrokenFile[]): string {
  const listed = files.filter(f => f.notice === undefined);
  const items = capped(t, listed.map(f => `- ${f.path} (${t(f.conflict ? 'wiki.broken.conflict' : f.empty ? 'wiki.broken.empty' : 'wiki.broken.syntax')})`));
  // 문서·검토 기록·승인 기준점이 아니면 결정은 온전하다. 대신 그 파일의 내용(열린 요청, 용어)이 빈 것으로 보인다
  const notice = listed.some(f => /\/(?:docs|proposals)\/|\/(?:reviews|approvals)\.yaml$/.test(f.path)) ? 'wiki.broken.notice' : 'wiki.broken.sideNotice';
  return [...files.flatMap(f => f.notice ?? []), ...(listed.length ? [t(notice, { items: items.join('\n') })] : [])].join('\n\n');
}

/**
 * 읽지 못한 위키 파일을 알린다. 파일마다 세션에 한 번만: 고칠 때까지 모든 hook이 같은 글을 되풀이하지 않게.
 * @param options.again 이미 알린 것도 다시 싣는다. 세션 시작은 압축 뒤에도 불려, 그때는 앞의 알림이 AI의 문맥에 없다
 * @param options.complete files가 방금 갱신해 얻은 전부인가. 그러면 빠진 파일은 고친 것이라 기록을 지워, 또 깨지면 다시 알린다
 */
export function onBrokenFiles(ctx: PushContext, files: readonly BrokenFile[], { again = false, complete = false } = {}): PushAction {
  const keyOf = (path: string) => `file|${path}`;
  const now = new Set(files.map(f => keyOf(f.path)));
  const fixed = (state: SessionState) => (complete ? Object.keys(state.notified).filter(k => k.startsWith('file|') && !now.has(k)) : []);
  // 깨진 파일이 없는 보통 때는 읽기만 하고 잠그지 않는다
  if (!files.length && !fixed(loadSession(ctx.paths, ctx.sessionId)).length) return NONE;
  return withSession(ctx, state => {
    for (const key of fixed(state)) delete state.notified[key];
    const fresh = again ? files : files.filter(f => state.notified[keyOf(f.path)] === undefined);
    if (!fresh.length) return NONE;
    for (const f of fresh) state.notified[keyOf(f.path)] = BROKEN_MARK;
    return decide(ctx, 'broken_files', { kind: 'notice', text: brokenFilesText(ctx.t, fresh) }, { files: fresh.map(f => f.path) });
  });
}

/** 용어집이 깨졌으면 비어 있는 것으로 본다. 용어는 결정이 아니라서 그것 때문에 결정까지 막히면 안 된다 */
const glossaryOf = (ctx: PushContext) => orIfUnreadable(() => loadGlossary(ctx.paths.glossary, ctx.db), {});

/**
 * 파일을 읽었을 때: 걸린 결정은 제목만, 주제 요약과 용어는 그대로 붙인다. 같은 내용은 세션당 한 번만이다: 처음 보는 것이 하나 있다고
 * 이미 붙인 것까지 다시 붙이지 않는다. 결정 제목은 `title:ID`로 따로 기억해, 편집 전 차단이 본문을 보여줄 기회를 남긴다
 */
export function onRead(ctx: PushContext, file: string): PushAction {
  const before = loadSession(ctx.paths, shownIn(ctx));
  let known = false;
  const seen = (id: string, hash: string) => {
    const shown = sawTitle(before, { id, hash }) || before.shown[`title:${id}`] === hash;
    known ||= shown;
    return shown;
  };
  const context = renderFileContext(ctx.db, ctx.t, [file], { reconfirmDays: ctx.reconfirmDays, now: ctx.now, glossary: glossaryOf(ctx), titlesOnly: true, seen });
  if (!context.text) return decide(ctx, 'read', NONE, { file, ...(known ? { reason: 'already-shown' } : {}) });
  return withShown(ctx, state => {
    const titles = context.docs.map(d => ({ id: `title:${d.id}`, hash: d.hash }));
    if (!markShown(state, [...titles, ...context.topics, ...context.terms])) return decide(ctx, 'read', NONE, { file, reason: 'already-shown' });
    return decide(ctx, 'read', { kind: 'attach', text: context.text! }, { file, docs: context.docIds });
  });
}

/** 이번 세션에 처음 보거나 바뀐 결정이 있으면 true를 돌려주고, 모두 본 것으로 기록한다. */
function markShown(state: SessionState, docs: readonly { id: string; hash: string }[]): boolean {
  const unseen = docs.some(d => state.shown[d.id] !== d.hash);
  for (const d of docs) state.shown[d.id] = d.hash;
  return unseen;
}

/** 고치려는 파일과 그 내용. 내용을 모르면 걸린 결정을 모두 가깝게 본다 */
export interface EditTarget {
  path: string;
  change?: Change;
  direct?: EditedFile['direct'];
}

/** 고치기 전에 제목만 보인 결정을 적는 열쇠. 본문을 본 것이 아니므로, 가까운 자리를 고칠 때 막고 본문을 보인다. 읽을 때의 title:과 달리 압축되면 지운다 */
const farKey = (id: string) => `far:${id}`;
const sawBody = (state: SessionState, d: { id: string; hash: string | undefined }) => state.shown[d.id] === d.hash;
const sawTitle = (state: SessionState, d: { id: string; hash: string | undefined }) => sawBody(state, d) || state.shown[farKey(d.id)] === d.hash;

/** 이 까닭만으로도 막는가. 이름만 이어진 것은 다른 까닭으로 막을 때 본문을 함께 싣는다: 그것만으로도 막으면 되돌려 본 기록에서 막는 수만 13% 늘었다 */
const pauses = (near: Near | undefined) => near !== undefined && near !== 'named';

/** 고치려는 파일들의 지금 글과 심볼. 색인이 본 글과 다르면 심볼의 줄 번호가 맞지 않으므로 심볼을 모르는 것으로 친다 */
function editedFiles(ctx: PushContext, targets: readonly EditTarget[]): EditedFile[] {
  const dirs = new Map<string, string>();
  return targets.map(({ path, change, direct }) => {
    const text = readCodeText(ctx.paths.root, path, dirs)?.replaceAll('\r\n', '\n') ?? null;
    const known = text !== null && ctx.db.get('SELECT 1 FROM files WHERE path = ? AND hash = ?', path, sha1(text)) !== undefined;
    const found = known
      ? ctx.db.all<NonNullable<EditedFile['symbols']>[number]>(
          `SELECT name, qualified_name AS id, start_line AS start, end_line AS "end" FROM symbols WHERE file = ?1
           UNION ALL SELECT name, name AS id, start_line AS start, end_line AS "end" FROM json_keys WHERE file = ?1`,
          path,
        )
      : null;
    return { path, change, direct: direct ?? false, text: text?.replace(/^\uFEFF/, '') ?? null, symbols: found };
  });
}

/**
 * 결정마다 본문이 값을 숫자로 적은 상수(고치는 파일의 것만). 그 상수를 고치는 것은 그 결정이 말하는 값을 고치는 것이다.
 * 이미 이 파일들에 걸린 결정만 본다: 값 인용만으로 결정을 끌어오지 않는다 (DEC-081)
 */
function withQuotes(ctx: PushContext, targets: readonly EditTarget[], docs: readonly ContextDoc[]) {
  const rows = ctx.db
    .all<{ id: string; target: string; body: string }>("SELECT l.doc_id AS id, l.target, d.body FROM links l JOIN intent_docs d ON d.id = l.doc_id WHERE l.source = 'value' AND l.state != 'broken' AND l.doc_id IN (SELECT value FROM json_each(?))", JSON.stringify(docs.map(d => d.id)))
    .filter(r => targets.some(t => r.target.startsWith(`${t.path}#`)) && quotesNumber(r.body, r.target.split(/#|::|\./).at(-1)!));
  return docs.map(d => ({ ...d, quotes: rows.filter(r => r.id === d.id).map(r => r.target) }));
}

/**
 * 한 번만 막아야 하는 판단. 보여 준 것을 기록할 수 없으면(recorded가 거짓) 막지 않고 붙이기만 한다:
 * 다시 보내도 처음 보는 것으로 세어, 그 파일을 끝내 고칠 수 없고 같은 명령이 끝없이 막힌다
 */
const denyOnce = (ctx: PushContext, recorded: boolean, text: string, footer: 'push.denyFooter' | 'push.shellDenyFooter'): PushAction =>
  recorded ? { kind: 'deny', text: `${text}\n\n${ctx.t(footer)}` } : { kind: 'attach', text };

/** 언제 어떻게 보였나. 막았으면 고치기 전(now), 막지 못해 붙이기만 했으면 고친 뒤(after), 먼 결정뿐이라 제목만 알렸으면 titles다. 도달률은 after를 노출로 세지 않는다 */
const exposedBy = (action: PushAction) => (action.kind === 'attach' ? 'after' : action.kind === 'deny' ? 'now' : 'titles');

/**
 * 걸린 결정 가운데 아직 못 본 것을 보이고 적는다. 고치는 것에 걸린 결정의 본문을 처음 보면 막고, 먼 결정뿐이면 막지 않고 제목만 알린다.
 * ids: 이번에 보인 결정들. 없으면 action은 NONE이다
 */
function showRules(ctx: PushContext, state: SessionState, recorded: boolean, targets: readonly EditTarget[], docs: readonly ContextDoc[], footer: 'push.denyFooter' | 'push.shellDenyFooter'): { action: PushAction; ids: Set<string>; near?: Record<string, Near> } {
  const unread = docs.filter(d => !sawBody(state, d));
  const near = unread.length ? nearDocs(editedFiles(ctx, targets), withQuotes(ctx, targets, unread)) : new Map<string, Near>();
  const deny = unread.some(d => pauses(near.get(d.id)));
  const ids = new Set(unread.filter(d => (deny && near.has(d.id)) || !sawTitle(state, d)).map(d => d.id));
  if (!ids.size) return { action: NONE, ids };
  // 주제와 용어는 편집을 막을 때, 걸린 결정의 본문을 아직 하나도 못 봤을 때만 붙인다. 제목은 치지 않는다: 읽기 hook이 없는 도구(Codex)는 여기서만 받는다
  const full = deny && footer === 'push.denyFooter' && !docs.some(d => sawBody(state, d));
  const context = renderFileContext(ctx.db, ctx.t, targets.map(t => t.path), {
    only: ids,
    near: deny ? near : new Map(),
    budget: SHOULD_CHARS_MAX,
    reconfirmDays: ctx.reconfirmDays,
    now: ctx.now,
    ...(full ? { glossary: glossaryOf(ctx) } : { rulesOnly: true }),
  });
  // 막을 까닭인데 길이가 넘쳐 제목만 실은 것은 본 것으로 친다: 다시 보낸 편집이 또 막히면 안 된다 (DEC-191)
  markShown(state, [...context.docs.map(d => ({ id: d.titleOnly && !pauses(near.get(d.id)) ? farKey(d.id) : d.id, hash: d.hash })), ...context.topics, ...context.terms]);
  const action: PushAction = deny ? denyOnce(ctx, recorded, context.text!, footer) : { kind: 'notice', text: context.text! };
  return { action, ids, near: Object.fromEntries(near) };
}

/**
 * 편집·생성 직전: 고치는 것에 걸린 결정의 본문을 이번 세션에 아직 보여주지 않았으면 한 번 막고 보여준다.
 * PreToolUse의 허용+주입은 편집 뒤에 보이므로(P0 실측) 편집 전에 보여주려면 막는 수밖에 없다.
 * targets: 한 편집이 함께 고치는 파일들 (Codex의 patch). 막는 글은 하나로 모은다: 파일마다 쓰면 도구가 정한 길이를 넘어 가운데 결정이 잘린다
 */
export function onBeforeEdit(ctx: PushContext, targets: readonly EditTarget[]): PushAction {
  const docs = renderFileContext(ctx.db, ctx.t, targets.map(t => t.path), { titlesOnly: true, rulesOnly: true }).docs;
  const linked = targets.map(target => ({ target, docs: docs.filter(d => d.files.includes(target.path)) }));
  // 주제 페이지만 걸린 파일은 막지 않는다: 서술은 규칙이 아니다 (DEC-036, PLAN.md §13.5). 요약은 파일을 읽을 때 붙는다.
  for (const l of linked) if (l.docs.length === 0) decide(ctx, 'before_edit', NONE, { file: l.target.path });
  const bound = linked.filter(l => l.docs.length > 0);
  if (bound.length === 0) return NONE;
  return withShown(ctx, (state, recorded) => {
    const { action: shown, ids, near } = showRules(ctx, state, recorded, bound.map(l => l.target), docs, 'push.denyFooter');
    const fresh = bound.filter(l => l.docs.some(d => ids.has(d.id)));
    // 도달률은 파일마다 세므로 파일마다 기록한다. 보인 글은 하나라 처음 파일에만 적는다. 이미 다 보여 준 파일은 "이미 노출됨"이다
    let result = NONE;
    for (const l of bound) {
      const exposed = !fresh.includes(l) ? 'earlier' : exposedBy(shown);
      const action = decide(ctx, 'before_edit', l === fresh[0] ? shown : NONE, { file: l.target.path, linked: true, exposed, docs: l.docs.map(d => d.id), ...(l === fresh[0] ? { near } : {}) });
      if (action.kind !== 'none') result = action;
    }
    return result;
  });
}

/** 셸 명령 직전: 명령이 고칠 것으로 보이는 파일들을 편집과 같은 규칙으로 본다 (DEC-191). 고치는 자리는 명령 글에서 찾는다 */
export function onBeforeShell(ctx: PushContext, files: readonly string[], command: string): PushAction {
  if (files.length === 0) return NONE;
  const docs = renderFileContext(ctx.db, ctx.t, files, { titlesOnly: true, rulesOnly: true }).docs;
  if (docs.length === 0) return NONE;
  const writes = directWrites(command);
  return withShown(ctx, (state, recorded) => {
    const { action, near } = showRules(ctx, state, recorded, files.map(path => ({ path, change: command, direct: writesDirectly(writes, path) })), docs, 'push.shellDenyFooter');
    if (action.kind === 'none') return decide(ctx, 'before_shell', NONE, { files, linked: true, exposed: 'earlier' });
    return decide(ctx, 'before_shell', action, { files, linked: true, exposed: exposedBy(action), docs: docs.map(d => d.id), near });
  });
}

/** 편집 직후 (인덱스 갱신 뒤에 부른다): 바뀐 파일을 기록하고, 이 파일 때문에 새로 stale이 되거나 끊긴 연결을 알린다. */
export function onAfterEdit(ctx: PushContext, files: readonly string[], brokenBefore?: ReadonlySet<string>, created?: readonly string[]): PushAction {
  return onFilesChanged(ctx, files, 'edit', brokenBefore, created);
}

/** 지금 끊긴 연결들 ('문서|대상'). 인덱스 갱신 전에 잡아 두면 이번 편집이 끊은 것과 원래 끊겨 있던 것을 가른다 */
export function brokenKeys(db: Db): Set<string> {
  return new Set(db.all<{ doc_id: string; target: string }>("SELECT doc_id, target FROM links WHERE state = 'broken'").map(r => `${r.doc_id}|${r.target}`));
}

const indexedHash = (db: Db, file: string) => db.get<{ hash: string }>('SELECT hash FROM files WHERE path = ?', file)?.hash ?? null;

/**
 * 새 커밋의 파일 가운데 이 세션이 아직 처리하지 않은 것 (인덱스 갱신 뒤에 부른다). 이미 알리고 회고까지 한 글을 커밋만 하면
 * 바꾼 것이 없는 차례에 같은 회고로 또 막고, 도달률은 커밋을 편집으로 센다
 */
export function unhandledCommits(ctx: PushContext, files: readonly string[]): string[] {
  if (!files.length) return [];
  const { edits } = loadSession(ctx.paths, ctx.sessionId);
  return files.filter(f => edits.findLast(e => e.file === f)?.hash !== indexedHash(ctx.db, f));
}

/**
 * 파일이 바뀐 뒤 (인덱스 갱신 뒤에 부른다): 바뀐 파일을 회고 대상으로 기록하고, 새로 stale이 되거나 끊긴 연결을 알린다.
 * 끊김(이름 변경·삭제)은 stale보다 급하다: 그대로 두면 그 코드를 다시 고칠 때 결정이 밀어 넣어지지 않는다 (DEC-055).
 * via가 shell이면 Edit·Write 도구가 아니라 셸 명령이 바꾼 파일이다 (사후 감지). 그중 결정이 걸린 파일은
 * 걸린 결정을 모두 이미 보여 줬으면 seen, 못 보여 준 결정이 있으면 blind로 기록한다. 도달률이 둘을 센다.
 */
export function onFilesChanged(ctx: PushContext, files: readonly string[], via: 'edit' | 'shell', brokenBefore?: ReadonlySet<string>, created: readonly string[] = []): PushAction {
  // 셸 명령은 대부분 파일을 바꾸지 않는다. 그때마다 기록하면 잡음이므로 아무것도 남기지 않는다.
  if (files.length === 0) return NONE;
  const stale = staleLinksFor(ctx.db, files);
  const topicStale = staleLinksFor(ctx.db, files, 'topic');
  const broken = brokenLinksFor(ctx.db, files);
  const topicBroken = brokenLinksFor(ctx.db, files, 'topic');
  const drift = driftLinksFor(ctx.db, files);
  const shown = loadSession(ctx.paths, shownIn(ctx));
  const where = via === 'edit' ? (files.length > 1 ? { files } : { file: files[0] }) : { files, via, ...exposure(ctx, shown, files, brokenBefore) };
  return withSession(ctx, state => {
    // 이번에 만들었다가 지운 파일은 남은 변경이 없다. 시험 삼아 만든 폴더 하나가 회고의 파일 수를 수백 개로 부풀린다
    const temporary = new Set(files.filter(f => state.created?.includes(f) && !ctx.db.get('SELECT 1 FROM files WHERE path = ?', f)));
    if (temporary.size) {
      state.changed = state.changed.filter(f => !temporary.has(f));
      state.created = state.created!.filter(f => !temporary.has(f));
      state.edits = state.edits.filter(e => !temporary.has(e.file));
    }
    if (created.length) state.created = [...new Set([...(state.created ?? []), ...created])];
    for (const file of files) {
      if (temporary.has(file)) continue;
      if (!state.changed.includes(file)) state.changed.push(file);
      state.edits.push({ file, at: ctx.now.toISOString(), hash: indexedHash(ctx.db, file) });
    }
    // 다시 살아난 끊김은 기록을 지워, 또 끊기면 다시 알린다
    for (const l of [...linksFor(ctx.db, files), ...linksFor(ctx.db, files, 'topic')]) {
      const key = `${l.doc_id}|${l.target}`;
      if (l.state !== 'broken' && state.notified[key] === BROKEN_MARK) delete state.notified[key];
    }
    const isFresh = (s: StaleLink) => state.notified[`${s.docId}|${s.target}`] !== s.hash;
    const fresh = stale.filter(isFresh);
    const freshTopics = topicStale.filter(isFresh);
    const freshBroken = broken.filter(isFresh);
    const freshTopicBroken = topicBroken.filter(isFresh);
    const freshDrift = drift.filter(isFresh);
    if (fresh.length + freshTopics.length + freshBroken.length + freshTopicBroken.length + freshDrift.length === 0) return decide(ctx, 'after_edit', NONE, where);
    for (const s of [...fresh, ...freshTopics, ...freshBroken, ...freshTopicBroken, ...freshDrift]) state.notified[`${s.docId}|${s.target}`] = s.hash;
    // 편집 전부터 끊겨 있던 것은 "이 편집으로"라고 하지 않고 따로 알리고 따로 센다 (세션이 바뀌면 다시 알린다)
    const earlier = (b: BrokenLink) => brokenBefore?.has(`${b.docId}|${b.target}`) ?? false;
    const newBroken = freshBroken.filter(b => !earlier(b));
    const newTopicBroken = freshTopicBroken.filter(b => !earlier(b));
    const earlierBroken = [...freshBroken, ...freshTopicBroken].filter(earlier);
    // 결정 제목은 한 문장이라 길다. 대상이 여럿인 문서는 한 줄로 묶어 제목을 한 번만 적는다. 상한은 줄이 아니라 연결 수로 센다
    const list = (items: readonly (StaleLink & { path?: string })[]) => {
      const docs = [...Map.groupBy(items.slice(0, NOTICE_ITEMS_MAX), s => s.docId).values()];
      const lines = docs.map(links => `${links[0]!.docId} (${links[0]!.title}) → ${links.map(l => l.target).join(', ')}${links[0]!.path ? ` [${links[0]!.path}]` : ''}`);
      return [...lines, ...(items.length > NOTICE_ITEMS_MAX ? [ctx.t('cli.andMore', { count: items.length - NOTICE_ITEMS_MAX })] : [])].join('\n');
    };
    const brokenList = (items: BrokenLink[]) => capped(ctx.t, items.map(b => `${b.docId} (${b.title}) → ${b.target}: ${describeCoverIssue(ctx.t, b.issue)} [${b.path}]`)).join('\n');
    const [ruled, written] = [freshDrift.filter(s => s.ruled), freshDrift.filter(s => !s.ruled)];
    const text = [
      ...(newBroken.length ? [ctx.t('push.brokenNotice', { items: brokenList(newBroken) })] : []),
      ...(newTopicBroken.length ? [ctx.t('push.topicBrokenNotice', { items: brokenList(newTopicBroken) })] : []),
      ...(earlierBroken.length ? [ctx.t('push.brokenEarlierNotice', { items: brokenList(earlierBroken) })] : []),
      ...(fresh.length ? [ctx.t('push.staleNotice', { items: list(fresh) })] : []),
      ...(freshTopics.length ? [ctx.t('push.topicStaleNotice', { items: list(freshTopics) })] : []),
      ...changedNote(ctx, [...fresh.slice(0, NOTICE_ITEMS_MAX), ...freshTopics.slice(0, NOTICE_ITEMS_MAX)], files),
      ...(ruled.length ? [ctx.t('push.ruleDriftNotice', { items: list(ruled) })] : []),
      ...(written.length ? [ctx.t('push.driftNotice', { items: list(written) })] : []),
    ].join('\n\n');
    // 고친 코드에 걸렸는데 본문을 먼저 못 보인 결정. 고치는 자리를 못 찾아 놓친 것을 실제 기록에서 셀 수 있게 남긴다
    const unread = [...new Set(fresh.map(s => s.docId).filter(id => !shown.shown[id]))];
    // 측정의 stale은 결정만 센다 (DEC-036). 주제 페이지는 topicStale로 따로 남긴다.
    return decide(ctx, 'after_edit', { kind: 'notice', text }, {
      ...where,
      ...(fresh.length ? { stale: fresh.map(s => s.docId) } : {}),
      ...(unread.length ? { unread } : {}),
      ...(freshTopics.length ? { topicStale: freshTopics.map(s => s.docId) } : {}),
      ...(newBroken.length ? { broken: newBroken.map(s => s.docId) } : {}),
      ...(newTopicBroken.length ? { topicBroken: newTopicBroken.map(s => s.docId) } : {}),
      ...(earlierBroken.length ? { brokenEarlier: earlierBroken.map(s => s.docId) } : {}),
      ...(freshDrift.length ? { drift: freshDrift.map(s => s.docId) } : {}),
    });
  });
}

/**
 * 결정이 걸린 파일을, 걸린 결정을 모두 이미 보여 준 것(seen)과 못 보여 준 결정이 있는 것(blind)으로 나눈다. 제목만 보인 것도 보여 준 것이다.
 * 이 편집으로 끊긴 연결도 센다. 본문에 값만 인용한 연결과 편집 전부터 끊겨 있던 연결은 뺀다: 어느 hook도 고치기 전에 보이지 않는 것이라,
 * 세면 그 파일은 늘 못 보고 고친 것이 된다. 하위 에이전트가 함께 돌면 먼저 끝난 명령의 hook이 남의 변경까지 가져가, 그쪽 기록으로 센다
 */
function exposure(ctx: PushContext, state: SessionState, files: readonly string[], brokenBefore?: ReadonlySet<string>): { blind: string[]; seen: string[] } {
  const out = { blind: [] as string[], seen: [] as string[] };
  for (const file of files) {
    const ids = new Set(linksFor(ctx.db, [file]).filter(l => l.source !== 'value' && !brokenBefore?.has(`${l.doc_id}|${l.target}`)).map(l => l.doc_id));
    const docs = [...ids].map(id => ({ id, hash: contentHash(ctx.db.get<Parameters<typeof contentHash>[0]>('SELECT status, strength, title, body FROM intent_docs WHERE id = ?', id)!) }));
    if (docs.length) out[docs.every(d => sawTitle(state, d)) ? 'seen' : 'blind'].push(file);
  }
  return out;
}

/**
 * 코드 편집으로 문서 본문이 백틱으로 가리키던 코드 이름이 사라졌을 때. 이름은 편집 전에 있던 것만 보므로
 * 같은 이름을 다시 알리지 않는다(다음 편집 때는 이미 없는 이름이다)
 */
export function onCodeNamesRemoved(ctx: PushContext, items: readonly { docId: string; title: string; name: string }[]): PushAction {
  if (!items.length) return NONE;
  const text = ctx.t('push.removedCodeNames', { items: capped(ctx.t, items.map(i => `- ${i.docId} (${i.title}): \`${i.name}\``)).join('\n') });
  return decide(ctx, 'code_names_removed', { kind: 'notice', text }, { docs: [...new Set(items.map(i => i.docId))] });
}

/** 의도 문서를 직접 고쳤을 때: 그 문서의 경고(틀린 상수 이름 등)를 알린다. 막지 않는다. 경고가 없으면 기록하지 않는다 */
/** 용어 안내에 싣는 코드 이름 수 (wiki_propose 응답과 같음) */
export const UNTERMED_MAX = 10;

export function onDocEdited(ctx: PushContext, file: string, warnings: readonly string[], untermed: readonly string[] = []): PushAction {
  if (!warnings.length && !untermed.length) return NONE;
  const parts: string[] = [];
  if (warnings.length) parts.push(ctx.t('push.docWarnings', { file, items: capped(ctx.t, warnings.map(w => `- ${w}`)).join('\n') }));
  if (untermed.length) parts.push(ctx.t('push.untermed', { file, names: untermed.slice(0, UNTERMED_MAX).map(n => `\`${n}\``).join(', ') }));
  return decide(ctx, 'doc_edit', { kind: 'notice', text: parts.join('\n\n') }, { file, warnings: warnings.length, untermed: untermed.length });
}

/** 커밋 줄 목록 ("abc1234 제목"). from 이후, since 시각 이후에 만든 커밋만. 못 구하면 빈 목록 */
export type CommitLister = (from: string, since: string) => string[];

/** 이 세션이 마지막으로 본 HEAD와 그 시각 (커밋 알림의 기준점). 아직 없으면 null */
export function lastSeenHead(ctx: PushContext): { head: string; at: string } | null {
  return withSession(ctx, state => (state.head ? { head: state.head, at: state.headAt ?? ctx.now.toISOString() } : null));
}

/**
 * 셸 명령 뒤 HEAD가 바뀌었으면(새 커밋) 지금 마일스톤의 진행을 갱신하라고 알린다. 막지 않는다 (DEC-082).
 * 처음 보는 HEAD는 기록만 한다(세션 시작 때도 부른다). 브랜치를 옮겨 HEAD만 바뀐 경우는 그 뒤에 만든 커밋이 없어 알리지 않는다.
 * 승인된 마일스톤이 없으면 알릴 것이 없다.
 */
export function onCommits(ctx: PushContext, head: string | undefined, listCommits: CommitLister): PushAction {
  if (!head) return NONE;
  const prev = withSession(ctx, state => {
    const before = state.head ? { head: state.head, at: state.headAt ?? ctx.now.toISOString() } : null;
    state.head = head;
    state.headAt = ctx.now.toISOString();
    return before;
  });
  if (!prev || prev.head === head) return NONE;
  const commits = listCommits(prev.head, prev.at);
  if (!commits.length) return NONE;
  const { rows, next } = currentMilestones(ctx.db);
  if (!rows.length) return decide(ctx, 'commit', NONE, { commits: commits.length, milestones: 0 });
  const items = rows.map(m => `- ${m.id} [${ctx.t(`brief.progress.${m.progress}`)}] ${m.title}`).join('\n');
  const text = ctx.t(next ? 'push.commitMilestoneNext' : 'push.commitMilestone', { commits: commits.map(c => `- ${c}`).join('\n'), items });
  return decide(ctx, 'commit', { kind: 'notice', text }, { commits: commits.length, milestones: rows.map(m => m.id) });
}

/**
 * 응답을 끝내려 할 때 한 번만 막는다. 이유는 둘이고, 둘 다 있으면 메시지 하나에 담는다 (A2b 미결 1):
 * - 이번 세션에 받은 요청 중 아직 알리지 않은 열린 것이 있다 → 처리하거나 보류 사유를 남기게 한다 (PLAN.md §12.1).
 *   요청마다 한 번만 막는다: 오래 걸리는 요청이 열려 있는 동안 응답마다 막으면 바뀌는 것 없이 차례만 는다.
 *   다른 이유로 막을 때는 이미 알린 것도 함께 싣는다
 * - 이번 턴에 바꾼 파일이 있다 → 회고를 요청한다 (PLAN.md §6 A)
 * stopActive는 이미 Stop hook 때문에 이어진 응답이라는 뜻이다. 반복 차단을 막기 위해 그때는 통과한다.
 */
export function onStop(ctx: PushContext, stopActive: boolean): PushAction {
  return withSession(ctx, (state, recorded) => {
    // 막았다고 기록할 수 없으면 응답마다 같은 이유로 또 막게 된다
    if (!recorded) return decide(ctx, 'stop', NONE, { reason: 'unrecorded' });
    const since = state.startedAt;
    const known = since ? orIfUnreadable(() => loadRequests(ctx.paths).filter(r => r.status === 'open' && r.at >= since), null) : [];
    const requests = known ?? [];
    // 닫힌 요청은 잊는다. 막은 뒤 이어진 응답에서 닫은 것도 여기서 잊어야, 사람이 다시 열면 새 요청처럼 알린다.
    // 요청 파일이 깨져 못 읽은 것은 닫힌 것이 아니라서 그대로 둔다: 잊으면 고친 뒤 이미 알린 요청으로 또 막는다
    if (known) state.askedRequests = (state.askedRequests ?? []).filter(id => requests.some(r => r.id === id));
    if (stopActive) return decide(ctx, 'stop', NONE, { reason: 'stop-active' });
    const changed = state.changed;
    const reportDue = !!state.reportRequestedAt && !state.reportId && !state.reportNagged;
    // 선별을 오래 미뤘으면 7일에 한 번 막는다 (DEC-084). 막기로 정하면 그 시각을 남기므로 다른 이유로 막을 때 함께 싣는다
    const triage = orIfUnreadable(() => takeTriageNag({ paths: ctx.paths, db: ctx.db, t: ctx.t, days: ctx.reconfirmDays, now: ctx.now }), 0);
    const unasked = requests.length > (state.askedRequests ?? []).length;
    if (known) state.askedRequests = requests.map(r => r.id);
    if (!unasked && changed.length === 0 && !reportDue && !triage) return decide(ctx, 'stop', NONE, requests.length ? { reason: 'requests-asked', requests: requests.map(r => r.id) } : {});
    state.changed = [];
    delete state.created;
    if (reportDue) state.reportNagged = true;

    const lines: string[] = [];
    if (reportDue) lines.push(ctx.t('push.stopReport'));
    if (triage) {
      if (lines.length) lines.push('');
      lines.push(ctx.t('push.stopTriage', { days: NAG_DAYS, count: triage }));
    }
    if (requests.length) {
      if (lines.length) lines.push('');
      lines.push(ctx.t('push.stopRequests', { count: requests.length }), ...capped(ctx.t, requests.map(r => `- ${r.id} ${clipLine(r.text)}`)), ctx.t('push.stopRequestsAsk'));
    }
    const linked = docsCovering(ctx.db, changed);
    const stale = staleLinksFor(ctx.db, changed);
    const topicStale = staleLinksFor(ctx.db, changed, 'topic');
    const broken = brokenLinksFor(ctx.db, changed);
    const topicBroken = brokenLinksFor(ctx.db, changed, 'topic');
    if (changed.length) {
      if (lines.length) lines.push('');
      lines.push(ctx.t('push.stopHeader', { count: changed.length }), ...changed.slice(0, 10).map(f => `- ${f}`));
      if (changed.length > 10) lines.push(`- ${ctx.t('cli.andMore', { count: changed.length - 10 })}`);
      const pairs = (items: StaleLink[]) => capped(ctx.t, items.map(s => `${s.docId} → ${s.target}`)).join(', ');
      if (linked.length) lines.push('', ctx.t('push.stopDecisions', { items: capped(ctx.t, linked).join(', ') }));
      if (broken.length) lines.push(ctx.t('push.stopBroken', { items: pairs(broken) }));
      if (topicBroken.length) lines.push(ctx.t('push.stopTopicBroken', { items: pairs(topicBroken) }));
      if (stale.length) lines.push(ctx.t('push.stopStale', { items: pairs(stale) }));
      if (topicStale.length) lines.push(ctx.t('push.stopTopicStale', { items: pairs(topicStale) }));
      lines.push(...changedNote(ctx, [...stale.slice(0, NOTICE_ITEMS_MAX), ...topicStale.slice(0, NOTICE_ITEMS_MAX)], changed));
      lines.push('', ctx.t('push.stopAsk'));
    }
    return decide(ctx, 'stop', { kind: 'block', text: lines.join('\n') }, {
      files: changed.length,
      docs: linked,
      stale: stale.length,
      ...(topicStale.length ? { topicStale: topicStale.length } : {}),
      ...(broken.length ? { broken: broken.length } : {}),
      ...(topicBroken.length ? { topicBroken: topicBroken.length } : {}),
      requests: requests.map(r => r.id),
      ...(reportDue ? { report: true } : {}),
      ...(triage ? { triage } : {}),
    });
  });
}

interface LinkRow {
  doc_id: string;
  target_kind: CoverTarget['kind'];
  target: string;
  state: string;
  source: LinkSource;
  reviewed_hash: string | null;
  type: DocType;
  title: string;
  path: string;
}

/** rules: 결정 등 규칙 문서 (주제·자료 제외, DEC-036) / topic: 승인된 주제 페이지 */
function linksFor(db: Db, files: readonly string[], kind: 'rules' | 'topic' = 'rules'): LinkRow[] {
  const where = kind === 'rules' ? `d.type NOT IN (${NARRATIVE_TYPES_SQL})` : "d.type = 'topic' AND d.status = 'accepted'";
  const rows = db.all<LinkRow>(
    `SELECT l.doc_id, l.target_kind, l.target, l.state, l.source, l.reviewed_hash, d.type, d.title, d.path
     FROM links l JOIN intent_docs d ON d.id = l.doc_id
     WHERE ${where} ORDER BY l.doc_id, l.target`,
  );
  return rows.filter(r => files.some(f => coversPath(r.target_kind, r.target, f)));
}

function docsCovering(db: Db, files: readonly string[]): string[] {
  return [...new Set(linksFor(db, files).map(r => r.doc_id))];
}

/** 파일들에 걸린 stale 연결. hash는 알림 중복을 막는 데 쓰는 "이번 stale의 식별값"이다. */
interface StaleLink {
  docId: string;
  target: string;
  title: string;
  hash: string;
}

function staleLinksFor(db: Db, files: readonly string[], kind: 'rules' | 'topic' = 'rules'): StaleLink[] {
  return linksFor(db, files, kind)
    .filter(r => r.state === 'stale')
    .map(r => ({ docId: r.doc_id, target: r.target, title: r.title, hash: `${r.reviewed_hash ?? ''}` }));
}

/** 파일마다 싣는 바뀐 이름 수 */
const CHANGED_NAMES = 3;

/**
 * 알림에 실은 stale 연결들의 바뀐 곳 한 줄. 여러 문서가 같은 파일을 걸어도 이름은 한 번만 적는다. 댈 것이 없으면 빈 목록.
 * 덧붙이는 정보라, 구하지 못해도(검토 기록이 병합 충돌로 깨짐 등) 알림은 그대로 나간다
 */
function changedNote(ctx: PushContext, links: readonly StaleLink[], files: readonly string[]): string[] {
  let changed: ReturnType<typeof changedParts>;
  try {
    changed = changedParts(ctx.db, ctx.paths.root, ctx.paths.reviews, links, files, NOTICE_ITEMS_MAX);
  } catch {
    return [];
  }
  if (!changed.parts.length) return [];
  const items = changed.parts.map(({ of, names }) => {
    const more = names.length - CHANGED_NAMES;
    return `${of}: ${names.length ? names.slice(0, CHANGED_NAMES).join(', ') : ctx.t('push.changedOutside')}${more > 0 ? ` ${ctx.t('cli.andMore', { count: more })}` : ''}`;
  });
  if (changed.more) items.push(ctx.t('cli.andMore', { count: changed.more }));
  return [ctx.t('push.changedParts', { items: items.join('; ') })];
}

/** 파일들의 상수를 본문에서 인용한 문서 중 값이 바뀐 것 (결정·주제 모두). 고칠 문서 경로와, 사람이 승인한 숫자인지(ruled)를 함께 준다 */
function driftLinksFor(db: Db, files: readonly string[]): (StaleLink & { path: string; ruled: boolean })[] {
  return [...linksFor(db, files), ...linksFor(db, files, 'topic')]
    .filter(r => r.state === 'drift')
    .map(r => ({ docId: r.doc_id, target: r.target, title: r.title, hash: `${r.reviewed_hash ?? ''}`, path: r.path, ruled: TYPE_INFO[r.type].needsApproval }));
}

/** 끊긴 연결을 알렸다는 표시. stale의 검토 해시와 겹치지 않는 값이다 */
const BROKEN_MARK = 'broken';

/** 파일들에 걸린 끊긴 연결과 고칠 단서. 고칠 문서 경로(path)를 함께 준다 */
interface BrokenLink extends StaleLink {
  path: string;
  issue: Pick<CoverIssue, 'reason' | 'lang' | 'candidates'>;
}

function brokenLinksFor(db: Db, files: readonly string[], kind: 'rules' | 'topic' = 'rules'): BrokenLink[] {
  return linksFor(db, files, kind)
    .filter(r => r.state === 'broken')
    .map(r => {
      const cover = parseCover(r.target);
      // 끊긴 연결은 대상이 없으므로 이유가 나온다. 판정이 엇갈리면(색인이 먼저 바뀜) 후보 없이 심볼 없음으로 둔다
      const issue = (cover && coverIssue(db, cover)) ?? { reason: 'noSymbol' as const, lang: null, candidates: [] };
      return { docId: r.doc_id, target: r.target, title: r.title, hash: BROKEN_MARK, path: r.path, issue };
    });
}
