// AI 도구에 결정을 밀어 넣는 판단 로직 (PLAN.md §5.3, §6). 특정 AI 도구의 입출력 형식은 모른다.
import type { PushMode } from '../config/index.ts';
import type { Db } from '../db/adapter.ts';
import type { Translate } from '../i18n/index.ts';
import { NARRATIVE_TYPES_SQL, parseCover, type CoverTarget } from '../intent/model.ts';
import { coverIssue, coversPath, describeCoverIssue, type CoverIssue } from '../link/links.ts';
import type { WikiPaths } from '../paths.ts';
import { renderFileContext } from '../render/context.ts';
import { loadGlossary } from '../glossary/glossary.ts';
import { estimateTokens } from '../render/text.ts';
import { loadRequests } from '../requests/requests.ts';
import { logUsage } from '../usage/log.ts';
import { updateSession, type SessionState } from './session.ts';
import { currentMilestones } from '../intent/milestones.ts';
import { NAG_DAYS, takeTriageNag } from '../lifecycle/reconfirm.ts';

export interface PushContext {
  paths: WikiPaths;
  db: Db;
  t: Translate;
  mode: PushMode;
  sessionId: string;
  now: Date;
  /** lifecycle.reconfirmDays */
  reconfirmDays: number;
}

/**
 * 판단 결과. observe 모드에서는 kind만 기록하고 text를 돌려주지 않는다 (인터페이스는 아무것도 출력하지 않는다).
 * - inject: 세션 시작 문맥 / attach: 읽은 결과에 붙임 / deny: 편집을 한 번 막음
 * - notice: 편집 후 알림 / block: 응답 끝을 한 번 막음 / none: 할 일 없음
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
  logUsage(ctx.paths.usageLog, { type: 'push', event, action: action.kind, mode: ctx.mode, session: ctx.sessionId, ...tokens, ...extra }, ctx.now);
  return ctx.mode === 'observe' ? { kind: action.kind } : action;
}

function withSession<T>(ctx: PushContext, fn: (state: SessionState) => T): T {
  return updateSession(ctx.paths, ctx.sessionId, fn);
}

/**
 * 세션 시작 시각을 처음 한 번 적는다. 응답 끝의 "이번 세션에 받은 요청" 확인이 이 시각을 기준으로 한다.
 * 세션 시작의 색인 갱신보다 먼저 부른다: 갱신이 시간 초과·잠금 실패로 끝나도 그 세션의 요청 확인이 꺼지지 않게
 */
export function markSessionStarted(ctx: PushContext): void {
  withSession(ctx, state => {
    state.startedAt ??= ctx.now.toISOString();
  });
}

/**
 * 세션 시작: 시작 시각을 기록하고 brief를 주입한다. brief가 비어 있으면(승인된 문서 없음) 주입하지 않는다.
 * resume·compact로 다시 불려도 처음 시작 시각을 유지한다 (그 사이에 받은 요청도 이번 세션의 것이다).
 */
