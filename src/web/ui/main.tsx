// DevWiki GUI: 사람이 위키를 훑어보고 제안·요청·stale을 처리하는 화면.
// 홈(목차·최근 바뀐 페이지·처리할 것), 주제 페이지, 결정 섹션, 코드 페이지, 문서, 제안함, 요청 (PLAN.md §13).
import { render, type ComponentChildren } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import {
  enc,
  get,
  onWikiChange,
  post,
  type CodeView,
  type DecisionRow,
  type DocBrief,
  type DocDetail,
  type DocSummary,
  type LinkIssue,
  type Overview,
  type RecentPage,
  type RequestItem,
  type TreeNode,
  type Timeline,
  type TimelineEvent,
} from './api.ts';
import { Markdown, slug } from './markdown.tsx';
import { foldDiff, getSeen, lineDiff, markSeen } from './seen.ts';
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

function DocLink({ doc }: { doc: { id: string; title: string } }) {
  return (
    <a href={`#/docs/${enc(doc.id)}`}>
      <span class="doc-id">{doc.id}</span> {doc.title}
    </a>
  );
}

const codeHref = (path: string) => `#/code/${path.split('/').map(enc).join('/')}`;

function Section({ title, count, children }: { title: string; count?: number; children: ComponentChildren }) {
  return (
    <section>
      <h2>
        {title}
        {count !== undefined && <span class="count">{count}</span>}
      </h2>
      {children}
    </section>
  );
}

