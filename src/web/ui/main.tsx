// DevWiki GUI: 사람이 위키를 훑어보고 제안·요청·stale을 처리하는 화면.
// 홈(대시보드), 구조(목차·관계 그래프), 결정, 코드, 문서, 할 일(제안·AI 해소 확인·stale·요청·경고) (PLAN.md §13).
import { render, type ComponentChildren } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  enc,
  get,
  onWikiChange,
  post,
  type AiResolution,
  type CodeView,
  type DecisionRow,
  type DocBrief,
  type DocDetail,
  type CodeHit,
  type DocHit,
  type DocRow,
  type DocSummary,
  type LinkIssue,
  type Overview,
  type RecentEvent,
  type RecentPage,
  type ReportSummary,
  type ReportView,
  type RequestItem,
  type TreeNode,
  type Timeline,
  type TimelineEvent,
  type Todo,
  type WikiGraph,
} from './api.ts';
import { GraphView } from './graph.tsx';
import { DataTable, useViewState, writeHistoryState, type Column } from './table.tsx';
import { DocChip } from './chip.tsx';
import { docHref, Markdown, slug } from './markdown.tsx';
import { foldDiff, getSeen, lineDiff, markSeen, seenSince } from './seen.ts';
import './style.css';

// ── 메시지 (서버가 현재 언어의 gui.* 문구를 내려준다) ────────────────

let messages: Record<string, string> = {};

function t(key: string, params: Record<string, string | number> = {}): string {
  return (messages[key] ?? key).replace(/\{(\w+)\}/g, (m, k: string) => (k in params ? String(params[k]) : m));
}

// ── 공통 ─────────────────────────────────────────────────────

/** 비동기 데이터를 불러오고, 처리 후 다시 불러올 수 있게 한다. */
function useLoad<T>(load: () => Promise<T>, deps: unknown[]): { data?: T; error?: string; reload: () => void } {
  const [state, setState] = useState<{ data?: T; error?: string }>({});
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    load().then(
      data => alive && setState({ data }),
      (e: Error) => alive && setState({ error: e.message }),
    );
    return () => {
      alive = false;
    };
  }, [...deps, tick]);
  // 서버가 위키 변경을 알리면 다시 불러온다. AI가 제안하거나 hook이 갱신한 것이 열어 둔 화면에 바로 보인다.
  useEffect(() => onWikiChange(() => setTick(n => n + 1)), []);
  return { ...state, reload: useCallback(() => setTick(n => n + 1), []) };
}

function Loading({ error, retry }: { error?: string; retry?: () => void }) {
  if (!error) return <p class="muted">{t('gui.loading')}</p>;
  return (
    <p class="error">
      {t('gui.error', { detail: error })} {retry && <button onClick={retry}>{t('gui.retry')}</button>}
    </p>
  );
}

function Badge({ kind, value }: { kind: 'type' | 'status' | 'link' | 'impl' | 'source' | 'seen'; value: string }) {
  return <span class={`badge ${kind}-${value}`}>{t(`gui.${kind}.${value}`)}</span>;
}

/** ID만 보이는 문서 칩 (stale·끊긴 연결처럼 옆에 대상 코드를 함께 적는 줄) */
const IdChip = ({ id }: { id: string }) => <DocChip id={id} href={`#/docs/${enc(id)}`} />;

function DocLink({ doc }: { doc: { id: string; title: string } }) {
  return <DocChip id={doc.id} href={`#/docs/${enc(doc.id)}`} label={doc.title} title={`${doc.id} ${doc.title}`} />;
}

/** symbol을 주면 코드 파일 화면에서 그 심볼 행으로 간다 (문서의 '#절'과 같은 방식) */
const codeHref = (path: string, symbol?: string | null) => `#/code/${path.split('/').map(enc).join('/')}${symbol ? `#${enc(symbol)}` : ''}`;

function Section({ title, count, id, children }: { title: string; count?: number; id?: string; children: ComponentChildren }) {
  return (
    <section id={id}>
      <h2>
        {title}
        {count !== undefined && <span class="count">{count}</span>}
      </h2>
      {children}
    </section>
  );
}

const DOC_LIST_SHOWN = 6;

/**
 * 문서 목록. 모두 같은 종류면 종류 태그는 칩 색과 섹션 제목이 이미 말해 주므로 생략한다.
 * 길면 앞 몇 개만 보이고 나머지는 펼쳐 본다 (문서 페이지 아래 목록이 본문보다 길어지지 않게).
 */
function DocList({ docs, viewKey }: { docs: DocBrief[]; /** 펼침을 방문 기록에 적을 이름 (한 화면 안에서 겹치지 않게) */ viewKey: string }) {
  const [all, setAll] = useViewState(`${viewKey}.all`, false);
  const mixed = new Set(docs.map(d => d.type)).size > 1;
  const hidden = all ? 0 : Math.max(0, docs.length - DOC_LIST_SHOWN);
  return docs.length ? (
    <ul class="plain">
      {(hidden ? docs.slice(0, DOC_LIST_SHOWN) : docs).map(d => (
        <li key={d.id}>
          {mixed && <><Badge kind="type" value={d.type} /> </>}<DocLink doc={d} /> {d.status !== 'accepted' && <Badge kind="status" value={d.status} />}
        </li>
      ))}
      {hidden > 0 && (
        <li>
          <button onClick={() => setAll(true)}>{t('gui.timeline.more', { count: hidden })}</button>
        </li>
      )}
    </ul>
  ) : (
    <p class="muted">{t('gui.none')}</p>
  );
}

/** 버튼 하나가 서버 쓰기를 부르고, 끝나면 화면을 다시 불러온다. 실패하면 오류를 옆에 보여준다. */
function ActionButton({ label, run, done, kind = '' }: { label: string; run: () => Promise<unknown>; done: () => void; kind?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <span class="action">
      <button
        class={kind}
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError(undefined);
          try {
            await run();
            done();
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {label}
      </button>
      {error && <span class="error"> {error}</span>}
    </span>
  );
}

/** 글을 받아야 하는 동작(거절 이유, 메모). 버튼을 누르면 입력란이 열린다. */
function TextAction({ label, prompt, required, run, done, kind = '' }: {
  label: string;
  prompt: string;
  required: boolean;
  run: (text: string) => Promise<unknown>;
  done: () => void;
  kind?: string;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  if (!open) return <button class={kind} onClick={() => setOpen(true)}>{label}</button>;
  return (
    <div class="text-action">
      <label>
        {prompt}
        <textarea value={text} onInput={e => setText((e.target as HTMLTextAreaElement).value)} rows={2} />
      </label>
      <div class="buttons">
        <ActionButton label={t('gui.action.confirm')} kind={kind} run={() => (required && !text.trim() ? Promise.reject(new Error(t('gui.prompt.required'))) : run(text.trim()))} done={done} />
        <button onClick={() => setOpen(false)}>{t('gui.action.cancel')}</button>
      </div>
    </div>
  );
}

/**
 * 대체 관계. 제안이 기존 결정을 대체하려 하면 승인 전에 무엇이 바뀌는지(옛 결정의 요약)를 보이고,
 * 대체된 결정에는 무엇이 대체했는지(또는 대체 제안이 있는지)를 알린다.
 */
function Supersession({ doc }: { doc: DocDetail }) {
  const { supersedes: old, supersededBy: next } = doc.wiki;
  return (
    <>
      {old && (
        <div class={`notice supersede ${doc.status === 'proposed' ? 'warn' : ''}`}>
          <div>
            <strong>{t(doc.status === 'proposed' ? 'gui.supersede.willReplace' : 'gui.supersede.replaces')}</strong>{' '}
            <DocLink doc={old} /> {old.status !== 'accepted' && <Badge kind="status" value={old.status} />}
          </div>
          {old.summary && <div class="small muted"><Markdown source={old.summary} /></div>}
        </div>
      )}
      {next && next.id !== doc.id && (doc.status === 'superseded' || next.status === 'proposed') && (
        <div class="notice supersede">
          <strong>{t(next.status === 'proposed' ? 'gui.supersede.proposedBy' : 'gui.supersede.replacedBy')}</strong> <DocLink doc={next} />
        </div>
      )}
    </>
  );
}

function ProposalActions({ id, done }: { id: string; done: () => void }) {
  return (
    <div class="buttons">
      <ActionButton label={t('gui.action.accept')} kind="primary" run={() => post(`docs/${enc(id)}/accept`)} done={done} />
      <TextAction label={t('gui.action.reject')} prompt={t('gui.prompt.rejectReason')} required run={reason => post(`docs/${enc(id)}/reject`, { reason })} done={done} />
    </div>
  );
}

/**
 * stale 연결 목록. 문서별로 묶어 제목과 함께 보이고, 대상이 여럿이면 문서 단위로 한 번에 검토 완료할 수 있다.
 * 문서 페이지 안(inDoc)에서는 그 문서 자신이라 머리를 빼고 대상만 보인다.
 */
function StaleList({ items, done, inDoc = false }: { items: LinkIssue[]; done: () => void; inDoc?: boolean }) {
  const groups = new Map<string, LinkIssue[]>();
  for (const s of items) groups.set(s.docId, [...(groups.get(s.docId) ?? []), s]);
  const resolve = (docId: string, target: string) => (note: string) => post(`docs/${enc(docId)}/resolve`, { target, ...(note ? { note } : {}) });
  // 보이는 대상만 처리한다. 보고서처럼 일부만 보여주는 곳에서 문서의 다른 stale까지 해소하면 안 되기 때문이다.
  const resolveListed = (list: LinkIssue[]) => (note: string) =>
    post(`docs/${enc(list[0]!.docId)}/resolve`, { targets: list.map(s => s.target), ...(note ? { note } : {}) });
  const targets = (list: LinkIssue[]) => (
    <ul class="plain stale-targets">
      {list.map(s => (
        <li key={s.target}>
          <code>{s.target}</code>{' '}
          <TextAction label={t('gui.action.resolve')} prompt={t('gui.prompt.resolveNote')} required={false} run={resolve(s.docId, s.target)} done={done} />
        </li>
      ))}
    </ul>
  );
  if (inDoc) return targets(items);
  return (
    <ul class="plain stale-groups">
      {[...groups].map(([docId, list]) => (
        <li key={docId}>
          <div class="stale-doc">
            <DocLink doc={{ id: docId, title: list[0]!.title ?? docId }} />
            {list.length > 1 && (
              <TextAction label={t('gui.action.resolveAll', { count: list.length })} prompt={t('gui.prompt.resolveNote')} required={false} run={resolveListed(list)} done={done} />
            )}
          </div>
          {targets(list)}
        </li>
      ))}
    </ul>
  );
}

function RequestRow({ r, done }: { r: RequestItem; done: () => void }) {
  return (
    <li class={`request request-${r.status}`}>
      <div>
        <span class="doc-id">{r.id}</span> {r.text} {r.status !== 'open' && <Badge kind="status" value={r.status} />}
      </div>
      <div class="muted small">
        {t('gui.requests.received')} <Ago value={r.at} />
        {r.closedAt && <> · {t('gui.requests.closedAt')} <Ago value={r.closedAt} /></>}
        {r.by && <> · {t('gui.requests.by', { by: r.by })}</>}
      </div>
      {r.status !== 'open' && (r.note || r.status === 'done') && (
        <div class="muted small">
          {r.note && <div>{r.note}</div>}
          {r.status === 'done' &&
            (r.files?.length ? (
              <details class="request-files">
                <summary>{t('gui.requests.fileCount', { count: r.files.length })}</summary>
                <ul class="chips">{r.files.map(f => <li key={f}><a class="code-link" href={codeHref(f)}><code>{f}</code></a></li>)}</ul>
              </details>
            ) : (
              t('gui.requests.noFiles')
            ))}
        </div>
      )}
      <div class="buttons">
        {r.status === 'open' ? (
          <>
            <TextAction label={t('gui.action.done')} prompt={t('gui.prompt.requestNote')} required={false} kind="primary"
              run={note => post(`requests/${enc(r.id)}/close`, { status: 'done', ...(note ? { note } : {}) })} done={done} />
            <TextAction label={t('gui.action.defer')} prompt={t('gui.prompt.requestNote')} required={false}
              run={note => post(`requests/${enc(r.id)}/close`, { status: 'deferred', ...(note ? { note } : {}) })} done={done} />
          </>
        ) : (
          <ActionButton label={t('gui.action.reopen')} run={() => post(`requests/${enc(r.id)}/reopen`)} done={done} />
        )}
      </div>
    </li>
  );
}

// ── 위키 구조 공통 ───────────────────────────────────────────

type Chips = Map<string, { decisions: number; stale: number }>;

/** 한 줄 요약용: 인라인 Markdown 기호(`코드`, **굵게**, [[링크]])를 걷어 글자만 남긴다 */
const plainText = (md: string) => md.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, id, label) => label ?? id).replace(/\*\*|`/g, '');

function Tree({ nodes, chips }: { nodes: TreeNode[]; chips?: Chips }) {
  return (
    <ul class="tree">
      {nodes.map(n => {
        const c = chips?.get(n.id);
        return (
        <li key={n.id}>
          <div class="tree-row">
            <DocChip id={n.id} href={`#/docs/${enc(n.id)}`} label={n.title} showId={false} title={n.id} />
            {c && c.decisions > 0 && <span class="chip">{t('gui.structure.decisions', { n: c.decisions })}</span>}
            {c && c.stale > 0 && <span class="chip chip-warn" title={t('gui.graph.stale', { n: c.stale })}><Dot tone="warn" /> {c.stale}</span>}
          </div>
          {n.summary && <p class="tree-summary muted small" title={plainText(n.summary)}>{plainText(n.summary)}</p>}
          {n.children.length > 0 && <Tree nodes={n.children} chips={chips} />}
        </li>
        );
      })}
    </ul>
  );
}

