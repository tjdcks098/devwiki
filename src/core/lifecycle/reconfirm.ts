// 결정 수명 관리 (DEC-084, PLAN.md §7). 결정·목표·비목표가 지금도 맞는지 다시 묻는 시점과 기록을 다룬다.
// - 최근에 쓰인 결정: 쓸 때 파일 문맥에 확인일과 "지금 흐름과 맞는지 보라"를 붙인다(render/context.ts). 주기적으로 묻지 않는다.
// - 안 쓰인 결정: 주기가 지나면 AI 선별 후보가 된다. AI가 흐름 요약을 보고 고른 것만 재확인함으로 간다.
// - 새 영역(glob 연결, 결정 이후 생긴 디렉터리): must는 재확인함, should는 참고로만 알린다.
// 후보·쓰임·새 영역은 매번 계산한다. 선별 결과·재확인함·사람 확인을 기다리는 AI 기록만 .devwiki/reconfirm.yaml에 둔다.
import { existsSync, readFileSync } from 'node:fs';
import { isMap, parseYaml, updateFile, writeFileAtomic } from '../fsx.ts';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { pathsMatcher } from '../code/files.ts';
import { ancestors } from '../code/indexer.ts';
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import type { Translate } from '../i18n/index.ts';
import { updateDocFile } from '../intent/doclog.ts';
import { currentMilestones } from '../intent/milestones.ts';
import { coverScope, TYPE_INFO, type Applicability, type CoverTarget, type DocType } from '../intent/model.ts';
import { coversPath } from '../link/links.ts';
import type { WikiPaths } from '../paths.ts';
import { clipText, summaryOf } from '../render/text.ts';
import { loadRequests } from '../requests/requests.ts';
import { localDate } from '../time.ts';
import { git } from '../wiki/page.ts';

const LIFECYCLE_TYPES = (Object.keys(TYPE_INFO) as DocType[]).filter(k => TYPE_INFO[k].lifecycle);
const LIFECYCLE_SQL = LIFECYCLE_TYPES.map(k => `'${k}'`).join(', ');
/** AI 선별 한 번에 보여 줄 후보 수. 결정 한 줄이 약 120토큰이라 50개면 약 6k다 */
export const TRIAGE_BATCH = 50;
/** AI가 연속으로 고르지 않으면 사람에게 올리는 횟수 (must만) */
export const FLOOR_SKIPS = 3;
/** 주기가 지난 뒤 이만큼 선별하지 않으면 응답 끝에서 한 번 막는다. 막은 뒤에도 이만큼은 다시 막지 않는다 */
export const NAG_DAYS = 7;

export type ReconfirmTrigger = 'triage' | 'use' | 'floor' | 'new_area' | 'human';

export interface QueueItem {
  doc: string;
  trigger: ReconfirmTrigger;
  reason: string;
  at: string;
  by: 'ai' | 'program' | 'human';
  /** 새 영역 디렉터리 (new_area만) */
  area?: string;
  /** 사람이 수정을 요청함. 다음 brief로 AI에게 넘긴다 */
  revise?: { reason: string; at: string; /** 요청할 때 이미 기다리던 대체 제안들. 이 요청에 답한 것이 아니다 */ pending?: string[] };
  /** 수정을 요청한 뒤 AI가 올려 승인을 기다리는 대체 제안. 파일에 적지 않고 볼 때 찾는다 */
  proposal?: { id: string; title: string };
}

export type AiAction = 'keep' | 'applies' | 'excepts';

/** 사람 확인을 기다리는 AI 기록 (AI가 stale을 해소할 때와 같은 방식) */
export interface AiRecord {
  doc: string;
  action: AiAction;
  note: string;
  at: string;
  /** keep: 되돌릴 때 쓸 이전 확인일 */
  prev?: string | null;
  area?: string;
  /** applies/excepts: 되돌릴 때 되살릴, AI 기록 전의 그 영역 판단(없었으면 null) */
  prevArea?: Applicability | null;
}

interface State {
  triage: Record<string, { at: string; skips: number }>;
  queue: QueueItem[];
  ai: AiRecord[];
  nagged_at?: string;
}

