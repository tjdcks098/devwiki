import { sha1 } from '../code/extract.ts';
import type { Db } from '../db/adapter.ts';
import { withoutLogs } from '../intent/approvals.ts';
import { NARRATIVE_TYPES_SQL, type CoverTarget } from '../intent/model.ts';
import { coversPath } from '../link/links.ts';
import { NEARNESS, type BoundDoc, type Near } from '../link/near.ts';
import type { Translate } from '../i18n/index.ts';
import { termsForFiles, type Glossary } from '../glossary/glossary.ts';
import { newAreaNotes } from '../lifecycle/reconfirm.ts';
import { localDate } from '../time.ts';
import { clipText, section, summaryOf } from './text.ts';

interface LinkRow {
  doc_id: string;
  target_kind: CoverTarget['kind'];
  target: string;
  state: 'ok' | 'stale' | 'broken';
}

interface DocRow {
  id: string;
  status: string;
  title: string;
  body: string;
  strength: string | null;
  decided_at: string | null;
  last_confirmed: string | null;
}

/**
 * 문서 내용의 해시. "이미 보여줬는가"를 이것으로 가른다. 파일 전체로 보면 연결만 고치거나 재확인을 적은 것도 바뀐 것이 되어,
 * 막는 글이 시킨 대로 재확인을 적고 다시 보낸 편집을 같은 본문으로 또 막는다
 */
export const contentHash = (d: Pick<DocRow, 'title' | 'body'> & Partial<Pick<DocRow, 'status' | 'strength'>>): string =>
  sha1([d.status ?? '', d.strength ?? '', d.title, withoutLogs(d.body)].join('\n'));

/** 파일들에 걸린 결정 하나 */
export interface ContextDoc extends BoundDoc {
  hash: string;
  /** 이 결정이 걸린 파일들 */
  files: string[];
  /** 글에 제목만 적었다 */
  titleOnly: boolean;
}

export interface FileContext {
  /** 연결된 문서가 없으면 null */
  text: string | null;
  docIds: string[];
  /**
   * 걸린 문서와 그 내용의 해시. "이미 보여줬는가"는 화면 문구(text)가 아니라 이것으로 판단한다 (A2b dogfooding에서 발견):
   * - text에는 stale 경고가 섞여 있어, 편집으로 stale이 되는 순간 바뀌어 같은 결정을 다시 막게 된다.
   * - 파일 단위로 세면 같은 결정이 걸린 파일마다 또 막힌다. 그래서 결정 단위로 센다.
   */
  docs: ContextDoc[];
  /**
   * 이 파일을 다루는 주제 페이지 (PLAN.md §13.6). 서술이라 규칙인 docs와 따로 센다:
   * 편집을 막는 판단과 측정(docIds)에는 넣지 않고, 이미 보여줬는지만 같은 방식으로 기억한다.
   */
  topics: { id: string; hash: string }[];
  /** 이 파일들에 정의된 코드의 용어. 같은 용어는 세션에 한 번만 보이도록 같은 방식으로 기억한다 */
  terms: { id: string; hash: string }[];
}

/**
 * 파일들에 연결된 결정·스펙. 편집 전에 주입한다 (PLAN.md §5.3, §7.1).
 * 결정·이유·기각된 대안 절을 보여준다. 기각된 대안은 AI가 이미 버린 방안을 다시 꺼내지 않게 하기 위해 넣는다.
 * DB만 읽는다 (hook 지연을 작게 유지하기 위해 Markdown을 다시 읽지 않는다).
 */