/** 이 브라우저에서 마지막으로 확인한 뒤 바뀌었는지. 한 번도 열지 않은 페이지는 'new'다 */
function seenState(id: string, hash: string): 'changed' | 'new' | 'same' {
  const seen = getSeen(id);
  return !seen ? 'new' : seen.hash !== hash ? 'changed' : 'same';
}

/**
 * 처음 쓰는 브라우저에서는 모든 페이지가 "안 본 페이지"라 표시가 뜻이 없다.
 * 이 브라우저에서 처음 GUI를 연 때보다 전에 바뀐 페이지는 본 것으로 친다.
 */
function unseenState(id: string, hash: string, changedAt?: string): 'changed' | 'new' | null {
  const state = seenState(id, hash);
  if (state === 'same' || (state === 'new' && changedAt && Date.parse(changedAt) < seenSince())) return null;
  return state;
}

function SeenBadge({ id, hash, changedAt }: { id: string; hash: string; changedAt?: string }) {
  const state = unseenState(id, hash, changedAt);
  return state ? <Badge kind="seen" value={state} /> : null;
}

/** "3시간 전"처럼 보여준다. 날짜만 있으면(YYYY-MM-DD) 오늘·어제·N일 전 */
function ago(value: string): string {
  if (!value) return '';
  const dayOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const then = dayOnly ? new Date(`${value}T00:00:00`) : new Date(value);
  if (Number.isNaN(then.getTime())) return value;
  const now = new Date();
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(then)) / 86_400_000);
  if (!dayOnly && days === 0) {
    const min = Math.floor((now.getTime() - then.getTime()) / 60_000);
    if (min < 1) return t('gui.time.now');
    if (min < 60) return t('gui.time.minutes', { n: min });
    return t('gui.time.hours', { n: Math.floor(min / 60) });
  }
  if (days <= 0) return t('gui.time.today');
  if (days === 1) return t('gui.time.yesterday');
  if (days < 30) return t('gui.time.days', { n: days });
  return then.toLocaleDateString();
}

function Ago({ value }: { value: string }) {
  if (!value) return null;
  const full = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : new Date(value).toLocaleString();
  return <time title={full}>{ago(value)}</time>;
}

/** 상태 점: 글자 대신 색으로 상태를 먼저 보이게 한다 */
function Dot({ tone, title }: { tone: 'ok' | 'warn' | 'danger' | 'muted' | 'info'; title?: string }) {
  return <span class={`dot dot-${tone}`} title={title} aria-hidden={title ? undefined : 'true'} />;
}

const LINK_TONE: Record<string, 'ok' | 'warn' | 'danger' | 'muted'> = { ok: 'ok', stale: 'warn', broken: 'danger', missing: 'danger', pending: 'muted' };

function RecentList({ pages }: { pages: RecentPage[] }) {
  return (
    <ul class="plain">
      {pages.map(p => (
        <li key={p.id}>
          <DocLink doc={p} /> <SeenBadge id={p.id} hash={p.bodyHash} changedAt={p.changedAt} />
          <div class="muted small">
            {p.uncommitted ? t('gui.recent.uncommitted', { at: ago(p.changedAt) }) : p.author ? t('gui.recent.committed', { author: p.author, at: ago(p.changedAt) }) : ago(p.changedAt)}
          </div>
        </li>
      ))}
    </ul>
  );
}

function ImplBadge({ value }: { value: string | null }) {
  return value ? <Badge kind="impl" value={value} /> : null;
}

// ── 화면 ─────────────────────────────────────────────────────

type Tone = 'ok' | 'warn' | 'danger' | 'muted' | 'info';

/** 숫자 카드. 0이면 흐리게, 처리할 것이 있으면 색을 입힌다 */
function StatCard({ label, value, tone, href }: { label: string; value: number; tone: Tone; href?: string }) {
  const body = (
    <>
      <span class="stat-value">{value}</span>
      <span class="stat-label">{label}</span>
    </>
  );
  const cls = `stat stat-${value > 0 ? tone : 'zero'}`;
  return href ? <a class={cls} href={href}>{body}</a> : <div class={cls}>{body}</div>;
}

const CHANGE_TONE: Record<string, Tone> = { accepted: 'ok', created: 'ok', proposed: 'warn', deferred: 'info', rejected: 'danger', superseded: 'muted' };

/** 홈의 최근 활동 한 줄: 문서 상태 변화와 검토 */
/** 활동 카드 한 장: 머리(종류·시각), 문서 ID·제목, 대상 코드, 메모. 카드 전체가 그 문서로 가는 링크다 */
function FeedCard({ tone, kind, tag, time, doc, href, children }: { tone: Tone; kind: string; tag?: ComponentChildren; time?: ComponentChildren; doc: { id: string; title: string }; href?: string; children?: ComponentChildren }) {
  return (
    <li>
      <a class="card" href={href ?? `#/docs/${enc(doc.id)}`} title={`${doc.id} ${doc.title}`}>
        <div class="card-head">
          <Dot tone={tone} />
          <span>{kind}</span>
          {tag}
          {time && <span class="card-time">{time}</span>}
        </div>
        <div class="card-title"><span class="doc-id">{doc.id}</span> {doc.title}</div>
        {children}
      </a>
    </li>
  );
}

function ActivityItem({ e, hideTime = false }: { e: TimelineEvent; hideTime?: boolean }) {
  const time = hideTime ? undefined : <Ago value={e.day} />;
  if (e.kind === 'doc') {
    return <FeedCard tone={CHANGE_TONE[e.change] ?? 'muted'} kind={t(`gui.timeline.change.${e.change}`, { by: e.by ?? '' })} time={time} doc={e.doc} />;
  }
  if (e.kind === 'review') {
    return (
      <FeedCard tone={e.by === 'ai' ? 'info' : 'ok'} kind={t('gui.timeline.review', { by: t(`gui.timeline.by.${e.by ?? 'ai'}`) })} time={time} doc={e.doc}>
        <div class="card-codes">{(e.targets ?? [e.target]).map(x => <code key={x} class="card-code">{x}</code>)}</div>
        {e.note && <div class="card-note clamp">{e.note}</div>}
      </FeedCard>
    );
  }
  return null;
}

interface QueueItem {
  key: string;
  tone: Tone;
  kind: string;
  href: string;
  content: ComponentChildren;
}

/** 홈의 할 일 큐: 급한 것(끊김·승인 대기)부터 몇 개만 보여주고 나머지는 할 일 탭으로 */
function queueOf(data: Overview): QueueItem[] {
  const link = (l: LinkIssue) => <><IdChip id={l.docId} /> → <code>{l.target}</code></>;
  return [
    ...data.broken.map(l => ({ key: `b:${l.docId}|${l.target}`, tone: 'danger' as Tone, kind: 'broken', href: '#/todo/broken', content: link(l) })),
    ...data.proposals.map(d => ({ key: `p:${d.id}`, tone: 'warn' as Tone, kind: 'proposals', href: '#/todo/proposals', content: <DocLink doc={d} /> })),
    ...(data.aiUnconfirmed > 0
      ? [{ key: 'ai', tone: 'info' as Tone, kind: 'ai', href: '#/todo/ai', content: <a class="queue-link" href="#/todo/ai">{t('gui.home.aiQueue', { count: data.aiUnconfirmed })}</a> }]
      : []),
    ...data.stale.map(l => ({ key: `s:${l.docId}|${l.target}`, tone: 'warn' as Tone, kind: 'stale', href: '#/todo/stale', content: link(l) })),
    ...data.requests.map(r => ({ key: `r:${r.id}`, tone: 'info' as Tone, kind: 'requests', href: '#/todo/requests', content: <span>{r.text}</span> })),
    ...data.open.map(d => ({ key: `o:${d.id}`, tone: 'info' as Tone, kind: 'open', href: '#/todo/open', content: <DocLink doc={d} /> })),
  ];
}

/** 보고서 카드 한 장 (홈 배너·최근 탭) */
function ReportCard({ r, time }: { r: ReportSummary; time?: ComponentChildren }) {
  const { ran, notRun } = r.verification;
  const failed = ran.filter(v => !v.ok).length;
  const tone: Tone = failed ? 'danger' : ran.length + notRun.length === 0 || notRun.length ? 'warn' : 'ok';
  return (
    <FeedCard tone={tone} kind={t('gui.recent.report')} time={time} doc={r} href={`#/reports/${enc(r.id)}`}>
      <div class="card-note small">{verificationLine(r)}</div>
    </FeedCard>
  );
}

/** 검증 칸 한 줄 요약. 비어 있으면 그 사실을 그대로 드러낸다 */
function verificationLine(r: ReportSummary): string {
  const { ran, notRun } = r.verification;
  if (ran.length + notRun.length === 0) return t('gui.report.noVerification');
  const ok = ran.filter(v => v.ok).length;
  return [
    ran.length ? `${t('gui.report.ran')} ${ok}/${ran.length} ${t('gui.report.pass')}` : '',
    notRun.length ? `${t('gui.report.notRun')} ${notRun.length}` : '',
  ].filter(Boolean).join(' · ');
}

const reportSeenKey = (id: string) => `report:${id}`;

/** 홈 맨 위: 이 브라우저에서 아직 열지 않은 보고서. 열면 사라진다 */
function NewReports({ reports }: { reports: ReportSummary[] }) {
  const fresh = reports.filter(r => !getSeen(reportSeenKey(r.id)));
  if (!fresh.length) return null;
  return (
    <Section title={t('gui.home.newReport')} count={fresh.length}>
      <ul class="cards">{fresh.map(r => <ReportCard key={r.id} r={r} time={<Ago value={r.createdAt} />} />)}</ul>
    </Section>
  );
}

/** 홈은 할 일·최근 바뀐 페이지·최근 활동을 이만큼씩만 보여주고 나머지는 할 일·최근 탭으로 보낸다 */
const HOME_SHOWN = 3;