export interface LifecycleCtx {
  paths: WikiPaths;
  db: Db;
  t: Translate;
  /** 재확인 주기(일), lifecycle.reconfirmDays */
  days: number;
  now: Date;
}

interface LifeDoc {
  id: string;
  type: string;
  title: string;
  body: string;
  path: string;
  strength: string | null;
  decided_at: string | null;
  last_confirmed: string | null;
  applicability: string | null;
}

const statePath = (paths: WikiPaths) => join(paths.dir, 'reconfirm.yaml');

/** 상태 파일을 잠근 동안 읽고 고치고 쓴다 (DEC-093) */
const locked = <T>(ctx: LifecycleCtx, fn: () => T): T => updateFile(statePath(ctx.paths), fn);

function loadState(paths: WikiPaths): State {
  const file = statePath(paths);
  const empty: State = { triage: {}, queue: [], ai: [] };
  if (!existsSync(file)) return empty;
  const lists = (d: Partial<State>) => [d.queue ?? [], d.ai ?? []].every(x => Array.isArray(x) && x.every(isMap));
  const data = parseYaml(file, readFileSync(file, 'utf8'), lists) as Partial<State> | null;
  return { triage: data?.triage ?? {}, queue: data?.queue ?? [], ai: data?.ai ?? [], ...(data?.nagged_at ? { nagged_at: String(data.nagged_at) } : {}) };
}

function saveState(ctx: LifecycleCtx, state: State): void {
  // 효력이 끝난(대체·폐기) 문서의 항목은 지운다
  const live = new Set(lifeDocs(ctx.db).map(d => d.id));
  const clean: State = {
    triage: Object.fromEntries(Object.entries(state.triage).filter(([id]) => live.has(id))),
    queue: state.queue.filter(q => live.has(q.doc)),
    ai: state.ai.filter(a => live.has(a.doc)),
    ...(state.nagged_at ? { nagged_at: state.nagged_at } : {}),
  };
  writeFileAtomic(statePath(ctx.paths), `# ${ctx.t('reconfirm.fileHeader')}\n${stringify(clean)}`);
}

function lifeDocs(db: Db): LifeDoc[] {
  return db.all<LifeDoc>(
    `SELECT id, type, title, body, path, strength, decided_at, last_confirmed, applicability FROM intent_docs
     WHERE status = 'accepted' AND type IN (${LIFECYCLE_SQL}) ORDER BY id`,
  );
}

function lifeDoc(db: Db, id: string): LifeDoc {
  const d = lifeDocs(db).find(x => x.id === id);
  if (!d) throw new DevWikiError('reconfirm.notLifecycle', { id });
  return d;
}

const dayMs = 86_400_000;
const daysBetween = (from: string, to: string) => Math.floor((Date.parse(to) - Date.parse(from)) / dayMs);
const addDays = (day: string, n: number) => new Date(Date.parse(day) + n * dayMs).toISOString().slice(0, 10);
const baseDay = (d: LifeDoc) => d.last_confirmed ?? d.decided_at;
const applicabilityOf = (d: { applicability: string | null }) => (d.applicability ? (JSON.parse(d.applicability) as Applicability[]) : []);

/**
 * 최근 days일 안에 쓰인 결정 ID. 파일 문맥으로 붙었거나 편집 전에 막힌 기록(usage.log), 또는 연결 코드가 git에서 바뀐 것.
 * brief 목록에 나온 것은 세지 않는다 (상위 결정을 매번 나열하므로).
 */