// 값 인용 연결(source 'value')은 주입에서 뺀다. 상수 하나를 인용한 문서가 그 파일을 고칠 때마다 주입되면 잡음이고, 값이 바뀌면 따로 알린다(drift).
export interface ContextOptions {
  /** 마지막 확인이 이 일수보다 오래된 결정에 "지금 흐름과 맞는지 보라"를 붙인다 (lifecycle.reconfirmDays, DEC-084) */
  reconfirmDays?: number;
  now?: Date;
  /** 용어집. 주면 그 파일들에 정의된 코드의 말을 붙여, AI가 사용자에게 설명할 때 같은 말을 쓰게 한다 */
  glossary?: Glossary;
  /**
   * 결정을 제목 한 줄씩만 보인다. 읽기 첨부가 쓴다: 읽기만 하는 파일에 결정 본문 수십 KB가 붙지 않게 하고,
   * 본문은 그 파일을 고치기 전(편집 전 차단)에 보인다
   */
  titlesOnly?: boolean;
  /** 이 결정들만 보인다 (본문을 이미 보여준 것을 뺄 때) */
  only?: ReadonlySet<string>;
  /** 이미 보여준 결정·주제·용어인가. 맞으면 뺀다 */
  seen?: (id: string, hash: string) => boolean;
  /** 주제 요약과 용어를 넣지 않는다 */
  rulesOnly?: boolean;
  /**
   * should 결정의 본문에 쓸 글자 수. 합쳐 넘으면 그 결정은 제목만 적는다. 미결과 must는 세지 않고 늘 본문을 넣는다.
   * 결정이 수십 개 걸린 파일에서 막을 때마다 문맥 수만 토큰을 쓰지 않게 한다
   */
  budget?: number;
  /** 고치는 자리와 가까운 결정과 그 까닭 (link/near.ts). 주면 가까운 것부터 본문을 싣고, 여기에 없는 결정은 제목만 적는다 */
  near?: ReadonlyMap<string, Near>;
}

/** 막는 글과 wiki_context_for가 싣는 should 결정 본문의 글자 수. 결정이 수십 개 걸린 파일 하나로 문맥 수만 토큰을 쓰지 않게 한다 (DEC-191, DEC-199) */
export const SHOULD_CHARS_MAX = 7000;

