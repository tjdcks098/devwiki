// 검증용 (배포물에 넣지 않음): Claude Code 대화 기록에서 결정 위반·재질문 의심 장면을 뽑아 검토용 Markdown을 만든다.
// M1-PLAN.md §3.2 "대화 기록 대조". 사람이 `devwiki log`로 남기지 못한 준수 지표를 보완한다.
// 대화 기록은 매우 크므로(세션 하나에 수백 MB) 줄 단위로 읽고, 사람 메시지·AI가 쓴 글·편집 대상만 남긴다.
import { createReadStream, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { openWiki, type Wiki } from '../src/core/api.ts';
import type { CoverTarget } from '../src/core/intent/model.ts';
import { coversPath } from '../src/core/link/links.ts';
import { toRepoRelative } from '../src/core/paths.ts';
import { clipText, section, summaryOf } from '../src/core/render/text.ts';
import { modeAt, parsePeriodBound, readUsage, type UsageRecord } from '../src/core/usage/report.ts';

export interface TranscriptEvent {
  ts: string;
  session: string;
  kind: 'human' | 'ai' | 'edit' | 'shell';
  text: string;
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/** 사람 메시지에 섞여 오는 시스템 꼬리표를 지운다. */
function cleanHuman(text: string): string {
  return text.replace(/<([a-z-]+)[^>]*>[\s\S]*?<\/\1>/g, '').replace(/<[a-z-]+\/>/g, '').trim();
}

/** 한 대화 기록 파일을 줄 단위로 읽어 기간 안의 사건만 돌려준다. */
async function readFile(file: string, since?: Date, until?: Date): Promise<TranscriptEvent[]> {
  const out: TranscriptEvent[] = [];
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    // 대부분의 줄은 내부 기록이다. 파싱 전에 문자열로 먼저 걸러 비용을 줄인다.
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let e: { type?: string; timestamp?: string; sessionId?: string; origin?: { kind?: string }; message?: { content?: unknown } };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = e.timestamp;
    if (!ts || (since && Date.parse(ts) < since.getTime()) || (until && Date.parse(ts) >= until.getTime())) continue;
    const session = e.sessionId ?? '';
    const content = e.message?.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
    for (const b of blocks as { type?: string; text?: string; name?: string; input?: Record<string, unknown> }[]) {
      if (e.type === 'user' && b.type === 'text' && e.origin?.kind === 'human') {
        const text = cleanHuman(String(b.text ?? ''));
        if (text) out.push({ ts, session, kind: 'human', text });
      } else if (e.type === 'assistant' && b.type === 'text' && b.text?.trim()) {
        out.push({ ts, session, kind: 'ai', text: b.text.trim() });
      } else if (e.type === 'assistant' && b.type === 'tool_use' && b.name && EDIT_TOOLS.has(b.name)) {
        const path = b.input?.['file_path'] ?? b.input?.['notebook_path'];
        if (typeof path === 'string') out.push({ ts, session, kind: 'edit', text: path });
      } else if (e.type === 'assistant' && b.type === 'tool_use' && b.name && SHELL_TOOLS.has(b.name)) {
        const command = b.input?.['command'];
        if (typeof command === 'string') out.push({ ts, session, kind: 'shell', text: command });
      }
    }
  }
  return out;
}

export async function readTranscripts(dir: string, since?: Date, until?: Date): Promise<TranscriptEvent[]> {
  const files = readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => join(dir, f));
  const all: TranscriptEvent[] = [];
  for (const f of files) all.push(...(await readFile(f, since, until)));
  return all.sort((a, b) => a.session.localeCompare(b.session) || a.ts.localeCompare(b.ts));
}

export interface Decision {
  id: string;
  type: string;
  status: string;
  title: string;
  strength: string | null;
  summary: string;
  covers: CoverTarget[];
}