export function usedDocIds(ctx: LifecycleCtx): Set<string> {
  const since = ctx.now.getTime() - ctx.days * dayMs;
  const used = new Set<string>();
  if (existsSync(ctx.paths.usageLog)) {
    for (const line of readFileSync(ctx.paths.usageLog, 'utf8').split('\n')) {
      // 파일 문맥: 읽을 때 붙임(read), 편집이나 셸 명령 전에 막음(before_edit·before_shell), wiki_context_for(context)
      if (!line.includes('"docs":[') || !(/"event":"(?:read|before_edit|before_shell)"/.test(line) || line.includes('"type":"context"'))) continue;
      try {
        const e = JSON.parse(line) as { ts?: string; docs?: unknown };
        if (!e.ts || Date.parse(e.ts) < since || !Array.isArray(e.docs)) continue;
        for (const id of e.docs) if (typeof id === 'string') used.add(id);
      } catch {
        // 깨진 줄은 건너뛴다
      }
    }
  }
  const log = git(ctx.paths.root, ['log', `--since=@${Math.floor(since / 1000)}`, '--relative', '--name-only', '--format=']);
  // 커밋마다 같은 파일이 거듭 나오므로 한 번씩만 본다. 파일·심볼 대상(coversPath와 같은 규칙)은 집합에서 바로 찾고,
  // glob은 후보를 한 번 만든 매처로 대조한다(같은 glob은 한 번).
  // 연결 수 × 바뀐 경로 수로 늘면 연결 1,500개·경로 5,000개에서 1.7초가 걸렸다
  const changed = new Set((log ?? '').split('\n').map(l => l.trim()).filter(Boolean));
  if (changed.size) {
    const links = ctx.db.all<{ doc_id: string; target_kind: CoverTarget['kind']; target: string }>(
      "SELECT doc_id, target_kind, target FROM links WHERE source = 'covers'",
    );
    const anyChanged = pathsMatcher(changed);
    const globHit = new Map<string, boolean>();
    const hit = (kind: CoverTarget['kind'], target: string): boolean => {
      const scope = coverScope(kind, target);
      if (!scope.isGlob) return changed.has(scope.path);
      let found = globHit.get(scope.path);
      if (found === undefined) {
        found = anyChanged(scope.path);
        globHit.set(scope.path, found);
      }
      return found;
    };
    for (const l of links) if (!used.has(l.doc_id) && hit(l.target_kind, l.target)) used.add(l.doc_id);
  }
  return used;
}

/** 결정 이후 생긴 디렉터리. 첫 색인(dirs_baseline) 때 이미 있던 것과 결정한 날에 생긴 것은 옛 영역으로 본다 */
function newDirs(db: Db, decidedAt: string | null): Map<string, string> {
  const baseline = db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'dirs_baseline'")?.value;
  const out = new Map<string, string>();
  if (!decidedAt || !baseline) return out;
  for (const r of db.all<{ path: string; first_seen: string }>('SELECT path, first_seen FROM dirs WHERE first_seen > ?', baseline)) {
    const day = localDate(new Date(r.first_seen));
    if (day > decidedAt) out.set(r.path, day);
  }
  return out;
}

/** 이 파일이 결정의 새 영역에 있으면 그 영역(결정 범위 안에서 가장 위의 새 디렉터리). 판단을 기록한 영역은 뺀다 */
function areaFor(db: Db, doc: { decided_at: string | null; applicability: string | null }, path: string, dirs = newDirs(db, doc.decided_at)): string | null {
  if (!dirs.size) return null;
  const decided = applicabilityOf(doc);
  const area = ancestors(path).find(d => dirs.has(d)) ?? null;
  if (!area) return null;
  return decided.some(a => area === a.area || area.startsWith(`${a.area}/`)) ? null : area;
}

export interface AreaNote {
  doc: string;
  strength: string;
  area: string;
}

/** 파일 문맥용: 이 파일들이 glob으로 걸린 수명 관리 결정의 새 영역에 있는지 */
export function newAreaNotes(db: Db, paths: readonly string[]): AreaNote[] {
  const rows = db.all<{ doc_id: string; target_kind: CoverTarget['kind']; target: string; strength: string | null; decided_at: string | null; applicability: string | null }>(
    `SELECT l.doc_id, l.target_kind, l.target, d.strength, d.decided_at, d.applicability FROM links l JOIN intent_docs d ON d.id = l.doc_id
     WHERE l.target_kind IN ('glob', 'structure') AND l.source = 'covers' AND d.status = 'accepted' AND d.type IN (${LIFECYCLE_SQL})`,
  );
  const out: AreaNote[] = [];
  for (const r of rows) {
    for (const p of paths) {
      if (!coversPath(r.target_kind, r.target, p)) continue;
      const area = areaFor(db, r, p);
      if (area && !out.some(o => o.doc === r.doc_id && o.area === area)) out.push({ doc: r.doc_id, strength: r.strength ?? 'should', area });
    }
  }
  return out;
}

