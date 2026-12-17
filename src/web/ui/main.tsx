// DevWiki GUI: 사람이 위키를 훑어보고 제안·요청·stale을 처리하는 화면 (M1a 최소판: 홈, 문서, 제안함, 요청).
import { render, type ComponentChildren } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { enc, get, post, type DocDetail, type DocSummary, type LinkIssue, type Overview, type RequestItem } from './api.ts';
import { Markdown } from './markdown.tsx';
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
  // 브라우저 탭으로 돌아오면 다시 불러온다. 그사이 AI가 제안하거나 hook이 갱신한 것이 보이게 하기 위해서다.
  // 주기적으로 묻지 않는 이유: 열람 기록(gui.view)이 쌓여 "사람이 봤다" 지표가 부풀기 때문이다.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') setTick(n => n + 1);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);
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

function Badge({ kind, value }: { kind: 'type' | 'status' | 'link'; value: string }) {
  return <span class={`badge ${kind}-${value}`}>{t(`gui.${kind}.${value}`)}</span>;
}

function DocLink({ doc }: { doc: { id: string; title: string } }) {
  return (
    <a href={`#/docs/${enc(doc.id)}`}>
      <span class="doc-id">{doc.id}</span> {doc.title}
    </a>
  );
}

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

const TYPE_ORDER = ['vision', 'goal', 'non-goal', 'decision', 'spec', 'glossary', 'note'];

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

function DocPage({ id }: { id: string }) {
  const { data, error, reload } = useLoad(() => get<DocDetail>(`docs/${enc(id)}`), [id]);
  if (!data) return <Loading error={error} retry={reload} />;
  // 본문 첫 줄의 '# 제목'은 머리에 이미 보이므로 뺀다.
  const body = data.body.replace(/^#\s+.*(\r?\n)+/, '');
  const stale = data.links.filter(l => l.state === 'stale').map(l => ({ docId: data.id, target: l.target }));
  return (
    <article>
      <p><a href="#/docs">← {t('gui.back')}</a></p>
      <header class="doc-header">
        <div><Badge kind="type" value={data.type} /> <Badge kind="status" value={data.status} /> <span class="doc-id">{data.id}</span></div>
        <h1>{data.title}</h1>
        {(data.strength || data.decidedAt) && (
          <p class="muted small">{t('gui.doc.meta', { strength: data.strength ?? '-', decided: data.decidedAt ?? '-', confirmed: data.lastConfirmed ?? '-' })}</p>
        )}
        <p class="muted small">{t('gui.doc.file', { path: data.path })}</p>
        {data.status === 'proposed' && <ProposalActions id={data.id} done={reload} />}
      </header>
      <Markdown source={body} />
      <Section title={t('gui.doc.links')} count={data.links.length}>
        {data.links.length === 0 ? <p class="muted">{t('gui.doc.noLinks')}</p> : (
          <ul class="plain">
            {data.links.map(l => <li key={l.target}><Badge kind="link" value={l.state} /> <code>{l.target}</code></li>)}
          </ul>
        )}
        {stale.length > 0 && <StaleList items={stale} done={reload} />}
      </Section>
    </article>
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
          <Markdown source={d.body.replace(/^#\s+.*(\r?\n)+/, '')} />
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
  { hash: '#/docs', key: 'gui.nav.docs' },
  { hash: '#/proposals', key: 'gui.nav.proposals' },
  { hash: '#/requests', key: 'gui.nav.requests' },
];

function App() {
  const hash = useHash();
  const doc = /^#\/docs\/(.+)$/.exec(hash);
  const page = doc ? <DocPage id={decodeURIComponent(doc[1]!)} />
    : hash === '#/docs' ? <Docs />
    : hash === '#/proposals' ? <Proposals />
    : hash === '#/requests' ? <Requests />
    : <Home />;
  const current = doc ? '#/docs' : hash;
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