export function onSessionStart(ctx: PushContext, brief: { text: string; docIds: string[] }): PushAction {
  markSessionStarted(ctx);
  if (brief.docIds.length === 0) return decide(ctx, 'session_start', NONE);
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

const contextFor = (ctx: PushContext, file: string, titlesOnly = false) =>
  renderFileContext(ctx.db, ctx.t, [file], { reconfirmDays: ctx.reconfirmDays, now: ctx.now, glossary: loadGlossary(ctx.paths.glossary, ctx.db), titlesOnly });

/**
 * 파일을 읽었을 때: 걸린 결정은 제목만, 주제 요약과 용어는 그대로 붙인다. 같은 내용은 세션당 한 번만.
 * 결정 제목은 `title:ID`로 따로 기억해, 편집 전 차단이 본문을 보여줄 기회를 남긴다
 */
export function onRead(ctx: PushContext, file: string): PushAction {
  const context = contextFor(ctx, file, true);
  if (!context.text) return decide(ctx, 'read', NONE, { file });
  return withSession(ctx, state => {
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

/**
 * 편집·생성 직전: 걸린 결정이 있는데 이번 세션에 아직 보여주지 않았으면 한 번 막고 보여준다.
 * PreToolUse의 허용+주입은 편집 뒤에 보이므로(P0 실측) 편집 전에 보여주려면 막는 수밖에 없다.
 */
export function onBeforeEdit(ctx: PushContext, file: string): PushAction {
  const context = contextFor(ctx, file);
  // 주제 페이지만 걸린 파일은 막지 않는다: 서술은 규칙이 아니다 (DEC-036, PLAN.md §13.5). 요약은 파일을 읽을 때 붙는다.
  if (context.docs.length === 0) return decide(ctx, 'before_edit', NONE, { file });
  return withSession(ctx, state => {
    markShown(state, context.topics);
    // 걸린 결정을 모두 이미 보여줬으면 통과. 도달률 지표를 위해 "연결된 파일인데 이미 노출됨"을 따로 기록한다.
    if (!markShown(state, context.docs)) return decide(ctx, 'before_edit', NONE, { file, linked: true, exposed: 'earlier', docs: context.docIds });
    return decide(ctx, 'before_edit', { kind: 'deny', text: `${context.text}\n\n${ctx.t('push.denyFooter')}` }, { file, linked: true, exposed: 'now', docs: context.docIds });
  });
}

/** 편집 직후 (인덱스 갱신 뒤에 부른다): 바뀐 파일을 기록하고, 이 파일 때문에 새로 stale이 되거나 끊긴 연결을 알린다. */
export function onAfterEdit(ctx: PushContext, file: string, brokenBefore?: ReadonlySet<string>): PushAction {
  return onFilesChanged(ctx, [file], 'edit', brokenBefore);
}

/** 지금 끊긴 연결들 ('문서|대상'). 인덱스 갱신 전에 잡아 두면 이번 편집이 끊은 것과 원래 끊겨 있던 것을 가른다 */
export function brokenKeys(db: Db): Set<string> {
  return new Set(db.all<{ doc_id: string; target: string }>("SELECT doc_id, target FROM links WHERE state = 'broken'").map(r => `${r.doc_id}|${r.target}`));
}

/**
 * 파일이 바뀐 뒤 (인덱스 갱신 뒤에 부른다): 바뀐 파일을 회고 대상으로 기록하고, 새로 stale이 되거나 끊긴 연결을 알린다.
 * 끊김(이름 변경·삭제)은 stale보다 급하다: 그대로 두면 그 코드를 다시 고칠 때 결정이 밀어 넣어지지 않는다 (DEC-055).
 * via가 shell이면 Edit·Write 도구가 아니라 셸 명령이 바꾼 파일이다 (사후 감지). 그중 결정이 걸린 파일은
 * 편집 전에 결정을 보여줄 기회가 없었던 편집이라 blind로 기록한다. 도달률이 이 사각지대를 세게 하기 위해서다.
 */
export function onFilesChanged(ctx: PushContext, files: readonly string[], via: 'edit' | 'shell', brokenBefore?: ReadonlySet<string>): PushAction {
  // 셸 명령은 대부분 파일을 바꾸지 않는다. 그때마다 기록하면 잡음이므로 아무것도 남기지 않는다.
  if (files.length === 0) return NONE;
  const stale = staleLinksFor(ctx.db, files);
  const topicStale = staleLinksFor(ctx.db, files, 'topic');
  const broken = brokenLinksFor(ctx.db, files);
  const topicBroken = brokenLinksFor(ctx.db, files, 'topic');
  const drift = driftLinksFor(ctx.db, files);
  const where = via === 'edit' ? { file: files[0] } : { files, via, blind: files.filter(f => docsCovering(ctx.db, [f]).length > 0) };
  return withSession(ctx, state => {
    for (const file of files) {
      if (!state.changed.includes(file)) state.changed.push(file);
      state.edits.push({ file, at: ctx.now.toISOString() });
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
    const list = (items: StaleLink[]) => capped(ctx.t, items.map(s => `${s.docId} (${s.title}) → ${s.target}`)).join('\n');
    const brokenList = (items: BrokenLink[]) => capped(ctx.t, items.map(b => `${b.docId} (${b.title}) → ${b.target}: ${describeCoverIssue(ctx.t, b.issue)} [${b.path}]`)).join('\n');
    const text = [
      ...(newBroken.length ? [ctx.t('push.brokenNotice', { items: brokenList(newBroken) })] : []),
      ...(newTopicBroken.length ? [ctx.t('push.topicBrokenNotice', { items: brokenList(newTopicBroken) })] : []),
      ...(earlierBroken.length ? [ctx.t('push.brokenEarlierNotice', { items: brokenList(earlierBroken) })] : []),
      ...(fresh.length ? [ctx.t('push.staleNotice', { items: list(fresh) })] : []),
      ...(freshTopics.length ? [ctx.t('push.topicStaleNotice', { items: list(freshTopics) })] : []),
      ...(freshDrift.length ? [ctx.t('push.driftNotice', { items: capped(ctx.t, freshDrift.map(s => `${s.docId} (${s.title}) → ${s.target} [${s.path}]`)).join('\n') })] : []),
    ].join('\n\n');
    // 측정의 stale은 결정만 센다 (DEC-036). 주제 페이지는 topicStale로 따로 남긴다.
    return decide(ctx, 'after_edit', { kind: 'notice', text }, {
      ...where,
      ...(fresh.length ? { stale: fresh.map(s => s.docId) } : {}),
      ...(freshTopics.length ? { topicStale: freshTopics.map(s => s.docId) } : {}),
      ...(newBroken.length ? { broken: newBroken.map(s => s.docId) } : {}),
      ...(newTopicBroken.length ? { topicBroken: newTopicBroken.map(s => s.docId) } : {}),
      ...(earlierBroken.length ? { brokenEarlier: earlierBroken.map(s => s.docId) } : {}),
      ...(freshDrift.length ? { drift: freshDrift.map(s => s.docId) } : {}),
    });
  });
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
 * - 이번 세션에 받은 요청 중 열린 것이 있다 → 처리하거나 보류 사유를 남기게 한다 (PLAN.md §12.1)
 * - 이번 턴에 바꾼 파일이 있다 → 회고를 요청한다 (PLAN.md §6 A)
 * stopActive는 이미 Stop hook 때문에 이어진 응답이라는 뜻이다. 반복 차단을 막기 위해 그때는 통과한다.
 */
export function onStop(ctx: PushContext, stopActive: boolean): PushAction {
  if (stopActive) return decide(ctx, 'stop', NONE, { reason: 'stop-active' });
  return withSession(ctx, state => {
    const since = state.startedAt;
    const requests = since ? loadRequests(ctx.paths).filter(r => r.status === 'open' && r.at >= since) : [];
    const changed = state.changed;
    const reportDue = !!state.reportRequestedAt && !state.reportId && !state.reportNagged;
    // 선별을 오래 미뤘으면 7일에 한 번 막는다 (DEC-084). 막기로 정하면 그 시각을 남기므로 다른 이유로 막을 때 함께 싣는다
    const triage = takeTriageNag({ paths: ctx.paths, db: ctx.db, t: ctx.t, days: ctx.reconfirmDays, now: ctx.now });
    if (requests.length === 0 && changed.length === 0 && !reportDue && !triage) return decide(ctx, 'stop', NONE);
    state.changed = [];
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
  reviewed_hash: string | null;
  title: string;
  path: string;
}

/** rules: 결정 등 규칙 문서 (주제·자료 제외, DEC-036) / topic: 승인된 주제 페이지 */
function linksFor(db: Db, files: readonly string[], kind: 'rules' | 'topic' = 'rules'): LinkRow[] {
  const where = kind === 'rules' ? `d.type NOT IN (${NARRATIVE_TYPES_SQL})` : "d.type = 'topic' AND d.status = 'accepted'";
  const rows = db.all<LinkRow>(
    `SELECT l.doc_id, l.target_kind, l.target, l.state, l.reviewed_hash, d.title, d.path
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

/** 파일들의 상수를 본문에서 인용한 문서 중 값이 바뀐 것 (결정·주제 모두). 고칠 문서 경로를 함께 준다 */
function driftLinksFor(db: Db, files: readonly string[]): (StaleLink & { path: string })[] {
  return [...linksFor(db, files), ...linksFor(db, files, 'topic')]
    .filter(r => r.state === 'drift')
    .map(r => ({ docId: r.doc_id, target: r.target, title: r.title, hash: `${r.reviewed_hash ?? ''}`, path: r.path }));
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