/** must 결정의 새 영역 전부 (재확인함에 계산해 넣는다) */
function mustAreas(db: Db): { doc: string; area: string; since: string }[] {
  const rows = db.all<{ doc_id: string; target_kind: CoverTarget['kind']; target: string; decided_at: string | null; applicability: string | null }>(
    `SELECT l.doc_id, l.target_kind, l.target, d.decided_at, d.applicability FROM links l JOIN intent_docs d ON d.id = l.doc_id
     WHERE l.target_kind IN ('glob', 'structure') AND l.source = 'covers' AND d.status = 'accepted' AND d.strength = 'must' AND d.type IN (${LIFECYCLE_SQL})`,
  );
  const files = db.all<{ path: string }>('SELECT path FROM files').map(f => f.path);
  const out: { doc: string; area: string; since: string }[] = [];
  for (const r of rows) {
    const dirs = newDirs(db, r.decided_at);
    if (!dirs.size) continue;
    for (const f of files) {
      if (!coversPath(r.target_kind, r.target, f)) continue;
      const area = areaFor(db, r, f, dirs);
      if (area && !out.some(o => o.doc === r.doc_id && o.area === area)) out.push({ doc: r.doc_id, area, since: dirs.get(area)! });
    }
  }
  return out;
}

export interface Candidate {
  id: string;
  title: string;
  strength: string;
  base: string | null;
  summary: string;
  /** 이 날부터 선별 대상이었다 */
  dueSince: string;
}

export interface ReconfirmStatus {
  queue: QueueItem[];
  ai: AiRecord[];
  /** AI 선별을 기다리는 안 쓰인 결정 (오래된 것부터) */
  candidates: Candidate[];
}

/** 재확인함·AI 기록·선별 후보를 지금 기준으로 계산한다 */
export function reconfirmStatus(ctx: LifecycleCtx): ReconfirmStatus {
  const state = loadState(ctx.paths);
  const docs = lifeDocs(ctx.db);
  const live = new Set(docs.map(d => d.id));
  const today = localDate(ctx.now);
  const queue = state.queue.filter(q => live.has(q.doc));
  for (const a of mustAreas(ctx.db)) {
    if (!queue.some(q => q.doc === a.doc && q.area === a.area)) queue.push({ doc: a.doc, trigger: 'new_area', reason: '', at: a.since, by: 'program', area: a.area });
  }
  const asked = queue.map(q => {
    const proposal = q.revise && pendingReplacements(ctx.db, q.doc).find(p => !q.revise!.pending?.includes(p.id));
    return proposal ? { ...q, proposal: { id: proposal.id, title: proposal.title } } : q;
  });
  const queued = new Set(queue.map(q => q.doc));
  const due = docs.filter(d => !queued.has(d.id) && baseDay(d) !== null && daysBetween(baseDay(d)!, today) >= ctx.days);
  const used = due.length ? usedDocIds(ctx) : new Set<string>();
  const candidates: Candidate[] = [];
  for (const d of due) {
    if (used.has(d.id)) continue;
    const triaged = state.triage[d.id];
    const dueByBase = addDays(baseDay(d)!, ctx.days);
    // 선별한 뒤 다음 주기가 오기 전에는 다시 묻지 않는다
    if (triaged && triaged.at > baseDay(d)! && daysBetween(triaged.at, today) < ctx.days) continue;
    const dueSince = triaged && triaged.at > baseDay(d)! ? addDays(triaged.at, ctx.days) : dueByBase;
    candidates.push({ id: d.id, title: d.title, strength: d.strength ?? 'should', base: baseDay(d), summary: clipText(summaryOf(d.body), 150), dueSince });
  }
  candidates.sort((a, b) => a.dueSince.localeCompare(b.dueSince) || a.id.localeCompare(b.id, undefined, { numeric: true }));
  return { queue: asked, ai: state.ai.filter(a => live.has(a.doc)), candidates };
}