function Home() {
  const { data, error, reload } = useLoad(() => get<Overview>('overview'), []);
  if (!data) return <Loading error={error} retry={reload} />;
  const unseen = data.recent.filter(p => unseenState(p.id, p.bodyHash, p.changedAt));
  const cards: { key: string; value: number; tone: Tone }[] = [
    { key: 'proposals', value: data.proposals.length, tone: 'warn' },
    { key: 'ai', value: data.aiUnconfirmed, tone: 'info' },
    { key: 'stale', value: data.stale.length, tone: 'warn' },
    { key: 'broken', value: data.broken.length, tone: 'danger' },
    { key: 'requests', value: data.requests.length, tone: 'info' },
    { key: 'open', value: data.open.length, tone: 'info' },
    { key: 'warnings', value: data.warnings, tone: 'muted' },
  ];
  const queue = queueOf(data);
  const { links, decisions, lastScan } = data.health;
  const total = links.ok + links.stale + links.broken;
  const share = (n: number) => `${total ? (n / total) * 100 : 0}%`;
  return (
    <>
      <NewReports reports={data.reports} />
      <p class="vision-line">
        {data.vision ? <><span class="muted small">{t('gui.home.vision')}</span> <DocLink doc={data.vision} /></> : <span class="muted">{t('gui.home.noVision')}</span>}
      </p>
      <div class="stats">
        {cards.map(c => <StatCard key={c.key} label={t(`gui.todo.${c.key}`)} value={c.value} tone={c.tone} href={`#/todo/${c.key}`} />)}
        <StatCard label={t('gui.home.unseen')} value={unseen.length} tone="info" href="#/recent/page" />
      </div>
      <div class="health card">
        <div class="health-item health-links">
          <div class="muted small">{t('gui.home.linkHealth')}</div>
          <div class="bar bar-stack" title={t('gui.home.linkCounts', links)}>
            <span class="seg seg-ok" style={{ width: share(links.ok) }} />
            <span class="seg seg-warn" style={{ width: share(links.stale) }} />
            <span class="seg seg-danger" style={{ width: share(links.broken) }} />
          </div>
          <div class="small">{t('gui.home.linkCounts', links)}</div>
        </div>
        <div class="health-item">
          <div class="muted small">{t('gui.home.decisionCoverage')}</div>
          <strong>{decisions.linked}</strong><span class="muted"> / {decisions.total}</span>
        </div>
        <div class="health-item">
          <div class="muted small">{t('gui.home.lastScan')}</div>
          <strong>{lastScan ? <Ago value={lastScan} /> : t('gui.home.never')}</strong>
        </div>
      </div>
      {/* 최근 활동이 보통 길어서, 할 일과 최근 바뀐 페이지를 한 열에 쌓고 활동을 옆 열에 둔다 */}
      <div class="home-grid">
        <div>
          <Section title={t('gui.home.queue')} count={queue.length}>
            {queue.length === 0 ? <p class="all-clear">{t('gui.home.allClear')}</p> : (
              <ul class="plain queue">
                {queue.slice(0, HOME_SHOWN).map(q => (
                  <li key={q.key}>
                    <Dot tone={q.tone} /><a class="queue-kind small" href={q.href}>{t(`gui.todo.${q.kind}`)}</a><span>{q.content}</span>
                  </li>
                ))}
              </ul>
            )}
            {queue.length > 0 && <p class="more"><a href="#/todo">{t('gui.home.all', { count: queue.length })}</a></p>}
          </Section>
          <Section title={t('gui.home.recent')}>
            {data.recent.length ? <RecentList pages={data.recent.slice(0, HOME_SHOWN)} /> : <p class="muted">{t('gui.none')}</p>}
            <p class="more"><a href="#/recent/page">{t('gui.home.more')}</a></p>
          </Section>
        </div>
        <div>
          <Section title={t('gui.home.activity')}>
            {data.activity.length ? <ul class="cards">{data.activity.slice(0, HOME_SHOWN).map((e, k) => <ActivityItem key={k} e={e} />)}</ul> : <p class="muted">{t('gui.none')}</p>}
            <p class="more"><a href="#/recent">{t('gui.home.more')}</a></p>
          </Section>
        </div>
      </div>
    </>
  );
}

/** 목차에 붙이는 칩: 이 주제가 링크한 결정 수와 stale 연결 수 (그래프 데이터에서 센다) */
function chipsOf(graph: WikiGraph): Chips {
  const type = new Map(graph.nodes.map(n => [n.id, n.type]));
  const chips: Chips = new Map(graph.nodes.filter(n => n.type === 'topic').map(n => [n.id, { decisions: 0, stale: n.stale }]));
  for (const e of graph.edges) {
    if (e.kind !== 'ref') continue;
    if (type.get(e.from) === 'topic' && type.get(e.to) === 'decision') chips.get(e.from)!.decisions++;
    else if (type.get(e.to) === 'topic' && type.get(e.from) === 'decision') chips.get(e.to)!.decisions++;
  }
  return chips;
}

function Structure() {
  const { data, error, reload } = useLoad(() => Promise.all([get<Overview>('overview'), get<WikiGraph>('graph')]), []);
  const [view, setView] = useViewState<'tree' | 'graph'>('structure.view', 'tree');
  if (!data) return <Loading error={error} retry={reload} />;
  const [ov, graph] = data;
  const docList = (docs: DocSummary[]) =>
    docs.length ? <ul class="plain">{docs.map(d => <li key={d.id}><DocLink doc={d} /></li>)}</ul> : <p class="muted">{t('gui.none')}</p>;
  return (
    <>
      <section class="vision">
        <h2>{t('gui.home.vision')}</h2>
        {ov.vision ? <p class="vision-title"><DocLink doc={ov.vision} /></p> : <p class="muted">{t('gui.home.noVision')}</p>}
      </section>
      <div class="columns">
        <Section title={t('gui.home.goals')} count={ov.goals.length}>{docList(ov.goals)}</Section>
        <Section title={t('gui.home.nonGoals')} count={ov.nonGoals.length}>{docList(ov.nonGoals)}</Section>
      </div>
      <p class="toggle">
        <button class={view === 'tree' ? 'primary' : ''} onClick={() => setView('tree')}>{t('gui.structure.tree')}</button>{' '}
        <button class={view === 'graph' ? 'primary' : ''} onClick={() => setView('graph')}>{t('gui.structure.graph')}</button>
      </p>
      {view === 'tree' ? (
        <Section title={t('gui.home.topics')} count={ov.topicCount}>
          {ov.topics.length ? <Tree nodes={ov.topics} chips={chipsOf(graph)} /> : <p class="muted">{t('gui.home.noTopics')}</p>}
        </Section>
      ) : (
        <GraphView
          graph={graph}
          labels={{
            types: Object.fromEntries(graph.nodes.map(n => [n.type, t(`gui.type.${n.type}`)])),
            edges: { parent: t('gui.graph.parent'), ref: t('gui.graph.ref'), code: t('gui.graph.code') },
            open: t('gui.graph.open'),
            stale: n => t('gui.graph.stale', { n }),
            hint: t('gui.graph.hint'),
          }}
        />
      )}
    </>
  );
}

/** 마지막으로 본 내용과 지금 내용의 차이. 같은 줄은 앞뒤 두 줄만 남기고 접는다 */
function DiffView({ before, after }: { before: string; after: string }) {
  return (
    <pre class="diff">
      {foldDiff(lineDiff(before, after)).map((l, k) =>
        l === null ? <div key={k} class="diff-fold">…</div> : <div key={k} class={`diff-line diff-${l.op === '+' ? 'add' : l.op === '-' ? 'del' : 'same'}`}>{`${l.op} ${l.text}`}</div>,
      )}
    </pre>
  );
}

/** 본문에서 그 제목을 찾는다 ([[ID#절]]과 목차가 같이 쓴다) */
const headingOf = (section: string): Element | undefined => {
  const want = slug(section);
  return [...document.querySelectorAll('.markdown h2, .markdown h3, .markdown h4, .markdown h5, .markdown h6')].find(h => slug(h.textContent ?? '') === want);
};

