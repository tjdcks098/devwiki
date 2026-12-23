// 효과 지표 집계 (M1-PLAN.md §3.1). usage.log 이벤트와 지금의 위키 상태로 계산한다.
import { existsSync, readFileSync } from 'node:fs';
import type { PushMode } from '../config/index.ts';
import { INCIDENT_KINDS, type IncidentKind } from './log.ts';
import { localDate } from '../time.ts';

export interface UsageRecord {
  ts: string;
  type: string;
  [key: string]: unknown;
}

/** 깨진 줄은 건너뛴다 (기록 도중 끊긴 줄 등). */
export function readUsage(file: string): UsageRecord[] {
  if (!existsSync(file)) return [];
  const out: UsageRecord[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as UsageRecord;
      if (typeof e.ts === 'string' && typeof e.type === 'string') out.push(e);
    } catch {
      // 무시
    }
  }
  return out;
}

/**
 * 어떤 시각의 push 모드: 그 시각 이전의 마지막 push 기록이 쓴 모드. 기록이 없으면 undefined다.
 * 대화 기록을 나중에 검토해 사건을 남길 때, 그 일이 관찰 기간이었는지 push 기간이었는지 정하는 데 쓴다.
 */
export function modeAt(records: readonly UsageRecord[], at: Date): PushMode | undefined {
  let found: PushMode | undefined;
  for (const e of records) {
    if (e.type !== 'push' || Date.parse(e.ts) > at.getTime()) continue;
    if (e['mode'] === 'inject' || e['mode'] === 'observe') found = e['mode'];
  }
  return found;
}

/**
 * 기간의 경계를 현지 시각으로 읽는다. 'YYYY-MM-DD' 또는 'YYYY-MM-DDTHH:MM'. 잘못되면 undefined다.
 * 날짜만 준 until은 그날을 포함한다(다음 날 0시). 시각을 준 until은 그 시각 직전까지다.
 * 시각을 받는 이유: 측정 시작이 날짜 경계와 맞지 않을 수 있다(예: 문서 작업이 자정을 넘겨 끝남).
 */
export function parsePeriodBound(value: string, edge: 'since' | 'until'): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(value);
  if (!m) return undefined;
  const [year, month, day] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const hasTime = m[4] !== undefined;
  const [hour, minute] = hasTime ? [Number(m[4]), Number(m[5])] : [0, 0];
  if (hour > 23 || minute > 59) return undefined;
  const d = new Date(year, month, day + (edge === 'until' && !hasTime ? 1 : 0), hour, minute);
  // 2월 30일처럼 넘어간 날짜를 거른다.
  const check = new Date(year, month, day);
  return check.getMonth() === month && check.getDate() === day ? d : undefined;
}

/** 성공 기준(초기값, M1-PLAN.md §3.1). 검증 중에 조정할 수 있다. */
export const THRESHOLDS = { reach: 0.95, linkRate: 0.8, proposalMaxDays: 7 } as const;

export interface ModeStats {
  sessions: number;
  /** 결정이 걸린 파일의 편집 시도 (Edit·Write 도구로 한 것 + 셸 명령으로 바뀐 것) */
  linkedEdits: number;
  /** 셸 명령이 바꾼 파일 수 (사후 감지) */
  shellChanges: number;
  /** 그중 고치기 전에 보여 주지 못한 결정이 걸린 파일 (사각지대) */
  blindEdits: number;
  /** 편집 전에 결정이 노출된 편집 (inject: 차단으로 지금 보여줌 + 이미 보여줌) */
  exposed: number;
  /** AI가 MCP로 그 파일의 컨텍스트를 스스로 조회한 뒤 한 편집 (push 없이 찾아본 기준선) */
  selfLookups: number;
  /** 도달률. 연결된 편집이 없으면 null */
  reach: number | null;
  attaches: number;
  denies: number;
  staleNotices: number;
  stopBlocks: number;
  /** 열린 요청 때문에 막힌 응답 끝 */
  stopBlocksForRequests: number;
  injectedTokens: number;
  tokensPerSession: number | null;
  incidents: Record<IncidentKind, number>;
}

export interface Report {
  since: string | null;
  until: string | null;
  events: number;
  modes: Partial<Record<PushMode, ModeStats>>;
  requests: { added: number; done: number; deferred: number; closedByAi: number; openNow: number; rate: number | null };
  intent: { proposed: number; accepted: number; rejected: number; openRecorded: number; resolvedByAi: number; resolvedByHuman: number };
  pending: { id: string; days: number | null }[];
  stale: number;
  links: { decisions: number; linked: number; rate: number | null };
  human: { guiViews: number; approvals: number; weeks: number; activeWeeks: number };
  hookErrors: number;
  /** 마지막 hook 오류의 날짜(이 PC 시간대)와 첫 줄. 오류 수만으로는 지금도 나는지 알 수 없어 함께 보인다 */
  lastHookError: { day: string; message: string } | null;
  checks: { reach: boolean | null; linkRate: boolean | null; proposals: boolean; humanWeekly: boolean | null };
}