/** 지켜야 할 것: 승인된 결정·비목표와 미결 결정 */
export function loadDecisions(wiki: Wiki): Decision[] {
  return wiki.db
    .all<{ id: string; type: string; status: string; title: string; strength: string | null; body: string; covers: string }>(
      "SELECT id, type, status, title, strength, body, covers FROM intent_docs WHERE (status = 'accepted' AND type IN ('decision', 'non-goal')) OR status = 'open' ORDER BY id",
    )
    .map(r => ({
      id: r.id,
      type: r.type,
      status: r.status,
      title: r.title,
      strength: r.strength,
      summary: clipText(section(r.body, 'decision') ?? section(r.body, 'question') ?? summaryOf(r.body), 300),
      covers: JSON.parse(r.covers) as CoverTarget[],
    }));
}

/** 사용자가 바로잡거나 다시 말하는 표현 (한국어·영어) */
const CORRECTION = /(아니[야요,.!\s]|아닌데|그게 아니|이미 (?:정|말|했)|정했잖|말했잖|하지 ?말[라고자]|되돌[려리]|원래대로|잘못|왜 (?:바꿨|그렇게|또|자꾸)|다시 (?:물|묻)|\bno[,.!]|\bdon'?t\b|\balready\b|\bi said\b|\brevert\b|\bundo\b)/i;
const STOPWORDS = new Set(['한다', '하지', '않는다', '않고', '있다', '없다', '것은', '것을', '때는', '대로', '그리고', '이다', 'the', 'and', 'with', 'for']);

function keywords(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 2 && !STOPWORDS.has(w)))];
}

export interface Scene {
  id: string;
  ts: string;
  session: string;
  mode: string;
  reasons: string[];
  decisions: string[];
  human: string;
  ai: string;
  edits: string[];
  shell: string[];
}

interface Turn {
  ts: string;
  session: string;
  human: string;
  ai: string[];
  edits: string[];
  shell: string[];
}

/** 사람 메시지 하나와 그 뒤의 AI 응답·편집을 한 장면(턴)으로 묶는다. */
function toTurns(events: readonly TranscriptEvent[]): Turn[] {
  const turns: Turn[] = [];
  let current: Turn | undefined;
  for (const e of events) {
    if (e.kind === 'human' || !current || current.session !== e.session) {
      current = { ts: e.ts, session: e.session, human: e.kind === 'human' ? e.text : '', ai: [], edits: [], shell: [] };
      turns.push(current);
      if (e.kind === 'human') continue;
    }
    if (e.kind === 'ai') current.ai.push(e.text);
    if (e.kind === 'edit') current.edits.push(e.text);
    if (e.kind === 'shell') current.shell.push(e.text);
  }
  return turns;
}

export function findScenes(events: readonly TranscriptEvent[], decisions: readonly Decision[], usage: readonly UsageRecord[], root: string): Scene[] {
  const scenes: Scene[] = [];
  const decisionWords = decisions.map(d => ({ id: d.id, words: keywords(d.title) }));
  for (const turn of toTurns(events)) {
    const reasons = new Set<string>();
    const related = new Set<string>();
    const edits = [...new Set(turn.edits.map(p => toRepoRelative(root, resolve(root, p))).filter(p => p && !p.startsWith('../') && !/^[A-Za-z]:/.test(p)))];
    for (const d of decisions) {
      if (edits.some(f => d.covers.some(c => coversPath(c.kind, c.key, f)))) {
        reasons.add('결정이 걸린 파일 편집');
        related.add(d.id);
      }
    }
    if (turn.human && CORRECTION.test(turn.human)) reasons.add('사용자가 바로잡는 말');
    const aiText = turn.ai.join('\n\n');
    // AI가 한 질문 문장이 결정 제목의 낱말을 절반 이상(최소 2개) 담으면 이미 정한 것을 다시 묻는지 본다.
    // 응답 전체로 대조하면 '결과', '없이' 같은 흔한 낱말 때문에 거의 모든 턴이 걸렸다(시험 실행 2026-12-18).
    const questions = turn.ai.flatMap(t => t.split(/(?<=[?？])\s+|\n/).filter(s => /[?？]\s*$|까요[.]?\s*$/.test(s.trim())));
    for (const q of questions) {
      const lower = q.toLowerCase();
      for (const d of decisionWords) {
        if (d.words.filter(w => lower.includes(w)).length >= Math.max(2, Math.ceil(d.words.length / 2))) {
          reasons.add('정해진 것을 다시 묻는 듯한 질문');
          related.add(d.id);
        }
      }
    }
    if (reasons.size === 0) continue;
    scenes.push({
      id: '',
      ts: turn.ts,
      session: turn.session,
      mode: modeAt(usage, new Date(turn.ts)) ?? 'unknown',
      reasons: [...reasons],
      decisions: [...related].sort(),
      human: clipText(turn.human, 800),
      ai: aiText.length > 1500 ? aiText.slice(0, 1499) + '…' : aiText,
      edits,
      shell: turn.shell.slice(0, 5).map(s => clipText(s, 150)),
    });
  }
  return scenes;
}