function DocPage({ id, section }: { id: string; section: string | null }) {
  const { data, error, reload } = useLoad(() => get<DocDetail>(`docs/${enc(id)}`), [id]);
  const [showDiff, setShowDiff] = useState(false);
  const [, setSeenTick] = useState(0);
  // [[ID#절]]로 들어오면 본문에서 그 제목을 찾아 보여준다. 못 찾으면 페이지 맨 위에 둔다.
  useScrollOnce(section && `${id}#${section}`, !!data, () => (section ? headingOf(section) ?? null : null), 'start');
  // 처음 여는 페이지는 지금 내용을 "본 것"으로 기억한다. 다음에 바뀌면 차이를 보여줄 기준이다.
  useEffect(() => {
    if (!data) return;
    const prev = getSeen(data.id);
    // 처음 보거나, 예전 기준(파일 해시)으로 기억했지만 본문이 같으면 지금 것으로 기억한다
    if (!prev || (prev.hash !== data.bodyHash && prev.body === data.body)) markSeen(data.id, data.bodyHash, data.body);
  }, [data]);
  if (!data) return <Loading error={error} retry={reload} />;
  // 본문 첫 줄의 '# 제목'은 머리에 이미 보이므로 뺀다.
  const body = data.body.replace(/^#\s+.*(\r?\n)+/, '');
  const stale = data.links.filter(l => l.state === 'stale').map(l => ({ docId: data.id, target: l.target }));
  const seen = getSeen(data.id);
  const changed = seen !== undefined && seen.hash !== data.bodyHash && seen.body !== data.body;
  const { parent, children, refs, backlinks, related } = data.wiki;
  // 유효한 결정은 카드로, 대체·거절된 결정은 접어서 무엇으로 바뀌었는지만 보인다
  const allDecided = refs.filter(r => r.doc?.type === 'decision');
  const decided = allDecided.filter(r => r.doc!.status === 'accepted' || r.doc!.status === 'open' || r.doc!.status === 'proposed');
  const retired = allDecided.filter(r => !decided.includes(r));
  // 대체·거절된 결정은 접어서 무엇이 대체했는지만 잇는다. 유효한 결정이 없으면 섹션 머리 없이 이것만 보인다
  const retiredFold = (
    <details class="retired">
      <summary class="muted small">{t('gui.page.retired', { count: retired.length })}</summary>
      <ul class="plain">
        {retired.map(r => (
          <li key={r.target} class="faded">
            <DocLink doc={r.doc!} /> <Badge kind="status" value={r.doc!.status} />
            {r.doc!.supersededBy && r.doc!.supersededBy.id !== data.id && <> → <DocLink doc={r.doc!.supersededBy} /></>}
          </li>
        ))}
      </ul>
    </details>
  );
  const childIds = new Set(children.map(c => c.id));
  const otherRefs = refs.filter(r => r.doc && r.doc.type !== 'decision' && !childIds.has(r.doc.id) && r.doc.id !== parent?.id);
  const missingRefs = refs.filter(r => !r.doc);
  const refMap = new Map(refs.map(r => [r.target, r.doc]));
  const codeFiles = new Set(
    // untracked(대체·거절 문서)는 대상이 있는지 따지지 않으므로 코드 링크를 달지 않는다
    data.links.filter(l => l.state !== 'broken' && l.state !== 'missing' && l.state !== 'untracked' && l.kind !== 'glob').map(l => l.target.split('#')[0]!),
  );
  const toc = [...body.replace(/^(```|~~~)[\s\S]*?^\1/gm, '').matchAll(/^(#{2,3})\s+(.+?)\s*#*$/gm)].map(m => ({
    level: m[1]!.length,
    text: m[2]!.replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/g, (_x, id: string, label?: string) => label ?? id).replace(/[`*_]/g, ''),
  }));
  const linkCount = (state: string) => data.links.filter(l => l.state === state).length;
  return (
    <div class="doc-layout">
    <article>
      <p class="crumbs">
        <BackButton />
        <a class="ghost-link" href={data.type === 'decision' ? '#/decisions' : '#/docs'}>{t(data.type === 'decision' ? 'gui.toList.decisions' : 'gui.toList.docs')}</a>
        {parent && <> · {t('gui.page.parent')} <DocLink doc={parent} /></>}
      </p>
      <header class="doc-header">
        <div>
          <Badge kind="type" value={data.type} /> <Badge kind="status" value={data.status} /> <ImplBadge value={data.implementation} />{' '}
          <span class="doc-id">{data.id}</span>
        </div>
        <h1>{data.title}</h1>
        {(data.strength || data.decidedAt) && (
          <p class="muted small">{t('gui.doc.meta', { strength: data.strength ?? '-', decided: data.decidedAt ?? '-', confirmed: data.lastConfirmed ?? '-' })}</p>
        )}
        <p class="muted small">{t('gui.doc.file', { path: data.path })}</p>
        <Supersession doc={data} />
        {data.status === 'proposed' && <ProposalActions id={data.id} done={reload} />}
      </header>
      {changed && (
        <div class="changed-banner">
          <span>{t('gui.page.changed')}</span>{' '}
          <button onClick={() => setShowDiff(!showDiff)}>{showDiff ? t('gui.page.hideDiff') : t('gui.page.showDiff')}</button>{' '}
          <button
            class="primary"
            onClick={() => {
              markSeen(data.id, data.bodyHash, data.body);
              setShowDiff(false);
              setSeenTick(n => n + 1);
            }}
          >
            {t('gui.page.markSeen')}
          </button>
          {showDiff && <DiffView before={seen.body} after={data.body} />}
        </div>
      )}
      <Markdown source={body} links={{ refs: refMap, codeFiles, docPath: data.path }} />
      {decided.length > 0 && (
        <Section title={t('gui.page.decided')} count={decided.length}>
          {decided.map(r => (
            <div key={r.target} class="card decided">
              <div>
                <DocLink doc={r.doc!} /> {r.doc!.status !== 'accepted' && <Badge kind="status" value={r.doc!.status} />} <ImplBadge value={r.doc!.implementation} />
              </div>
              <div class="small"><Markdown source={r.doc!.summary} /></div>
              <p class="muted small">{t('gui.doc.meta', { strength: r.doc!.strength ?? '-', decided: r.doc!.decidedAt ?? '-', confirmed: '-' })}</p>
            </div>
          ))}
          {retired.length > 0 && retiredFold}
        </Section>
      )}
      {decided.length === 0 && retired.length > 0 && retiredFold}
      {children.length > 0 && <Section title={t('gui.page.children')} count={children.length}><DocList docs={children} viewKey="doc.children" /></Section>}
      {related.length > 0 && <Section title={t('gui.page.related')} count={related.length}><DocList docs={related} viewKey="doc.related" /></Section>}
      {otherRefs.length > 0 && <Section title={t('gui.page.refs')} count={otherRefs.length}><DocList docs={otherRefs.map(r => r.doc!)} viewKey="doc.refs" /></Section>}
      {missingRefs.length > 0 && (
        <p class="muted small">{t('gui.page.missingRefs', { targets: missingRefs.map(r => r.target).join(', ') })}</p>
      )}
      <Section title={t('gui.doc.links')} count={data.links.length}>
        {data.links.length === 0 ? <p class="muted">{t('gui.doc.noLinks')}</p> : (
          <ul class="plain">
            {data.links.map(l => (
              <li key={l.target}>
                {l.state === 'ok' ? <Dot tone="ok" title={t('gui.link.ok')} /> : <Badge kind="link" value={l.state} />} {l.source === 'body' && <Badge kind="source" value="body" />}{' '}
                {codeFiles.has(l.target.split('#')[0]!) ? <a class="code-link" href={codeHref(l.target.split('#')[0]!, l.kind === 'symbol' ? l.target.slice(l.target.indexOf('#') + 1) : null)}><code>{l.target}</code></a> : <code>{l.target}</code>}
                {l.symbolDoc && <div class="sym-doc small muted" title={l.symbolDoc}>{l.symbolDoc}</div>}
              </li>
            ))}
          </ul>
        )}
        {stale.length > 0 && <StaleList items={stale} done={reload} inDoc />}
      </Section>
      <DocTimeline key={data.id} id={data.id} />
    </article>
    <aside class="doc-side">
      {toc.length > 1 && (
        <div class="toc" role="navigation" aria-label={t('gui.page.toc')}>
          <div class="side-title">{t('gui.page.toc')}</div>
          {toc.map((h, k) => {
            const href = `#/docs/${enc(data.id)}#${enc(h.text)}`;
            // 같은 문서 안의 이동이라 방문 기록을 쌓지 않는다. 뒤로는 앞 페이지로 간다 (DEC-052)
            const jump = (e: MouseEvent) => {
              if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              replaceHash(href);
              headingOf(h.text)?.scrollIntoView({ block: 'start' });
            };
            return <a key={k} class={`toc-${h.level}`} href={href} onClick={jump}>{h.text}</a>;
          })}
        </div>
      )}
      {data.links.length > 0 && (
        <div>
          <div class="side-title">{t('gui.doc.links')}</div>
          <div class="small">
            {(['ok', 'stale', 'broken', 'pending', 'missing', 'untracked'] as const).filter(st => linkCount(st) > 0).map(st => (
              <span key={st} class="side-stat"><Badge kind="link" value={st} /> {linkCount(st)}</span>
            ))}
          </div>
        </div>
      )}
      {backlinks.length > 0 && (
        <div>
          <div class="side-title">{t('gui.page.backlinks')} <span class="count">{backlinks.length}</span></div>
          <ul class="side-list">{backlinks.map(d => <li key={d.id}><DocLink doc={d} /></li>)}</ul>
        </div>
      )}
    </aside>
    </div>
  );
}

// ── 타임라인 (PLAN.md §13.3) ───────────────────────────────

const clock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

function FileList({ files, unreviewed }: { files: string[]; unreviewed: string[] }) {
  if (!files.length) return null;
  return (
    <div class="tl-files">
      {files.map(f => (
        <span key={f}>
          <a class="code-link" href={codeHref(f)}><code>{f}</code></a>
          {unreviewed.includes(f) && <> <span class="badge link-stale">{t('gui.timeline.staleFile')}</span></>}{' '}
        </span>
      ))}
    </div>
  );
}

function TimelineItem({ e }: { e: TimelineEvent }) {
  switch (e.kind) {
    case 'doc':
      return (
        <li class={`tl-item tl-doc tl-${e.change}`}>
          <span class="tl-time" />
          <span class={`badge tl-change-${e.change}`}>{t(`gui.timeline.change.${e.change}`, { by: e.by ?? '' })}</span> <DocLink doc={e.doc} />
          {e.reason && <div class="muted small">{e.reason}</div>}
        </li>
      );
    case 'review':
      return (
        <li class="tl-item tl-review">
          <span class="tl-time" />
          <span class="badge">{t('gui.timeline.review', { by: t(`gui.timeline.by.${e.by ?? 'ai'}`) })}</span> <DocLink doc={e.doc} /> <code class="small">{e.target}</code>
          {e.note && <div class="muted small">{e.note}</div>}
        </li>
      );
    case 'commit':
    case 'uncommitted':
      return (
        <li class={`tl-item tl-${e.kind}`}>
          <span class="tl-time">{clock(e.at)}</span>
          {e.kind === 'commit' ? (
            <>
              <code class="small">{e.hash.slice(0, 7)}</code> {e.subject} <span class="muted small">— {e.author}</span>
            </>
          ) : (
            <span class="badge seen-changed">{t('gui.timeline.uncommitted')}</span>
          )}
          {e.pages.length > 0 && (
            <div class="small">
              {t('gui.timeline.narrative')} <span class="tl-pages">{e.pages.map(d => <DocLink key={d.id} doc={d} />)}</span>
            </div>
          )}
          <FileList files={e.files} unreviewed={e.unreviewed} />
        </li>
      );
  }
}

const TIMELINE_PAGE = 40;

function TimelineList({ events }: { events: TimelineEvent[] }) {
  const [shown, setShown] = useViewState('timeline.shown', TIMELINE_PAGE);
  if (!events.length) return <p class="muted">{t('gui.timeline.empty')}</p>;
  const visible = events.slice(0, shown);
  const days = [...new Set(visible.map(e => e.day))];
  return (
    <div class="timeline">
      {days.map(day => (
        <section key={day} class="tl-day">
          <h3>{day}</h3>
          <ul class="plain">{visible.filter(e => e.day === day).map((e, i) => <TimelineItem key={i} e={e} />)}</ul>
        </section>
      ))}
      {events.length > shown && (
        <button onClick={() => setShown(n => n + TIMELINE_PAGE)}>{t('gui.timeline.more', { count: events.length - shown })}</button>
      )}
    </div>
  );
}

function LoadedTimeline({ id }: { id: string }) {
  const { data, error, reload } = useLoad(() => get<Timeline>(`docs/${enc(id)}/timeline`), [id]);
  if (!data) return <Loading error={error} retry={reload} />;
  return (
    <>
      {!data.git && <p class="muted small">{t('gui.timeline.noGit')}</p>}
      <TimelineList events={data.events} />
      {data.truncated && <p class="muted small">{t('gui.timeline.truncated')}</p>}
    </>
  );
}

/** git을 읽으므로 펼칠 때만 불러온다 */
function DocTimeline({ id }: { id: string }) {
  const [open, setOpen] = useViewState('doc.timeline', false);
  return (
    <Section title={t('gui.timeline.title')}>
      {open ? <LoadedTimeline id={id} /> : <button onClick={() => setOpen(true)}>{t('gui.timeline.show')}</button>}
    </Section>
  );
}

// ── DB 표 공통 (결정·문서 탭) ─────────────────────────────────

const STATUS_TONE: Record<string, string> = { accepted: 'ok', proposed: 'warn', open: 'info', superseded: 'muted', rejected: 'danger' };
const TYPE_TONE: Record<string, string> = { vision: 'dark', goal: 'ok', 'non-goal': 'danger', decision: 'info', topic: 'purple' };
const IMPL_TONE: Record<string, string> = { done: 'ok', design: 'info' };

/** 색 태그 (Notion의 select 값처럼) */
function Tag({ tone, children }: { tone: string; children: ComponentChildren }) {
  return <span class={`tag tag-${tone}`}>{children}</span>;
}

const StatusTag = ({ value }: { value: string }) => <Tag tone={STATUS_TONE[value] ?? 'muted'}>{t(`gui.status.${value}`)}</Tag>;
const TypeTag = ({ value }: { value: string }) => <Tag tone={TYPE_TONE[value] ?? 'muted'}>{t(`gui.type.${value}`)}</Tag>;

/** 연결 칸: 연결 수와, stale·끊김이 있으면 색 점과 수 */
function LinkCell({ links, stale, broken }: { links: number; stale: number; broken: number }) {
  if (!links) return <span class="muted">—</span>;
  return (
    <span class="link-cell" title={t('gui.table.linkTitle', { links, stale, broken })}>
      {links}
      {stale > 0 && <span class="link-flag"><Dot tone="warn" />{stale}</span>}
      {broken > 0 && <span class="link-flag"><Dot tone="danger" />{broken}</span>}
    </span>
  );
}