/** 위키의 지금 상태 (usage.log만으로는 알 수 없는 것) */
export interface CurrentState {
  decisions: number;
  linkedDecisions: number;
  proposals: string[];
  stale: number;
  openRequests: number;
}

export interface Period {
  since?: Date;
  until?: Date;
}

const DAY = 24 * 60 * 60 * 1000;

function emptyMode(): ModeStats {
  return {
    sessions: 0, linkedEdits: 0, shellChanges: 0, blindEdits: 0, exposed: 0, selfLookups: 0, reach: null, attaches: 0, denies: 0, staleNotices: 0,
    stopBlocks: 0, stopBlocksForRequests: 0, injectedTokens: 0, tokensPerSession: null,
    incidents: Object.fromEntries(INCIDENT_KINDS.map(k => [k, 0])) as Record<IncidentKind, number>,
  };
}

/** 월요일 시작 주의 첫날(현지 날짜)로 주를 구분한다. */
function weekKey(d: Date): string {
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
  return `${monday.getFullYear()}-${monday.getMonth() + 1}-${monday.getDate()}`;
}

const ratio = (a: number, b: number) => (b > 0 ? a / b : null);

export function computeReport(all: readonly UsageRecord[], current: CurrentState, period: Period, now: Date): Report {
  const inPeriod = (ts: string) => {
    const t = Date.parse(ts);
    return (!period.since || t >= period.since.getTime()) && (!period.until || t < period.until.getTime());
  };
  const events = all.filter(e => inPeriod(e.ts));
  const modes: Partial<Record<PushMode, ModeStats>> = {};
  const sessions: Partial<Record<PushMode, Set<string>>> = {};
  const mode = (m: unknown): ModeStats | undefined => {
    if (m !== 'inject' && m !== 'observe') return undefined;
    return (modes[m] ??= emptyMode());
  };
  // AI가 MCP로 컨텍스트를 조회한 시각 (파일별). 관찰 주간의 "스스로 찾아봄"을 근사하는 데 쓴다.
  const lookups = new Map<string, number[]>();
  for (const e of events) {
    if (e.type === 'context' && e['source'] === 'mcp' && Array.isArray(e['files'])) {
      for (const f of e['files'] as string[]) (lookups.get(f) ?? lookups.set(f, []).get(f)!).push(Date.parse(e.ts));
    }
  }

  const requests = { added: 0, done: 0, deferred: 0, closedByAi: 0, openNow: current.openRequests, rate: null as number | null };
  const intent = { proposed: 0, accepted: 0, rejected: 0, openRecorded: 0, resolvedByAi: 0, resolvedByHuman: 0 };
  const human = { guiViews: 0, approvals: 0, weeks: 0, activeWeeks: 0 };
  const humanWeeks = new Set<string>();
  let hookErrors = 0;
  let lastHookError: { ts: string; message: string } | null = null;

  for (const e of events) {
    switch (e.type) {
      case 'push': {
        const s = mode(e['mode']);
        if (!s) break;
        if (typeof e['session'] === 'string') (sessions[e['mode'] as PushMode] ??= new Set()).add(e['session']);
        if (typeof e['tokens'] === 'number') s.injectedTokens += e['tokens'];
        const action = e['action'];
        if (e['event'] === 'read' && action === 'attach') s.attaches++;
        if (e['event'] === 'after_edit' && action === 'notice') s.staleNotices++;
        if (e['event'] === 'after_edit' && e['via'] === 'shell') {
          s.shellChanges += Array.isArray(e['files']) ? e['files'].length : 0;
          const blind = Array.isArray(e['blind']) ? e['blind'].length : 0;
          const seen = Array.isArray(e['seen']) ? e['seen'].length : 0;
          // 도달률 분모에 넣는다. AI가 스스로 조회했는지는 알 수 없어 세지 않는다.
          // 옛 기록에는 seen이 없고, 이미 본 결정이 걸린 파일도 blind에 들어 있다
          // observe 모드는 보여 준 것이 없으므로 모두 못 보고 고친 것이다
          s.blindEdits += e['mode'] === 'inject' ? blind : blind + seen;
          s.linkedEdits += blind + seen;
          if (e['mode'] === 'inject') s.exposed += seen;
        }
        // 셸 명령은 실행 뒤의 blind·seen으로 이미 세므로 막은 횟수만 더한다
        if (e['event'] === 'before_shell' && action === 'deny') s.denies++;
        if (e['event'] === 'before_edit' && e['linked'] === true) {
          s.linkedEdits++;
          if (action === 'deny') s.denies++;
          // observe 모드는 아무것도 보여주지 않으므로 노출로 세지 않는다. 막지 못하고 붙이기만 한 것은 고친 뒤에 보여(after) 세지 않는다.
          if (e['mode'] === 'inject' && e['exposed'] !== 'after') s.exposed++;
          const file = e['file'];
          if (typeof file === 'string' && (lookups.get(file) ?? []).some(t => t <= Date.parse(e.ts))) s.selfLookups++;
        }
        if (e['event'] === 'stop' && action === 'block') {
          s.stopBlocks++;
          if (Array.isArray(e['requests']) && e['requests'].length) s.stopBlocksForRequests++;
        }
        break;
      }
      case 'incident': {
        const s = mode(e['mode']);
        const kind = e['kind'] as IncidentKind;
        if (s && INCIDENT_KINDS.includes(kind)) s.incidents[kind]++;
        break;
      }
      case 'request':
        if (e['action'] === 'add') requests.added++;
        if (e['action'] === 'done') requests.done++;
        if (e['action'] === 'deferred') requests.deferred++;
        if ((e['action'] === 'done' || e['action'] === 'deferred') && e['by'] === 'ai') requests.closedByAi++;
        if ((e['action'] === 'done' || e['action'] === 'deferred') && e['by'] === 'human') humanWeeks.add(weekKey(new Date(e.ts)));
        break;
      case 'intent':
        if (e['action'] === 'propose') intent.proposed++;
        if (e['action'] === 'open') intent.openRecorded++;
        if (e['action'] === 'accept') intent.accepted++;
        if (e['action'] === 'reject') intent.rejected++;
        if ((e['action'] === 'accept' || e['action'] === 'reject') && (e['source'] === 'gui' || e['source'] === 'cli')) {
          human.approvals++;
          humanWeeks.add(weekKey(new Date(e.ts)));
        }
        break;
      case 'resolve':
        if (e['reviewer'] === 'ai') intent.resolvedByAi += Number(e['count'] ?? 0);
        if (e['reviewer'] === 'human') {
          intent.resolvedByHuman += Number(e['count'] ?? 0);
          humanWeeks.add(weekKey(new Date(e.ts)));
        }
        break;
      case 'gui.view':
        human.guiViews++;
        humanWeeks.add(weekKey(new Date(e.ts)));
        break;
      case 'hook.error':
        hookErrors++;
        if (!lastHookError || e.ts >= lastHookError.ts) lastHookError = { ts: e.ts, message: String(e['message'] ?? '').split('\n')[0]!.slice(0, 160) };
        break;
    }
  }

  for (const [m, s] of Object.entries(modes) as [PushMode, ModeStats][]) {
    s.sessions = sessions[m]?.size ?? 0;
    s.reach = ratio(m === 'inject' ? s.exposed : s.selfLookups, s.linkedEdits);
    s.tokensPerSession = s.sessions ? Math.round(s.injectedTokens / s.sessions) : null;
  }
  requests.rate = ratio(requests.done + requests.deferred, requests.added);

  // 기간 안의 주 수 (사람 사용이 "매주" 있었는지 보기 위해)
  const first = period.since ?? (events[0] ? new Date(events[0].ts) : now);
  const last = period.until && period.until < now ? new Date(period.until.getTime() - 1) : now;
  const weeks = new Set<string>();
  for (let t = first.getTime(); t <= last.getTime(); t += DAY) weeks.add(weekKey(new Date(t)));
  human.weeks = weeks.size;
  human.activeWeeks = [...humanWeeks].filter(w => weeks.has(w)).length;

  // 대기 중인 제안의 나이: 제안 기록(intent propose)의 시각으로 잰다. 기록이 없으면(이 기능 전의 제안) 모른다.
  const proposedAt = new Map(all.filter(e => e.type === 'intent' && e['action'] === 'propose').map(e => [e['id'] as string, Date.parse(e.ts)]));
  const pending = current.proposals.map(id => {
    const at = proposedAt.get(id);
    return { id, days: at === undefined ? null : Math.floor((now.getTime() - at) / DAY) };
  });

  const inject = modes.inject;
  return {
    since: period.since?.toISOString() ?? null,
    until: period.until?.toISOString() ?? null,
    events: events.length,
    modes,
    requests,
    intent,
    pending,
    stale: current.stale,
    links: { decisions: current.decisions, linked: current.linkedDecisions, rate: ratio(current.linkedDecisions, current.decisions) },
    human,
    hookErrors,
    lastHookError: lastHookError && { day: localDate(new Date(lastHookError.ts)), message: lastHookError.message },
    checks: {
      reach: inject?.reach == null ? null : inject.reach >= THRESHOLDS.reach,
      linkRate: current.decisions ? current.linkedDecisions / current.decisions >= THRESHOLDS.linkRate : null,
      proposals: pending.every(p => p.days === null || p.days <= THRESHOLDS.proposalMaxDays),
      humanWeekly: human.weeks ? human.activeWeeks >= human.weeks : null,
    },
  };
}