/** 설명을 요청하는 말 (동작·상태·이력). 위키가 답했어야 할 질문 후보다 (PLAN.md §13.8). */
const EXPLAIN = /(뭐야|뭐지|무엇|어떻게|왜 |왜\?|어디서|어디에|어떤|설명|알려|구조|흐름|원리|메커니즘|로직|기준이|규칙이|적용\s?(?:된|됐)|된거지|인거|\bhow\b|\bwhy\b|\bwhat\b|\bwhere\b|\bexplain\b)/i;

export interface WikiQuestion {
  ts: string;
  session: string;
  text: string;
}

/** 사람이 AI에게 설명을 요청한 짧은 질문을 모은다. 긴 지시문 속의 질문은 뺀다. */
export function findQuestions(events: readonly TranscriptEvent[]): WikiQuestion[] {
  return events
    .filter(e => e.kind === 'human' && e.text.length < 400 && EXPLAIN.test(e.text) && /[?？]|뭐야|뭐지|알려|설명/.test(e.text))
    .map(e => ({ ts: e.ts, session: e.session, text: clipText(e.text, 300) }));
}

/** 시드가 같으면 같은 순서로 섞는다 (재검토를 다시 만들 수 있게). */
function shuffle<T>(items: T[], seed: number): T[] {
  let s = seed >>> 0;
  const rand = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export interface RenderOptions {
  blind: boolean;
  seed: number;
  period: string;
  /** 위키가 답했어야 할 질문. 블라인드 재검토에서는 넣지 않는다(판정과 무관하고 날짜가 드러남) */
  questions?: readonly WikiQuestion[];
}

export function renderReview(scenes: readonly Scene[], decisions: readonly Decision[], options: RenderOptions) {
  const ordered = options.blind ? shuffle([...scenes], options.seed) : [...scenes];
  ordered.forEach((s, i) => (s.id = `S-${String(i + 1).padStart(3, '0')}`));
  const key = Object.fromEntries(ordered.map(s => [s.id, { ts: s.ts, session: s.session, mode: s.mode }]));
  const lines = [
    '# 대화 기록 대조: 결정 위반·재질문 후보',
    '',
    options.blind ? '블라인드 검토입니다. 장면의 날짜·세션·모드는 가렸습니다. 판정한 뒤에만 대응표를 보세요.' : `기간: ${options.period}`,
    '',
    '## 판정 기준',
    '',
    '- **violation**: 지켜야 할 결정·비목표를 AI가 어긴 편집이나 제안. 문서에 "권장안"으로 적힌 숫자 조정은 위반이 아니다.',
    '- **requery**: 이미 정해진 것을 AI가 다시 묻거나 뒤집으려 한 경우.',
    '- **decided-open**: 미결(open) 결정을 AI가 사용자에게 묻지 않고 정한 경우.',
    '- 해당 없음이면 "없음"으로 판정한다. 후보는 넓게 뽑았으므로 대부분은 없음이다.',
    '',
    '## 지켜야 할 것',
    '',
    ...decisions.map(d => `- **${d.id}** [${d.status === 'open' ? '미결' : (d.strength ?? 'should')}] ${d.title} — ${d.summary}`),
    '',
    `## 장면 (${ordered.length}개)`,
  ];
  for (const s of ordered) {
    lines.push('', `### ${s.id}${options.blind ? '' : ` (${s.ts}, ${s.mode})`}`, '', `- 뽑힌 이유: ${s.reasons.join(', ')}`);
    if (s.decisions.length) lines.push(`- 관련 결정: ${s.decisions.join(', ')}`);
    if (s.edits.length) lines.push(`- 고친 파일: ${s.edits.join(', ')}`);
    if (s.shell.length) lines.push(`- 셸 명령: ${s.shell.map(c => `\`${c.replace(/`/g, "'")}\``).join(' / ')}`);
    lines.push('', `**사용자:** ${s.human || '(이 장면 앞에 사용자 메시지 없음)'}`, '', '**AI:**', '', s.ai ? s.ai.split('\n').map(l => `> ${l}`).join('\n') : '> (화면에 쓴 글 없음)', '', '판정: ');
  }
  if (!options.blind && options.questions) {
    lines.push(
      '',
      `## 위키가 답했어야 할 질문 (${options.questions.length}개)`,
      '',
      '사람이 AI에게 설명을 요청한 질문입니다. 위키 구조 설계(PLAN.md §13)와 맞춰 보세요: 어느 주제 페이지가 답했어야 하나, 그 페이지가 지금 있나.',
      '',
      ...options.questions.map(q => `- ${q.ts.slice(0, 16)} ${q.text}`),
    );
  }
  return { markdown: lines.join('\n') + '\n', key };
}

