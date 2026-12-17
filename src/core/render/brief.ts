import type { Db } from '../db/adapter.ts';
import type { Translate } from '../i18n/index.ts';
import { clipText, estimateTokens, summaryOf } from './text.ts';

interface DocRow {
  id: string;
  type: string;
  title: string;
  body: string;
  strength: string | null;
  decided_at: string | null;
}

export interface BriefOptions {
  /** 대략적인 토큰 예산 */
  tokens: number;
  /** 나열할 stale 연결 수 */
  staleTop: number;
}

export interface Brief {
  text: string;
  tokens: number;
  /** 예산 때문에 빠진 결정 수 */
  omittedDecisions: number;
  /** 넣은 문서 ID (사용 기록용) */
  docIds: string[];
}

interface Part {
  heading: string;
  lines: string[];
}

/**
 * 세션 시작 시 주입하는 brief. 우선순위(비전 > 비목표 > 목표 > stale > 결정) 순으로 예산을 채우고,
 * 보여줄 때는 비전 > 비목표 > 목표 > 결정 > stale 순으로 놓는다 (PLAN.md §5.2, §6 C).
 * 결정은 must를 먼저, 그다음 최근 결정 순이다.
 */
export function renderBrief(db: Db, t: Translate, options: BriefOptions): Brief {
  const accepted = (types: string, order: string) =>
    db.all<DocRow>(`SELECT id, type, title, body, strength, decided_at FROM intent_docs WHERE status = 'accepted' AND type IN (${types}) ORDER BY ${order}`);
  const vision = accepted("'vision'", 'id')[0];
  const nonGoals = accepted("'non-goal'", 'id');
  const goals = accepted("'goal'", 'id');
  const decisions = accepted("'decision'", "strength = 'must' DESC, decided_at DESC, id DESC");
  const stale = db.all<{ doc_id: string; target: string }>("SELECT doc_id, target FROM links WHERE state = 'stale' ORDER BY doc_id, target");

  const head = [`# ${t('brief.title')}`, '', t('brief.rule')];
  if (!vision && nonGoals.length + goals.length + decisions.length === 0) {
    const text = [...head, '', t('brief.empty')].join('\n');
    return { text, tokens: estimateTokens(text), omittedDecisions: 0, docIds: [] };
  }

  const docLine = (d: DocRow) => `- ${d.id} ${d.title}`;
  const decisionLine = (d: DocRow) => {
    // brief는 훑어보는 용도라 짧게 자른다. 자세한 내용은 파일 컨텍스트가 준다.
    const summary = clipText(summaryOf(d.body), 70);
    const meta = [d.strength ?? 'should', d.decided_at].filter(Boolean).join(' · ');
    return `- ${d.id} [${meta}] ${d.title}${summary && summary !== d.title ? ` — ${summary}` : ''}`;
  };

  const parts: Record<'vision' | 'nonGoals' | 'goals' | 'decisions' | 'stale', Part> = {
    vision: { heading: `## ${t('brief.vision')}`, lines: [] },
    nonGoals: { heading: `## ${t('brief.nonGoals')}`, lines: [] },
    goals: { heading: `## ${t('brief.goals')}`, lines: [] },
    decisions: { heading: `## ${t('brief.decisions')}`, lines: [] },
    stale: { heading: `## ${t('brief.stale')}`, lines: [] },
  };
  const footer = (omitted: number) => ['', ...(omitted ? [t('brief.omitted', { count: omitted })] : []), t('brief.tools')].join('\n');

  // 고정 부분과 꼬리말(빠진 결정 안내가 들어갈 자리 포함)의 토큰을 먼저 잡아 둔다.
  let used = estimateTokens(head.join('\n')) + estimateTokens(footer(decisions.length));
  const docIds: string[] = [];
  const add = (key: keyof typeof parts, line: string, id?: string): boolean => {
    const cost = estimateTokens(line) + (parts[key].lines.length === 0 ? estimateTokens(parts[key].heading) + 1 : 0);
    if (used + cost > options.tokens) return false;
    used += cost;
    parts[key].lines.push(line);
    if (id) docIds.push(id);
    return true;
  };

  if (vision) {
    add('vision', vision.title, vision.id);
    const summary = clipText(summaryOf(vision.body), 300);
    if (summary && summary !== vision.title) add('vision', summary);
  }
  for (const d of nonGoals) add('nonGoals', docLine(d), d.id);
  for (const d of goals) add('goals', docLine(d), d.id);
  for (const s of stale.slice(0, options.staleTop)) add('stale', `- ${s.doc_id} → ${s.target}`);
  let shown = 0;
  for (const d of decisions) if (add('decisions', decisionLine(d), d.id)) shown++;

  const body = (['vision', 'nonGoals', 'goals', 'decisions', 'stale'] as const)
    .filter(k => parts[k].lines.length)
    .flatMap(k => ['', parts[k].heading, ...parts[k].lines]);
  const text = [...head, ...body, footer(decisions.length - shown)].join('\n');
  return { text, tokens: estimateTokens(text), omittedDecisions: decisions.length - shown, docIds };
}
