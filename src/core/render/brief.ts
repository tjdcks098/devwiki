import type { Db } from '../db/adapter.ts';
import type { Translate } from '../i18n/index.ts';
import { currentMilestones } from '../intent/milestones.ts';
import { NARRATIVE_TYPES_SQL } from '../intent/model.ts';
import { quotedDrift } from '../wiki/refs.ts';
import { topicTree, type TreeNode } from '../wiki/tree.ts';
import type { GuideDecisions } from './fallback.ts';
import { clipText, estimateTokens, section, summaryOf } from './text.ts';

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
  /** 열린 요청 (요청 목록은 DB가 아니라 requests.md에 있어 호출하는 쪽이 넘긴다) */
  openRequests?: readonly { id: string; text: string }[];
  /** 재확인 줄 (재확인함과 선별 대기, lifecycle/reconfirm.ts가 만든다) */
  reconfirm?: readonly string[];
  /** 색인을 아직 한 번도 다 만들지 못했다. 모든 연결이 끊긴 것으로 보이므로 끊김을 싣지 않는다 */
  unindexed?: boolean;
  /** 색인에서 찾지 못한 용어의 코드 이름 (이름이 바뀌었거나 없어짐) */
  missingTerms?: readonly string[];
  /** 설정 점검 줄 (색인되는 describe.exclude 범위 등). stale 절에 붙는다 */
  notices?: readonly string[];
  /** AI 지시 파일(AGENTS.md)의 관리 구역이 이미 제목을 싣는 결정. 그 파일을 읽지 않는 환경이 있어 빼지는 않고 제목만 짧게 한다 */
  inGuide?: GuideDecisions | undefined;
  /** AI 작업 큐 대기 안내 한 줄 (대기가 없으면 없음). 위키가 비어 있어도 보인다: 초기 적재가 그때 필요하다 */
  tasks?: string;
}

/** brief에 나열할 열린 요청 수. 나머지는 개수만 알린다 */
const REQUESTS_TOP = 5;
/** 지금 마일스톤은 방향을 잡는 길잡이라 짧게만 넣는다 (DEC-082) */
const MILESTONES_TOP = 2;
/** 주제 목차가 먼저 쓸 수 있는 몫 (목차 차례에 남은 예산 기준). 나머지는 결정 몫이다 */
const TOPICS_SHARE = 0.6;
/** 지시 파일에도 있는 결정의 제목 길이 */
const GUIDE_TITLE_MAX = 30;

export interface Brief {
  text: string;
  tokens: number;
  /** 예산 때문에 빠진 결정 수 */
  omittedDecisions: number;
  /** 넣은 문서 ID (사용 기록용) */
  docIds: string[];
}

type PartKey = 'vision' | 'nonGoals' | 'goals' | 'milestones' | 'topics' | 'open' | 'requests' | 'tasks' | 'reconfirm' | 'decisions' | 'stale';

interface Part {
  heading: string;
  lines: string[];
}

/**
 * 세션 시작 시 주입하는 brief.
 * 예산은 우선순위(비전 > 비목표 > 미결 결정 > 마일스톤 > 열린 요청 > 작업 큐 > 재확인 > 목표 > stale > 주제 목차 > 결정) 순으로 채운다.
 * 미결 결정은 "임의로 정하지 말 것"이라 비목표 다음으로 중요하고, 열린 요청은 세션이 바뀌어도 남은 일을 기억하게 한다.
 * 보여주는 순서는 아래 `body`에 적은 순서다.
 * 결정은 must를 먼저, 그다음 최근 결정 순이다. 목차와 결정은 제목만 싣는다: 잘린 요약을 붙이면 실리는 수만 준다.
 */