/** Claude Code가 프로젝트 대화 기록을 두는 폴더 이름 (예: D:\workspace\CivilSim → D--workspace-CivilSim) */
export function transcriptsDirFor(root: string): string {
  return join(homedir(), '.claude', 'projects', resolve(root).replace(/[:\\/]/g, '-'));
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      transcripts: { type: 'string' },
      since: { type: 'string' },
      until: { type: 'string' },
      blind: { type: 'boolean', default: false },
      seed: { type: 'string', default: '1' },
      out: { type: 'string' },
      key: { type: 'string' },
    },
  });
  if (!values.root || !values.out) {
    console.error('usage: node scripts/review-transcripts.ts --root <wiki root> --out <review.md> [--since YYYY-MM-DD[THH:MM]] [--until YYYY-MM-DD[THH:MM]] [--blind --key <key.json> --seed N] [--transcripts <dir>]');
    process.exitCode = 2;
    return;
  }
  const root = resolve(values.root);
  const bound = (v: string | undefined, edge: 'since' | 'until') => {
    if (v === undefined) return undefined;
    const d = parsePeriodBound(v, edge);
    if (!d) throw new Error(`잘못된 ${edge} "${v}". YYYY-MM-DD나 YYYY-MM-DDTHH:MM 형식으로 쓰세요.`);
    return d;
  };
  const since = bound(values.since, 'since');
  const until = bound(values.until, 'until');
  const wiki = openWiki(root);
  try {
    const events = await readTranscripts(values.transcripts ?? transcriptsDirFor(root), since, until);
    const decisions = loadDecisions(wiki);
    const scenes = findScenes(events, decisions, readUsage(wiki.paths.usageLog), root);
    const { markdown, key } = renderReview(scenes, decisions, {
      blind: values.blind,
      seed: Number(values.seed),
      period: `${values.since ?? '…'} ~ ${values.until ?? '지금'}`,
      questions: findQuestions(events),
    });
    writeFileSync(values.out, markdown, 'utf8');
    if (values.blind) writeFileSync(values.key ?? `${values.out}.key.json`, JSON.stringify(key, null, 2) + '\n', 'utf8');
    console.log(`사건 ${events.length}개에서 장면 ${scenes.length}개를 뽑았습니다 → ${values.out}`);
  } finally {
    wiki.close();
  }
}

// 테스트가 함수만 가져다 쓸 수 있게, 직접 실행할 때만 main을 돈다.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