/** 선별을 오래 미뤘으면 응답 끝에서 막을 후보 수. 막을 때가 아니면 0. 막기로 하면 그 시각을 남긴다 */
export function takeTriageNag(ctx: LifecycleCtx): number {
  return locked(ctx, () => {
    const state = loadState(ctx.paths);
    const today = localDate(ctx.now);
    if (state.nagged_at && daysBetween(state.nagged_at, today) < NAG_DAYS) return 0;
    // 응답마다 불리므로, 주기 + NAG_DAYS보다 오래된 결정이 없으면 usage.log와 git을 읽지 않고 끝낸다
    const old = addDays(today, -(ctx.days + NAG_DAYS));
    if (!lifeDocs(ctx.db).some(d => baseDay(d) !== null && baseDay(d)! <= old)) return 0;
    const { candidates } = reconfirmStatus(ctx);
    if (!candidates.some(c => daysBetween(c.dueSince, today) >= NAG_DAYS)) return 0;
    state.nagged_at = today;
    saveState(ctx, state);
    return candidates.length;
  });
}

/** AI 선별 묶음: 후보 한 줄 목록과 프로그램이 만든 최근 흐름 요약. 후보가 없으면 null */
export function triageBatch(ctx: LifecycleCtx): { text: string; ids: string[] } | null {
  const { candidates } = reconfirmStatus(ctx);
  if (!candidates.length) return null;
  const batch = candidates.slice(0, TRIAGE_BATCH);
  const t = ctx.t;
  const lines = [
    `# ${t('reconfirm.triageTitle', { count: batch.length, total: candidates.length })}`,
    '',
    t('reconfirm.triageRule'),
    '',
    `## ${t('reconfirm.flowTitle', { days: ctx.days })}`,
    ...flowDigest(ctx),
    '',
    `## ${t('reconfirm.candidates')}`,
    ...batch.map(c => `- ${c.id} [${c.strength} · ${t('context.confirmed', { date: c.base ?? '-' })}] ${c.title}${c.summary && c.summary !== c.title ? ` — ${c.summary}` : ''}`),
    '',
    t('reconfirm.triageAsk'),
  ];
  return { text: lines.join('\n'), ids: batch.map(c => c.id) };
}

/** 최근 흐름: 커밋 제목, 새로 정한 결정, 요청, 마일스톤. 판단 근거를 AI의 대화 맥락이 아니라 이 요약으로 고정한다 */
function flowDigest(ctx: LifecycleCtx): string[] {
  const t = ctx.t;
  const since = ctx.now.getTime() - ctx.days * dayMs;
  const sinceDay = localDate(new Date(since));
  const out: string[] = [];
  const commits = (git(ctx.paths.root, ['log', `--since=@${Math.floor(since / 1000)}`, '--format=%s', '-n', '40']) ?? '').split('\n').map(s => s.trim()).filter(Boolean);
  out.push(`- ${t('reconfirm.flowCommits', { count: commits.length })}`, ...commits.map(c => `  - ${clipText(c, 120)}`));
  const decided = ctx.db.all<{ id: string; title: string }>(
    `SELECT id, title FROM intent_docs WHERE status = 'accepted' AND type IN (${LIFECYCLE_SQL}) AND decided_at >= ? ORDER BY decided_at DESC, id DESC LIMIT 20`, sinceDay,
  );
  out.push(`- ${t('reconfirm.flowDecisions', { count: decided.length })}`, ...decided.map(d => `  - ${d.id} ${clipText(d.title, 120)}`));
  const requests = loadRequests(ctx.paths).filter(r => r.status === 'open' || (r.closedAt ?? '') >= sinceDay).slice(-15);
  out.push(`- ${t('reconfirm.flowRequests', { count: requests.length })}`, ...requests.map(r => `  - ${r.id} [${r.status}] ${clipText(r.text, 100)}`));
  const ms = currentMilestones(ctx.db).rows;
  if (ms.length) out.push(`- ${t('reconfirm.flowMilestones')}`, ...ms.map(m => `  - ${m.id} ${m.title}`));
  return out;
}