function FilterSelect({ label, value, options, set }: { label: string; value: string; options: [string, string][]; set: (v: string) => void }) {
  if (!options.length) return null;
  return (
    <label class={`filter ${value !== 'all' ? 'filter-on' : ''}`}>
      {label}{' '}
      <select aria-label={label} value={value} onChange={e => set((e.target as HTMLSelectElement).value)}>
        <option value="all">{t('gui.decisions.filterAll')}</option>
        {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      </select>
    </label>
  );
}

/** 표 위 막대: 제목·ID 검색, 필터들, 보이는 행 수 */
function TableToolbar({ query, setQuery, shown, total, children }: { query: string; setQuery: (q: string) => void; shown: number; total: number; children: ComponentChildren }) {
  return (
    <div class="db-toolbar">
      <input
        type="search"
        class="db-search"
        aria-label={t('gui.table.search')}
        placeholder={t('gui.table.search')}
        value={query}
        onInput={e => setQuery((e.target as HTMLInputElement).value)}
      />
      {children}
      <span class="muted small db-count">{shown === total ? t('gui.table.count', { n: total }) : t('gui.table.countOf', { n: shown, total })}</span>
    </div>
  );
}

const matches = (q: string, ...fields: string[]) => {
  const needle = q.trim().toLowerCase();
  return !needle || fields.some(f => f.toLowerCase().includes(needle));
};
const uniq = (values: (string | null)[]) => [...new Set(values.filter((v): v is string => !!v))].sort();
const docHrefOf = (id: string) => `#/docs/${enc(id)}`;
const RETIRED = new Set(['superseded', 'rejected']);
const inactive = (status: string) => (RETIRED.has(status) ? 'faded' : '');

/**
 * 상태 필터의 기본값 "현재": 대체·거절된 문서를 뺀다. 지난 결정은 기록으로 남지만 표를 볼 때는 대부분 잡음이라
 * 기본으로 숨기고, "전체"나 그 상태를 고르면 다시 보인다.
 */
const CURRENT = 'current';
const statusMatch = (filter: string, status: string) => filter === 'all' || (filter === CURRENT ? !RETIRED.has(status) : status === filter);
const statusOptions = (statuses: string[]): [string, string][] => [[CURRENT, t('gui.table.current')], ...uniq(statuses).map((v): [string, string] => [v, t(`gui.status.${v}`)])];

function Decisions() {
  const { data, error, reload } = useLoad(() => get<DecisionRow[]>('decisions'), []);
  const [query, setQuery] = useViewState('decisions.query', '');
  const [status, setStatus] = useViewState('decisions.status', CURRENT);
  const [strength, setStrength] = useViewState('decisions.strength', 'all');
  const [impl, setImpl] = useViewState('decisions.impl', 'all');
  const [topic, setTopic] = useViewState('decisions.topic', 'all');
  if (!data) return <Loading error={error} retry={reload} />;
  const topics = new Map(data.flatMap(d => d.topics).map(tp => [tp.id, tp.title]));
  const shown = data.filter(
    d =>
      matches(query, d.id, d.title) &&
      statusMatch(status, d.status) &&
      (strength === 'all' || d.strength === strength) &&
      (impl === 'all' || d.implementation === impl) &&
      (topic === 'all' || d.topics.some(tp => tp.id === topic)),
  );
  const columns: Column<DecisionRow>[] = [
    { key: 'id', label: 'ID', class: 'col-id', cell: d => <span class="doc-id">{d.id}</span>, sort: d => d.id },
    { key: 'title', label: t('gui.table.title'), class: 'col-title', cell: d => <a href={docHrefOf(d.id)} title={d.summary || d.title}>{d.title}</a>, sort: d => d.title },
    { key: 'status', label: t('gui.table.status'), cell: d => <StatusTag value={d.status} />, sort: d => d.status },
    { key: 'strength', label: t('gui.decisions.filterStrength'), cell: d => (d.strength ? <Tag tone={d.strength === 'must' ? 'danger' : 'muted'}>{d.strength}</Tag> : null), sort: d => d.strength },
    { key: 'impl', label: t('gui.decisions.filterImpl'), cell: d => (d.implementation ? <Tag tone={IMPL_TONE[d.implementation] ?? 'muted'}>{t(`gui.impl.${d.implementation}`)}</Tag> : null), sort: d => d.implementation },
    {
      key: 'topics',
      label: t('gui.decisions.filterTopic'),
      class: 'col-topics',
      cell: d => <span class="chips">{d.topics.map(tp => <DocChip key={tp.id} id={tp.id} href={docHrefOf(tp.id)} label={tp.title} showId={false} title={tp.id} />)}</span>,
      sort: d => d.topics[0]?.title ?? null,
    },
    { key: 'links', label: t('gui.table.links'), class: 'col-num', cell: d => <LinkCell {...d} />, sort: d => d.stale * 1000 + d.broken * 1000 + d.links },
    { key: 'decided', label: t('gui.table.decided'), class: 'col-date', cell: d => <span class="muted">{d.decidedAt ?? ''}</span>, sort: d => d.decidedAt },
  ];
  return (
    <>
      <TableToolbar query={query} setQuery={setQuery} shown={shown.length} total={data.length}>
        <FilterSelect label={t('gui.table.status')} value={status} set={setStatus} options={statusOptions(data.map(d => d.status))} />
        <FilterSelect label={t('gui.decisions.filterStrength')} value={strength} set={setStrength} options={uniq(data.map(d => d.strength)).map(v => [v, v])} />
        <FilterSelect label={t('gui.decisions.filterImpl')} value={impl} set={setImpl} options={uniq(data.map(d => d.implementation)).map(v => [v, t(`gui.impl.${v}`)])} />
        <FilterSelect label={t('gui.decisions.filterTopic')} value={topic} set={setTopic} options={[...topics].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))} />
      </TableToolbar>
      <DataTable
        viewKey="decisions"
        rows={shown}
        // 구현 상태를 적은 결정이 하나도 없으면 빈 열을 두지 않는다
        columns={columns.filter(c => c.key !== 'impl' || data.some(d => d.implementation))}
        rowKey={d => d.id}
        rowHref={d => docHrefOf(d.id)}
        rowClass={d => inactive(d.status)}
        initialSort={{ key: 'decided', dir: 'desc' }}
        empty={data.length ? t('gui.decisions.noMatch') : t('gui.none')}
      />
    </>
  );
}

const TYPE_ORDER = ['vision', 'goal', 'non-goal', 'decision', 'topic', 'spec', 'glossary', 'note', 'reference'];

function Docs() {
  const { data, error, reload } = useLoad(() => get<DocRow[]>('doc-table'), []);
  const [query, setQuery] = useViewState('docs.query', '');
  const [type, setType] = useViewState('docs.type', 'all');
  const [status, setStatus] = useViewState('docs.status', CURRENT);
  if (!data) return <Loading error={error} retry={reload} />;
  const shown = data.filter(d => matches(query, d.id, d.title) && (type === 'all' || d.type === type) && statusMatch(status, d.status));
  const columns: Column<DocRow>[] = [
    { key: 'id', label: 'ID', class: 'col-id', cell: d => <span class="doc-id">{d.id}</span>, sort: d => d.id },
    { key: 'type', label: t('gui.table.type'), cell: d => <TypeTag value={d.type} />, sort: d => TYPE_ORDER.indexOf(d.type) },
    { key: 'title', label: t('gui.table.title'), class: 'col-title', cell: d => <a href={docHrefOf(d.id)}>{d.title}</a>, sort: d => d.title },
    { key: 'status', label: t('gui.table.status'), cell: d => <StatusTag value={d.status} />, sort: d => d.status },
    { key: 'parent', label: t('gui.table.parent'), class: 'col-topics', cell: d => (d.parent ? <DocChip id={d.parent.id} href={docHrefOf(d.parent.id)} label={d.parent.title} showId={false} title={d.parent.id} /> : null), sort: d => d.parent?.title ?? null },
    { key: 'links', label: t('gui.table.links'), class: 'col-num', cell: d => <LinkCell {...d} />, sort: d => d.stale * 1000 + d.broken * 1000 + d.links },
    {
      key: 'changed',
      label: t('gui.table.changed'),
      class: 'col-date',
      cell: d => (
        <span class="muted" title={d.author ? t('gui.table.changedBy', { author: d.author }) : undefined}>
          <Ago value={d.changedAt} />
          {d.uncommitted && <> <Tag tone="warn">{t('gui.table.uncommitted')}</Tag></>}
        </span>
      ),
      sort: d => d.changedAt,
    },
  ];
  return (
    <>
      <TableToolbar query={query} setQuery={setQuery} shown={shown.length} total={data.length}>
        <FilterSelect label={t('gui.table.type')} value={type} set={setType} options={TYPE_ORDER.filter(v => data.some(d => d.type === v)).map(v => [v, t(`gui.type.${v}`)])} />
        <FilterSelect label={t('gui.table.status')} value={status} set={setStatus} options={statusOptions(data.map(d => d.status))} />
      </TableToolbar>
      <DataTable
        viewKey="docs"
        rows={shown}
        columns={columns}
        rowKey={d => d.id}
        rowHref={d => docHrefOf(d.id)}
        rowClass={d => inactive(d.status)}
        initialSort={{ key: 'changed', dir: 'desc' }}
        empty={data.length ? t('gui.decisions.noMatch') : t('gui.none')}
      />
    </>
  );
}

// ── 최근 탭: 페이지 변경·문서 상태 변화·검토를 한 줄로 ───────────────

const RECENT_KINDS = ['all', 'report', 'page', 'doc', 'review'] as const;
const RECENT_PAGE = 50;

function RecentItem({ e }: { e: RecentEvent }) {
  if (e.kind === 'report') return <ReportCard r={e.report} time={clock(e.at)} />;
  if (e.kind !== 'page') return <ActivityItem e={e} hideTime />;
  const p = e.page;
  const time = p.uncommitted ? t('gui.recent.uncommitted', { at: clock(p.changedAt) }) : p.author ? t('gui.recent.committed', { author: p.author, at: clock(p.changedAt) }) : clock(p.changedAt);
  return (
    <FeedCard tone={p.uncommitted ? 'warn' : 'info'} kind={t('gui.recent.pageChanged')} tag={<SeenBadge id={p.id} hash={p.bodyHash} changedAt={p.changedAt} />} time={time} doc={p} />
  );
}

function RecentTab({ kind }: { kind: string }) {
  const { data, error, reload } = useLoad(() => get<RecentEvent[]>('recent'), []);
  const [shown, setShown] = useViewState('recent.shown', RECENT_PAGE);
  if (!data) return <Loading error={error} retry={reload} />;
  const list = data.filter(e => kind === 'all' || e.kind === kind);
  const visible = list.slice(0, shown);
  const days = [...new Set(visible.map(e => e.day))];
  return (
    <>
      <div class="tabs">
        {RECENT_KINDS.map(k => {
          const n = k === 'all' ? data.length : data.filter(e => e.kind === k).length;
          // 0개인 종류도 어떤 종류가 있는지 알 수 있게 남기되 흐리게 둔다
          return (
            <a key={k} href={k === 'all' ? '#/recent' : `#/recent/${k}`} class={`tab ${kind === k ? 'selected' : ''} ${n === 0 && kind !== k ? 'empty' : ''}`}>
              {t(`gui.recent.kind.${k}`)} <span class="count">{n}</span>
            </a>
          );
        })}
      </div>
      {list.length === 0 ? <p class="muted">{t('gui.none')}</p> : (
        <div class="timeline">
          {days.map(day => (
            <section key={day} class="tl-day">
              <h3>{day} <span class="muted small">· {ago(day)}</span></h3>
              <ul class="cards">{visible.filter(e => e.day === day).map((e, i) => <RecentItem key={i} e={e} />)}</ul>
            </section>
          ))}
        </div>
      )}
      {list.length > shown && <button onClick={() => setShown(n => n + RECENT_PAGE)}>{t('gui.timeline.more', { count: list.length - shown })}</button>}
    </>
  );
}

// ── 보고서 (DEC-048): 머리(사실·검증) → AI가 쓴 본문(격리) → 꼬리(검토할 것) ─────

/** 본문 iframe이 알릴 수 있는 문서 ID. 본문은 AI가 쓴 것이라 받은 값을 그대로 주소에 넣지 않는다 */
const FRAME_DOC_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;

/**
 * AI가 쓴 본문. 가두는 것은 서버가 그 주소에 붙이는 CSP sandbox(출처 없음·바깥 요청 차단)다.
 * iframe의 sandbox 속성은 일부 내장 브라우저(Electron 계열)가 프레임 자체를 막아 쓰지 않는다. 헤더는 어떻게 열든 적용된다.
 * 본문은 높이와 문서 링크만 postMessage로 알리고, 이 창은 그 iframe에서 온 메시지만 받는다.
 */
function ReportFrame({ id }: { id: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(320);
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const data = e.data as { devwiki?: string; h?: unknown; id?: unknown; section?: unknown } | null;
      if (data?.devwiki === 'height' && typeof data.h === 'number' && Number.isFinite(data.h)) {
        setHeight(Math.min(Math.max(Math.ceil(data.h), 120), 40_000));
      } else if (data?.devwiki === 'doc' && typeof data.id === 'string' && FRAME_DOC_ID.test(data.id)) {
        location.hash = docHref(data.id, typeof data.section === 'string' && data.section ? data.section : null);
      }
    };
    addEventListener('message', onMessage);
    return () => removeEventListener('message', onMessage);
  }, []);
  return <iframe ref={frame} class="report-frame" title={t('gui.report.frameTitle')} referrerpolicy="no-referrer" src={`/reports/${enc(id)}`} style={{ height: `${height}px` }} />;
}