export function renderFileContext(db: Db, t: Translate, paths: readonly string[], options: ContextOptions = {}): FileContext {
  // 주제 페이지 연결은 규칙이 아니라 서술이라 편집 전 주입에서 뺀다 (NARRATIVE_TYPES).
  // 파일·glob·구조 연결은 맞는 파일이 아직 없으면 끊김이지만, 지금 묻는 경로가 거기에 맞으면 바로 그 자리다. 빼면 비목표를 하지 않을 것이
  // 생길 자리에 걸어도(DEC-179) 그것을 어기는 첫 파일을 만들 때 아무것도 보이지 않는다
  const links = db.all<LinkRow>(
    `SELECT l.doc_id, l.target_kind, l.target, l.state FROM links l JOIN intent_docs d ON d.id = l.doc_id
     WHERE (l.state != 'broken' OR l.target_kind != 'symbol') AND l.source != 'value' AND d.type NOT IN (${NARRATIVE_TYPES_SQL})`,
  );
  const byDoc = new Map<string, { files: Set<string>; stale: Set<string>; links: Map<string, BoundDoc['links'][number]> }>();
  for (const path of paths) {
    for (const link of links) {
      if (!coversPath(link.target_kind, link.target, path)) continue;
      const entry = byDoc.get(link.doc_id) ?? { files: new Set(), stale: new Set(), links: new Map() };
      entry.files.add(path);
      entry.links.set(link.target, { kind: link.target_kind, target: link.target });
      if (link.state === 'stale') entry.stale.add(link.target);
      byDoc.set(link.doc_id, entry);
    }
  }
  const unseen = (id: string, hash: string) => !options.seen?.(id, hash);
  const topics = options.rulesOnly ? [] : topicsFor(db, paths).filter(tp => unseen(tp.id, tp.hash));
  const terms = options.glossary && !options.rulesOnly ? termsForFiles(db, options.glossary, paths).filter(x => unseen(`term:${x.code}`, x.entry.term)) : [];
  const termIds = terms.map(x => ({ id: `term:${x.code}`, hash: x.entry.term }));
  if (byDoc.size === 0 && topics.length === 0 && terms.length === 0) return { text: null, docIds: [], docs: [], topics: [], terms: [] };

  const ids = [...byDoc.keys()].filter(id => !options.only || options.only.has(id));
  // 미결 결정을 가장 먼저 보여준다. "임의로 정하지 말라"가 가장 먼저 지켜야 할 제약이기 때문이다.
  const docs = db.all<DocRow>(
    `SELECT id, status, title, body, strength, decided_at, last_confirmed FROM intent_docs
     WHERE status IN ('accepted', 'open') AND id IN (${ids.map(() => '?').join(', ')})
     ORDER BY status = 'open' DESC, strength = 'must' DESC, id`,
    ...ids,
  ).map(d => ({ ...d, hash: contentHash(d) })).filter(d => unseen(d.id, d.hash));
  const near = options.near;
  const rank = (d: DocRow) => NEARNESS.indexOf(near?.get(d.id) ?? 'named');
  if (near) docs.sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open') || rank(a) - rank(b));

  const lines = docs.length ? [`# ${t('context.title')}`, '', t(options.titlesOnly ? 'context.titlesOnly' : 'brief.rule')] : [];
  if (docs.length && options.titlesOnly) lines.push('');
  const today = localDate(options.now ?? new Date());
  const areas = docs.length && !options.titlesOnly ? newAreaNotes(db, paths) : [];
  const overflow: string[] = [];
  const far: string[] = [];
  // 제목이 규칙을 한 문장으로 말하므로(DEC-199) 자르지 않는다. 100자에서 자르면 뒤쪽에 적은 규칙이 사라진다
  const titleLine = (d: DocRow) => `- ${d.id} [${d.status === 'open' ? t('context.openTag') : (d.strength ?? 'should')}] ${d.title}`;
  const titled = new Set<string>();
  let used = 0;
  for (const d of docs) {
    const entry = byDoc.get(d.id)!;
    const start = lines.length;
    const fits = () => {
      if (options.budget === undefined || d.status === 'open' || d.strength === 'must') return;
      const size = lines.slice(start).reduce((n, l) => n + l.length + 1, 0);
      if (used + size <= options.budget) {
        used += size;
        return;
      }
      lines.length = start;
      titled.add(d.id);
      overflow.push(titleLine(d));
    };
    if (options.titlesOnly) {
      const stale = entry.stale.size ? ` ⚠ ${t('context.titleStale', { n: entry.stale.size })}` : '';
      titled.add(d.id);
      lines.push(titleLine(d) + stale);
      continue;
    }
    if (near && !near.has(d.id)) {
      titled.add(d.id);
      far.push(titleLine(d));
      continue;
    }
    if (d.status === 'open') {
      lines.push('', `## ${d.id} [${t('context.openTag')}] ${d.title}`, `${t('context.appliesTo')}: ${[...entry.files].join(', ')}`, `⚠ ${t('context.openWarning')}`);
      const question = section(d.body, 'question');
      const options = section(d.body, 'options');
      const deferral = section(d.body, 'deferral');
      if (question) lines.push(`${t('context.question')}: ${clipText(question, 400)}`);
      if (options) lines.push(`${t('context.options')}: ${clipText(options, 400)}`);
      if (deferral) lines.push(`${t('context.deferral')}: ${clipText(deferral, 200)}`);
      if (!question && !options) lines.push(clipText(d.body.replace(/^#.*$/m, ''), 500));
      fits();
      continue;
    }
    const meta = [
      d.strength ?? 'should',
      d.decided_at && t('context.decided', { date: d.decided_at }),
      d.last_confirmed && t('context.confirmed', { date: d.last_confirmed }),
    ].filter(Boolean).join(' · ');
    lines.push('', `## ${d.id} [${meta}] ${d.title}`, `${t('context.appliesTo')}: ${[...entry.files].join(', ')}`);
    const decision = section(d.body, 'decision');
    const reason = section(d.body, 'reason');
    const rejected = section(d.body, 'rejected');
    if (decision) lines.push(`${t('context.decision')}: ${clipText(decision, 500)}`);
    else lines.push(clipText(d.body.replace(/^#.*$/m, ''), 500));
    if (reason) lines.push(`${t('context.reason')}: ${clipText(reason, 300)}`);
    if (rejected) lines.push(`${t('context.rejected')}: ${clipText(rejected, 300)}`);
    for (const target of entry.stale) lines.push(`⚠ ${t('context.stale', { target })}`);
    const base = d.last_confirmed ?? d.decided_at;
    const age = base ? Math.floor((Date.parse(today) - Date.parse(base)) / 86_400_000) : 0;
    if (options.reconfirmDays && age >= options.reconfirmDays) lines.push(t('context.reconfirmAge', { days: age }));
    for (const a of areas.filter(x => x.doc === d.id)) lines.push(t(a.strength === 'must' ? 'context.newAreaMust' : 'context.newAreaShould', { area: a.area }));
    fits();
  }
  if (overflow.length) lines.push('', t('context.overflow'), ...overflow);
  // 가까운 결정이 하나도 없으면 막지 않으므로, AI가 이 글을 볼 때는 이미 고친 뒤다
  if (far.length) lines.push('', t(near?.size ? 'context.far' : 'context.farOnly'), ...far);
  if (topics.length) {
    lines.push(...(lines.length ? [''] : []), `# ${t('context.topics')}`);
    for (const tp of topics) {
      lines.push('', `## ${tp.id} ${tp.title}`, `${t('context.appliesTo')}: ${tp.files.join(', ')}`);
      if (tp.summary) lines.push(tp.summary);
      for (const target of tp.stale) lines.push(`⚠ ${t('context.topicStale', { target })}`);
    }
    lines.push('', t('context.topicsHint'));
  }
  if (terms.length) {
    lines.push(...(lines.length ? [''] : []), `# ${t('context.terms')}`, ...terms.map(x => `- \`${x.code}\` = ${x.entry.term}${options.titlesOnly ? '' : `: ${x.entry.def}`}`));
  }
  if (!lines.length) return { text: null, docIds: [], docs: [], topics: [], terms: [] };
  return {
    text: lines.join('\n'),
    docIds: docs.map(d => d.id),
    docs: docs.map(d => {
      const on = byDoc.get(d.id)!;
      return { id: d.id, hash: d.hash, open: d.status === 'open', files: [...on.files], links: [...on.links.values()], titleOnly: titled.has(d.id) };
    }),
    topics: topics.map(tp => ({ id: tp.id, hash: tp.hash })),
    terms: termIds,
  };
}

/** 파일들을 다루는 승인된 주제 페이지와 요약(첫 문단). 자료(reference)는 길고 거의 안 바뀌어 주입하지 않는다 (§13.6) */
function topicsFor(db: Db, paths: readonly string[]) {
  // 본문은 걸린 주제만 따로 읽는다. 연결 행마다 주제 본문(수십 KB)을 실으면 연결 많은 주제가 본문을 수백 번 복사해,
  // 편집 전·읽기 hook마다 9ms쯤 들었다
  const rows = db.all<LinkRow & { title: string }>(
    `SELECT l.doc_id, l.target_kind, l.target, l.state, d.title FROM links l JOIN intent_docs d ON d.id = l.doc_id
     WHERE l.state != 'broken' AND l.source != 'value' AND d.type = 'topic' AND d.status = 'accepted' ORDER BY d.id`,
  );
  const byTopic = new Map<string, { id: string; title: string; summary: string; hash: string; files: string[]; stale: string[] }>();
  for (const r of rows) {
    const files = paths.filter(p => coversPath(r.target_kind, r.target, p));
    if (!files.length) continue;
    const entry = byTopic.get(r.doc_id) ?? { id: r.doc_id, title: r.title, summary: '', hash: '', files: [], stale: [] };
    for (const f of files) if (!entry.files.includes(f)) entry.files.push(f);
    if (r.state === 'stale' && !entry.stale.includes(r.target)) entry.stale.push(r.target);
    byTopic.set(r.doc_id, entry);
  }
  if (byTopic.size) {
    const bodies = db.all<{ id: string; body: string }>('SELECT id, body FROM intent_docs WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify([...byTopic.keys()]));
    for (const { id, body } of bodies) {
      const topic = byTopic.get(id)!;
      topic.summary = clipText(summaryOf(body), 300);
      topic.hash = contentHash({ title: topic.title, body });
    }
  }
  return [...byTopic.values()];
}