/**
 * AI 선별 결과. reviewed는 이번에 본 후보 전부, picks는 그중 흐름과 어긋나 보여 사람에게 올릴 것.
 * 고르지 않은 것은 확인일을 바꾸지 않고 다음 주기에 다시 후보가 된다. must를 연속으로 FLOOR_SKIPS번 고르지 않으면 사람에게 올린다.
 */
export function submitTriage(ctx: LifecycleCtx, reviewed: readonly string[], picks: readonly { id: string; reason: string }[]): { picked: number; floor: string[] } {
  const docs = new Map(lifeDocs(ctx.db).map(d => [d.id, d]));
  for (const id of [...reviewed, ...picks.map(p => p.id)]) if (!docs.has(id)) throw new DevWikiError('reconfirm.notLifecycle', { id });
  for (const p of picks) if (!p.reason.trim()) throw new DevWikiError('reconfirm.reasonRequired', { id: p.id });
  return locked(ctx, () => {
    const state = loadState(ctx.paths);
    const today = localDate(ctx.now);
    const pickedIds = new Set(picks.map(p => p.id));
    const floor: string[] = [];
    for (const p of picks) {
      state.triage[p.id] = { at: today, skips: 0 };
      if (!state.queue.some(q => q.doc === p.id && q.trigger !== 'new_area')) state.queue.push({ doc: p.id, trigger: 'triage', reason: oneLine(p.reason), at: today, by: 'ai' });
    }
    for (const id of new Set(reviewed)) {
      if (pickedIds.has(id)) continue;
      const skips = (state.triage[id]?.skips ?? 0) + 1;
      if (docs.get(id)!.strength === 'must' && skips >= FLOOR_SKIPS) {
        floor.push(id);
        state.triage[id] = { at: today, skips: 0 };
        if (!state.queue.some(q => q.doc === id && q.trigger !== 'new_area')) state.queue.push({ doc: id, trigger: 'floor', reason: '', at: today, by: 'program' });
      } else {
        state.triage[id] = { at: today, skips };
      }
    }
    saveState(ctx, state);
    return { picked: picks.length, floor };
  });
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

function logLine(ctx: LifecycleCtx, key: Parameters<Translate>[0], params: Record<string, string> = {}) {
  return { heading: ctx.t('reconfirm.logHeading'), line: `- ${ctx.t(key, { date: localDate(ctx.now), ...params })}` };
}

/** 유지: 확인일을 오늘로 바꾸고 그 결정의 재확인함 항목(새 영역 제외)을 닫는다 */
function confirmKeep(ctx: LifecycleCtx, state: State, d: LifeDoc, note: string, by: 'ai' | 'human'): void {
  updateDocFile(ctx.paths.root, d.path, { last_confirmed: localDate(ctx.now) }, logLine(ctx, by === 'ai' ? 'reconfirm.logKeepAi' : 'reconfirm.logKeep', { note: note || '-' }));
  state.queue = state.queue.filter(q => q.doc !== d.id || q.trigger === 'new_area');
  delete state.triage[d.id];
}

function recordArea(ctx: LifecycleCtx, d: LifeDoc, area: string, applies: boolean, reason: string, by: 'ai' | 'human'): void {
  const clean = area.replace(/\/+$/, '');
  const list = applicabilityOf(d).filter(a => a.area !== clean);
  list.push({ area: clean, applies, reason, at: localDate(ctx.now) });
  updateDocFile(ctx.paths.root, d.path, { applicability: list },
    logLine(ctx, applies ? 'reconfirm.logApplies' : 'reconfirm.logExcepts', { area: clean, note: reason, by: ctx.t(by === 'ai' ? 'reconfirm.byAi' : 'reconfirm.byHuman') }));
}

/**
 * AI가 대화 중 사용자 답이나 쓸 때의 비교 결과를 기록한다 (DEC-084).
 * keep: 확인일 갱신(사람 확인 대기), raise: 흐름과 어긋나 보여 재확인함에 올림, applies/excepts: 새 영역에 적용하는지(사람 확인 대기).
 */
export function aiReconfirm(ctx: LifecycleCtx, id: string, action: 'keep' | 'raise' | AiAction, note: string, area?: string): void {
  const text = oneLine(note);
  if (!text) throw new DevWikiError('reconfirm.noteRequired');
  const d = lifeDoc(ctx.db, id);
  locked(ctx, () => {
    const state = loadState(ctx.paths);
    const today = localDate(ctx.now);
    if (action === 'raise') {
      if (!state.queue.some(q => q.doc === id && q.trigger !== 'new_area')) state.queue.push({ doc: id, trigger: 'use', reason: text, at: today, by: 'ai' });
    } else if (action === 'keep') {
      // AI가 거듭 기록해도 되돌리면 AI 기록 전(사람이 정한 것)으로 가게, 처음 기록의 이전 값을 이어받는다
      const old = state.ai.find(a => a.doc === id && a.action === 'keep');
      state.ai = state.ai.filter(a => a !== old);
      state.ai.push({ doc: id, action, note: text, at: today, prev: old ? (old.prev ?? null) : d.last_confirmed });
      confirmKeep(ctx, state, d, text, 'ai');
    } else {
      if (!area?.trim()) throw new DevWikiError('reconfirm.areaRequired');
      const clean = area.trim().replace(/\/+$/, '');
      const old = state.ai.find(a => a.doc === id && a.area === clean);
      const prevArea = old ? (old.prevArea ?? null) : (applicabilityOf(d).find(a => a.area === clean) ?? null);
      recordArea(ctx, d, clean, action === 'applies', text, 'ai');
      state.ai = state.ai.filter(a => a !== old);
      state.ai.push({ doc: id, action, note: text, at: today, area: clean, prevArea });
    }
    saveState(ctx, state);
  });
}

/** 사람이 유지한다 */
export function keepDecision(ctx: LifecycleCtx, id: string, note = ''): void {
  const d = lifeDoc(ctx.db, id);
  locked(ctx, () => {
    const state = loadState(ctx.paths);
    confirmKeep(ctx, state, d, oneLine(note), 'human');
    saveState(ctx, state);
  });
}

/** 사람이 새 영역에 적용하는지 정한다 */
export function decideArea(ctx: LifecycleCtx, id: string, area: string, applies: boolean, reason: string): void {
  const text = oneLine(reason);
  if (!text) throw new DevWikiError('reconfirm.reasonRequired', { id });
  recordArea(ctx, lifeDoc(ctx.db, id), area, applies, text, 'human');
}

/** 이 문서를 대체하려고 승인을 기다리는 제안들. 최근 것부터 */
const pendingReplacements = (db: Db, id: string) => db.all<{ id: string; title: string }>("SELECT id, title FROM intent_docs WHERE supersedes = ? AND status = 'proposed' ORDER BY id DESC", id);

/** 사람이 수정을 요청한다. 대체 결정을 승인하거나(옛 결정의 효력이 끝남) 사람이 유지로 답할 때까지 brief에 남는다 */
export function requestRevise(ctx: LifecycleCtx, id: string, reason: string): void {
  const text = oneLine(reason);
  if (!text) throw new DevWikiError('reconfirm.reasonRequired', { id });
  const d = lifeDoc(ctx.db, id);
  locked(ctx, () => {
    const state = loadState(ctx.paths);
    const today = localDate(ctx.now);
    const items = state.queue.filter(q => q.doc === id && q.trigger !== 'new_area');
    const pending = pendingReplacements(ctx.db, id).map(p => p.id);
    // 항목마다 새로 만든다. 같은 객체를 나눠 쓰면 yaml에 별칭(&a1)으로 적힌다
    const revise = () => ({ reason: text, at: today, ...(pending.length > 0 && { pending: [...pending] }) });
    if (!items.length) state.queue.push({ doc: id, trigger: 'human', reason: '', at: today, by: 'human', revise: revise() });
    for (const q of items) q.revise = revise();
    updateDocFile(ctx.paths.root, d.path, {}, logLine(ctx, 'reconfirm.logRevise', { note: text }));
    saveState(ctx, state);
  });
}

/** 사람이 폐기한다: 효력이 끝나고 기록으로만 남는다 (사람만, 이유 필수) */
export function retireDecision(ctx: LifecycleCtx, id: string, reason: string): void {
  const text = oneLine(reason);
  if (!text) throw new DevWikiError('reconfirm.reasonRequired', { id });
  const d = lifeDoc(ctx.db, id);
  const today = localDate(ctx.now);
  locked(ctx, () => {
    const state = loadState(ctx.paths);
    updateDocFile(ctx.paths.root, d.path, { status: 'retired', retired_at: today, retired_reason: text }, logLine(ctx, 'reconfirm.logRetire', { note: text }));
    state.queue = state.queue.filter(q => q.doc !== id);
    state.ai = state.ai.filter(a => a.doc !== id);
    delete state.triage[id];
    // 문서 상태가 아직 인덱스에 반영되지 않았으므로 saveState의 정리 대신 직접 쓴다
    writeFileAtomic(statePath(ctx.paths), `# ${ctx.t('reconfirm.fileHeader')}\n${stringify(state)}`);
  });
}

/** 사람이 AI 기록을 확인하거나(accept) 되돌린다. 되돌리면 확인일·적용 기록을 원래대로 돌리고 재확인함에 다시 올린다 */
export function reviewAiRecord(ctx: LifecycleCtx, id: string, action: AiAction, accept: boolean, area?: string): void {
  locked(ctx, () => {
    const state = loadState(ctx.paths);
    const rec = state.ai.find(a => a.doc === id && a.action === action && (action === 'keep' || a.area === area));
    if (!rec) throw new DevWikiError('reconfirm.noAiRecord', { id });
    state.ai = state.ai.filter(a => a !== rec);
    if (!accept) {
      const d = lifeDoc(ctx.db, id);
      const today = localDate(ctx.now);
      if (action === 'keep') {
        updateDocFile(ctx.paths.root, d.path, { last_confirmed: rec.prev ?? undefined }, logLine(ctx, 'reconfirm.logRevertKeep'));
        state.queue.push({ doc: id, trigger: 'use', reason: rec.note, at: today, by: 'ai' });
      } else {
        // AI 기록 전에 사람이 그 영역을 정해 두었으면 그 판단으로 되돌린다
        const rest = applicabilityOf(d).filter(a => a.area !== rec.area);
        if (rec.prevArea) rest.push(rec.prevArea);
        updateDocFile(ctx.paths.root, d.path, { applicability: rest.length ? rest : undefined }, logLine(ctx, 'reconfirm.logRevertArea', { area: rec.area ?? '' }));
      }
    }
    saveState(ctx, state);
  });
}

/** brief에 넣을 재확인 줄: 사람이 수정을 요청한 것 먼저, 그다음 재확인함. 대체 제안이 이미 올라온 것은 사람 차례라 뺀다 (또 제안하게 만든다) */
export function reconfirmBriefLines(status: ReconfirmStatus, t: Translate, top: number): string[] {
  const items = status.queue.filter(q => !q.proposal).sort((a, b) => Number(!!b.revise) - Number(!!a.revise) || a.at.localeCompare(b.at));
  const lines = items.slice(0, top).map(q =>
    q.revise
      ? `- ${q.doc} ${t('reconfirm.briefRevise', { reason: q.revise.reason })}`
      : `- ${q.doc} ${t(`reconfirm.trigger.${q.trigger}`)}${q.area ? ` (${q.area})` : ''}${q.reason ? `: ${clipText(q.reason, 100)}` : ''}`,
  );
  if (items.length > top) lines.push(`- ${t('cli.andMore', { count: items.length - top })}`);
  if (status.candidates.length) lines.push(`- ${t('reconfirm.briefTriage', { count: status.candidates.length })}`);
  return lines;
}
