// 마일스톤(장기 계획)의 진행 기록과 완료 확정. 만들기·순서 변경은 제안·승인(proposals.ts)으로 하고,
// 여기서는 승인된 마일스톤의 진행만 바꾼다. 진행은 frontmatter의 progress와 본문 끝 "진행 기록" 절에 남긴다.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DevWikiError } from '../errors.ts';
import type { Translate } from '../i18n/index.ts';
import type { WikiPaths } from '../paths.ts';
import { localDate } from '../time.ts';
import type { Db } from '../db/adapter.ts';
import type { IntentDoc, MilestoneInfo, MilestoneProgress } from './model.ts';
import { updateFrontmatter } from './parse.ts';
import { loadDocs } from './store.ts';

function findMilestone(paths: WikiPaths, id: string): IntentDoc & { milestone: NonNullable<IntentDoc['milestone']> } {
  const doc = loadDocs(paths).docs.find(d => d.id === id);
  if (!doc) throw new DevWikiError('intent.notFound', { id });
  if (doc.type !== 'milestone' || !doc.milestone) throw new DevWikiError('milestone.notMilestone', { id });
  if (doc.status !== 'accepted') throw new DevWikiError('milestone.notAccepted', { id, status: doc.status });
  return doc as IntentDoc & { milestone: NonNullable<IntentDoc['milestone']> };
}

/** 본문 끝의 "진행 기록" 절에 한 줄을 더한다. 절이 없으면 맨 끝에 만든다 */
export function appendLog(text: string, heading: string, line: string): string {
  const body = text.replace(/\s+$/, '');
  const marker = `\n## ${heading}\n`;
  const at = body.lastIndexOf(marker);
  // 절이 맨 마지막 절이면 그 끝에 붙인다. 뒤에 다른 절이 있으면(사람이 옮긴 경우) 그 절 끝, 다음 절 앞에 넣는다
  if (at >= 0) {
    const next = body.indexOf('\n## ', at + marker.length);
    if (next < 0) return `${body}\n${line}\n`;
    return `${body.slice(0, next).replace(/\s+$/, '')}\n${line}\n${body.slice(next)}\n`;
  }
  return `${body}\n\n## ${heading}\n\n${line}\n`;
}

function write(paths: WikiPaths, doc: IntentDoc, updates: Record<string, unknown>, log: string | null, t: Translate): void {
  const file = join(paths.root, doc.path);
  let text = updateFrontmatter(readFileSync(file, 'utf8'), updates);
  if (log !== null) text = appendLog(text, t('milestone.logHeading'), log);
  writeFileSync(file, text, 'utf8');
}

export interface MilestoneUpdate {
  /** 무엇이 진행됐는지 한 줄 (필수) */
  note: string;
  /** 완료 기준을 다 채웠다: 사람에게 완료 확정을 요청한다 (review) */
  done?: boolean;
}

/**
 * AI가 진행을 기록한다. 기록하면 예정(planned)이던 마일스톤은 진행 중(active)이 된다.
 * 완료는 바로 끝내지 않고 review로 두어 사람이 확정하게 한다 (DEC-082).
 */
export function updateMilestone(paths: WikiPaths, id: string, input: MilestoneUpdate, t: Translate, now: Date): MilestoneProgress {
  const note = input.note.replace(/\s+/g, ' ').trim();
  if (!note) throw new DevWikiError('milestone.noteRequired');
  const doc = findMilestone(paths, id);
  if (doc.milestone.progress === 'done') throw new DevWikiError('milestone.alreadyDone', { id });
  const progress: MilestoneProgress = input.done ? 'review' : doc.milestone.progress === 'review' ? 'review' : 'active';
  const line = input.done ? t('milestone.logDoneProposed', { date: localDate(now), note }) : t('milestone.logLine', { date: localDate(now), note });
  write(paths, doc, { progress }, `- ${line}`, t);
  return progress;
}

/** 사람이 완료 제안을 확정하거나 되돌린다. 되돌릴 때 이유를 주면 진행 기록에 남긴다 */
export function confirmMilestone(paths: WikiPaths, id: string, accept: boolean, t: Translate, now: Date, reason?: string): MilestoneProgress {
  const doc = findMilestone(paths, id);
  if (doc.milestone.progress !== 'review') throw new DevWikiError('milestone.notReview', { id });
  const today = localDate(now);
  if (accept) {
    write(paths, doc, { progress: 'done', done_at: today }, `- ${t('milestone.logConfirmed', { date: today })}`, t);
    return 'done';
  }
  const why = reason?.replace(/\s+/g, ' ').trim();
  write(paths, doc, { progress: 'active' }, `- ${t('milestone.logReopened', { date: today, reason: why || '-' })}`, t);
  return 'active';
}

export interface MilestoneRow {
  id: string;
  title: string;
  /** 문서 상태 (accepted·proposed) */
  status: string;
  path: string;
  progress: MilestoneProgress;
  order: number | null;
  due: string | null;
  doneAt: string | null;
  body: string;
}

const PROGRESS_RANK: Record<MilestoneProgress, number> = { active: 0, review: 1, planned: 2, done: 3 };

/** 효력 있는(승인·제안) 마일스톤. 진행 중 → 완료 제안 → 예정 → 완료, 그 안에서는 순서·ID 순 */
export function milestoneRows(db: Db): MilestoneRow[] {
  return db
    .all<{ id: string; title: string; status: string; path: string; body: string; plan: string | null }>(
      "SELECT id, title, status, path, body, plan FROM intent_docs WHERE type = 'milestone' AND status IN ('accepted', 'proposed')",
    )
    .map(r => {
      const plan = (r.plan ? JSON.parse(r.plan) : {}) as Partial<MilestoneInfo>;
      return { id: r.id, title: r.title, status: r.status, path: r.path, body: r.body, progress: plan.progress ?? 'planned', order: plan.order ?? null, due: plan.due ?? null, doneAt: plan.doneAt ?? null };
    })
    .sort((a, b) =>
      PROGRESS_RANK[a.progress] - PROGRESS_RANK[b.progress] || (a.order ?? Infinity) - (b.order ?? Infinity) || a.id.localeCompare(b.id));
}

/** brief에 넣을 지금의 마일스톤: 승인된 것 중 진행 중·완료 제안. 없으면 다음 예정 하나 */
export function currentMilestones(db: Db): { rows: MilestoneRow[]; next: boolean } {
  const accepted = milestoneRows(db).filter(m => m.status === 'accepted');
  const current = accepted.filter(m => m.progress === 'active' || m.progress === 'review');
  if (current.length) return { rows: current, next: false };
  const next = accepted.find(m => m.progress === 'planned');
  return { rows: next ? [next] : [], next: true };
}

/** 대체된 마일스톤 ID를 지금 ID로 옮긴다 (요청이 옛 ID를 가리켜도 새 마일스톤 밑에 보이게) */
export function currentMilestoneId(db: Db, id: string): string {
  const seen = new Set<string>();
  let cur = id;
  while (!seen.has(cur)) {
    seen.add(cur);
    const next = db.get<{ id: string }>("SELECT id FROM intent_docs WHERE supersedes = ? AND status = 'accepted'", cur)?.id;
    if (!next) break;
    cur = next;
  }
  return cur;
}