export function renderBrief(db: Db, t: Translate, options: BriefOptions): Brief {
  const byStatus = (status: string, types: string, order: string) =>
    db.all<DocRow>(`SELECT id, type, title, body, strength, decided_at FROM intent_docs WHERE status = '${status}' AND type IN (${types}) ORDER BY ${order}`);
  const vision = byStatus('accepted', "'vision'", 'id')[0];
  const nonGoals = byStatus('accepted', "'non-goal'", 'id');
  const goals = byStatus('accepted', "'goal'", 'id');
  const decisions = byStatus('accepted', "'decision'", "strength = 'must' DESC, decided_at DESC, id DESC");
  const open = byStatus('open', "'decision'", 'id');
  const requests = options.openRequests ?? [];
  const milestones = currentMilestones(db);
  const stale = db.all<{ doc_id: string; target: string }>(
    `SELECT l.doc_id, l.target FROM links l JOIN intent_docs d ON d.id = l.doc_id
     WHERE l.state = 'stale' AND d.type NOT IN (${NARRATIVE_TYPES_SQL}) ORDER BY l.doc_id, l.target`,
  );

  // 끊긴 연결은 그 코드를 고칠 때 결정이 보이지 않아 stale보다 급하다 (DEC-055). 세션 밖에서 고치거나 합쳐 끊긴 것은 알릴 자리가 여기뿐이다.
  // 이어진 적이 있는 것만이다: 앞으로 만들 자리에 건 연결(비목표 등, DEC-179)은 검토한 해시가 없고, 고칠 것도 없다
  const broken = options.unindexed ? [] : db.all<{ doc_id: string; target: string }>(
    `SELECT l.doc_id, l.target FROM links l JOIN intent_docs d ON d.id = l.doc_id
     WHERE l.state = 'broken' AND l.reviewed_hash IS NOT NULL AND l.source != 'value' AND d.type NOT IN (${NARRATIVE_TYPES_SQL}) ORDER BY l.doc_id, l.target`,
  );

  // 주제 목차 (PLAN.md §13.6): 제목만. 전문은 wiki_page로 읽는다.
  const topics = topicTree(
    db.all<{ id: string; title: string; parent: string | null }>("SELECT id, title, parent FROM intent_docs WHERE type = 'topic' AND status = 'accepted'"),
  );

  const head = [`# ${t('brief.title')}`, '', t('brief.rule')];
  if (!vision && nonGoals.length + goals.length + decisions.length + open.length + requests.length + topics.length + milestones.rows.length === 0) {
    const text = [...head, '', t('brief.empty'), ...(options.tasks ? ['', options.tasks] : [])].join('\n');
    return { text, tokens: estimateTokens(text), omittedDecisions: 0, docIds: [] };
  }

  const docLine = (d: DocRow) => `- ${d.id} ${d.title}`;
  const inGuide = (d: DocRow) => !!options.inGuide?.titles.has(`${d.id} ${d.title}`) && d.title.length > GUIDE_TITLE_MAX;
  const decisionLine = (d: DocRow) => {
    // 제목이 결정 한 문장이라 자르면 뜻이 뒤집힐 수 있다. 전체 제목이 지시 파일에 있는 것만 자른다
    if (inGuide(d)) return `- ${d.id} [${d.strength ?? 'should'}] ${clipText(d.title, GUIDE_TITLE_MAX)}`;
    return `- ${d.id} [${[d.strength ?? 'should', d.decided_at].filter(Boolean).join(' · ')}] ${d.title}`;
  };
  const openLine = (d: DocRow) => {
    const question = section(d.body, 'question');
    return `- ${d.id} ${d.title}${question ? ` — ${clipText(question, 70)}` : ''}`;
  };

  const parts: Record<PartKey, Part> = {
    vision: { heading: `## ${t('brief.vision')}`, lines: [] },
    nonGoals: { heading: `## ${t('brief.nonGoals')}`, lines: [] },
    goals: { heading: `## ${t('brief.goals')}`, lines: [] },
    milestones: { heading: `## ${t(milestones.next ? 'brief.milestoneNext' : 'brief.milestones')}`, lines: [] },
    topics: { heading: `## ${t('brief.topics')}`, lines: [] },
    open: { heading: `## ${t('brief.open')}`, lines: [] },
    requests: { heading: `## ${t('brief.requests')}`, lines: [] },
    tasks: { heading: `## ${t('brief.tasks')}`, lines: [] },
    reconfirm: { heading: `## ${t('brief.reconfirm')}`, lines: [] },
    decisions: { heading: `## ${t('brief.decisions')}`, lines: [] },
    stale: { heading: `## ${t('brief.stale')}`, lines: [] },
  };
  const footer = (omitted: number) => ['', ...(decisions.some(inGuide) ? [t('brief.inGuide', { file: options.inGuide!.file })] : []), ...(omitted ? [t('brief.omitted', { count: omitted })] : []), t('brief.tools')].join('\n');

  // 고정 부분과 꼬리말(빠진 결정 안내가 들어갈 자리 포함)의 토큰을 먼저 잡아 둔다.
  let used = estimateTokens(head.join('\n')) + estimateTokens(footer(decisions.length));
  const docIds: string[] = [];
  const add = (key: PartKey, line: string, id?: string, limit = options.tokens): boolean => {
    // 줄바꿈까지 센다. 짧은 줄이 수십 개면 줄바꿈만으로 예산을 넘는다
    const cost = estimateTokens(`${line}\n`) + (parts[key].lines.length === 0 ? estimateTokens(parts[key].heading) + 1 : 0);
    if (used + cost > limit) return false;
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
  for (const d of open) add('open', openLine(d), d.id);
  // 예산 우선순위는 미결 결정 다음, 요청 앞이다. 보이는 자리는 목표 아래다 (DEC-082)
  for (const m of milestones.rows.slice(0, MILESTONES_TOP)) {
    const meta = [t(`brief.progress.${m.progress}`), m.due ? t('brief.due', { date: m.due }) : null].filter(Boolean).join(' · ');
    const summary = clipText(summaryOf(m.body), 70);
    add('milestones', `- ${m.id} [${meta}] ${m.title}${summary && summary !== m.title ? ` — ${summary}` : ''}`, m.id);
  }
  if (milestones.rows.length > MILESTONES_TOP) add('milestones', `- ${t('cli.andMore', { count: milestones.rows.length - MILESTONES_TOP })}`);
  for (const r of requests.slice(0, REQUESTS_TOP)) add('requests', `- ${r.id} ${clipText(r.text, 100)}`);
  if (requests.length > REQUESTS_TOP) add('requests', `- ${t('cli.andMore', { count: requests.length - REQUESTS_TOP })}`);
  if (options.tasks) add('tasks', options.tasks);
  // 재확인은 요청 다음이다. 사람이 판단할 것이라 짧게(reconfirmTop개) 넣고 나머지는 검토 탭에서 본다 (DEC-084)
  for (const line of options.reconfirm ?? []) add('reconfirm', line);
  for (const d of goals) add('goals', docLine(d), d.id);
  for (const b of broken.slice(0, options.staleTop)) add('stale', `- ${b.doc_id} → ${b.target} (${t('brief.broken')})`);
  for (const s of stale.slice(0, options.staleTop)) add('stale', `- ${s.doc_id} → ${s.target}`);
  for (const d of quotedDrift(db, true).slice(0, options.staleTop)) add('stale', `- ${d.docId} → ${d.target} (${t('resolve.drift')})`);
  for (const n of options.notices ?? []) add('stale', n);
  if (options.missingTerms?.length) add('stale', t('brief.termsMissing', { n: options.missingTerms.length, names: options.missingTerms.slice(0, 10).map(c => `\`${c}\``).join(', ') }));
  // 목차는 결정보다 먼저 채운다. 결정이 많으면 예산이 결정으로 다 차서 목차가 아예 빠졌다(W5에서 DevWiki 결정 40개로 확인).
  // 대신 몫을 정해 둔다. 주제가 많으면 거꾸로 목차가 다 써서 결정이 하나도 안 실렸다(주제 46개인 위키).
  const toc: { id: string; line: string; depth: number }[] = [];
  const walk = (nodes: TreeNode[], depth: number) => {
    for (const n of nodes) {
      toc.push({ id: n.id, line: `${'  '.repeat(depth)}- ${n.id} ${n.title}`, depth });
      walk(n.children, depth + 1);
    }
  };
  walk(topics, 0);
  // 넘치면 하위 주제부터 빠지게 얕은 단계부터 넣고, 보이는 순서는 트리로 되돌린다. 빠진 수를 알리는 줄의 자리는 먼저 잡아 둔다
  const waiting = [...toc].sort((a, b) => a.depth - b.depth);
  const more = (count: number) => `- ${t('brief.topicsMore', { count })}`;
  const moreCost = toc.length ? estimateTokens(`${more(toc.length)}\n`) : 0;
  used += moreCost;
  const fillTopics = (limit: number) => {
    while (waiting.length && add('topics', waiting[0]!.line, waiting[0]!.id, limit)) waiting.shift();
  };
  fillTopics(used + Math.floor((options.tokens - used) * TOPICS_SHARE));
  if (!waiting.length || !parts.topics.lines.length) used -= moreCost;
  // 한 줄도 못 넣었으면 수만이라도 알린다. 말없이 빠지면 wiki_page를 쓸 단서가 없다
  if (waiting.length && !parts.topics.lines.length) add('topics', more(waiting.length));
  let shown = 0;
  for (const d of decisions) if (add('decisions', decisionLine(d), d.id)) shown++;
  // 결정이 적어 남은 자리는 목차가 마저 쓴다
  fillTopics(options.tokens);
  if (parts.topics.lines.length) {
    const left = new Set(waiting);
    parts.topics.lines = [...toc.filter(x => !left.has(x)).map(x => x.line), ...(left.size ? [more(left.size)] : [])];
  }

  const body = (['vision', 'nonGoals', 'goals', 'milestones', 'topics', 'open', 'requests', 'tasks', 'reconfirm', 'decisions', 'stale'] as const)
    .filter(k => parts[k].lines.length)
    .flatMap(k => ['', parts[k].heading, ...parts[k].lines]);
  const text = [...head, ...body, footer(decisions.length - shown)].join('\n');
  return { text, tokens: estimateTokens(text), omittedDecisions: decisions.length - shown, docIds };
}