function DocList({ docs }: { docs: DocBrief[] }) {
  return docs.length ? (
    <ul class="plain">
      {docs.map(d => (
        <li key={d.id}>
          <Badge kind="type" value={d.type} /> <DocLink doc={d} /> {d.status !== 'accepted' && <Badge kind="status" value={d.status} />}
        </li>
      ))}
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

function ProposalActions({ id, done }: { id: string; done: () => void }) {
  return (
    <div class="buttons">
      <ActionButton label={t('gui.action.accept')} kind="primary" run={() => post(`docs/${enc(id)}/accept`)} done={done} />
      <TextAction label={t('gui.action.reject')} prompt={t('gui.prompt.rejectReason')} required run={reason => post(`docs/${enc(id)}/reject`, { reason })} done={done} />
    </div>
  );
}

function StaleList({ items, done }: { items: LinkIssue[]; done: () => void }) {
  return (
    <ul class="plain">
      {items.map(s => (
        <li key={`${s.docId}|${s.target}`}>
          <a href={`#/docs/${enc(s.docId)}`} class="doc-id">{s.docId}</a> → <code>{s.target}</code>{' '}
          <TextAction
            label={t('gui.action.resolve')}
            prompt={t('gui.prompt.resolveNote')}
            required={false}
            run={note => post(`docs/${enc(s.docId)}/resolve`, { target: s.target, ...(note ? { note } : {}) })}
            done={done}
          />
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
      {r.status !== 'open' && (
        <div class="muted small">
          {r.note && <span>{r.note} · </span>}
          {r.by && <span>{t('gui.requests.by', { by: r.by })} · </span>}
          {r.status === 'done' && (r.files?.length ? t('gui.requests.files', { files: r.files.join(', ') }) : t('gui.requests.noFiles'))}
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

function Tree({ nodes }: { nodes: TreeNode[] }) {
  return (
    <ul class="tree">
      {nodes.map(n => (
        <li key={n.id}>
          <a href={`#/docs/${enc(n.id)}`}>{n.title}</a>
          {n.children.length > 0 && <Tree nodes={n.children} />}
        </li>
      ))}
    </ul>
  );
}

/** 이 브라우저에서 마지막으로 확인한 뒤 바뀌었는지. 한 번도 열지 않은 페이지는 'new'다 */
function seenState(id: string, hash: string): 'changed' | 'new' | 'same' {
  const seen = getSeen(id);
  return !seen ? 'new' : seen.hash !== hash ? 'changed' : 'same';
}

function SeenBadge({ id, hash }: { id: string; hash: string }) {
  const state = seenState(id, hash);
  return state === 'same' ? null : <Badge kind="seen" value={state} />;
}

const when = (iso: string) => (iso ? new Date(iso).toLocaleString() : '');

function RecentList({ pages }: { pages: RecentPage[] }) {
  return (
    <ul class="plain">
      {pages.map(p => (
        <li key={p.id}>
          <DocLink doc={p} /> <SeenBadge id={p.id} hash={p.bodyHash} />
          <div class="muted small">
            {p.uncommitted ? t('gui.recent.uncommitted', { at: when(p.changedAt) }) : p.author ? t('gui.recent.committed', { author: p.author, at: when(p.changedAt) }) : when(p.changedAt)}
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

function Home() {
  const { data, error, reload } = useLoad(() => get<Overview>('overview'), []);
  if (!data) return <Loading error={error} retry={reload} />;
  const attention = data.proposals.length + data.stale.length + data.broken.length + data.requests.length + data.open.length;
  return (
    <>
      <section class="vision">
        <h2>{t('gui.home.vision')}</h2>
        {data.vision ? <p class="vision-title"><DocLink doc={data.vision} /></p> : <p class="muted">{t('gui.home.noVision')}</p>}
      </section>
      <div class="columns">
        <Section title={t('gui.home.topics')} count={data.topics.length}>
          {data.topics.length ? <Tree nodes={data.topics} /> : <p class="muted">{t('gui.home.noTopics')}</p>}
        </Section>
        <Section title={t('gui.home.recent')}>
          {data.recent.length ? <RecentList pages={data.recent} /> : <p class="muted">{t('gui.none')}</p>}
        </Section>
      </div>
      {attention === 0 && <p class="all-clear">{t('gui.home.allClear')}</p>}
      {data.proposals.length > 0 && (
        <Section title={t('gui.home.proposals')} count={data.proposals.length}>
          <ul class="plain">
            {data.proposals.map(d => (
              <li key={d.id}>
                <Badge kind="type" value={d.type} /> <DocLink doc={d} />
                <ProposalActions id={d.id} done={reload} />
              </li>
            ))}
          </ul>
        </Section>
      )}
      {data.open.length > 0 && (
        <Section title={t('gui.home.open')} count={data.open.length}>
          <ul class="plain">{data.open.map(d => <li key={d.id}><DocLink doc={d} /></li>)}</ul>
        </Section>
      )}
      {data.requests.length > 0 && (
        <Section title={t('gui.home.requests')} count={data.requests.length}>
          <ul class="plain">{data.requests.map(r => <RequestRow key={r.id} r={r} done={reload} />)}</ul>
        </Section>
      )}
      {data.stale.length > 0 && (
        <Section title={t('gui.home.stale')} count={data.stale.length}>
          <StaleList items={data.stale} done={reload} />
        </Section>
      )}
      {data.broken.length > 0 && (
        <Section title={t('gui.home.broken')} count={data.broken.length}>
          <ul class="plain">{data.broken.map(b => <li key={`${b.docId}|${b.target}`}><span class="doc-id">{b.docId}</span> → <code>{b.target}</code></li>)}</ul>
        </Section>
      )}
      {data.warnings > 0 && <p class="muted">{t('gui.home.warnings', { count: data.warnings })}</p>}
      <div class="columns">
        <Section title={t('gui.home.goals')} count={data.goals.length}>
          {data.goals.length ? <ul class="plain">{data.goals.map(d => <li key={d.id}><DocLink doc={d} /></li>)}</ul> : <p class="muted">{t('gui.none')}</p>}
        </Section>
        <Section title={t('gui.home.nonGoals')} count={data.nonGoals.length}>
          {data.nonGoals.length ? <ul class="plain">{data.nonGoals.map(d => <li key={d.id}><DocLink doc={d} /></li>)}</ul> : <p class="muted">{t('gui.none')}</p>}
        </Section>
      </div>
    </>
  );
}

const TYPE_ORDER = ['vision', 'goal', 'non-goal', 'decision', 'topic', 'spec', 'glossary', 'note', 'reference'];

function Docs() {
  const { data, error, reload } = useLoad(() => get<DocSummary[]>('docs'), []);
  const [filter, setFilter] = useState('all');
  if (!data) return <Loading error={error} retry={reload} />;
  const types = TYPE_ORDER.filter(type => data.some(d => d.type === type));
  const shown = data.filter(d => filter === 'all' || d.type === filter);
  return (
    <>
      <div class="tabs">
        {['all', ...types].map(type => (
          <button key={type} class={filter === type ? 'selected' : ''} onClick={() => setFilter(type)}>
            {type === 'all' ? t('gui.docs.filterAll') : t(`gui.type.${type}`)}
          </button>
        ))}
      </div>
      {shown.length === 0 ? <p class="muted">{t('gui.none')}</p> : (
        <ul class="plain doc-list">
          {shown.map(d => (
            <li key={d.id} class={d.status === 'superseded' || d.status === 'rejected' ? 'faded' : ''}>
              <Badge kind="type" value={d.type} /> <DocLink doc={d} /> {d.status !== 'accepted' && <Badge kind="status" value={d.status} />}
            </li>
          ))}
        </ul>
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

function DocPage({ id, section }: { id: string; section: string | null }) {
  const { data, error, reload } = useLoad(() => get<DocDetail>(`docs/${enc(id)}`), [id]);
  const [showDiff, setShowDiff] = useState(false);
  const [, setSeenTick] = useState(0);
  // [[ID#절]]로 들어오면 본문에서 그 제목을 찾아 보여준다. 못 찾으면 페이지 맨 위에 둔다.
  useEffect(() => {
    if (!data || !section) return;
    const want = slug(section);
    const heading = [...document.querySelectorAll('.markdown h2, .markdown h3, .markdown h4, .markdown h5, .markdown h6')].find(h => slug(h.textContent ?? '') === want);
    heading?.scrollIntoView({ block: 'start' });
  }, [data, section]);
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
  const decided = refs.filter(r => r.doc?.type === 'decision');
  const childIds = new Set(children.map(c => c.id));
  const otherRefs = refs.filter(r => r.doc && r.doc.type !== 'decision' && !childIds.has(r.doc.id) && r.doc.id !== parent?.id);
  const missingRefs = refs.filter(r => !r.doc);
  const refMap = new Map(refs.map(r => [r.target, r.doc]));
  const codeFiles = new Set(
    data.links.filter(l => l.state !== 'broken' && l.state !== 'missing' && l.kind !== 'glob').map(l => l.target.split('#')[0]!),
  );
  return (
    <article>
      <p class="crumbs">
        <a href="#/docs">← {t('gui.back')}</a>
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
            <div key={r.target} class={`card decided ${r.doc!.status !== 'accepted' && r.doc!.status !== 'open' ? 'faded' : ''}`}>
              <div>
                <DocLink doc={r.doc!} /> {r.doc!.status !== 'accepted' && <Badge kind="status" value={r.doc!.status} />} <ImplBadge value={r.doc!.implementation} />
              </div>
              <div class="small"><Markdown source={r.doc!.summary} /></div>
              <p class="muted small">{t('gui.doc.meta', { strength: r.doc!.strength ?? '-', decided: r.doc!.decidedAt ?? '-', confirmed: '-' })}</p>
            </div>
          ))}
        </Section>
      )}
      {children.length > 0 && <Section title={t('gui.page.children')} count={children.length}><DocList docs={children} /></Section>}
      {related.length > 0 && <Section title={t('gui.page.related')} count={related.length}><DocList docs={related} /></Section>}
      {otherRefs.length > 0 && <Section title={t('gui.page.refs')} count={otherRefs.length}><DocList docs={otherRefs.map(r => r.doc!)} /></Section>}
      {missingRefs.length > 0 && (
        <p class="muted small">{t('gui.page.missingRefs', { targets: missingRefs.map(r => r.target).join(', ') })}</p>
      )}
      {backlinks.length > 0 && <Section title={t('gui.page.backlinks')} count={backlinks.length}><DocList docs={backlinks} /></Section>}
      <Section title={t('gui.doc.links')} count={data.links.length}>
        {data.links.length === 0 ? <p class="muted">{t('gui.doc.noLinks')}</p> : (
          <ul class="plain">
            {data.links.map(l => (
              <li key={l.target}>
                <Badge kind="link" value={l.state} /> {l.source === 'body' && <Badge kind="source" value="body" />}{' '}
                {codeFiles.has(l.target.split('#')[0]!) ? <a href={codeHref(l.target.split('#')[0]!)}><code>{l.target}</code></a> : <code>{l.target}</code>}
              </li>
            ))}
          </ul>
        )}
        {stale.length > 0 && <StaleList items={stale} done={reload} />}
      </Section>
      <DocTimeline key={data.id} id={data.id} />
    </article>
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
          <a href={codeHref(f)}><code>{f}</code></a>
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
              {t('gui.timeline.narrative')} {e.pages.map((d, k) => <span key={d.id}>{k > 0 && ', '}<DocLink doc={d} /></span>)}
            </div>
          )}
          <FileList files={e.files} unreviewed={e.unreviewed} />
        </li>
      );
  }
}

const TIMELINE_PAGE = 40;

function TimelineList({ events }: { events: TimelineEvent[] }) {
  const [shown, setShown] = useState(TIMELINE_PAGE);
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
  const [open, setOpen] = useState(false);
  return (
    <Section title={t('gui.timeline.title')}>
      {open ? <LoadedTimeline id={id} /> : <button onClick={() => setOpen(true)}>{t('gui.timeline.show')}</button>}
    </Section>
  );
}

function DecisionItem({ d }: { d: DecisionRow }) {
  return (
    <li class={`decision-row ${d.status === 'superseded' || d.status === 'rejected' ? 'faded' : ''}`}>
      <div>
        <DocLink doc={d} /> {d.strength === 'must' && <span class="badge strength-must">must</span>} <ImplBadge value={d.implementation} />{' '}
        <span class="muted small">{d.decidedAt ?? ''}</span>
      </div>
      {d.summary && <div class="small"><Markdown source={d.summary} /></div>}
      <div class="muted small">
        {d.supersedes && <span>{t('gui.decisions.supersedes', { id: d.supersedes })} </span>}
        {d.supersededBy && <span>{t('gui.decisions.supersededBy', { id: d.supersededBy })} </span>}
        {d.topics.length > 0 && (
          <span>
            {t('gui.decisions.topics')}{' '}
            {d.topics.map((tp, k) => <span key={tp.id}>{k > 0 && ', '}<a href={`#/docs/${enc(tp.id)}`}>{tp.title}</a></span>)}
          </span>
        )}
      </div>
    </li>
  );
}

function DecisionLog() {
  const { data, error, reload } = useLoad(() => get<TimelineEvent[]>('decisions/log'), []);
  if (!data) return <Loading error={error} retry={reload} />;
  return <TimelineList events={data} />;
}

function Decisions() {
  const [byTime, setByTime] = useState(false);
  const toggle = (
    <p class="toggle">
      <button class={byTime ? '' : 'primary'} onClick={() => setByTime(false)}>{t('gui.decisions.byStatus')}</button>{' '}
      <button class={byTime ? 'primary' : ''} onClick={() => setByTime(true)}>{t('gui.decisions.byTime')}</button>
    </p>
  );
  return (
    <>
      {toggle}
      {byTime ? <DecisionLog /> : <DecisionSections />}
    </>
  );
}

function DecisionSections() {
  const { data, error, reload } = useLoad(() => get<DecisionRow[]>('decisions'), []);
  if (!data) return <Loading error={error} retry={reload} />;
  const group = (status: string) => data.filter(d => d.status === status);
  const groups: [string, DecisionRow[]][] = [
    ['gui.decisions.open', group('open')],
    ['gui.decisions.proposed', group('proposed')],
    ['gui.decisions.active', group('accepted')],
    ['gui.decisions.superseded', group('superseded')],
  ];
  const rejected = group('rejected');
  return (
    <>
      {groups.filter(([, list]) => list.length).map(([key, list]) => (
        <Section key={key} title={t(key)} count={list.length}>
          <ul class="plain">{list.map(d => <DecisionItem key={d.id} d={d} />)}</ul>
        </Section>
      ))}
      {rejected.length > 0 && (
        <details>
          <summary>{t('gui.decisions.rejected')} ({rejected.length})</summary>
          <ul class="plain">{rejected.map(d => <DecisionItem key={d.id} d={d} />)}</ul>
        </details>
      )}
      {data.length === 0 && <p class="muted">{t('gui.none')}</p>}
    </>
  );
}

function CodePage({ path }: { path: string }) {
  const { data, error, reload } = useLoad(() => get<CodeView>(`code?path=${enc(path)}`), [path]);
  if (!data) return <Loading error={error} retry={reload} />;
  const parts = data.path ? data.path.split('/') : [];
  const crumbs = (
    <p class="crumbs">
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
        <table class="code-table">
          <tbody>
            {data.entries.map(e => (
              <tr key={e.path}>
                <td><a href={codeHref(e.path)}>{e.kind === 'dir' ? `${e.name}/` : e.name}</a></td>
                <td class="muted small">{e.kind === 'dir' ? t('gui.code.files', { count: e.files }) : ''}</td>
                <td class="small">{e.docs > 0 ? t('gui.code.docs', { count: e.docs }) : ''}</td>
                <td class="small">{e.stale > 0 && <span class="badge link-stale">{t('gui.code.stale', { count: e.stale })}</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </>
    );
  }
  const topics = data.docs.filter(d => d.type === 'topic' || d.type === 'reference');
  const rules = data.docs.filter(d => d.type !== 'topic' && d.type !== 'reference');
  const linkList = (list: typeof data.docs) =>
    list.length ? (
      <ul class="plain">
        {list.map(d => (
          <li key={`${d.id}|${d.target}`}>
            <Badge kind="link" value={d.state} /> <Badge kind="type" value={d.type} /> <DocLink doc={d} /> <span class="muted small">← <code>{d.target}</code></span>
          </li>
        ))}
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
        <Section title={t('gui.code.topicsHere')} count={topics.length}>{linkList(topics)}</Section>
        <Section title={t('gui.code.rulesHere')} count={rules.length}>{linkList(rules)}</Section>
      </div>
      <Section title={t('gui.code.symbols')} count={data.symbols.length}>
        {data.symbols.length === 0 ? <p class="muted">{t('gui.code.noSymbols')}</p> : (
          <table class="code-table">
            <tbody>
              {data.symbols.map(s => (
                <tr key={`${s.qualifiedName}:${s.startLine}`}>
                  <td class="muted small">{s.kind}</td>
                  <td><code>{s.qualifiedName}</code>{s.exported && <span class="muted small"> · export</span>}</td>
                  <td class="small"><code>{s.signature ?? ''}</code></td>
                  <td class="muted small">{t('gui.code.lines', { start: s.startLine, end: s.endLine })}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
    </>
  );
}

function Proposals() {
  const { data, error, reload } = useLoad(async () => {
    const docs = await get<DocSummary[]>('docs');
    return Promise.all(docs.filter(d => d.status === 'proposed').map(d => get<DocDetail>(`docs/${enc(d.id)}`)));
  }, []);
  if (!data) return <Loading error={error} retry={reload} />;
  if (data.length === 0) return <p class="all-clear">{t('gui.home.allClear')}</p>;
  return (
    <>
      {data.map(d => (
        <article key={d.id} class="card">
          <div><Badge kind="type" value={d.type} /> <span class="doc-id">{d.id}</span></div>
          <h2>{d.title}</h2>
          <Markdown source={d.body.replace(/^#\s+.*(\r?\n)+/, '')} links={{ refs: new Map(d.wiki.refs.map(r => [r.target, r.doc])), docPath: d.path }} />
          {/* 연결을 상태와 함께 보여준다. 대상이 없는 경로는 승인 전에 눈에 띄어야 한다. */}
          <p class="small">
            <strong>{t('gui.doc.links')}</strong>{' '}
            {d.links.length === 0
              ? <span class="muted">{t('gui.doc.noLinks')}</span>
              : d.links.map(l => <span key={l.target} class="link-item"><Badge kind="link" value={l.state} /> <code>{l.target}</code></span>)}
          </p>
          <ProposalActions id={d.id} done={reload} />
        </article>
      ))}
    </>
  );
}

function Requests() {
  const { data, error, reload } = useLoad(() => get<RequestItem[]>('requests'), []);
  if (!data) return <Loading error={error} retry={reload} />;
  const open = data.filter(r => r.status === 'open');
  const closed = data.filter(r => r.status !== 'open');
  return (
    <>
      <Section title={t('gui.requests.open')} count={open.length}>
        {open.length ? <ul class="plain">{open.map(r => <RequestRow key={r.id} r={r} done={reload} />)}</ul> : <p class="muted">{t('gui.none')}</p>}
      </Section>
      <Section title={t('gui.requests.closed')} count={closed.length}>
        {closed.length ? <ul class="plain">{closed.map(r => <RequestRow key={r.id} r={r} done={reload} />)}</ul> : <p class="muted">{t('gui.none')}</p>}
      </Section>
    </>
  );
}

// ── 앱 ───────────────────────────────────────────────────────

function useHash(): string {
  const [hash, setHash] = useState(location.hash || '#/');
  useEffect(() => {
    const onChange = () => setHash(location.hash || '#/');
    addEventListener('hashchange', onChange);
    return () => removeEventListener('hashchange', onChange);
  }, []);
  return hash;
}

const NAV = [
  { hash: '#/', key: 'gui.nav.home' },
  { hash: '#/decisions', key: 'gui.nav.decisions' },
  { hash: '#/code', key: 'gui.nav.code' },
  { hash: '#/docs', key: 'gui.nav.docs' },
  { hash: '#/proposals', key: 'gui.nav.proposals' },
  { hash: '#/requests', key: 'gui.nav.requests' },
];

function App() {
  const hash = useHash();
  // 문서 주소 뒤의 '#절'은 [[ID#절]] 링크가 붙인다 (docHref)
  const doc = /^#\/docs\/([^#]+)(?:#(.*))?$/.exec(hash);
  const code = /^#\/code(?:\/(.*))?$/.exec(hash);
  const codePath = code ? (code[1] ?? '').split('/').map(decodeURIComponent).join('/') : '';
  const page = doc ? <DocPage id={decodeURIComponent(doc[1]!)} section={doc[2] ? decodeURIComponent(doc[2]) : null} />
    : code ? <CodePage path={codePath} />
    : hash === '#/docs' ? <Docs />
    : hash === '#/decisions' ? <Decisions />
    : hash === '#/proposals' ? <Proposals />
    : hash === '#/requests' ? <Requests />
    : <Home />;
  const current = doc ? '#/docs' : code ? '#/code' : hash;
  return (
    <>
      <nav>
        <span class="brand">DevWiki</span>
        {NAV.map(n => <a key={n.hash} href={n.hash} class={current === n.hash ? 'current' : ''}>{t(n.key)}</a>)}
      </nav>
      <main>{page}</main>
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