function VerificationBlock({ v }: { v: ReportSummary['verification'] }) {
  if (v.ran.length + v.notRun.length === 0) return <p class="notice warn">{t('gui.report.noVerification')}</p>;
  return (
    <>
      {v.ran.length > 0 && (
        <ul class="plain verify-list">
          {v.ran.map((r, i) => (
            <li key={i}>
              <Tag tone={r.ok ? 'ok' : 'danger'}>{t(r.ok ? 'gui.report.pass' : 'gui.report.fail')}</Tag> <code>{r.command}</code>
              {r.result && <div class="muted small">{r.result}</div>}
            </li>
          ))}
        </ul>
      )}
      {v.notRun.length > 0 && (
        <>
          <h3 class="small muted">{t('gui.report.notRun')}</h3>
          <ul class="plain verify-list">
            {v.notRun.map((r, i) => (
              <li key={i}>
                <Tag tone="warn">{r.what}</Tag> <span class="small">{r.reason}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

const REQUEST_TONE: Record<string, string> = { open: 'info', done: 'ok', deferred: 'warn' };

function ReportPage({ id }: { id: string }) {
  const { data, error, reload } = useLoad(() => get<ReportView>(`reports/${enc(id)}`), [id]);
  useEffect(() => {
    if (data) markSeen(reportSeenKey(data.id), data.createdAt, '');
  }, [data?.id]);
  if (!data) return <Loading error={error} retry={reload} />;
  const f = data.facts;
  const toReview = f ? f.pending.length + f.open.length + f.ai.length + f.stale.length : 0;
  return (
    <article class="report">
      <p class="crumbs"><BackButton /> <a class="ghost-link" href="#/recent/report">{t('gui.toList.reports')}</a></p>
      <h1>{data.title}</h1>
      <p class="muted small">
        <span class="doc-id">{data.id}</span> · {f ? t('gui.report.window', { from: new Date(f.from).toLocaleString(), to: new Date(f.to).toLocaleString() }) : new Date(data.createdAt).toLocaleString()}
      </p>

      <Section title={t('gui.report.verification')}>
        <VerificationBlock v={data.verification} />
      </Section>

      {f ? (
        <div class="report-facts">
          <Section title={t('gui.report.requests')} count={f.requests.length}>
            {f.requests.length ? (
              <ul class="plain">
                {f.requests.map(r => (
                  <li key={r.id}>
                    <Tag tone={REQUEST_TONE[r.status] ?? 'muted'}>{t(r.status === 'open' ? 'gui.report.requestOpen' : `gui.status.${r.status}`)}</Tag> <span class="doc-id">{r.id}</span> {r.text}
                    {r.note && <div class="muted small">{r.note}</div>}
                  </li>
                ))}
              </ul>
            ) : <p class="muted">{t('gui.none')}</p>}
          </Section>
          <Section title={t('gui.report.files')} count={f.files.length}>
            {f.files.length ? (
              <ul class="plain chips">
                {f.files.map(x => <li key={x.path}>{x.indexed ? <a class="code-link" href={`#/code/${x.path.split('/').map(enc).join('/')}`}>{x.path}</a> : <code>{x.path}</code>}</li>)}
              </ul>
            ) : <p class="muted">{t('gui.none')}</p>}
          </Section>
          <Section title={t('gui.report.commits')} count={f.commits.length}>
            {f.commits.length ? (
              <ul class="plain">
                {f.commits.map(c => <li key={c.hash}><code>{c.hash.slice(0, 7)}</code> {c.subject} <span class="muted small">{c.author}</span></li>)}
              </ul>
            ) : <p class="muted">{t('gui.none')}</p>}
          </Section>
        </div>
      ) : <p class="notice">{t('gui.report.noFacts')}</p>}

      <Section title={t('gui.report.body')}>
        <ReportFrame id={data.id} />
      </Section>

      {f && (
        <Section title={t('gui.report.review')} count={toReview}>
          {toReview === 0 && <p class="all-clear">{t('gui.report.nothingToReview')}</p>}
          {f.pending.length > 0 && (
            <>
              <h3>{t('gui.report.pending')}</h3>
              {f.pending.map(d => (
                <div key={d.id} class="card decided">
                  <DocLink doc={d} />
                  <ProposalActions id={d.id} done={reload} />
                </div>
              ))}
            </>
          )}
          {f.open.length > 0 && (
            <>
              <h3>{t('gui.todo.open')}</h3>
              <DocList docs={f.open} viewKey="report.open" />
            </>
          )}
          {f.ai.length > 0 && (
            <>
              <h3>{t('gui.report.ai')}</h3>
              <AiList items={f.ai} done={reload} />
            </>
          )}
          {f.stale.length > 0 && (
            <>
              <h3>{t('gui.report.stale')}</h3>
              <StaleList items={f.stale} done={reload} />
            </>
          )}
          {f.docEvents.length > 0 && (
            <>
              <h3>{t('gui.report.docEvents')}</h3>
              <ul class="cards">{f.docEvents.map((e, i) => <ActivityItem key={i} e={e} />)}</ul>
            </>
          )}
        </Section>
      )}
    </article>
  );
}

/**
 * key가 바뀐 뒤 처음 준비됐을 때 한 번만 그 요소로 스크롤한다. 위키가 바뀌어(SSE) data가 다시 와도
 * 사람이 읽던 자리를 빼앗지 않기 위해서다.
 */
function useScrollOnce(key: string | null, ready: boolean, find: () => Element | null, block: ScrollLogicalPosition) {
  const done = useRef<string | null>(null);
  useEffect(() => {
    if (!key || !ready || done.current === key) return;
    // 뒤로·앞으로·새로 고침으로 돌아온 항목은 보던 자리(dwScroll)로 가므로 절·심볼 머리로 끌어가지 않는다
    if (scrollSaved) { done.current = key; return; }
    const el = find();
    if (!el) return;
    el.scrollIntoView({ block });
    done.current = key;
  });
}

/** 시그니처가 종류와 이름뿐이면(interface Foo 등) 앞 칸과 같은 말이라 보이지 않는다 */
function usefulSignature(s: { kind: string; name: string; qualifiedName: string; signature: string | null }): string {
  if (!s.signature) return '';
  const bare = s.signature.replace(/^(export\s+(default\s+)?|pub(\([^)]*\))?\s+)/, '').replace(/\s*[{;]\s*$/, '').trim();
  return bare === `${s.kind} ${s.name}` || bare === `${s.kind} ${s.qualifiedName}` ? '' : s.signature;
}

function CodePage({ path, symbol = null }: { path: string; symbol?: string | null }) {
  const { data, error, reload } = useLoad(() => get<CodeView>(`code?path=${enc(path)}`), [path]);
  useScrollOnce(symbol && `${path}#${symbol}`, !!data, () => (symbol ? document.querySelector(`tr[data-sym="${CSS.escape(symbol)}"]`) : null), 'center');
  if (!data) return <Loading error={error} retry={reload} />;
  const parts = data.path ? data.path.split('/') : [];
  const crumbs = (
    <p class="crumbs">
      <BackButton />{' '}
      <a href="#/code">{t('gui.code.root')}</a>
      {parts.map((name, k) => (
        <span key={k}> / {k === parts.length - 1 ? <strong>{name}</strong> : <a href={codeHref(parts.slice(0, k + 1).join('/'))}>{name}</a>}</span>
      ))}
    </p>
  );
  if (data.kind === 'dir') {
    return (
      <>
        {crumbs}
        <div class="db-wrap">
        <table class="db-table code-table">
          <thead>
            <tr><th>{t('gui.code.name')}</th><th>{t('gui.code.fileCount')}</th><th>{t('gui.code.coverage')}</th><th>{t('gui.code.linkedDocs')}</th><th>{t('gui.code.review')}</th></tr>
          </thead>
          <tbody>
            {data.entries.map(e => (
              // 결정·문서 표처럼 행 어디를 눌러도 그 디렉터리·파일로 간다
              <tr key={e.path} onClick={ev => { if (!(ev.target as HTMLElement).closest('a, button')) location.hash = codeHref(e.path); }}>
                <td class={`entry entry-${e.kind}`}><a href={codeHref(e.path)}>{e.kind === 'dir' ? <>{e.name}<span class="muted">/</span></> : e.name}</a></td>
                <td class="muted small">{e.kind === 'dir' ? t('gui.code.files', { count: e.files }) : ''}</td>
                <td class="coverage-cell" title={t('gui.code.described', { n: e.described, total: e.files })}>
                  {/* 파일 한 개는 설명됨·안 됨뿐이라 막대 대신 점으로 보인다 */}
                  {e.kind === 'dir' ? (
                    <>
                      <span class="bar">
                        <span class="bar-fill" style={{ width: `${(e.described / Math.max(1, e.files)) * 100}%` }} />
                      </span>
                      <span class="muted small">{Math.round((e.described / Math.max(1, e.files)) * 100)}%</span>
                    </>
                  ) : e.described > 0 ? <Dot tone="ok" /> : <span class="muted">-</span>}
                </td>
                <td class="small">{e.docs > 0 ? t('gui.code.docs', { count: e.docs }) : <span class="muted">-</span>}</td>
                <td class="small">{e.stale > 0 && <span class="badge link-stale">{t('gui.code.stale', { count: e.stale })}</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      </>
    );
  }
  const topics = data.docs.filter(d => d.type === 'topic' || d.type === 'reference');
  // 심볼을 직접 가리키는 연결(경로#심볼)은 심볼 표의 그 행에도 문서 칩으로 단다. 코드를 읽다가 어떤 결정이 이 함수를 다루는지 바로 보이게
  const docsOfSymbol = new Map<string, typeof data.docs>();
  for (const d of data.docs) {
    if (!d.target.startsWith(`${data.path}#`)) continue;
    const name = d.target.slice(data.path.length + 1);
    docsOfSymbol.set(name, [...(docsOfSymbol.get(name) ?? []), d]);
  }
  const rules = data.docs.filter(d => d.type !== 'topic' && d.type !== 'reference');
  // 한 문서가 이 파일의 여러 곳(파일·심볼)에 이어져 있어도 한 장으로 묶는다.
  // 정상 연결은 태그를 달지 않고(대부분이라 잡음), 문제 있는 연결만 그 줄에 단다. 파일 전체를 가리키는 연결은 대상 경로를 다시 적지 않는다.
  const byDoc = (list: typeof data.docs) => {
    const groups = new Map<string, typeof data.docs>();
    for (const d of list) groups.set(d.id, [...(groups.get(d.id) ?? []), d]);
    return [...groups.values()];
  };
  const topicGroups = byDoc(topics);
  const ruleGroups = byDoc(rules);
  const linkList = (groups: (typeof data.docs)[], showType: boolean) =>
    groups.length ? (
      <ul class="plain link-list">
        {groups.map(links => {
          const d = links[0]!;
          const whole = links.find(l => l.target === data.path);
          return (
            <li key={d.id}>
              <div>
                {whole && whole.state !== 'ok' && <><Badge kind="link" value={whole.state} /> </>}
                {showType && d.type !== 'decision' && <><Badge kind="type" value={d.type} /> </>}
                <DocLink doc={d} />
              </div>
              {links.filter(l => l.target !== data.path).map(l => (
                <div key={l.target} class="muted small link-target">
                  {l.state !== 'ok' && <><Badge kind="link" value={l.state} /> </>}
                  {t('gui.code.via')} <code>{l.target}</code>
                </div>
              ))}
            </li>
          );
        })}
      </ul>
    ) : (
      <p class="muted">{t('gui.none')}</p>
    );
  return (
    <>
      {crumbs}
      <p class="muted small">
        {data.lang ?? '-'} {data.parseStatus === 'partial' && <span class="badge link-stale">{t('gui.code.partial')}</span>}
      </p>
      <div class="columns">
        <Section title={t('gui.code.topicsHere')} count={topicGroups.length}>{linkList(topicGroups, false)}</Section>
        <Section title={t('gui.code.rulesHere')} count={ruleGroups.length}>{linkList(ruleGroups, rules.some(d => d.type !== 'decision'))}</Section>
      </div>
      <Section title={t('gui.code.symbols')} count={data.symbols.length}>
        {data.symbols.length === 0 ? (
          <p class="muted">{data.parseStatus === 'unsupported' ? t('gui.code.unsupported', { lang: data.lang ?? '-' }) : t('gui.code.noSymbols')}</p>
        ) : (
          <div class="db-wrap">
          <table class="code-table sym-table">
            <tbody>
              {data.symbols.map(s => (
                <tr key={`${s.qualifiedName}:${s.startLine}`} data-sym={s.qualifiedName} class={s.qualifiedName === symbol ? 'focused' : ''}>
                  <td class="muted small">{s.kind}</td>
                  <td>
                    <code>{s.qualifiedName}</code>{s.exported && <span class="muted small"> · export</span>}
                    {docsOfSymbol.get(s.qualifiedName)?.map(d => <span key={d.id} class="sym-doc-chip"><IdChip id={d.id} /></span>)}
                    {s.doc && <div class="sym-doc small muted" title={s.doc}>{s.doc}</div>}
                  </td>
                  <td class="small sig">{usefulSignature(s) && <code>{usefulSignature(s)}</code>}</td>
                  <td class="muted small lines">{t('gui.code.lines', { start: s.startLine, end: s.endLine })}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </Section>
    </>
  );
}

/** loaded: 카드를 다 그린 뒤 부른다. 할 일 탭이 이 높이가 정해진 다음에 아래 목록으로 스크롤하도록 */
function Proposals({ loaded }: { loaded?: () => void }) {
  const { data, error, reload } = useLoad(async () => {
    const docs = await get<DocSummary[]>('docs');
    return Promise.all(docs.filter(d => d.status === 'proposed').map(d => get<DocDetail>(`docs/${enc(d.id)}`)));
  }, []);
  useEffect(() => {
    if (data) loaded?.();
  }, [data]);
  if (!data) return <Loading error={error} retry={reload} />;
  if (data.length === 0) return <p class="all-clear">{t('gui.home.allClear')}</p>;
  return (
    <>
      {data.map(d => (
        <article key={d.id} class="card">
          <div><Badge kind="type" value={d.type} /> <span class="doc-id">{d.id}</span></div>
          <h2>{d.title}</h2>
          <Supersession doc={d} />
          <Markdown source={d.body.replace(/^#\s+.*(\r?\n)+/, '')} links={{ refs: new Map(d.wiki.refs.map(r => [r.target, r.doc])), docPath: d.path }} />
          {/* 연결을 상태와 함께 보여준다. 대상이 없는 경로는 승인 전에 눈에 띄어야 한다. */}
          <p class="small">
            <strong>{t('gui.doc.links')}</strong>{' '}
            {d.links.length === 0
              ? <span class="muted">{t('gui.doc.noLinks')}</span>
              : d.links.map(l => <span key={l.target} class="link-item" title={l.symbolDoc}><Badge kind="link" value={l.state} /> <code>{l.target}</code></span>)}
          </p>
          {/* 같은 코드에 이미 걸린 결정: 승인하기 전에 겹치거나 어긋나는지 본다 */}
          {d.wiki.related.length > 0 && (
            <div class="small related-rules">
              <strong>{t('gui.proposal.related')}</strong>
              <ul class="plain chips">{d.wiki.related.map(r => <li key={r.id}><DocLink doc={r} /></li>)}</ul>
            </div>
          )}
          <ProposalActions id={d.id} done={reload} />
        </article>
      ))}
    </>
  );
}

/**
 * AI가 해소한 stale 목록 (DEC-016). AI는 결정 하나의 여러 대상을 같은 메모로 한꺼번에 해소하므로,
 * 같은 문서·같은 메모는 한 묶음으로 보이고 확인·되돌리기도 묶음 단위로 한다.
 */
function AiList({ items, done }: { items: AiResolution[]; done: () => void }) {
  const groups = new Map<string, AiResolution[]>();
  for (const r of items) {
    const key = `${r.docId}\u0000${r.note ?? ''}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const keysOf = (list: AiResolution[]) => list.map(r => ({ docId: r.docId, target: r.target }));
  return (
    <ul class="plain">
      {[...groups.values()].map(list => {
        const r = list[0]!;
        const latest = list.map(x => x.reviewedAt).sort().at(-1)!;
        return (
          <li key={`${r.docId}|${r.target}`}>
            <div class="ai-head">
              <Dot tone={list.some(x => x.state === 'stale') ? 'warn' : 'info'} /> <DocLink doc={{ id: r.docId, title: r.title }} />
              <span class="muted small"><Ago value={latest} /></span>
            </div>
            <div class="card-codes">{list.map(x => <code key={x.target}>{x.target}</code>)}</div>
            {r.note ? <blockquote class="ai-note small">{r.note}</blockquote> : <p class="muted small">{t('gui.todo.noNote')}</p>}
            <div class="buttons">
              <ActionButton label={t('gui.action.confirmAi')} kind="primary" run={() => post('reviews/confirm', { items: keysOf(list) })} done={done} />
              <ActionButton
                label={t('gui.action.reopenAi')}
                run={() => post('reviews/reopen', { items: keysOf(list) })}
                done={done}
              />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * 화면에 보인 AI 해소를 한번에 확인한다. 보낸 목록만 기록하므로 그사이 새로 생긴 해소는 남는다.
 * 되돌릴 버튼이 없는 동작이라 한 번 더 묻는다.
 */
function ConfirmAll({ items, done }: { items: AiResolution[]; done: () => void }) {
  const [asking, setAsking] = useState(false);
  if (!asking) return <button onClick={() => setAsking(true)}>{t('gui.action.confirmAll', { count: items.length })}</button>;
  return (
    <span class="confirm-all">
      <span class="small">{t('gui.todo.confirmAllAsk', { count: items.length })}</span>{' '}
      <ActionButton
        label={t('gui.action.confirm')}
        kind="primary"
        run={() => post('reviews/confirm', { items: items.map(r => ({ docId: r.docId, target: r.target })) })}
        done={() => {
          setAsking(false);
          done();
        }}
      />{' '}
      <button onClick={() => setAsking(false)}>{t('gui.action.cancel')}</button>
    </span>
  );
}

function TodoPage({ focus }: { focus: string | null }) {
  const { data, error, reload } = useLoad(() => get<Todo>('todo'), []);
  // 제안 카드는 따로 불러와 나중에 높이가 생기므로, 그 뒤에 다시 맞춘다
  const [proposalsLoaded, setProposalsLoaded] = useState(false);
  // 홈의 숫자 카드에서 들어오면 그 목록으로 내려간다. 제안 카드가 다 그려지면 한 번 더 맞춘다
  useScrollOnce(focus && `${focus}|${proposalsLoaded || !data?.proposals.length}`, !!data, () => document.getElementById(`todo-${focus}`), 'start');
  if (!data) return <Loading error={error} retry={reload} />;
  const open = data.requests.filter(r => r.status === 'open');
  const closed = data.requests.filter(r => r.status !== 'open');
  const counts = {
    proposals: data.proposals.length,
    ai: data.ai.length,
    stale: data.stale.length,
    broken: data.broken.length,
    requests: open.length,
    open: data.open.length,
    warnings: data.warnings.length,
  };
  const nothing = Object.values(counts).every(n => n === 0);
  return (
    <>
      <div class="todo-jump">
        {Object.entries(counts).map(([key, n]) => (
          <a key={key} href={`#/todo/${key}`} class={n > 0 ? '' : 'faded'}>{t(`gui.todo.${key}`)} <span class="count">{n}</span></a>
        ))}
      </div>
      {nothing && <p class="all-clear">{t('gui.home.allClear')}</p>}
      {counts.proposals > 0 && <Section id="todo-proposals" title={t('gui.todo.proposals')} count={counts.proposals}><Proposals loaded={() => setProposalsLoaded(true)} /></Section>}
      {counts.ai > 0 && (
        <Section id="todo-ai" title={t('gui.todo.ai')} count={counts.ai}>
          <p class="muted small">{t('gui.todo.aiHint')}</p>
          {counts.ai > 1 && <div class="buttons"><ConfirmAll items={data.ai} done={reload} /></div>}
          <AiList items={data.ai} done={reload} />
        </Section>
      )}
      {counts.stale > 0 && (
        <Section id="todo-stale" title={t('gui.home.stale')} count={counts.stale}>
          <StaleList items={data.stale} done={reload} />
        </Section>
      )}
      {counts.broken > 0 && (
        <Section id="todo-broken" title={t('gui.home.broken')} count={counts.broken}>
          <p class="muted small">{t('gui.todo.brokenHint')}</p>
          <ul class="plain">
            {data.broken.map(b => (
              <li key={`${b.docId}|${b.target}`}>
                <Dot tone="danger" /> <DocLink doc={{ id: b.docId, title: b.title ?? b.docId }} /> → <code>{b.target}</code>
                <span class="muted small"> — {t(`link.reason.${b.reason}`, { lang: b.lang ?? '' })}</span>
                {b.candidates.length > 0 && (
                  <div class="muted small candidates">
                    {t('gui.todo.candidates')}
                    {b.candidates.map(c => {
                      const at = c.indexOf('#');
                      return <a key={c} class="code-link" href={at < 0 ? codeHref(c) : codeHref(c.slice(0, at), c.slice(at + 1))}><code>{c}</code></a>;
                    })}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}
      <Section id="todo-requests" title={t('gui.todo.requests')} count={counts.requests}>
        {open.length ? <ul class="plain">{open.map(r => <RequestRow key={r.id} r={r} done={reload} />)}</ul> : <p class="muted">{t('gui.none')}</p>}
        {closed.length > 0 && (
          <details>
            <summary>{t('gui.requests.closed')} ({closed.length})</summary>
            <ul class="plain">{closed.map(r => <RequestRow key={r.id} r={r} done={reload} />)}</ul>
          </details>
        )}
      </Section>
      {counts.open > 0 && (
        <Section id="todo-open" title={t('gui.home.open')} count={counts.open}>
          <ul class="plain">{data.open.map(d => <li key={d.id}><DocLink doc={d} /></li>)}</ul>
        </Section>
      )}
      {counts.warnings > 0 && (
        <Section id="todo-warnings" title={t('gui.todo.warnings')} count={counts.warnings}>
          <p class="muted small">{t('gui.todo.warningsHint')}</p>
          <ul class="plain">
            {data.warnings.map((w, k) => (
              <li key={k}>
                {/* 메시지는 CLI용으로 경로를 앞에 붙여 오므로, 경로를 따로 보이는 여기서는 뗀다.
                    파일 이름으로 문서 칩을 달지 않는다: 문서의 기준은 frontmatter id라 파일 이름과 다르거나(중복 id) 색인되지 않았을 수 있다 */}
                <code class="small">{w.path}</code>
                <div class="small">{w.message.startsWith(`${w.path}: `) ? w.message.slice(w.path.length + 2) : w.message}</div>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

// ── 앱 ───────────────────────────────────────────────────────

// 이 앱 안에서 몇 번째로 연 페이지인지 history.state에 적어 둔다. 뒤로 버튼은 앱 안에 앞 페이지가 있을 때만
// history.back()으로 방문한 곳에 돌아간다. 주소로 바로 열었거나 새로 고친 첫 페이지는 0이라, 뒤로 가면 앱 밖으로
// 나가므로 버튼을 숨긴다. 기록은 항목마다 남아 앞·뒤로 오가도 맞다.
const depthOf = (state: unknown): number | null => {
  const d = (state as { dwDepth?: unknown } | null)?.dwDepth;
  return typeof d === 'number' ? d : null;
};
let navDepth = depthOf(history.state) ?? 0;
if (depthOf(history.state) === null) writeHistoryState({ ...(history.state ?? {}), dwDepth: 0 });

// 스크롤 위치도 항목마다 history.state에 적는다. 페이지 내용은 늦게 그려져 브라우저의 복원은 빗나가므로 직접 한다:
// 새 페이지는 맨 위에서 시작하고, 뒤로·앞으로 온 페이지는 내용이 그 높이만큼 그려질 때까지 기다렸다가 보던 자리로 간다.
history.scrollRestoration = 'manual';
let saveTimer = 0;
const saveScroll = () => {
  clearTimeout(saveTimer);
  // 복원을 기다리는 동안은 내용이 덜 그려져 잘린 위치라 적지 않는다 (원래 자리를 덮어 잃지 않게)
  if (restorePending) return;
  writeHistoryState({ ...(history.state ?? {}), dwScroll: Math.round(scrollY) });
};
// 스크롤이 멎으면 적는다 (매번 적으면 브라우저가 replaceState 횟수를 막는다). 누르는 순간에도 적어, 멎기 전에 떠나도 남는다
addEventListener('scroll', () => { clearTimeout(saveTimer); saveTimer = window.setTimeout(saveScroll, 200); }, { passive: true });
addEventListener('pointerdown', saveScroll, true);

const savedScrollOf = (state: unknown): number | null => {
  const y = (state as { dwScroll?: unknown } | null)?.dwScroll;
  return typeof y === 'number' ? y : null;
};
/** 지금 항목에 보던 자리가 있어 그리로 돌아가는 중인지. 그렇다면 useScrollOnce가 절·심볼로 끌어가지 않는다 */
let scrollSaved = false;
let restoring = 0;
let restorePending = false;
/**
 * 내용이 y까지 그려지면 그 자리로 간다. 3초 안에 못 가거나 사람이 먼저 움직이면 그만둔다.
 * requestAnimationFrame은 뒤에 있는 탭에서 멈추므로 타이머로 잰다.
 */
function restoreScroll(y: number) {
  clearTimeout(restoring);
  restorePending = true;
  const until = performance.now() + 3000;
  const stop = () => { clearTimeout(restoring); restorePending = false; removeEventListener('wheel', stop); removeEventListener('touchstart', stop); removeEventListener('keydown', stop); };
  addEventListener('wheel', stop, { passive: true, once: true });
  addEventListener('touchstart', stop, { passive: true, once: true });
  addEventListener('keydown', stop, { once: true });
  const step = () => {
    const reachable = document.documentElement.scrollHeight - innerHeight >= y - 2;
    if (reachable) { scrollTo(0, y); stop(); return; }
    if (performance.now() > until) { stop(); return; }
    restoring = window.setTimeout(step, 50);
  };
  restoring = window.setTimeout(step, 0);
}

function cancelRestore() {
  clearTimeout(restoring);
  restorePending = false;
}

// 새로 고침하거나 다른 문서에서 돌아와 이 앱이 다시 시작돼도, 그 항목에 적어 둔 자리로 간다
{
  const y = savedScrollOf(history.state);
  if (y !== null) { scrollSaved = true; restoreScroll(y); }
}

/**
 * 새 항목을 만들지 않고 주소를 바꾼다 (예전 주소를 옮길 때, 목차로 같은 문서 안을 옮길 때). 깊이를 그대로 두어 뒤로 버튼이
 * 앱 밖을 가리키지 않게 한다. 펼침·필터(dwView)는 남기고, 스크롤은 지금 옮겨 가는 곳이 정하므로 지운다.
 */
function replaceHash(hash: string) {
  const { dwScroll: _drop, ...rest } = (history.state ?? {}) as Record<string, unknown>;
  cancelRestore();
  scrollSaved = false;
  // 실패하면(횟수 제한) 브라우저에 맡긴다. 새 항목이 되지만 주소는 옮겨진다
  if (!writeHistoryState({ ...rest, dwDepth: navDepth }, hash)) { location.hash = hash; return; }
  dispatchEvent(new HashChangeEvent('hashchange'));
}

/** 방문한 앞 페이지로 돌아간다. 앱 안에 앞 페이지가 없으면 그리지 않는다 */
function BackButton() {
  if (navDepth <= 0) return null;
  return <button type="button" class="ghost-link" onClick={() => history.back()}>← {t('gui.back')}</button>;
}

function useHash(): string {
  const [hash, setHash] = useState(location.hash || '#/');
  useEffect(() => {
    const onChange = () => {
      clearTimeout(saveTimer);
      const known = depthOf(history.state);
      cancelRestore();
      if (known === null) {
        // 새로 연 페이지: 앞 페이지의 스크롤을 물려받지 않는다 (절로 가는 것은 각 페이지가 한다)
        navDepth += 1;
        writeHistoryState({ ...(history.state ?? {}), dwDepth: navDepth });
        scrollSaved = false;
        scrollTo(0, 0);
      } else {
        navDepth = known;
        const y = savedScrollOf(history.state);
        scrollSaved = y !== null;
        // 보던 자리를 적기 전에 떠난 항목은 맨 위에서 다시 시작한다 (앞 페이지 위치가 남지 않게)
        if (y === null) scrollTo(0, 0);
        else restoreScroll(y);
      }
      setHash(location.hash || '#/');
    };
    addEventListener('hashchange', onChange);
    return () => removeEventListener('hashchange', onChange);
  }, []);
  return hash;
}

const NAV = [
  { hash: '#/', key: 'gui.nav.home' },
  { hash: '#/recent', key: 'gui.nav.recent' },
  { hash: '#/structure', key: 'gui.nav.structure' },
  { hash: '#/decisions', key: 'gui.nav.decisions' },
  { hash: '#/code', key: 'gui.nav.code' },
  { hash: '#/docs', key: 'gui.nav.docs' },
  { hash: '#/todo', key: 'gui.nav.todo' },
];

/** 검색 결과의 [일치] 표시를 강조로 바꾼다 (search.ts의 snippet 형식) */
/** 검색 발췌. FTS가 맞은 낱말을 [ ]로 감싸 준다. 본문의 Markdown 머리·강조 기호는 걷어낸다 */
function Snippet({ text }: { text: string }) {
  const plain = (s: string) => s.replace(/(^|\s)#{1,6}\s/g, '$1').replace(/\*\*|`/g, '');
  return <>{text.split(/\[([^\]]*)\]/).map((part, k) => (k % 2 ? <mark key={k}>{part}</mark> : plain(part)))}</>;
}

/** nav의 전역 검색. '/'로 포커스, 위아래 화살표로 고르고 Enter로 연다 */
/** 검색창: 문서(본문 검색)와 코드(파일·심볼 이름)를 함께 찾는다. 위아래 화살표는 두 무리를 이어서 움직인다 */
function SearchBox() {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<DocHit[]>([]);
  const [codeHits, setCodeHits] = useState<CodeHit[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        e.preventDefault();
        input.current?.focus();
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    if (!q.trim()) {
      setHits([]);
      setCodeHits([]);
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      Promise.all([get<DocHit[]>(`search?q=${enc(q)}`).catch(() => []), get<CodeHit[]>(`search/code?q=${enc(q)}`).catch(() => [])]).then(([h, c]) => {
        if (!alive) return;
        setHits(h);
        setCodeHits(c);
        setActive(0);
      });
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [q]);
  const hrefs = [...hits.map(h => `#/docs/${enc(h.id)}`), ...codeHits.map(c => codeHref(c.path, c.symbol))];
  const go = (href: string) => {
    location.hash = href;
    setOpen(false);
    setQ('');
    input.current?.blur();
  };
  return (
    <div class="search">
      <input
        ref={input}
        type="search"
        aria-label={t('gui.search.label')}
        placeholder={t('gui.search.placeholder')}
        value={q}
        onInput={e => {
          setQ((e.target as HTMLInputElement).value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={e => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive(i => Math.min(i + 1, hrefs.length - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive(i => Math.max(i - 1, 0));
          } else if (e.key === 'Enter' && hrefs[active]) {
            go(hrefs[active]!);
          } else if (e.key === 'Escape') {
            setOpen(false);
            input.current?.blur();
          }
        }}
      />
      {open && q.trim() && (
        <ul class="search-results" role="listbox">
          {hrefs.length === 0 && <li class="muted small">{t('gui.search.none')}</li>}
          {hits.map((h, i) => (
            <li
              key={h.id}
              role="option"
              aria-selected={i === active}
              class={i === active ? 'active' : ''}
              onMouseDown={e => {
                e.preventDefault();
                go(hrefs[i]!);
              }}
            >
              <div class={RETIRED.has(h.status) ? 'faded' : ''}>
                <Badge kind="type" value={h.type} /> <span class="doc-id">{h.id}</span> {h.title}
                {!['accepted', 'open'].includes(h.status) && <> <Badge kind="status" value={h.status} /></>}
              </div>
              <div class="muted small"><Snippet text={h.snippet} /></div>
            </li>
          ))}
          {codeHits.length > 0 && <li class="search-group muted small" role="presentation">{t('gui.search.code')}</li>}
          {codeHits.map((c, k) => {
            const i = hits.length + k;
            return (
              <li
                key={`${c.path}#${c.symbol ?? ''}:${c.line ?? ''}`}
                role="option"
                aria-selected={i === active}
                class={i === active ? 'active' : ''}
                onMouseDown={e => {
                  e.preventDefault();
                  go(hrefs[i]!);
                }}
              >
                <div>
                  <span class="muted small">{c.kind}</span> <code>{c.symbol ?? c.path}</code>
                  {c.symbol && <span class="muted small"> · {c.path}{c.line ? `:${c.line}` : ''}</span>}
                </div>
                {c.doc && <div class="muted small sym-doc">{c.doc}</div>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function App() {
  const hash = useHash();
  // 문서 주소 뒤의 '#절'은 [[ID#절]] 링크가 붙인다 (docHref)
  const doc = /^#\/docs\/([^#]+)(?:#(.*))?$/.exec(hash);
  const code = /^#\/code(?:\/([^#]*))?(?:#(.*))?$/.exec(hash);
  const todo = /^#\/todo(?:\/(\w+))?$/.exec(hash);
  const recent = /^#\/recent(?:\/(\w+))?$/.exec(hash);
  const report = /^#\/reports\/([^/#]+)$/.exec(hash);
  const codePath = code ? (code[1] ?? '').split('/').map(decodeURIComponent).join('/') : '';
  // 예전 주소(제안함·요청)는 할 일 탭의 그 목록으로 보낸다
  const legacy = hash === '#/proposals' ? 'proposals' : hash === '#/requests' ? 'requests' : null;
  // key: 다른 문서로 옮기면 펼침 상태(더 보기·대체 접기)를 새로 시작한다
  const page = doc ? <DocPage key={decodeURIComponent(doc[1]!)} id={decodeURIComponent(doc[1]!)} section={doc[2] ? decodeURIComponent(doc[2]) : null} />
    : code ? <CodePage path={codePath} symbol={code[2] ? decodeURIComponent(code[2]) : null} />
    : todo || legacy ? <TodoPage focus={todo?.[1] ?? legacy} />
    : recent ? <RecentTab kind={recent[1] ?? 'all'} />
    : report ? <ReportPage id={decodeURIComponent(report[1]!)} />
    : hash === '#/docs' ? <Docs />
    : hash === '#/structure' ? <Structure />
    : hash === '#/decisions' ? <Decisions />
    : <Home />;
  // 예전 주소 '#/home/recent'(홈의 최근 바뀐 페이지 절)는 최근 탭으로 옮겼다. 보고서 목록은 따로 없고 최근 탭의 보고서 필터다
  useEffect(() => {
    if (hash === '#/home/recent') replaceHash('#/recent/page');
    else if (hash === '#/reports') replaceHash('#/recent/report');
  }, [hash]);
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = nav.current;
    if (!el) return;
    const set = () => document.documentElement.style.setProperty('--nav-h', `${el.offsetHeight}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const current = doc ? '#/docs' : code ? '#/code' : todo || legacy ? '#/todo' : recent || report ? '#/recent' : hash.startsWith('#/home') ? '#/' : hash;
  return (
    <>
      <nav ref={nav}>
        <span class="brand">DevWiki</span>
        {NAV.map(n => <a key={n.hash} href={n.hash} class={current === n.hash ? 'current' : ''}>{t(n.key)}</a>)}
        <SearchBox />
      </nav>
      <main class={doc ? 'wide' : ''}>{page}</main>
    </>
  );
}

const root = document.getElementById('app')!;
get<{ lang: string; messages: Record<string, string> }>('messages').then(
  ({ lang, messages: loaded }) => {
    messages = loaded;
    document.documentElement.lang = lang;
    render(<App />, root);
  },
  (e: Error) => {
    root.textContent = e.message;
  },
);
