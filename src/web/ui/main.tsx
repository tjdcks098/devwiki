// DevWiki GUI: 사람이 위키를 훑어보고 제안·요청·stale을 처리하는 화면.
// 홈(대시보드), 구조(목차·관계 그래프), 결정, 코드, 문서, 검토(제안·AI 해소 확인·stale·경고·완료 확인), 작업(마일스톤·요청) (PLAN.md §13, DEC-082).
import { Fragment, render, type ComponentChildren } from 'preact';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  enc,
  get,
  onCodeScan,
  onConnection,
  setUnreachableText,
  onUpdateEvent,
  onWikiChange,
  post,
  type AiResolution,
  type CodeEntryStats,
  type CodeView,
  type DecisionRow,
  type DocBrief,
  type DocDetail,
  type CodeHit,
  type DocHit,
  type TermHit,
  type DocRow,
  type DocSummary,
  type LinkIssue,
  type Overview,
  type RecentEvent,
  type RecentPage,
  type RecordHit,
  type ReportSummary,
  type ReportView,
  type RequestItem,
  type TreeNode,
  type Timeline,
  type TimelineEvent,
  type UsageResult,
  type CallNeighbors,
  type CallResult,
  type GlossaryItem,
  type TaskView,
  type RunEstimate,
  type TaskRunState,
  type LanguageSettings,
  type LlmSettings,
  type LlmModels,
  type CodeGapsView,
  type FileDeps,
  type DirDeps,
  type ReviewDiff,
  type FileHistory,
  type FilePatch,
  type DirGraph,
  type PackageEdge,
  type PackageGraph,
  type PackageList,
  type WorkingChanges,
  type WorkingSymbolCounts,
  type TextSearch,
  type CodeActivity,
  type LastCodeChanges,
  type SymbolChanges,
  type ReconfirmView,
  type Todo,
  type ApprovedContent,
  type LinkProposalView,
  type WorkMilestone,
  type WorkView,
  type WikiGraph,
  format,
  type ProjectItem,
  errorKey,
  dateLocale,
  reloadViews,
} from './api.ts';
import { UpdateBadge, UpdatePanel } from './update.tsx';
import { graphHref, RelationFocus, RelationMap } from './graph.tsx';
import { DataTable, useMedia, usePreference, useViewState, writeHistoryState, type Column, type PagerText } from './table.tsx';
import { DocChip } from './chip.tsx';
import { codeText, docHref, mentionLinks, noteText, GlossaryContext, Markdown, slug, TermText, type GlossaryView } from './markdown.tsx';
import { PageOutline, scrollToPageTop } from './outline.tsx';
import { SourceView, type SourceFocus, type SourceMark } from './source.tsx';
import { DirGraphView, DirMatrix } from './dirgraph.tsx';
import { CallGraphView, type CallGraphLabels } from './callgraph.tsx';
import { cutLines, foldDiff, getSeen, lineDiff, pairWords, type DiffLine, markSeen, seenSince, loadChangesSeen, saveChangesSeen } from './seen.ts';
import './style.css';

// ── 메시지 (서버가 현재 언어의 gui.* 문구를 내려준다) ────────────────

let messages: Record<string, string> = {};
/** 이 GUI 서버가 허브(프로젝트 목록)를 띄울 수 있는지. 고정본처럼 허브를 모르는 판에서는 링크를 숨긴다 */
let hubAvailable = false;
/** 내 PC 허브가 원격으로 띄운 화면이면 그 허브 주소 (프로젝트 메뉴 대신 링크를 보인다) */
let hubUrl = '';
/** 서버가 소스(.ts)로 실행 중인 dev 판인지. 로고의 "Dev"를 dev 판은 붉은 계열, 일반 판은 푸른 계열로 칠한다 */
let devBuild = false;
/** 실행기(LLM)가 켜져 있는지. 켜져 있으면 별칭 편집기에 "LLM 제안" 버튼을 둔다 (REQ-126) */
let llmOn = false;

/** 허브를 (필요하면 띄워) 같은 창에서 연다 */
function openHub(e: Event) {
  e.preventDefault();
  post<{ url: string }>('hub').then(
    r => location.assign(r.url),
    (err: Error) => alert(t('gui.nav.projectsFailed', { error: err.message })),
  );
}

/**
 * 상단의 프로젝트 이름 메뉴: 허브를 거치지 않고 다른 프로젝트로 가고, 맨 아래에서 허브(프로젝트 목록)로 간다.
 * 목록은 이 프로젝트 서버가 준다(허브는 주소가 달라 브라우저가 막고, 여는 요청에 허브 토큰이 필요하다).
 */
function ProjectMenu() {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<{ current: string; projects: ProjectItem[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    // 열 때마다 새로 읽는다: 실행 상태가 바뀌었을 수 있다
    void get<{ current: string; projects: ProjectItem[] }>('projects').then(setList, (e: Error) => alert(t('gui.projectMenu.failed', { error: e.message })));
    const onDown = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        box.current?.querySelector<HTMLElement>('button.project')?.focus();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const items = [...(box.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])];
        if (!items.length) return;
        e.preventDefault();
        const at = items.indexOf(document.activeElement as HTMLElement);
        items[at < 0 ? (e.key === 'ArrowDown' ? 0 : items.length - 1) : (at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]!.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const go = (p: ProjectItem, newWindow: boolean, e: Event) => {
    // 원격 프로젝트는 ssh 터널을 든 허브에서만 열린다
    if (p.remote) return openHub(e);
    setBusy(true);
    post<{ url: string; newWindow: boolean }>('switch', { root: p.root, newWindow }).then(
      r => {
        if (!r.newWindow) return location.assign(r.url);
        setBusy(false);
        setOpen(false);
      },
      (e: Error) => {
        setBusy(false);
        alert(t('gui.projectMenu.failed', { error: e.message }));
      },
    );
  };
  // Windows 경로는 대소문자를 가리지 않는다
  const isCurrent = (p: ProjectItem) => list !== null && p.root.toLowerCase() === list.current.toLowerCase();
  return (
    <div class="project-menu" ref={box}>
      <button class="project" aria-haspopup="menu" aria-expanded={open} title={t('gui.project', { root: PROJECT.root })} onClick={() => setOpen(!open)}>
        {PROJECT.name || 'DevWiki'} <span class="caret">▾</span>
      </button>
      {open && (
        <div class="project-menu-list" role="menu">
          {list === null && <div class="muted project-menu-loading">…</div>}
          {list?.projects.map(p => {
            const current = isCurrent(p);
            return (
              <div class="project-menu-item" key={p.root}>
                <button
                  role="menuitem"
                  class="project-menu-main"
                  disabled={busy || current || !p.exists}
                  title={p.root}
                  onClick={e => go(p, false, e)}
                >
                  <span class="project-menu-name">{p.name}</span>
                  {current && <span class="tag tag-info">{t('gui.projectMenu.current')}</span>}
                  {!current && p.running && <span class="tag tag-ok">{t('gui.projectMenu.running')}</span>}
                  {p.pinned && <span class="tag tag-purple">{t('gui.projectMenu.pinned')}</span>}
                  {p.remote && <span class="tag tag-info">{t('gui.projectMenu.remote')}</span>}
                  {!p.exists && <span class="tag tag-danger">{t('gui.projectMenu.missing')}</span>}
                </button>
                <button
                  class="project-menu-new"
                  disabled={busy || current || !p.exists || p.remote !== undefined}
                  title={current ? t('gui.projectMenu.current') : !p.exists ? t('gui.projectMenu.missing') : p.remote ? t('gui.projectMenu.newWindowRemote') : undefined}
                  onClick={e => go(p, true, e)}
                >
                  {t('gui.projectMenu.newWindow')}
                </button>
              </div>
            );
          })}
          <button role="menuitem" class="project-menu-hub" onClick={openHub}>
            {t('gui.projectMenu.hub')}
          </button>
        </div>
      )}
    </div>
  );
}

function t(key: string, params: Record<string, string | number> = {}): string {
  return format(messages, key, params);
}

// ── 공통 ─────────────────────────────────────────────────────

/** 비동기 데이터를 불러오고, 처리 후 다시 불러올 수 있게 한다. */
function useLoad<T>(load: () => Promise<T>, deps: unknown[]): { data?: T; error?: string; missing?: boolean; reload: () => void } {
  const [state, setState] = useState<{ data?: T; error?: string; missing?: boolean }>({});
  const [tick, setTick] = useState(0);
  // 위키 변경 알림은 화면과 상관없는 변경에도 온다. 받은 내용이 지난번과 같으면 상태를 바꾸지 않아 다시 그리지 않는다
  const last = useRef<string | undefined>(undefined);
  // 마지막으로 받은 데이터가 어느 deps의 것인지. 같은 화면을 다시 불러오다 실패하면 보던 데이터를 그대로 둔다
  const loadedFor = useRef<unknown[] | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    load().then(
      data => {
        if (!alive) return;
        loadedFor.current = deps;
        const key = JSON.stringify(data);
        if (key === last.current) {
          setState(s => (s.missing ? { data } : s));
          return;
        }
        last.current = key;
        setState({ data });
      },
      (e: Error) => {
        if (!alive) return;
        // 일시적인 실패(AI가 문서를 쓰는 중 등)로 화면을 내리면 펼침 같은 화면 상태가 모두 사라진다. 다음 변경 알림에 다시 불러온다
        const same = loadedFor.current?.length === deps.length && deps.every((d, i) => Object.is(d, loadedFor.current![i]));
        if (same) {
          // 없어진 것이면 보던 내용은 두고 알린다. 승인처럼 파일이 자리를 옮기는 잠깐일 수 있어 한 번 더 물어 확인한다
          if (errorKey(e)?.endsWith('.notFound')) setTimeout(() => alive && load().catch((again: Error) => alive && errorKey(again)?.endsWith('.notFound') && setState(s => ({ ...s, missing: true }))), 700);
          return;
        }
        last.current = undefined;
        setState({ error: e.message, missing: errorKey(e)?.endsWith('.notFound') });
      },
    );
    return () => {
      alive = false;
    };
  }, [...deps, tick]);
  // 서버가 위키 변경을 알리면 다시 불러온다. AI가 제안하거나 hook이 갱신한 것이 열어 둔 화면에 바로 보인다.
  useEffect(() => onWikiChange(() => setTick(n => n + 1)), []);
  return { ...state, reload: useCallback(() => setTick(n => n + 1), []) };
}

/**
 * back: 없는 문서·파일을 열었을 때 막다른 길이 되지 않게 오류 위에 보일 목록 링크.
 * missing: 실패가 아니라 그런 것이 없는 것이다. 다시 시도해도 같으므로 버튼 대신 갈 곳(children)을 보인다
 */
function Loading({ error, missing, retry, back, children }: { error?: string; missing?: boolean; retry?: () => void; back?: { href: string; label: string }; children?: ComponentChildren }) {
  if (!error) return <p class="muted">{t('gui.loading')}</p>;
  return (
    <>
      {back && <p class="crumbs"><BackButton /> <a class="ghost-link" href={back.href}>{back.label}</a></p>}
      {missing ? <p>{error}</p> : (
        <p class="error">
          {t('gui.error', { detail: error })} {retry && <button onClick={retry}>{t('gui.retry')}</button>}
        </p>
      )}
      {missing && children}
    </>
  );
}

/** 보고 있던 문서나 파일이 없어졌다. 화면은 마지막으로 본 내용 그대로다 */
function GoneNotice({ children }: { children?: ComponentChildren }) {
  return <div class="notice warn"><strong>{t('gui.gone')}</strong>{children}</div>;
}

/** 링크가 가리킨 파일·심볼이 없을 때 옮겨 갔을 만한 곳. 이름이 바뀐 코드의 옛 링크가 막다른 길이 되지 않게 한다 */
function MovedTo({ target }: { target: string }) {
  const { data } = useLoad(() => get<string[]>(`search/moved?target=${enc(target)}`), [target]);
  if (!data) return null;
  return (
    <p class="small">
      {t('gui.code.maybeMoved')} {data.length > 0 && t('gui.code.movedTo')}{' '}
      {data.map(x => <Fragment key={x}><a href={codeHref(...(x.split('#') as [string, string?]))}><code>{x}</code></a> </Fragment>)}
    </p>
  );
}

/** 문서 페이지에서 돌아갈 목록 (DEC-052): 결정은 결정 탭, 그 밖은 문서 탭 */
const isDecisionId = (id: string) => id.startsWith('DEC-');
const docListLink = (decision: boolean) => (decision ? { href: '#/decisions', label: t('gui.toList.decisions') } : { href: '#/docs', label: t('gui.toList.docs') });

function Badge({ kind, value }: { kind: 'type' | 'status' | 'link' | 'impl' | 'source' | 'seen' | 'progress'; value: string }) {
  return <span class={`badge ${kind}-${value}`}>{t(`gui.${kind}.${value}`)}</span>;
}

/** ID만 보이는 문서 칩 (stale·끊긴 연결처럼 옆에 대상 코드를 함께 적는 줄) */
const IdChip = ({ id, title }: { id: string; title?: string }) => <DocChip id={id} href={`#/docs/${enc(id)}`} title={title && `${id} ${title}`} />;

function DocLink({ doc }: { doc: { id: string; title: string } }) {
  return <DocChip id={doc.id} href={`#/docs/${enc(doc.id)}`} label={doc.title} title={`${doc.id} ${doc.title}`} />;
}

/** symbol을 주면 코드 파일 화면에서 그 심볼 행으로 간다 (문서의 '#절'과 같은 방식) */
const callsHref = (path: string, symbol: string) => `#/calls/${path.split('/').map(enc).join('/')}#${enc(symbol)}`;
/** 줄 범위 글자. 한 줄이면 "28행"처럼 하나만 쓴다 */
const linesText = (start: number, end: number) => (start === end ? t('gui.code.line', { n: start }) : t('gui.code.lines', { start, end }));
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
/** 같은 코드를 다루는 결정이 이 문서와 함께 건 심볼. 파일만 같으면 비어 있어 아무것도 그리지 않는다 */
function SharedCode({ shared }: { shared: string[] | undefined }) {
  if (!shared?.length) return null;
  const names = shared.map(s => s.slice(s.indexOf('#') + 1));
  return <span class="muted small" title={shared.join('\n')}> {t('gui.page.shared', { names: names.slice(0, SHARED_SHOWN).join(', ') + (names.length > SHARED_SHOWN ? ` +${names.length - SHARED_SHOWN}` : '') })}</span>;
}
const SHARED_SHOWN = 3;

function DocList({ docs, viewKey }: { docs: (DocBrief & { shared?: string[] })[]; /** 펼침을 방문 기록에 적을 이름 (한 화면 안에서 겹치지 않게) */ viewKey: string }) {
  const [all, setAll] = useViewState(`${viewKey}.all`, false);
  const hidden = all ? 0 : Math.max(0, docs.length - DOC_LIST_SHOWN);
  return docs.length ? (
    <ul class="plain">
      {(hidden ? docs.slice(0, DOC_LIST_SHOWN) : docs).map(d => (
        <li key={d.id}>
          <DocLink doc={d} /> {d.status !== 'accepted' && <Badge kind="status" value={d.status} />}<SharedCode shared={d.shared} />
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
/** 판정이 끝났다는 알림에 쓸 문서와 말 */
type Said = { id: string; text: string };
let showSaid: (said: Said) => void = () => {};

/**
 * 승인·거절처럼 누르면 항목이 목록에서 사라지는 동작의 결과를 화면 아래에 잠깐 보인다.
 * 항목이 있던 자리에 다음 것이 올라와, 알림이 없으면 무엇이 됐는지 알 수 없다
 */
const SAID_MS = 6000;
function ActionNotice() {
  const [said, setSaid] = useState<Said | null>(null);
  useEffect(() => {
    let timer = 0;
    showSaid = s => {
      setSaid(s);
      clearTimeout(timer);
      timer = window.setTimeout(() => setSaid(null), SAID_MS);
    };
    return () => { showSaid = () => {}; clearTimeout(timer); };
  }, []);
  const href = said && `#/docs/${enc(said.id)}`;
  return (
    <div class="action-notice" role="status">
      {said && href && (
        <span>
          <span class="doc-id">{said.id}</span> {said.text}
          {!location.hash.startsWith(href) && <a class="ghost-link" href={href}>{t('gui.graph.open')}</a>}
        </span>
      )}
    </div>
  );
}

function ActionButton({ label, run, done, kind = '', said }: { label: string; run: () => Promise<unknown>; done: () => void; kind?: string; said?: Said }) {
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
            if (said) showSaid(said);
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

/** 나타날 때 한 번만 초점을 준다. ref에 바로 쓴 함수는 다시 그릴 때마다 불려 다른 칸의 초점을 빼앗는다 */
const focusOnMount = (el: HTMLElement | null): void => el?.focus();

/** 글을 받아야 하는 동작(거절 이유, 메모). 버튼을 누르면 입력란이 열린다. 보내는 버튼도 같은 이름을 써서 무엇을 하는지 남긴다 */
function TextAction({ label, prompt, required, run, done, kind = '', said }: {
  label: string;
  prompt: string;
  required: boolean;
  run: (text: string) => Promise<unknown>;
  done: () => void;
  kind?: string;
  said?: Said;
}) {
  // null은 아직 연 적 없음. 닫은 뒤에는 연 버튼으로 초점을 돌려준다
  const [open, setOpen] = useState<boolean | null>(null);
  const [text, setText] = useState('');
  if (!open) return <button class={kind} ref={open === false ? focusOnMount : undefined} onClick={() => setOpen(true)}>{label}</button>;
  return (
    <div class="text-action">
      <label>
        {prompt}
        <textarea ref={focusOnMount} value={text} onInput={e => setText((e.target as HTMLTextAreaElement).value)} onKeyDown={e => e.key === 'Escape' && setOpen(false)} rows={2} />
      </label>
      <div class="buttons">
        <ActionButton label={label} kind={kind} run={() => (required && !text.trim() ? Promise.reject(new Error(t('gui.prompt.required'))) : run(text.trim()))} done={done} said={said} />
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
      {doc.rejection && (
        <div class="notice rejected">
          <strong>{t(doc.rejection.at ? 'gui.rejected.at' : 'gui.rejected.title', { date: doc.rejection.at ?? '' })}</strong>
          <div class="rejected-reason">{doc.rejection.reason}</div>
        </div>
      )}
      {/* 옛 결정의 내용은 승인 전에만 견주어 보인다. 이미 효력 있는 결정에서 본문보다 먼저 나오면 옛 규칙을 지금 규칙으로 읽는다 (DEC-051) */}
      {old && (doc.status === 'proposed' ? (
        <div class="notice supersede warn">
          <div>
            <strong>{t('gui.supersede.willReplace')}</strong>{' '}
            <DocLink doc={old} /> {old.status !== 'accepted' && <Badge kind="status" value={old.status} />}
          </div>
          {/* 강도는 본문에 없어, 규칙이 약해지는 것을 놓치기 쉽다 */}
          {old.strength !== doc.strength && <div class="small"><strong>{t('gui.supersede.strength', { from: old.strength ?? '—', to: doc.strength ?? '—' })}</strong></div>}
          {old.summary && <div class="small muted"><Markdown source={old.summary} /></div>}
          <SupersedeDiff doc={doc} old={old.id} />
        </div>
      ) : doc.status === 'rejected' ? null : (
        // 비전 개정은 승인하면 내용이 VISION으로 옮겨 가고 제안은 대체됨으로 남는다 (DEC-094)
        <p class="muted small">{t(doc.type === 'vision' && doc.status === 'superseded' ? 'gui.supersede.visionApplied' : doc.status === 'open' ? 'gui.supersede.reopens' : 'gui.supersede.replaces')} <DocLink doc={old} /></p>
      ))}
      {next && next.id !== doc.id && (doc.status === 'superseded' || next.status === 'proposed') && (
        <div class="notice supersede">
          <strong>{t(next.status === 'proposed' ? 'gui.supersede.proposedBy' : 'gui.supersede.replacedBy')}</strong> <DocLink doc={next} />
        </div>
      )}
    </>
  );
}

/** 결정의 강도·연결·본문을 한 글로. 강도와 연결은 견주는 쪽과 다를 때만 첫 줄들로 넣는다 */
function comparable(d: DocDetail, other: DocDetail): string {
  const covers = (x: DocDetail) => x.links.filter(l => l.source === 'covers').map(l => `- ${l.target}`).join('\n');
  return (d.strength !== other.strength ? `strength: ${d.strength ?? ''}\n\n` : '') + (covers(d) !== covers(other) ? `covers:\n${covers(d)}\n\n` : '') + (d.bodyWithoutLogs ?? d.body).trim();
}

/** 제안을 읽는 동안 AI가 고치면 알리고 바뀐 곳을 보인다. 화면이 스스로 새 글로 바뀌어, 알리지 않으면 읽은 글과 다른 것을 승인하게 된다 */
function ChangedWhileReading({ doc }: { doc: DocDetail }) {
  const first = useRef(doc);
  if (first.current.id !== doc.id) first.current = doc;
  const was = first.current;
  if (was.revision === doc.revision) return null;
  return (
    <div class="notice warn">
      <strong>{t('gui.proposal.changed')}</strong>
      <DiffView before={comparable(was, doc)} after={comparable(doc, was)} />
    </div>
  );
}

/** 대체 제안과 옛 결정의 비교. 요약만으로는 무엇이 그대로이고 무엇이 바뀌는지 알 수 없다. 강도와 연결은 본문에 없으므로 다를 때만 첫 줄들로 보인다. 옛 문서는 펼칠 때 읽는다 */
function SupersedeDiff({ doc, old }: { doc: DocDetail; old: string }) {
  const [open, setOpen] = useState(false);
  const { data, error, reload } = useLoad(async () => (open ? await get<DocDetail>(`docs/${enc(old)}`) : null), [open, old]);
  return (
    <>
      <button class={`usage-toggle inline${open ? ' on' : ''}`} aria-expanded={open} onClick={() => setOpen(o => !o)}>{t('gui.supersede.compare', { id: old })}</button>
      {open && (data == null ? <Loading error={error} retry={reload} /> : <DiffView before={comparable(data, doc)} after={comparable(doc, data)} />)}
    </>
  );
}

/**
 * 마일스톤 완료 확정·되돌리기. 검토 탭은 판정할 것을 모아 보는 곳일 뿐이라, 마일스톤이 보이는 곳(문서 페이지·작업 탭 카드)에서도 같은 버튼으로 판정한다
 */
function MilestoneConfirm({ id, done }: { id: string; done: () => void }) {
  return (
    <div class="buttons">
      <ActionButton label={t('gui.action.confirmDone')} kind="primary" run={() => post(`milestones/${enc(id)}/confirm`, { accept: true })} done={done} said={{ id, text: t('gui.said.milestoneDone') }} />
      <TextAction label={t('gui.action.notDone')} prompt={t('gui.prompt.notDoneReason')} required={false}
        run={reason => post(`milestones/${enc(id)}/confirm`, { accept: false, ...(reason ? { reason } : {}) })} done={done} said={{ id, text: t('gui.said.milestoneBack') }} />
    </div>
  );
}

/** revision: 화면에 보인 글의 지문. 본문을 보이지 않는 곳(보고서)에서는 없다 */
function ProposalActions({ id, revision, done }: { id: string; revision?: string; done: () => void }) {
  return (
    <div class="buttons">
      <ActionButton label={t('gui.action.accept')} kind="primary" run={() => post(`docs/${enc(id)}/accept`, revision ? { revision } : {})} done={done} said={{ id, text: t('gui.said.accepted') }} />
      <TextAction label={t('gui.action.reject')} prompt={t('gui.prompt.rejectReason')} required run={reason => post(`docs/${enc(id)}/reject`, { reason })} done={done} said={{ id, text: t('gui.said.rejected') }} />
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
          <TargetName target={s.target} />{' '}
          <ReviewDiffToggle docId={s.docId} target={s.target} />{' '}
          <TextAction label={t('gui.action.resolve')} prompt={t('gui.prompt.resolveNote')} required={false} run={resolve(s.docId, s.target)} done={done} said={{ id: s.docId, text: t('gui.said.resolved') }} />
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
              <TextAction label={t('gui.action.resolveAll', { count: list.length })} prompt={t('gui.prompt.resolveNote')} required={false} run={resolveListed(list)} done={done} said={{ id: docId, text: t('gui.said.resolved') }} />
            )}
          </div>
          {targets(list)}
        </li>
      ))}
    </ul>
  );
}

/**
 * 연결 대상의 이름. 구조 연결은 'structure:' 대신 꼬리표를 달고 경로만 적는다.
 * link면 폴더 통째(`폴더/**`)와 구조 연결의 파일을 코드 탭으로 잇는다 (심볼·파일 연결은 부르는 쪽이 있는지 보고 잇는다)
 */
function TargetName({ target, link = false }: { target: string; link?: boolean }) {
  const structure = target.startsWith('structure:');
  const key = structure ? target.slice('structure:'.length) : target;
  const at = /^([^*?{[]+)\/\*\*$/.exec(key)?.[1] ?? (structure && !/[*?{[]/.test(key) ? key : undefined);
  return (
    <>
      {structure && <><span class="tag" title={t('gui.link.structureHint')}>{t('gui.link.structure')}</span>{' '}</>}
      {link && at ? <a class="code-link" href={codeHref(at)}><code>{key}</code></a> : <code>{key}</code>}
    </>
  );
}

/** stale 대상 옆 "바뀐 내용": 마지막 검토 뒤 대상 코드가 어떻게 바뀌었는지 diff로 펼친다 */
/**
 * review: 마지막 검토 → 지금 (검토 필요 목록). resolution: 해소 직전 검토 → 해소한 판 (AI 해소 확인 목록의 근거)
 */
type DiffKind = 'review' | 'resolution';
function ReviewDiffToggle({ docId, target, kind = 'review' }: { docId: string; target: string; kind?: DiffKind }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button class={`usage-toggle inline${open ? ' on' : ''}`} aria-expanded={open} onClick={() => setOpen(o => !o)}>{t(kind === 'review' ? 'gui.reviewDiff.toggle' : 'gui.resolutionDiff.toggle')}</button>
      {open && <ReviewDiffView docId={docId} target={target} kind={kind} />}
    </>
  );
}

/** 심볼 연결의 비교는 그 심볼 안에서 바뀐 줄만 먼저 보인다. 큰 파일은 함께 바뀐 다른 코드가 많아 정작 볼 곳을 찾기 어렵다 */
function FocusedDiff({ f, current }: { f: ReviewDiff['files'][number]; current: boolean }) {
  const [whole, setWhole] = useState(false);
  // 심볼만 잘라 견준다. 파일 전체를 견준 뒤 거르면, 많이 바뀐 큰 파일에서는 한도를 넘어 모든 줄이 바뀐 것으로 나온다 (lineDiff의 LCS_CELLS)
  const part = useMemo(() => (f.focus ? lineDiff(cutLines(f.before ?? '', f.focus.before), cutLines(f.after ?? '', f.focus.after)) : []), [f]);
  // 그 심볼 안에서 바뀐 줄을 못 찾으면(이름이 바뀌었거나 다른 언어) 파일 전체를 보인다
  const focused = part.some(l => l.op !== ' ');
  const lines = useMemo(() => (focused && !whole ? part : lineDiff(f.before ?? '', f.after ?? '')), [f, part, focused, whole]);
  return (
    <>
      {focused && (
        <p class="small muted">
          {!whole && <>{t('gui.reviewDiff.onlySymbol', { name: f.focus!.symbol })} </>}
          <button class="usage-toggle inline" aria-pressed={whole} onClick={() => setWhole(v => !v)}>{whole ? t('gui.reviewDiff.showSymbol', { name: f.focus!.symbol }) : t('gui.reviewDiff.showFile')}</button>
        </p>
      )}
      {(whole || !focused) && f.symbols && <SymbolSummary data={f.symbols} path={f.path} current={current} />}
      {lines.some(l => l.op !== ' ') ? <DiffLines lines={foldDiff(lines)} /> : <p class="small muted">{t(f.change === 'changed' ? 'gui.reviewDiff.eolOnly' : 'gui.reviewDiff.emptyFile')}</p>}
    </>
  );
}

function ReviewDiffView({ docId, target, kind }: { docId: string; target: string; kind: DiffKind }) {
  const { data, error, reload } = useLoad(() => get<ReviewDiff>(`${kind}-diff?doc=${enc(docId)}&target=${enc(target)}`), [docId, target, kind]);
  if (!data) return <Loading error={error} retry={reload} />;
  const by = t(`gui.reviewDiff.by.${data.reviewedBy ?? 'none'}`);
  return (
    <div class="review-diff">
      {kind === 'review' && data.reviewedAt && !data.reopened && <p class="small muted">{t('gui.reviewDiff.reviewed', { date: data.reviewedAt, by })}{data.note && <> — {noteText(data.note)}</>}</p>}
      {data.partial && <p class="small"><strong>{t('gui.resolutionDiff.partial')}</strong></p>}
      {data.base === null && <p class="small">{t(data.reopened ? 'gui.reviewDiff.reopened' : kind === 'review' ? 'gui.reviewDiff.noBase' : 'gui.resolutionDiff.noBase')}</p>}
      {data.base === 'git' && <p class="small muted">{t('gui.reviewDiff.fromGit')}</p>}
      {data.base !== null && data.files.length === 0 && <p class="small">{t('gui.reviewDiff.none')}</p>}
      {data.files.map(f => (
        <div key={f.path} class="review-diff-file">
          <div class="small">
            {f.path.startsWith('structure:') ? <TargetName target={f.path} link /> : <a href={codeHref(f.path)}><code>{f.path}</code></a>}{' '}
            {f.change !== 'changed' && <Tag tone={f.change === 'added' ? 'ok' : 'danger'}>{t(`gui.reviewDiff.${f.change}`)}</Tag>}
          </div>
          {(f.change !== 'added' && f.before === null) || (f.change !== 'removed' && f.after === null) ? (
            <p class="small muted">{t('gui.reviewDiff.binary')}</p>
          ) : (
            <>
              {/* 검토 뒤 바뀐 내용은 바뀐 뒤가 지금 파일이라 심볼로 잇고, 해소 근거는 해소한 판이라 잇지 않는다 */}
              <FocusedDiff f={f} current={kind === 'review'} />
            </>
          )}
        </div>
      ))}
      {data.more > 0 && <p class="small muted">{t('gui.reviewDiff.more', { count: data.more })}</p>}
    </div>
  );
}

/**
 * 요청을 처리하며 바꾼 파일. 누르면 그 파일의 요청 뒤 커밋과 지금 커밋 전 변경을 펴서 바뀐 줄을 본다.
 * 요청 기록에는 파일만 있고 커밋은 없어서, 같은 때 다른 요청이 바꾼 것도 섞일 수 있다
 */
/** 접는 칸. 펼친 상태를 기록 항목에 남겨, 안의 링크로 갔다가 뒤로 오면 펼친 채로 보던 자리에 돌아온다 */
function Fold({ viewKey, summary, class: cls, summaryClass, reveal = false, children }: { viewKey: string; summary: ComponentChildren; class?: string; summaryClass?: string; reveal?: boolean; children: ComponentChildren }) {
  const [open, setOpen] = useViewState(`fold.${viewKey}`, reveal);
  return (
    <details class={cls} open={open} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary class={summaryClass}>{summary}</summary>
      {children}
    </details>
  );
}

function RequestFiles({ id, files, since }: { id: string; files: string[]; since: string }) {
  const [open, setOpen] = useViewState<string | null>(`request.file.${id}`, null);
  return (
    <>
      <ul class="chips">
        {files.map(f => (
          <li key={f}>
            <button class={`usage-toggle inline${open === f ? ' on' : ''}`} aria-expanded={open === f} onClick={() => setOpen(o => (o === f ? null : f))}><code>{f}</code></button>
          </li>
        ))}
      </ul>
      {open && (
        <div class="request-file">
          <p class="small"><a href={codeHref(open)}>{t('gui.doc.openInCode')}</a> · {t('gui.requests.sinceHint')}</p>
          <HistoryView key={open} path={open} since={since} />
        </div>
      )}
    </>
  );
}

function RequestRow({ r, done, focus }: { r: RequestItem; done: () => void; focus: string | null }) {
  return (
    <li id={`request-${r.id}`} class={`request request-${r.status}${r.id === focus ? ' focused' : ''}`}>
      <div>
        <span class="doc-id">{r.id}</span> {noteText(r.text)} {r.status !== 'open' && <Badge kind="status" value={r.status} />}
      </div>
      <div class="muted small">
        {t('gui.requests.received')} <Ago value={r.at} />
        {r.closedAt && <> · {t('gui.requests.closedAt')} <Ago value={r.closedAt} /></>}
        {r.by && <> · {t('gui.requests.by', { by: r.by })}</>}
      </div>
      {r.status !== 'open' && (r.note || r.status === 'done') && (
        <div class="muted small">
          {r.note && <div>{noteText(r.note)}</div>}
          {r.status === 'done' &&
            (r.files?.length ? (
              <Fold viewKey={`request.${r.id}`} class="request-files" summary={t('gui.requests.fileCount', { count: r.files.length })}>
                <RequestFiles id={r.id} files={r.files} since={r.at} />
              </Fold>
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

// ── 작업: 마일스톤과 요청 (DEC-082) ─────────────────────────

/** 마일스톤에 붙은 요청: 열린 것은 펼치고 닫힌 것은 접는다 (작업 탭과 마일스톤 문서 페이지) */
function MilestoneRequests({ m, done, focus }: { m: WorkMilestone; done: () => void; focus: string | null }) {
  const open = m.requests.filter(r => r.status === 'open');
  const closed = m.requests.filter(r => r.status !== 'open');
  return (
    <>
      {open.length > 0 && <ul class="plain">{open.map(r => <RequestRow key={r.id} r={r} done={done} focus={focus} />)}</ul>}
      {closed.length > 0 && (
        <Fold viewKey={`milestone.${m.id}`} reveal={closed.some(r => r.id === focus)} summary={<>{t('gui.requests.closed')} ({closed.length})</>}>
          <ul class="plain">{closed.map(r => <RequestRow key={r.id} r={r} done={done} focus={focus} />)}</ul>
        </Fold>
      )}
    </>
  );
}

/** 마일스톤 문서 페이지의 요청 절. 계획만 읽어서는 어디까지 왔는지 알 수 없다 */
function MilestoneWork({ id }: { id: string }) {
  const { data, reload } = useLoad(() => get<WorkView>('work'), [id]);
  const m = data?.milestones.find(x => x.id === id);
  if (!m?.requests.length) return null;
  return (
    <Section id="sec-requests" title={t('gui.work.requestProgress', { closed: m.requests.filter(r => r.status !== 'open').length, total: m.requests.length })}>
      <div class="milestone"><MilestoneRequests m={m} done={reload} focus={null} /></div>
    </Section>
  );
}

function MilestoneItem({ m, done, focus }: { m: WorkMilestone; done: () => void; focus: string | null }) {
  const closed = m.requests.filter(r => r.status !== 'open');
  return (
    <li class={`milestone milestone-${m.progress}`}>
      <div class="milestone-head">
        <Badge kind="progress" value={m.progress} />
        {m.status === 'proposed' && <Badge kind="status" value="proposed" />}
        <DocLink doc={m} />
        {m.due && <span class="muted small">{t('gui.work.due', { date: m.due })}</span>}
        {m.doneAt && <span class="muted small">{t('gui.work.doneAt', { date: m.doneAt })}</span>}
        {m.requests.length > 0 && <span class="muted small">{t('gui.work.requestProgress', { closed: closed.length, total: m.requests.length })}</span>}
      </div>
      {m.summary && <div class="muted small">{noteText(plainText(m.summary))}</div>}
      {m.status === 'accepted' && m.progress === 'review' && (
        <>
          {closed.length < m.requests.length && <div class="small warn-text">{t('gui.work.leftOpen', { count: m.requests.length - closed.length })}</div>}
          <MilestoneConfirm id={m.id} done={done} />
        </>
      )}
      <MilestoneRequests m={m} done={done} focus={focus} />
    </li>
  );
}

/** 작업 탭: 장기 계획(마일스톤, 진행 순)과 그에 붙은 요청, 마일스톤 없는 요청 */
function WorkPage({ focus }: { focus: string | null }) {
  const { data, error, reload } = useLoad(() => get<WorkView>('work'), []);
  // 검색에서 요청을 고르면(#/work/REQ-001) 그 요청으로 내려간다. 닫힌 요청이면 접는 칸을 펼친 채로 시작한다
  useScrollOnce(focus?.includes('-') ? focus : null, !!data, () => document.getElementById(`request-${focus}`), 'center');
  if (!data) return <Loading error={error} retry={reload} />;
  const noRequest = !!focus?.includes('-') && ![...data.unlinked, ...data.milestones.flatMap(m => m.requests)].some(r => r.id === focus);
  const live = data.milestones.filter(m => m.progress !== 'done');
  const finished = data.milestones.filter(m => m.progress === 'done');
  const leftOpen = finished.flatMap(m => m.requests).filter(r => r.status === 'open').length;
  const open = data.unlinked.filter(r => r.status === 'open');
  const closed = data.unlinked.filter(r => r.status !== 'open');
  return (
    <>
      {noRequest && <p class="notice">{t('gui.work.noRequest', { id: focus! })}</p>}
      <Section id="work-milestones" title={t('gui.work.milestones')} count={live.length}>
        {data.milestones.length === 0 ? <p class="muted">{t('gui.work.noMilestones')}</p> : (
          <ul class="plain milestones">{live.map(m => <MilestoneItem key={m.id} m={m} done={reload} focus={focus} />)}</ul>
        )}
        {finished.length > 0 && (
          <Fold viewKey="work.finished" reveal={leftOpen > 0 || finished.some(m => m.requests.some(r => r.id === focus))} summary={<>{t('gui.work.finished')} ({finished.length}){leftOpen > 0 && <> · <span class="warn-text">{t('gui.work.leftOpen', { count: leftOpen })}</span></>}</>}>
            <ul class="plain milestones">{finished.map(m => <MilestoneItem key={m.id} m={m} done={reload} focus={focus} />)}</ul>
          </Fold>
        )}
      </Section>
      <TaskQueue />
      <Section id="work-requests" title={t(data.milestones.length ? 'gui.work.unlinked' : 'gui.todo.requests')} count={open.length}>
        {open.length ? <ul class="plain">{open.map(r => <RequestRow key={r.id} r={r} done={reload} focus={focus} />)}</ul> : <p class="muted">{t('gui.none')}</p>}
        {closed.length > 0 && (
          <Fold viewKey="work.closed" reveal={closed.some(r => r.id === focus)} summary={<>{t('gui.requests.closed')} ({closed.length})</>}>
            <ul class="plain">{closed.map(r => <RequestRow key={r.id} r={r} done={reload} focus={focus} />)}</ul>
          </Fold>
        )}
      </Section>
      <WorkReports focus={focus === 'reports'} />
    </>
  );
}

/** 작업 탭의 보고서: 맡긴 작업의 결과라 요청·마일스톤 옆에 모두 둔다. 홈에는 아직 열지 않은 것만 뜬다 */
function WorkReports({ focus }: { focus: boolean }) {
  const { data } = useLoad(() => get<ReportSummary[]>('reports'), []);
  useScrollOnce(focus ? 'reports' : null, !!data, () => document.getElementById('work-reports'), 'start');
  if (!data) return null;
  return (
    <Section id="work-reports" title={t('gui.work.reports')} count={data.length}>
      {data.length ? <ul class="cards">{data.map(r => <ReportCard key={r.id} r={r} time={<Ago value={r.createdAt} />} />)}</ul> : <p class="muted">{t('gui.work.noReports')}</p>}
    </Section>
  );
}

/**
 * 쉬운 말 설명 요청: AI 작업 큐에 담기만 한다. 처리는 사용자가 AI에게 요청하거나 작업 탭에서 실행기를 돌릴 때 한다.
 * 디렉터리는 export된 심볼 중 주석이 설명 노릇을 못 하는 것만, 파일·심볼은 고른 그대로 담는다
 */
function ExplainRequest({ path, compact = false }: { path: string; compact?: boolean }) {
  const [state, setState] = useState<{ busy: boolean; text?: string; error?: string }>({ busy: false });
  const request = () => {
    setState({ busy: true });
    post<{ added: TaskView[]; items: number; waiting: number }>('tasks', { kind: 'explain', path }).then(
      r => setState({ busy: false, text: r.items ? t('gui.explain.queued', { n: r.items }) : r.waiting ? t('gui.explain.waiting', { n: r.waiting }) : t('gui.explain.nothing') }),
      (e: Error) => setState({ busy: false, error: e.message }),
    );
  };
  return (
    <span class="explain-request">
      <button class={compact ? 'usage-toggle' : 'gap-toggle'} disabled={state.busy} title={t('gui.explain.requestHint')} onClick={request}>
        {t(compact ? 'gui.explain.requestShort' : 'gui.explain.request')}
      </button>
      {state.text && <span class="muted small"> {state.text}</span>}
      {state.error && <span class="error small"> {state.error}</span>}
    </span>
  );
}

/**
 * 코드 탭의 주요 코드 토글 (DEC-091). 켠 코드에 걸린 AI 해소만 검토 탭에서 확인받는다.
 * 위 디렉터리가 골라져 있으면 여기서는 끌 수 없으니 표시만 한다
 */
function WatchToggle({ path, watched }: { path: string; watched?: 'self' | 'ancestor' }) {
  const [on, setOn] = useState(watched === 'self');
  // 다른 탭이나 AI가 설정을 바꿔 서버 값이 달라지면 따라간다
  useEffect(() => setOn(watched === 'self'), [watched]);
  const [state, setState] = useState<{ busy: boolean; error?: string }>({ busy: false });
  if (watched === 'ancestor') return <span class="badge" title={t('gui.code.watchAncestorHint')}>{t('gui.code.watchAncestor')}</span>;
  const toggle = () => {
    setState({ busy: true });
    post('reviews/watch', { path, on: !on }).then(
      () => (setOn(!on), setState({ busy: false })),
      (e: Error) => setState({ busy: false, error: e.message }),
    );
  };
  return (
    <span>
      <button class={`gap-toggle${on ? ' on' : ''}`} aria-pressed={on} disabled={state.busy} title={t('gui.code.watchHint')} onClick={toggle}>
        {t('gui.code.watch')}
      </button>
      {state.error && <span class="error small"> {state.error}</span>}
    </span>
  );
}

/** 검토 탭의 AI 해소 확인 범위 설명: 주요 코드를 골랐는지와, 그 밖이라 기록만 남은 수 */
function AiWatchNote({ watch, outside }: { watch: string[]; outside: number }) {
  if (!watch.length) return <p class="muted small">{t('gui.todo.aiWatchNone')}</p>;
  const href = (p: string) => codeHref(p.endsWith('/**') ? p.slice(0, -3) : p);
  return (
    <p class="muted small">
      {t('gui.todo.aiWatch')}{' '}
      {watch.map((p, i) => <Fragment key={p}>{i > 0 && ', '}<a href={href(p)}><code>{p}</code></a></Fragment>)}
      {outside > 0 && <> {t('gui.todo.aiOutside', { count: outside })} <a href="#/recent/review">{t('gui.todo.aiOutsideLink')}</a></>}
    </p>
  );
}

/**
 * 실행기로 설명 작업 처리 (MS-003): 무엇을 얼마나 보내는지 보이고 확인을 받은 뒤 서버가 돌린다.
 * 몇 분 걸릴 수 있어 서버는 바로 돌려주고, 여기서 진행 상태를 물어 본다. 자동으로 돌지 않는다
 */
function TaskRunner({ done, children }: { done: () => void; children?: ComponentChildren }) {
  const [plan, setPlan] = useState<RunEstimate | null>(null);
  const [run, setRun] = useState<TaskRunState | null>(null);
  const [state, setState] = useState<{ busy: boolean; error?: string }>({ busy: false });
  const poll = () =>
    get<TaskRunState>('tasks/run').then(
      s => {
        setRun(s);
        if (s.running) setTimeout(poll, RUN_POLL_MS);
        else if (s.result || s.error) done();
      },
      (e: Error) => setState({ busy: false, error: e.message }),
    );
  // 다른 창에서 시작했거나 화면을 새로 연 사이 도는 실행을 이어 본다
  useEffect(() => {
    get<TaskRunState>('tasks/run').then(s => s.running && (setRun(s), setTimeout(poll, RUN_POLL_MS)), () => undefined);
  }, []);
  const estimate = () => {
    setState({ busy: true });
    get<RunEstimate>('tasks/estimate').then(
      p => (setPlan(p), setState({ busy: false })),
      (e: Error) => setState({ busy: false, error: e.message }),
    );
  };
  const start = () => {
    setState({ busy: true });
    post('tasks/run', {}).then(
      () => (setPlan(null), setState({ busy: false }), setRun({ running: true }), setTimeout(poll, RUN_POLL_MS)),
      (e: Error) => setState({ busy: false, error: e.message }),
    );
  };
  if (run?.running) {
    return (
      <>
        <p class="small">{run.total ? t('gui.tasks.running', { n: (run.index ?? 0) + 1, total: run.total, path: run.current ?? '' }) : t('gui.tasks.starting')}</p>
        <div class="buttons">{children}</div>
      </>
    );
  }
  const r = run?.result;
  return (
    <div class="task-runner">
      {r && (
        <div class="small">
          {t('gui.tasks.runDone', { saved: r.saved, done: r.done.length, partial: r.partial.length, failed: r.failed.length, input: r.usage.input, output: r.usage.output, cacheRead: r.usage.cacheRead, cacheWrite: r.usage.cacheWrite })}
          {r.failed.map(f => <div key={f.id} class="error">{f.id}: {f.error}</div>)}
          {r.saved > 0 && <div class="muted"><a href="#/review/explanations">{t('gui.tasks.runReview')}</a></div>}
        </div>
      )}
      {run?.error && <p class="error small">{run.error}</p>}
      {plan ? (
        plan.enabled ? (
          plan.tasks ? (
            <div class="card">
              <p class="small">{t('gui.tasks.runConfirm', { model: plan.model, tasks: plan.tasks, symbols: plan.symbols, stale: plan.staleSymbols, tokens: plan.inputTokens })}</p>
              {plan.aliasTargets > 0 && <p class="small">{t('gui.tasks.runAlias', { n: plan.aliasTargets })}</p>}
              <div class="buttons">
                <button class="primary" disabled={state.busy} onClick={start}>{t('gui.tasks.runSend')}</button>{' '}
                <button onClick={() => setPlan(null)}>{t('gui.action.cancel')}</button>
              </div>
            </div>
          ) : <p class="muted small">{t('gui.tasks.runNothing')}</p>
        ) : <p class="muted small">{t('gui.tasks.runDisabled')} <a href="#/settings">{t('gui.settings.open')}</a></p>
      ) : null}
      {state.error && <p class="error small">{state.error}</p>}
      <div class="buttons">
        {!plan && <button disabled={state.busy} title={t('gui.tasks.runHint')} onClick={estimate}>{t('gui.tasks.run')}</button>}
        {children}
      </div>
    </div>
  );
}

/** 실행 상태를 묻는 간격 */
const RUN_POLL_MS = 1500;

/**
 * 실행기가 쓴 설명 판정: 확인, 고치기(사람이 쓴 설명이 됨), 지우기.
 * 검토 탭과 코드 탭 심볼 옆에 같은 컴포넌트로 둔다 (DEC-105)
 */
function ExplanationReview({ explainKey, text, done }: { explainKey: string; text: string; done: () => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  const review = (body: Record<string, string>) => post('explanations', { key: explainKey, ...body });
  if (editing !== null) {
    return (
      <div class="explain-edit">
        <textarea ref={focusOnMount} rows={3} value={editing} aria-label={t('gui.explain.edit')} onInput={e => setEditing((e.target as HTMLTextAreaElement).value)} onKeyDown={e => e.key === 'Escape' && setEditing(null)} />
        <div class="buttons">
          <ActionButton label={t('gui.action.save')} kind="primary" run={() => review({ action: 'edit', text: editing })} done={() => (setEditing(null), done())} />
          <button onClick={() => setEditing(null)}>{t('gui.action.cancel')}</button>
        </div>
      </div>
    );
  }
  return (
    <span class="buttons explain-review">
      <ActionButton label={t('gui.explain.accept')} kind="primary" run={() => review({ action: 'accept' })} done={done} />
      <button onClick={() => setEditing(text)}>{t('gui.explain.edit')}</button>
      <ActionButton label={t('gui.explain.remove')} run={() => review({ action: 'remove' })} done={done} />
    </span>
  );
}

/** 작업 탭의 AI 작업 큐 현황: 무엇이 기다리는지와 비우기, 실행기. 처리 방법을 함께 알린다 */
function TaskQueue() {
  const { data, error, reload } = useLoad(() => get<TaskView[]>('tasks'), []);
  if (!data) return <Loading error={error} retry={reload} />;
  const label = (x: TaskView) => (x.kind === 'bootstrap' ? t(`gui.tasks.bootstrap.${x.part ?? 'intent'}`) : t(x.kind === 'alias' ? 'gui.tasks.alias' : 'gui.tasks.explain'));
  return (
    <Section id="work-tasks" title={t('gui.tasks.title')} count={data.length}>
      <TaskRunner done={reload}>
        <span title={t('gui.tasks.addAliasesHint')}><ActionButton label={t('gui.tasks.addAliases')} run={() => post('tasks', { kind: 'alias', path: '' })} done={reload} /></span>
      </TaskRunner>
      {data.length === 0 ? (
        <p class="muted">{t('gui.tasks.empty')}</p>
      ) : (
        <>
          <p class="muted small">{t('gui.tasks.hint')}</p>
          <ul class="plain task-list">
            {data.slice(0, TASKS_SHOWN).map(x => (
              <li key={x.id}>
                <span class="doc-id">{x.id}</span> <Tag tone={x.kind === 'bootstrap' ? 'info' : 'muted'}>{label(x)}</Tag>{' '}
                {x.path !== undefined && x.path !== '' && (x.kind === 'explain' ? <a href={codeHref(x.path)}><code>{x.path}</code></a> : <code>{x.path}</code>)}{' '}
                {x.kind === 'explain' || x.part === 'topics' ? <span class="muted small">{t(x.kind === 'explain' ? 'gui.tasks.symbols' : 'gui.tasks.files', { n: x.count })}</span> : null}
                {x.kind === 'alias' ? <span class="muted small">{t('gui.tasks.targets', { n: x.count })}</span> : null}
              </li>
            ))}
          </ul>
          {data.length > TASKS_SHOWN && <p class="muted small">{t('gui.tasks.more', { n: data.length - TASKS_SHOWN })}</p>}
          <div class="buttons">
            <ConfirmAction label={t('gui.tasks.clear')} message={t('gui.tasks.clearAsk', { n: data.length })} run={() => post('tasks/clear')} done={reload} />
          </div>
        </>
      )}
    </Section>
  );
}

/** 작업 탭에 바로 보이는 작업 수 */
const TASKS_SHOWN = 30;

// ── 위키 구조 공통 ───────────────────────────────────────────

type Chips = Map<string, { decisions: number; stale: number }>;

/** 한 줄 요약용: 인라인 Markdown 기호(`코드`, **굵게**, [[링크]])를 걷어 글자만 남긴다 */
const plainText = (md: string) => {
  const text = md.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, id, label) => label ?? id).replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/`(?:old|ext):/g, '').replace(/\*\*|`/g, '');
  // 요약은 줄을 이어 붙인 글이라, 목록으로 시작하면 항목 기호가 글 중간에 남는다
  return /^[-*] /.test(text) ? text.slice(2).replace(/ [-*] /g, ' · ') : text;
};

/** 이 깊이보다 얕은 주제만 처음부터 펼친다: 맨 위 주제와 그 바로 아래까지 보인다 (깊은 트리가 화면을 다 차지하지 않게) */
const TREE_OPEN_DEPTH = 1;

/**
 * 주제 목차. 하위 주제가 있는 항목은 접고 펼 수 있고, 사람이 바꾼 것만 기억한다(뒤로 와도 그대로).
 * 맨 위 주제가 하나뿐이면(전체 구조 페이지 아래에 모두 매달린 경우) 그 주제를 머리말로 올리고 자식을 맨 위 갈래로 보인다.
 * 이때도 접힘 기준 깊이는 원래 깊이를 쓴다(처음 화면에 보이는 양이 같게).
 */
function TopicTree({ nodes, chips }: { nodes: TreeNode[]; chips?: Chips }) {
  const [toggled, setToggled] = useViewState<Record<string, boolean>>('structure.treeOpen', {});
  const [summaries, setSummaries] = useViewState<boolean>('structure.treeSummary', true);
  const isOpen = (id: string, depth: number) => toggled[id] ?? depth < TREE_OPEN_DEPTH;
  const toggle = (id: string, depth: number) => setToggled(prev => ({ ...prev, [id]: !(prev[id] ?? depth < TREE_OPEN_DEPTH) }));
  const root = nodes.length === 1 && nodes[0]!.children.length > 0 ? nodes[0]! : null;
  return (
    <div class={summaries ? 'topic-tree' : 'topic-tree no-summary'}>
      <p class="toggle tree-view">
        <button class={summaries ? '' : 'primary'} aria-pressed={!summaries} onClick={() => setSummaries(false)}>{t('gui.structure.titlesOnly')}</button>{' '}
        <button class={summaries ? 'primary' : ''} aria-pressed={summaries} onClick={() => setSummaries(true)}>{t('gui.structure.withSummary')}</button>
      </p>
      {root && (
        <div class="tree-root">
          <div class="tree-row">
            <DocChip id={root.id} href={`#/docs/${enc(root.id)}`} label={root.title} showId={false} title={root.id} />
            <TreeMeta c={chips?.get(root.id)} />
          </div>
          {root.summary && <p class="tree-summary muted small" title={plainText(root.summary)}>{plainText(root.summary)}</p>}
        </div>
      )}
      <Tree nodes={root ? root.children : nodes} chips={chips} depth={root ? 1 : 0} top isOpen={isOpen} toggle={toggle} />
    </div>
  );
}

/** 주제 이름 오른쪽 끝의 표시: 링크한 결정 수, 검토 필요(stale) 수 */
function TreeMeta({ c }: { c: { decisions: number; stale: number } | undefined }) {
  if (!c || (c.decisions === 0 && c.stale === 0)) return null;
  return (
    <span class="tree-meta">
      {c.stale > 0 && <span class="chip chip-warn" title={t('gui.graph.stale', { n: c.stale })}><Dot tone="warn" /> {t('gui.structure.stale', { n: c.stale })}</span>}
      {c.decisions > 0 && <span class="chip">{t('gui.structure.decisions', { n: c.decisions })}</span>}
    </span>
  );
}

function Tree({ nodes, chips, depth, top = false, isOpen, toggle }: {
  nodes: TreeNode[];
  chips?: Chips;
  depth: number;
  /** 맨 위 갈래: 갈래마다 구분선과 큰 제목 */
  top?: boolean;
  isOpen: (id: string, depth: number) => boolean;
  toggle: (id: string, depth: number) => void;
}) {
  return (
    <ul class={top ? 'tree tree-top' : 'tree'}>
      {nodes.map(n => {
        const open = n.children.length > 0 && isOpen(n.id, depth);
        return (
        <li key={n.id}>
          <div class="tree-row">
            {n.children.length > 0 ? (
              <button
                type="button"
                class="tree-toggle"
                aria-expanded={open}
                aria-label={t(open ? 'gui.structure.collapse' : 'gui.structure.expand', { title: n.title })}
                onClick={() => toggle(n.id, depth)}
              >
                {open ? '▾' : '▸'}
              </button>
            ) : (
              <span class="tree-toggle-space" />
            )}
            <DocChip id={n.id} href={`#/docs/${enc(n.id)}`} label={n.title} showId={false} title={n.id} />
            {n.children.length > 0 && !open && (
              <button type="button" class="tree-hidden muted small" onClick={() => toggle(n.id, depth)}>
                {t('gui.structure.hiddenChildren', { n: n.children.length })}
              </button>
            )}
            <TreeMeta c={chips?.get(n.id)} />
          </div>
          {n.summary && <p class="tree-summary muted small" title={plainText(n.summary)}>{plainText(n.summary)}</p>}
          {open && <Tree nodes={n.children} chips={chips} depth={depth + 1} isOpen={isOpen} toggle={toggle} />}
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
  return then.toLocaleDateString(dateLocale());
}

function Ago({ value }: { value: string }) {
  if (!value) return null;
  const full = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : new Date(value).toLocaleString(dateLocale());
  return <time title={full}>{ago(value)}</time>;
}

/** 상태 점: 글자 대신 색으로 상태를 먼저 보이게 한다 */
function Dot({ tone, title }: { tone: 'ok' | 'warn' | 'danger' | 'muted' | 'info'; title?: string }) {
  return <span class={`dot dot-${tone}`} title={title} aria-hidden={title ? undefined : 'true'} />;
}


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
/** kind가 없으면(한 종류만 모은 목록) 종류 줄 없이 제목 줄에 점과 때를 둔다 */
function FeedCard({ tone, kind, tag, time, doc, href, children }: { tone: Tone; kind?: string; tag?: ComponentChildren; time?: ComponentChildren; doc: { id: string; title: string }; href?: string; children?: ComponentChildren }) {
  return (
    <li>
      <a class="card" href={href ?? `#/docs/${enc(doc.id)}`} title={`${doc.id} ${doc.title}`}>
        {kind && (
          <div class="card-head">
            <Dot tone={tone} />
            <span>{kind}</span>
            {tag}
            {time && <span class="card-time">{time}</span>}
          </div>
        )}
        <div class={kind ? '' : 'card-line'}>
          {!kind && <Dot tone={tone} />}
          <div class="card-title"><span class="doc-id">{doc.id}</span> {codeText(doc.title)}</div>
          {!kind && time && <span class="card-time muted small">{time}</span>}
        </div>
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
        <div class="card-codes">{(e.targets ?? [e.target]).map(x => <span key={x} class="card-code"><TargetName target={x} /></span>)}</div>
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

/** 홈의 검토 큐: 급한 것(끊김·승인 대기)부터 몇 개만 보여주고 나머지는 검토 탭으로. 요청은 작업 탭의 일이라 넣지 않는다 */
function queueOf(data: Overview): QueueItem[] {
  const link = (l: LinkIssue) => <><DocLink doc={{ id: l.docId, title: l.title ?? l.docId }} /><div class="small"><TargetName target={l.target} /></div></>;
  return [
    ...data.broken.map(l => ({ key: `b:${l.docId}|${l.target}`, tone: 'danger' as Tone, kind: 'broken', href: '#/review/broken', content: link(l) })),
    ...data.proposals.map(d => ({ key: `p:${d.id}`, tone: 'warn' as Tone, kind: 'proposals', href: '#/review/proposals', content: <DocLink doc={d} /> })),
    ...(data.aiUnconfirmed > 0
      ? [{ key: 'ai', tone: 'info' as Tone, kind: 'ai', href: '#/review/ai', content: <a class="queue-link" href="#/review/ai">{t('gui.home.aiQueue', { count: data.aiUnconfirmed })}</a> }]
      : []),
    ...(data.edited > 0
      ? [{ key: 'ed', tone: 'warn' as Tone, kind: 'edited', href: '#/review/edited', content: <a class="queue-link" href="#/review/edited">{t('gui.home.editedQueue', { count: data.edited })}</a> }]
      : []),
    ...(data.linkProposals > 0
      ? [{ key: 'lp', tone: 'warn' as Tone, kind: 'links', href: '#/review/links', content: <a class="queue-link" href="#/review/links">{t('gui.home.linkQueue', { count: data.linkProposals })}</a> }]
      : []),
    ...(data.milestonesReview > 0
      ? [{ key: 'ms', tone: 'warn' as Tone, kind: 'milestones', href: '#/review/milestones', content: <a class="queue-link" href="#/review/milestones">{t('gui.home.milestoneQueue', { count: data.milestonesReview })}</a> }]
      : []),
    ...(data.reconfirm > 0
      ? [{ key: 'rc', tone: 'info' as Tone, kind: 'reconfirm', href: '#/review/reconfirm', content: <a class="queue-link" href="#/review/reconfirm">{t('gui.home.reconfirmQueue', { count: data.reconfirm })}</a> }]
      : []),
    ...data.stale.map(l => ({ key: `s:${l.docId}|${l.target}`, tone: 'warn' as Tone, kind: 'stale', href: '#/review/stale', content: link(l) })),
    ...data.open.map(d => ({ key: `o:${d.id}`, tone: 'info' as Tone, kind: 'open', href: '#/review/open', content: <DocLink doc={d} /> })),
  ];
}

/** 홈의 검토 큐가 비었을 때: 큐에 넣지 않는 갈래(경고, 용어, 목표, 실행기 설명 등)가 남았으면 다 끝났다고 하지 않는다 */
function RestOfTodo() {
  const { data } = useLoad(() => get<Todo>('todo'), []);
  if (!data) return null;
  const count = data.warnings.length + data.terms.length + data.codeless.length + data.explanations.length + data.crowded.length;
  return count ? <p><a href="#/review">{t('gui.home.restTodo', { count })}</a></p> : <p class="all-clear">{t('gui.home.allClear')}</p>;
}

/** 보고서 카드 한 장 (홈 배너·최근 탭) */
function ReportCard({ r, time, inFeed = false }: { r: ReportSummary; time?: ComponentChildren; inFeed?: boolean }) {
  const { ran, notRun } = r.verification;
  const failed = ran.filter(v => !v.ok).length;
  const tone: Tone = failed ? 'danger' : ran.length + notRun.length === 0 || notRun.length ? 'warn' : 'ok';
  return (
    <FeedCard tone={tone} {...(inFeed && { kind: t('gui.recent.report') })} time={time} doc={r} href={`#/reports/${enc(r.id)}`}>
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
      <ul class="cards">{fresh.slice(0, HOME_SHOWN).map(r => <ReportCard key={r.id} r={r} time={<Ago value={r.createdAt} />} />)}</ul>
      {fresh.length > HOME_SHOWN && <p class="more"><a href="#/work/reports">{t('gui.home.all', { count: fresh.length })}</a></p>}
    </Section>
  );
}

/** 홈은 할 일·최근 바뀐 페이지·최근 활동을 이만큼씩만 보여주고 나머지는 할 일·최근 탭으로 보낸다 */
const HOME_SHOWN = 3;

/** 승인된 것이 없을 때의 글. 그 종류의 제안이 기다리면 또 제안하게 하지 않고 승인할 곳으로 보낸다 */
function NoneYet({ types, proposals, text }: { types: string[]; proposals: DocSummary[]; text: string }) {
  return proposals.some(p => types.includes(p.type)) ? <a href="#/review/proposals">{t('gui.home.pending')}</a> : <span class="muted">{text}</span>;
}

/** 비전도 결정도 없는 새 위키의 첫 안내. 숫자가 모두 0이라 할 일이 없는 것처럼 보이지만, 실은 AI에게 초기 적재를 부탁할 때다 */
function FirstSteps() {
  const { data } = useLoad(() => get<TaskView[]>('tasks'), []);
  if (!data) return null;
  // 설명 작업만 담긴 큐를 처리해도 비전과 결정은 생기지 않는다
  const boot = data.some(x => x.kind === 'bootstrap');
  return (
    <div class="notice first-steps">
      <strong>{t('gui.first.title')}</strong>
      <p>{boot ? t('gui.first.queued', { n: data.length }) : t('gui.first.empty')}</p>
      {boot && <p><a href="#/work/tasks">{t('gui.first.showQueue')}</a></p>}
      <p class="muted small">{t('gui.first.after')}</p>
      <p class="muted small">{codeText(t('gui.first.connect'))}</p>
    </div>
  );
}

function Home() {
  const { data, error, reload } = useLoad(() => get<Overview>('overview'), []);
  // git을 읽는 커밋 전 변경은 따로 받아, 카드 줄을 먼저 그린 뒤 채운다
  const changes = useLoad(() => get<WorkingChanges>('changes'), []).data;
  if (!data) return <Loading error={error} retry={reload} />;
  const unseen = data.recent.filter(p => unseenState(p.id, p.bodyHash, p.changedAt));
  const changesSeen = loadChangesSeen();
  const unreviewed = changes?.files.filter(f => changesSeen[f.path] !== (f.hash ?? 'deleted')).length ?? 0;
  const cards: { key: string; value: number; tone: Tone }[] = [
    { key: 'proposals', value: data.proposals.length, tone: 'warn' },
    { key: 'ai', value: data.aiUnconfirmed, tone: 'info' },
    { key: 'edited', value: data.edited, tone: 'warn' },
    { key: 'links', value: data.linkProposals, tone: 'warn' },
    { key: 'stale', value: data.stale.length, tone: 'warn' },
    { key: 'broken', value: data.broken.length, tone: 'danger' },
    { key: 'requests', value: data.requests.length, tone: 'info' },
    { key: 'open', value: data.open.length, tone: 'info' },
    { key: 'warnings', value: data.warnings, tone: 'muted' },
  ];
  const queue = queueOf(data);
  // AI 해소처럼 여러 건을 한 줄로 묶은 것도 건수대로 센다. 줄 수를 세면 "1"인데 바로 아래에 "2건"이라고 나온다
  const queueCount = queue.length + [data.aiUnconfirmed, data.edited, data.linkProposals, data.milestonesReview, data.reconfirm].reduce((n, c) => n + Math.max(0, c - 1), 0);
  const { links, decisions, lastScan, ownIndex } = data.health;
  // 제안이 이미 와 있으면 첫 안내 대신 승인 대기 카드가 할 일을 알린다
  const fresh = !data.vision && decisions.total === 0 && !cards.some(c => c.key === 'proposals' && c.value > 0);
  const total = links.ok + links.stale + links.broken;
  const share = (n: number) => `${total ? (n / total) * 100 : 0}%`;
  return (
    <>
      <NewReports reports={data.reports} />
      {fresh && <FirstSteps />}
      {!fresh && <p class="vision-line chip-wrap">
        {data.vision ? <><span class="muted small">{t('gui.home.vision')}</span> <DocLink doc={data.vision} /></> : <NoneYet types={['vision']} proposals={data.proposals} text={t('gui.home.noVision')} />}
      </p>}
      <div class="stats" style={{ '--half': Math.ceil((cards.length + (changes?.available ? 2 : 1)) / 2) }}>
        {cards.map(c => <StatCard key={c.key} label={t(`gui.todo.${c.key}`)} value={c.value} tone={c.tone} href={c.key === 'requests' ? '#/work' : `#/review/${c.key}`} />)}
        <StatCard label={t('gui.home.unseen')} value={unseen.length} tone="info" href="#/recent/page" />
        {changes?.available && <StatCard label={t('gui.home.unreviewedChanges', { total: changes.files.length })} value={unreviewed} tone="info" href="#/recent/changes" />}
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
          {ownIndex && <div class="muted small">{t('gui.home.ownIndex', { file: ownIndex })}</div>}
        </div>
      </div>
      {/* 최근 활동이 보통 길어서, 할 일과 최근 바뀐 페이지를 한 열에 쌓고 활동을 옆 열에 둔다 */}
      <div class="home-grid">
        <div>
          <Section title={t('gui.home.queue')} count={queueCount}>
            {queue.length === 0 ? <RestOfTodo /> : (
              <ul class="plain queue">
                {queue.slice(0, HOME_SHOWN).map(q => (
                  <li key={q.key}>
                    <Dot tone={q.tone} /><a class="queue-kind small" href={q.href}>{t(`gui.todo.${q.kind}`)}</a><span>{q.content}</span>
                  </li>
                ))}
              </ul>
            )}
            {queue.length > 0 && <p class="more"><a href="#/review">{t('gui.home.all', { count: queueCount })}</a></p>}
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

/** 디렉터리 의존 표와 묶는 깊이 선택. 저장소 전체 선언을 읽어 1초 안팎 걸린다 */
const DIR_DEPTHS = [1, 2, 3, 4];
/** 의존 표에서 고른 칸: 어느 파일이 어느 파일을 쓰는지. 거꾸로 거는 의존을 끊으려면 이 파일들을 본다 */
function DirPairs({ depth, from, to }: { depth: number; from: string; to: string }) {
  const { data, error, reload } = useLoad(() => get<{ from: string; to: string[] }[]>(`dir-graph-files?depth=${depth}&from=${enc(from)}&to=${enc(to)}`), [depth, from, to]);
  if (!data) return <Loading error={error} retry={reload} />;
  const file = (path: string, dir: string) => <a class="code-link" href={codeHref(path)} title={path}><code>{dir ? path.slice(dir.length + 1) : path}</code></a>;
  return (
    <ul class="plain dep-pairs">
      {data.map(x => <li key={x.from}>{file(x.from, from)} <span class="muted">→</span> {x.to.map(p => <span key={p}>{file(p, to)} </span>)}</li>)}
    </ul>
  );
}

function DirGraphPanel() {
  const [depth, setDepth] = useViewState('structure.depth', 2);
  const { data, error, reload } = useLoad(() => get<DirGraph>(`dir-graph?depth=${depth}`), [depth]);
  return (
    <Section title={t('gui.structure.deps')}>
      <p class="small">
        <label>
          {t('gui.dirGraph.depth')}{' '}
          <select value={depth} onChange={e => setDepth(Number((e.target as HTMLSelectElement).value))}>
            {DIR_DEPTHS.map(d => <option key={d} value={d}>{d}</option>)}
          </select>
        </label>{' '}
        <span class="muted">{data ? t('gui.dirGraph.hint', { scanned: data.scanned }) : t('gui.code.dirDepsLoading')}</span>
      </p>
      {!data ? (
        error ? <Loading error={error} retry={reload} /> : null
      ) : data.edges.length === 0 ? (
        <p class="muted">{t('gui.dirGraph.empty')}</p>
      ) : (
        <DirMatrix
          graph={data}
          pairs={(from, to) => <DirPairs key={`${depth}|${from}|${to}`} depth={depth} from={from} to={to} />}
          hrefOf={dir => codeHref(dir)}
          labels={{
            files: n => t('gui.dirGraph.files', { n }),
            count: (files, links) => t('gui.code.dirDepsItem', { files, links }),
            uses: t('gui.code.dirDepsUses'),
            usedBy: t('gui.code.dirDepsUsedBy'),
            open: t('gui.doc.openInCode'),
            mutual: t('gui.dirGraph.mutual'),
            legend: t('gui.dirGraph.legend'),
            legendMutual: t('gui.dirGraph.legendMutual'),
            tests: n => t('gui.dirGraph.tests', { n }),
            empty: t('gui.dirGraph.empty'),
            corner: t('gui.dirGraph.corner'),
            direct: dir => t('gui.dirGraph.direct', { dir }),
            reverse: t('gui.dirGraph.reverse'),
            root: t('gui.dirGraph.root'),
          }}
        />
      )}
      {data && data.edges.length > 0 && (() => {
        const alone = data.nodes.filter(n => !data.edges.some(e => e.from === n.dir || e.to === n.dir));
        return alone.length > 0 && <p class="muted small">{t('gui.dirGraph.alone', { list: alone.map(n => n.dir || t('gui.dirGraph.root')).join(', ') })}</p>;
      })()}
    </Section>
  );
}

/** 구조 탭의 패키지 의존 그래프. 디렉터리 의존 그래프와 같은 배치를 쓰고, 노드는 패키지다 */
function PackageGraphPanel() {
  const { data, error, reload } = useLoad(() => get<PackageGraph>('package-graph'), []);
  if (!data) return <Loading error={error} retry={reload} />;
  const byKey = new Map(data.nodes.map(n => [n.key, n]));
  const label = (key: string) => {
    const n = byKey.get(key);
    return n ? n.name || n.dir || t('gui.dirGraph.root') : key;
  };
  return (
    <Section title={t('gui.structure.packages')}>
      <p class="small muted">{t('gui.packages.graphHint')}</p>
      {data.nodes.length < 2 ? (
        <p class="muted">{t('gui.packages.graphFew')}</p>
      ) : data.edges.length === 0 ? (
        <p class="muted">{t('gui.packages.graphEmpty', { count: data.nodes.length })}</p>
      ) : (
        <DirGraphView
          graph={{ nodes: data.nodes.map(n => ({ dir: n.key, files: n.files })), edges: data.edges }}
          nameOf={label}
          hrefOf={key => codeHref(byKey.get(key)?.dir ?? '')}
          labels={{
            files: n => t('gui.dirGraph.files', { n }),
            count: (files, links) => t('gui.code.dirDepsItem', { files, links }),
            uses: t('gui.packages.uses'),
            usedBy: t('gui.packages.usedBy'),
            open: t('gui.doc.openInCode'),
            cycleHint: t('gui.packages.cycle'),
            root: t('gui.dirGraph.root'),
          }}
        />
      )}
    </Section>
  );
}

/** 관계 그래프의 중심 보기 (#/structure/graph/문서ID). 주소가 있어 이웃을 따라가다 뒤로 오면 보던 문서로 돌아간다 */
function RelationPage({ id }: { id: string }) {
  const { data, error, reload } = useLoad(() => get<WikiGraph>('graph'), []);
  const node = data?.nodes.find(n => n.id === id);
  usePageTitle(data && (node ? `${id} ${node.title.replace(/`/g, '')}` : id));
  // 이 폭부터는 좌우 칸이 위아래로 쌓인다 (style.css의 .ego)
  const stacked = useMedia('(max-width: 820px)');
  if (!data) return <Loading error={error} retry={reload} />;
  return (
    <>
      <p class="crumbs"><BackButton /><a class="ghost-link" href="#/structure/graph">{t('gui.graph.toMap')}</a></p>
      {!node ? <p class="muted">{t('gui.graph.notFound', { id })}</p> : (
        <RelationFocus
          graph={data}
          id={id}
          labels={{
            hint: t(stacked ? 'gui.graph.focusHintNarrow' : 'gui.graph.focusHint'),
            parent: t('gui.graph.parent'),
            children: t('gui.graph.children'),
            topicsIn: t('gui.graph.topicsIn'),
            decisionsIn: t('gui.graph.decisionsIn'),
            goalsIn: t('gui.graph.goalsIn'),
            topicsOut: t('gui.graph.topicsOut'),
            decisionsOut: t('gui.graph.decisionsOut'),
            goalsOut: t('gui.graph.goalsOut'),
            noneIn: t('gui.graph.noneIn'),
            noneOut: t('gui.graph.noneOut'),
            // 그래프는 주제와 결정 사이만 잇는다. 결정끼리 겹치는 것은 문서 페이지에 있다
            sameCode: node.type === 'topic' ? t('gui.page.related') : t('gui.graph.codeTopics'),
            sameCodeHint: t('gui.graph.codeHint'),
            stale: n => t('gui.structure.stale', { n }),
            open: t('gui.graph.open'),
          }}
        />
      )}
    </>
  );
}

/** 구조 탭의 보기. 목차(tree)는 '#/structure', 나머지는 뒤에 이름이 붙는다. 주소가 있어 새로 고치거나 주소를 건네도 그 보기가 열린다 */
type StructureView = 'tree' | 'graph' | 'deps' | 'packages';

function Structure({ view }: { view: StructureView }) {
  const { data, error, reload } = useLoad(() => Promise.all([get<Overview>('overview'), get<WikiGraph>('graph')]), []);
  const setView = (v: StructureView) => replaceHash(v === 'tree' ? '#/structure' : `#/structure/${v}`, true);
  // 주소로 바로 연 보기는 비전·목표 아래에 있어, 좁은 화면에서는 무엇이 열렸는지 보이지 않는다
  useScrollOnce(view === 'tree' ? null : 'view', !!data, () => document.getElementById('structure-view'), 'start');
  if (!data) return <Loading error={error} retry={reload} />;
  const [ov, graph] = data;
  const docList = (docs: DocSummary[], type: string) =>
    docs.length ? <ul class="plain chip-wrap">{docs.map(d => <li key={d.id}><DocLink doc={d} /></li>)}</ul> : <p><NoneYet types={[type]} proposals={ov.proposals} text={t('gui.home.noGoals')} /></p>;
  return (
    <>
      <section class="vision">
        <h2>{t('gui.home.vision')}</h2>
        {ov.vision ? <p class="vision-title chip-wrap"><DocLink doc={ov.vision} /></p> : <p><NoneYet types={['vision']} proposals={ov.proposals} text={t('gui.home.noVision')} /></p>}
      </section>
      <div class="columns">
        <Section title={t('gui.home.goals')} count={ov.goals.length}>{docList(ov.goals, 'goal')}</Section>
        <Section title={t('gui.home.nonGoals')} count={ov.nonGoals.length}>{docList(ov.nonGoals, 'non-goal')}</Section>
      </div>
      <p class="toggle" id="structure-view">
        <button class={view === 'tree' ? 'primary' : ''} aria-pressed={view === 'tree'} onClick={() => setView('tree')}>{t('gui.structure.tree')}</button>{' '}
        <button class={view === 'graph' ? 'primary' : ''} aria-pressed={view === 'graph'} onClick={() => setView('graph')}>{t('gui.structure.graph')}</button>{' '}
        <button class={view === 'deps' ? 'primary' : ''} aria-pressed={view === 'deps'} onClick={() => setView('deps')}>{t('gui.structure.deps')}</button>{' '}
        <button class={view === 'packages' ? 'primary' : ''} aria-pressed={view === 'packages'} onClick={() => setView('packages')}>{t('gui.structure.packages')}</button>
      </p>
      {view === 'packages' ? (
        <PackageGraphPanel />
      ) : view === 'deps' ? (
        <DirGraphPanel />
      ) : view === 'tree' ? (
        <Section title={t('gui.home.topics')} count={ov.topicCount}>
          {ov.topics.length ? <TopicTree nodes={ov.topics} chips={chipsOf(graph)} /> : <p class="muted">{t('gui.home.noTopics')}</p>}
        </Section>
      ) : (
        <RelationMap
          graph={graph}
          labels={{
            empty: t('gui.graph.empty'),
            hint: t('gui.graph.hint'),
            topic: t('gui.type.topic'),
            own: t('gui.graph.own'),
            shared: t('gui.graph.shared'),
            loose: t('gui.graph.loose'),
            looseHint: t('gui.graph.looseHint'),
            near: title => t('gui.graph.near', { title }),
            noNear: t('gui.graph.noNear'),
            stale: n => t('gui.graph.stale', { n }),
            staleShort: n => t('gui.structure.stale', { n }),
            topics: n => t('gui.graph.topics', { n }),
            open: t('gui.graph.open'),
            focus: t('gui.graph.focus'),
            close: t('gui.graph.close'),
          }}
        />
      )}
    </>
  );
}

/** 마지막으로 본 내용과 지금 내용의 차이. 같은 줄은 앞뒤 두 줄만 남기고 접는다 */
function DiffView({ before, after }: { before: string; after: string }) {
  const lines = useMemo(() => lineDiff(before, after), [before, after]);
  return lines.some(l => l.op !== ' ') ? <DiffLines lines={foldDiff(lines)} /> : <p class="small muted">{t('gui.reviewDiff.eolOnly')}</p>;
}

/** 비교 줄을 색으로 그리고, 고친 줄은 바뀐 낱말을 더 진하게 짚는다. null은 접은 자리, 글자(…·@@)는 그대로 흐리게 */
function DiffLines({ lines }: { lines: (DiffLine | string | null)[] }) {
  const words = useMemo(() => pairWords(lines.map(l => (typeof l === 'string' ? null : l))), [lines]);
  return (
    <pre class="diff">
      {lines.map((l, k) => {
        if (l === null || typeof l === 'string') return <div key={k} class="diff-line diff-fold">{l ?? '…'}</div>;
        const parts = words.get(k);
        return (
          <div key={k} class={`diff-line diff-${l.op === '+' ? 'add' : l.op === '-' ? 'del' : 'same'}`}>
            {`${l.op} `}{parts ? parts.map(p => (p.changed ? <mark>{p.text}</mark> : p.text)) : l.text}
          </div>
        );
      })}
    </pre>
  );
}

/** 본문에서 그 제목을 찾는다 ([[ID#절]]과 목차가 같이 쓴다) */
const headingOf = (section: string): Element | undefined => {
  const want = slug(section);
  return [...document.querySelectorAll('.markdown h2, .markdown h3, .markdown h4, .markdown h5, .markdown h6')].find(h => slug(h.textContent ?? '') === want);
};

/** "정한 것"이 이보다 많으면 처음에는 제목만 보인다. 결정 제목은 정한 내용을 한 문장으로 적은 것이라 훑기에 충분하다 */
const DECIDED_FULL = 5;

/** 같은 파일에 걸린 연결을 모은다. 파일은 처음 나온 순서, 범위(glob)·구조 연결은 그대로 하나씩이다 */
function targetsByFile(links: DocDetail['links']): [string, DocDetail['links']][] {
  const out = new Map<string, DocDetail['links']>();
  for (const l of links) {
    const file = l.kind === 'symbol' ? l.target.slice(0, l.target.indexOf('#')) : l.target;
    out.set(file, [...(out.get(file) ?? []), l]);
  }
  return [...out];
}

function DocPage({ id, section }: { id: string; section: string | null }) {
  const { data, error, missing, reload } = useLoad(() => get<DocDetail>(`docs/${enc(id)}`), [id]);
  // 연결된 코드 중 펼쳐 본 것 하나 (대상 문자열)
  const [codeOpen, setCodeOpen] = useViewState<string | null>('doc.codeOpen', null);
  const [summaries, setSummaries] = useViewState('doc.decidedSummary', false);
  const [activityOpen, setActivityOpen] = useViewState('doc.activity', false);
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
  usePageTitle(data && `${data.id} ${data.title}`);
  if (!data) return <Loading error={error} missing={missing} retry={reload} back={docListLink(isDecisionId(id))} />;
  // 본문 첫 줄의 '# 제목'은 머리에 이미 보이므로 뺀다.
  const body = data.body.replace(/^#\s+(?:\S.*)?(\r?\n)+/, '');
  const inState = (state: string) => data.links.filter(l => l.state === state).map(l => ({ docId: data.id, target: l.target }));
  const [stale, drift] = [inState('stale'), inState('drift')];
  const seen = getSeen(data.id);
  const changed = seen !== undefined && seen.hash !== data.bodyHash && seen.body !== data.body;
  const { parent, children, refs, backlinks, related } = data.wiki;
  // 유효한 결정은 카드로, 대체·거절된 결정은 접어서 무엇으로 바뀌었는지만 보인다
  // 같은 문서를 ID와 제목으로 각각 링크하면([[ID]], [[제목]]) 둘이 되므로, 목록에는 문서마다 처음 것만 둔다
  const listed = refs.filter((r, i) => r.doc && refs.findIndex(x => x.doc?.id === r.doc!.id) === i);
  const allDecided = listed.filter(r => r.doc!.type === 'decision');
  const decided = allDecided.filter(r => r.doc!.status === 'accepted' || r.doc!.status === 'open' || r.doc!.status === 'proposed');
  const retired = allDecided.filter(r => !decided.includes(r));
  /** 연결 한 줄. inFile이면 파일 이름은 위에 있으므로 심볼 이름만 적는다 */
  const linkRow = (l: DocDetail['links'][number], inFile = false) => {
    const [file, symbol] = [l.target.split('#')[0]!, l.kind === 'symbol' ? l.target.slice(l.target.indexOf('#') + 1) : null];
    return (
      <li key={l.target}>
        {l.state === 'ok' ? <Dot tone="ok" title={t('gui.link.ok')} /> : <Badge kind="link" value={l.state} />} {l.source !== 'covers' && <Badge kind="source" value={l.source} />}{' '}
        {codeFiles.has(file) ? <a class="code-link" href={codeHref(file, symbol)}><code>{inFile ? symbol ?? t('gui.doc.wholeFile') : l.target}</code></a> : inFile ? <code>{symbol ?? t('gui.doc.wholeFile')}</code> : <TargetName target={l.target} link={l.state === 'ok' || l.state === 'stale'} />}
        {codeFiles.has(file) && (
          <button class={`usage-toggle inline${codeOpen === l.target ? ' on' : ''}`} aria-expanded={codeOpen === l.target} onClick={() => setCodeOpen(o => (o === l.target ? null : l.target))}>
            {t('gui.doc.showCode')}
          </button>
        )}
        {l.symbolDoc && <div class="sym-doc small muted" title={l.symbolDoc}>{codeText(l.symbolDoc)}</div>}
        {codeOpen === l.target && (
          <LinkedCode key={l.target} path={file} symbol={symbol} docId={data.id} />
        )}
      </li>
    );
  };
  // 대체·거절된 결정은 접어서 무엇이 대체했는지만 잇는다. 유효한 결정이 없으면 섹션 머리 없이 이것만 보인다
  const retiredFold = (
    <Fold viewKey="doc.retired" class="retired" summaryClass="muted small" summary={t('gui.page.retired', { count: retired.length })}>
      <ul class="plain">
        {retired.map(r => (
          <li key={r.target} class="faded">
            <DocLink doc={r.doc!} /> <Badge kind="status" value={r.doc!.status} />
            {r.doc!.supersededBy && r.doc!.supersededBy.id !== data.id && <> → <DocLink doc={r.doc!.supersededBy} /></>}
          </li>
        ))}
      </ul>
    </Fold>
  );
  const childIds = new Set(children.map(c => c.id));
  const otherRefs = listed.filter(r => r.doc && r.doc.type !== 'decision' && !childIds.has(r.doc.id) && r.doc.id !== parent?.id);
  const missingRefs = refs.filter(r => !r.doc);
  const refMap = new Map(refs.map(r => [r.target, r.doc]));
  const codeFiles = new Set(
    // untracked(대체·거절 문서)는 대상이 있는지 따지지 않으므로 코드 링크를 달지 않는다
    data.links.filter(l => l.state !== 'broken' && l.state !== 'missing' && l.state !== 'untracked' && l.kind !== 'glob' && l.kind !== 'structure').map(l => l.target.split('#')[0]!),
  );
  const linkCount = (state: string) => data.links.filter(l => l.state === state).length;
  // 위에는 개수만 둔다. 목록은 아래 섹션에 있고, 개수를 누르면 그 섹션으로 간다 (주소는 바꾸지 않는다)
  const jumpTo = (sectionId: string) => document.getElementById(sectionId)?.scrollIntoView({ block: 'start' });
  const counts = [
    { id: 'sec-decided', label: t('gui.page.decided'), n: decided.length },
    { id: 'sec-children', label: t('gui.page.children'), n: children.length },
    { id: 'sec-related', label: t('gui.page.related'), n: related.length },
    { id: 'sec-refs', label: t('gui.page.refs'), n: otherRefs.length },
    { id: 'sec-backlinks', label: t('gui.page.backlinks'), n: backlinks.length },
  ].filter(c => c.n > 0);
  // 넓은 화면은 옆 칸 맨 위에, 좁은 화면은 옆 칸이 본문 아래로 밀리므로 제목 바로 밑에 보인다
  // 관계 그래프에는 이어진 문서가 있을 때만 볼 것이 있다
  const inGraph = data.inGraph && (counts.length > 0 || !!parent);
  const summary = (data.links.length > 0 || counts.length > 0 || inGraph) && (
    <div class="doc-summary">
      {data.links.length > 0 && (
        <button type="button" class="summary-item" onClick={() => jumpTo('sec-links')}>
          <span class="summary-label">{t('gui.doc.links')}</span>
          <span class="summary-stats">
            {(['ok', 'stale', 'drift', 'broken', 'pending', 'missing', 'untracked'] as const).filter(st => linkCount(st) > 0).map(st => (
              <span key={st} class="side-stat"><Badge kind="link" value={st} /> {linkCount(st)}</span>
            ))}
          </span>
        </button>
      )}
      {counts.map(c => (
        <button key={c.id} type="button" class="summary-item" onClick={() => jumpTo(c.id)}>
          <span class="summary-label">{c.label}</span> <span class="count">{c.n}</span>
        </button>
      ))}
      {inGraph && <a class="ghost-link summary-graph" href={graphHref(data.id)}>{t('gui.graph.fromDoc')}</a>}
    </div>
  );
  return (
    <div class="doc-layout">
    <article>
      <p class="crumbs">
        <BackButton />
        <a class="ghost-link" href={docListLink(data.type === 'decision').href}>{docListLink(data.type === 'decision').label}</a>
        {parent && <> · {t('gui.page.parent')} <DocLink doc={parent} /></>}
      </p>
      {missing && <GoneNotice />}
      <header class="doc-header">
        <div>
          <Badge kind="type" value={data.type} /> <Badge kind="status" value={data.status} /> {data.progress && <><Badge kind="progress" value={data.progress} />{' '}</>}<ImplBadge value={data.implementation} />{' '}
          <span class="doc-id">{data.id}</span>
        </div>
        <h1>{codeText(data.title)}</h1>
        {(data.strength || data.decidedAt) && (
          <p class="muted small">{docMeta(data)}</p>
        )}
        <p class="muted small">{t('gui.doc.file', { path: data.path })}</p>
        {data.aliases && (
          <p>
            <AliasEditor
              label={t('gui.aliases.label')}
              aliases={data.aliases}
              save={list => post(`docs/${enc(data.id)}/aliases`, { aliases: list }).then(reload)}
              suggest={() => post('aliases/suggest', { target: `doc:${data.id}` }).then(reload)}
            />
          </p>
        )}
        <Supersession doc={data} />
        {data.status === 'open' && <p class="notice">{t('gui.open.hint', { id: data.id })}</p>}
        {data.status === 'proposed' && <><ChangedWhileReading doc={data} />{!missing && <ProposalActions id={data.id} revision={data.revision} done={reload} />}</>}
        {data.status === 'accepted' && data.progress === 'review' && (
          <div class="notice warn">
            <div>{t('gui.milestone.reviewHint')}</div>
            <MilestoneConfirm id={data.id} done={reload} />
          </div>
        )}
        {/* 승인받지 않은 글이 승인된 글과 똑같이 보이지 않게, 검토 탭과 같은 비교와 버튼을 여기에도 둔다 (DEC-105) */}
        {data.edited && (
          <div class="notice warn">
            <div>{t('gui.doc.edited')}</div>
            <ApprovalEdits items={[data.edited]} done={reload} inDoc />
          </div>
        )}
      </header>
      {summary && <div class="doc-summary-inline">{summary}</div>}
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
      <Markdown source={body} links={{ refs: refMap, mentions: new Map(data.wiki.mentions.map(m => [m.id, m.title])), codeNames: new Map(Object.entries(data.codeNames)), codeFiles, docPath: data.path }} />
      {decided.length > 0 && (
        <Section id="sec-decided" title={t('gui.page.decided')} count={decided.length}>
          {decided.length > DECIDED_FULL && (
            <p class="toggle">
              <button class={summaries ? '' : 'primary'} aria-pressed={!summaries} onClick={() => setSummaries(false)}>{t('gui.structure.titlesOnly')}</button>{' '}
              <button class={summaries ? 'primary' : ''} aria-pressed={summaries} onClick={() => setSummaries(true)}>{t('gui.structure.withSummary')}</button>
            </p>
          )}
          {decided.length > DECIDED_FULL && !summaries ? (
            <ul class="plain">
              {decided.map(r => <li key={r.target}><DocLink doc={r.doc!} /> {r.doc!.status !== 'accepted' && <Badge kind="status" value={r.doc!.status} />} <ImplBadge value={r.doc!.implementation} /></li>)}
            </ul>
          ) : decided.map(r => (
            <div key={r.target} class="card decided">
              <div class="chip-wrap">
                <DocLink doc={r.doc!} /> {r.doc!.status !== 'accepted' && <Badge kind="status" value={r.doc!.status} />} <ImplBadge value={r.doc!.implementation} />
              </div>
              <div class="small"><Markdown source={r.doc!.summary} /></div>
              <p class="muted small">{docMeta(r.doc!)}</p>
            </div>
          ))}
          {retired.length > 0 && retiredFold}
        </Section>
      )}
      {decided.length === 0 && retired.length > 0 && retiredFold}
      {children.length > 0 && <Section id="sec-children" title={t('gui.page.children')} count={children.length}><DocList docs={children} viewKey="doc.children" /></Section>}
      {related.length > 0 && <Section id="sec-related" title={t('gui.page.related')} count={related.length}><DocList docs={related} viewKey="doc.related" /></Section>}
      {otherRefs.length > 0 && <Section id="sec-refs" title={t('gui.page.refs')} count={otherRefs.length}><DocList docs={otherRefs.map(r => r.doc!)} viewKey="doc.refs" /></Section>}
      {backlinks.length > 0 && <Section id="sec-backlinks" title={t('gui.page.backlinks')} count={backlinks.length}><DocList docs={backlinks} viewKey="doc.backlinks" /></Section>}
      {missingRefs.length > 0 && (
        <p class="muted small">{t('gui.page.missingRefs', { targets: missingRefs.map(r => r.target).join(', ') })}</p>
      )}
      {data.type === 'milestone' && <MilestoneWork id={data.id} />}
      {/* 계획 문서는 대개 코드에 걸지 않는다. "없음"만 보이는 절은 내지 않는다 */}
      {(data.type !== 'milestone' || data.links.length > 0) && <Section id="sec-links" title={t('gui.doc.links')} count={data.links.length}>
        {data.codeless && (
          <div class={`notice${data.codeless.confirmed ? '' : ' warn'}`}>
            {data.codeless.confirmed
              ? t('gui.codeless.confirmed', { date: data.codeless.confirmed })
              : <>{t('gui.codeless.pending')} <CodelessButton id={data.id} done={reload} /></>}
          </div>
        )}
        {/* 이 문서를 연 까닭이 대개 이것이라 긴 연결 목록보다 먼저 둔다 */}
        {stale.length > 0 && (
          <div class="notice warn">
            <strong>{t('gui.todo.stale')}</strong>
            <StaleList items={stale} done={reload} inDoc />
          </div>
        )}
        {drift.length > 0 && (
          <div class="notice warn">
            <strong>{t('gui.todo.drift')}</strong>
            <StaleList items={drift} done={reload} inDoc />
          </div>
        )}
        {data.links.length === 0 ? <p class="muted">{t('gui.doc.noLinks')}</p> : (
          <ul class="plain">
            {targetsByFile(data.links).map(([file, list]) => (list.length === 1 ? linkRow(list[0]!) : (
              <li key={file} class="link-file">
                {codeFiles.has(file) ? <a class="code-link" href={codeHref(file)}><code>{file}</code></a> : <code>{file}</code>}
                <ul class="plain">{list.map(l => linkRow(l, true))}</ul>
              </li>
            )))}
          </ul>
        )}
      </Section>}
      {data.links.length > 0 && <DocWorkingFiles id={data.id} />}
      {(data.links.length > 0 || data.type === 'topic') && (
        <Section id="sec-activity" title={t('gui.activity.title')}>
          {activityOpen ? <CodeActivityView id={data.id} /> : <button onClick={() => setActivityOpen(true)}>{t(data.type === 'topic' ? 'gui.activity.showTopic' : 'gui.activity.show')}</button>}
        </Section>
      )}
      <DocTimeline key={data.id} id={data.id} />
    </article>
    <aside class="doc-side">
      {summary}
    </aside>
    </div>
  );
}

/**
 * 문서 화면에서 연결된 코드를 그 자리에서 본다 (코드 탭으로 가지 않고 결정과 코드를 나란히 확인).
 * 심볼 연결은 바로 소스를 펼쳐 그 범위를 강조하고, 파일 연결은 심볼 요약을 먼저 보이고 소스는 눌러서 편다
 */
const LINKED_SYMBOLS_SHOWN = 12;

/** 이름으로 짚을 수 있는 자리: 심볼과 JSON의 최상위 키 */
const namedPlaces = (data: Extract<CodeView, { kind: 'file' }>) => [...data.symbols, ...(data.keys ?? [])];

/** 보는 동안 코드가 바뀌면 짚어 둔 심볼의 새 줄로 강조를 옮긴다. 화면은 끌지 않는다 (seq 0) */
function useFollowSymbol(data: CodeView | undefined, focus: SourceFocus | null, setFocus: (f: SourceFocus) => void): void {
  useEffect(() => {
    if (data?.kind !== 'file' || !focus?.symbol) return;
    const same = namedPlaces(data).filter(x => x.qualifiedName === focus.symbol);
    if (!same.length || same.some(x => x.startLine === focus.start && x.endLine === focus.end)) return;
    const near = same.reduce((a, b) => (Math.abs(b.startLine - focus.start) < Math.abs(a.startLine - focus.start) ? b : a));
    setFocus({ symbol: focus.symbol, start: near.startLine, end: near.endLine, seq: 0 });
  }, [data]);
}

function LinkedCode({ path, symbol, docId }: { path: string; symbol: string | null; docId: string }) {
  const { data, error, reload } = useLoad(() => get<CodeView>(`code?path=${enc(path)}`), [path]);
  const [srcOpen, setSrcOpen] = useState(symbol !== null);
  const [focus, setFocus] = useState<SourceFocus | null>(null);
  const [all, setAll] = useState(false);
  // 심볼로 한 번만 데려간다: 위키가 바뀌어 다시 불러올 때마다 읽던 자리를 끌고 가지 않게
  const entered = useRef(false);
  useEffect(() => {
    if (entered.current || data?.kind !== 'file' || !symbol) return;
    const s = namedPlaces(data).find(x => x.qualifiedName === symbol);
    if (s) {
      entered.current = true;
      setFocus({ symbol, start: s.startLine, end: s.endLine, seq: Date.now() });
    }
  }, [data]);
  useFollowSymbol(data, focus, setFocus);
  if (!data) return <Loading error={error} retry={reload} />;
  if (data.kind !== 'file') return null;
  const target = symbol ? namedPlaces(data).find(s => s.qualifiedName === symbol) : undefined;
  const marks: SourceMark[] = target ? [{ start: target.startLine, end: target.endLine, ids: [docId] }] : [];
  const shown = all ? data.symbols : data.symbols.slice(0, LINKED_SYMBOLS_SHOWN);
  const show = (s: { qualifiedName: string; startLine: number; endLine: number }) => {
    setSrcOpen(true);
    setFocus({ symbol: s.qualifiedName, start: s.startLine, end: s.endLine, seq: Date.now() });
  };
  return (
    <div class="linked-code">
      {!symbol && data.symbols.length > 0 && (
        <ul class="plain linked-symbols">
          {shown.map(s => (
            <li key={`${s.qualifiedName}:${s.startLine}`}>
              <span class="muted small">{s.kind}</span> <code>{s.qualifiedName}</code>{' '}
              <button class="line-jump" onClick={() => show(s)}>{linesText(s.startLine, s.endLine)}</button>
              {s.doc && <span class="muted small linked-doc" title={s.doc}> {s.doc}</span>}
            </li>
          ))}
          {!all && data.symbols.length > shown.length && (
            <li><button type="button" class="ghost-link" onClick={() => setAll(true)}>{t('gui.doc.moreSymbols', { count: data.symbols.length - shown.length })}</button></li>
          )}
        </ul>
      )}
      {srcOpen ? (
        <SourceView path={path} focus={focus} marks={marks} t={t} />
      ) : (
        <button class="small" onClick={() => setSrcOpen(true)}>{t('gui.code.sourceShow')}</button>
      )}
      <p class="small"><a href={codeHref(path, symbol)}>{t('gui.doc.openInCode')}</a></p>
    </div>
  );
}

/**
 * 커밋 전 변경 검토: 바뀐 파일마다 줄 수와 그 파일에 걸린 결정·주제를 보이고, 누르면 diff를 편다.
 * 커밋하기 전에 사람이 AI 작업을 한곳에서 훑는 입구다. 위키 문서(.devwiki) 변경은 페이지 변경에서 본다
 */
const CHANGE_STATUS_TONE: Record<string, Tone> = { M: 'info', A: 'ok', '?': 'ok', D: 'danger', R: 'muted' };
/** 바뀐 심볼 수 (0인 종류는 빼고, 모두 0이면 아무것도 안 보인다) */
function SymbolCountTags({ counts }: { counts: { added: number; modified: number; removed: number } }) {
  const tone = { added: 'ok', modified: 'info', removed: 'danger' } as const;
  return (
    <span class="sym-counts">
      {(['added', 'modified', 'removed'] as const).filter(k => counts[k] > 0).map(k => (
        <Tag key={k} tone={tone[k]}>{t(`gui.symChanges.${k}`, { count: counts[k] })}</Tag>
      ))}
    </span>
  );
}

function WorkingChangesView() {
  const { data, error, reload } = useLoad(() => get<WorkingChanges>('changes'), []);
  // 바뀐 심볼 수는 파일마다 파싱해 1초쯤 걸려, 목록을 먼저 그리고 따로 채운다.
  // 함께 청하면 서버가 파싱하느라 목록까지 늦어지므로, 목록을 받은 뒤에 청한다
  const symbolCounts = useLoad(() => (data ? get<Record<string, WorkingSymbolCounts>>('changes-symbols') : Promise.resolve(null)), [!!data]).data;
  const [open, setOpen] = useState<string | null>(null);
  const [onlyLinked, setOnlyLinked] = useViewState('changes.linked', false);
  const [onlyUnseen, setOnlyUnseen] = useViewState('changes.unseen', false);
  const [sortBy, setSortBy] = useViewState<'path' | 'symbols' | 'lines'>('changes.sort', 'path');
  const [seen, setSeen] = useState(loadChangesSeen);
  // j/k: 다음·이전 파일을 펴고, x: 편 파일의 봤음을 바꾼다. 처리기는 한 번만 달고 지금 목록은 ref로 읽는다
  const keys = useRef<{ files: WorkingChanges['files']; open: string | null; toggle: (f: WorkingChanges['files'][number]) => void } | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = keys.current;
      if (!k || e.ctrlKey || e.metaKey || e.altKey || typing(e.target) || !['j', 'k', 'x'].includes(e.key) || k.files.length === 0) return;
      e.preventDefault();
      const at = k.files.findIndex(f => f.path === k.open);
      if (e.key === 'x') {
        if (at >= 0) k.toggle(k.files[at]!);
        return;
      }
      const next = e.key === 'j' ? (at < 0 ? 0 : Math.min(k.files.length - 1, at + 1)) : at < 0 ? 0 : Math.max(0, at - 1);
      const path = k.files[next]!.path;
      setOpen(path);
      requestAnimationFrame(() => document.querySelector(`[data-working="${CSS.escape(path)}"]`)?.scrollIntoView({ block: 'start' }));
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);
  if (!data) return <Loading error={error} retry={reload} />;
  if (!data.available) return <p class="muted">{t('gui.code.historyNoGit')}</p>;
  const seenState = (f: WorkingChanges['files'][number]) => (!(f.path in seen) ? 'new' : seen[f.path] === (f.hash ?? 'deleted') ? 'seen' : 'changed');
  const toggleSeen = (f: WorkingChanges['files'][number]) =>
    setSeen(prev => {
      const next = { ...prev };
      const hash = f.hash ?? 'deleted';
      if (next[f.path] === hash) delete next[f.path];
      else next[f.path] = hash;
      saveChangesSeen(next, data.files.map(x => x.path));
      return next;
    });
  const seenCount = data.files.filter(f => seenState(f) === 'seen').length;
  const symbolTotal = (path: string) => {
    const c = symbolCounts?.[path];
    return c ? c.added + c.modified + c.removed : -1;
  };
  const score = (f: WorkingChanges['files'][number]) => (sortBy === 'symbols' ? symbolTotal(f.path) : (f.added ?? 0) + (f.removed ?? 0));
  const filtered = data.files.filter(f => (!onlyLinked || f.docs.length > 0) && (!onlyUnseen || seenState(f) !== 'seen'));
  // 같은 값이면 경로 순(받은 순서)을 지킨다
  const files = sortBy === 'path' ? filtered : [...filtered].sort((a, b) => score(b) - score(a));
  keys.current = { files, open, toggle: toggleSeen };
  /** 지금 보이는(거른) 파일을 한꺼번에 봤음으로 하거나 푼다 */
  const markShown = (on: boolean) =>
    setSeen(prev => {
      const next = { ...prev };
      for (const f of files) {
        if (on) next[f.path] = f.hash ?? 'deleted';
        else delete next[f.path];
      }
      saveChangesSeen(next, data.files.map(x => x.path));
      return next;
    });
  const sum = (k: 'added' | 'removed') => data.files.reduce((n, f) => n + (f[k] ?? 0), 0);
  const docIds = new Set(data.files.flatMap(f => f.docs.map(d => d.id)));
  const stale = new Set(data.files.flatMap(f => f.docs.filter(d => d.state === 'stale').map(d => d.id)));
  return (
    <div class="working">
      <p class="small">
        {t('gui.changes.summary', { files: data.files.length, added: sum('added'), removed: sum('removed'), docs: docIds.size, stale: stale.size })}{' '}
        {data.wikiFiles > 0 && <a class="muted" href="#/recent/page">{t('gui.changes.wiki', { count: data.wikiFiles })}</a>}
      </p>
      <p class="working-tools">
        <button class={`gap-toggle${onlyLinked ? ' on' : ''}`} aria-pressed={onlyLinked} onClick={() => setOnlyLinked(v => !v)}>{t('gui.changes.onlyLinked')}</button>{' '}
        <button class={`gap-toggle${onlyUnseen ? ' on' : ''}`} aria-pressed={onlyUnseen} onClick={() => setOnlyUnseen(v => !v)}>{t('gui.changes.onlyUnseen', { seen: seenCount, total: data.files.length })}</button>{' '}
        <button class="small" onClick={reload}>{t('gui.changes.reload')}</button>{' '}
        <label class="small">
          {t('gui.changes.sort')}{' '}
          <select value={sortBy} onChange={e => setSortBy((e.target as HTMLSelectElement).value as 'path' | 'symbols' | 'lines')}>
            <option value="path">{t('gui.changes.sort.path')}</option>
            <option value="symbols">{t('gui.changes.sort.symbols')}</option>
            <option value="lines">{t('gui.changes.sort.lines')}</option>
          </select>
        </label>
      </p>
      {files.length > 0 && (
        <p class="small working-tools">
          <button class="small" onClick={() => markShown(true)}>{t('gui.changes.markShown', { count: files.length })}</button>{' '}
          <button class="small" onClick={() => markShown(false)}>{t('gui.changes.unmarkShown')}</button>{' '}
          <span class="muted key-hint">{t('gui.changes.keysHint')}</span>
        </p>
      )}
      {files.length === 0 ? <p class="all-clear">{t('gui.changes.none')}</p> : (
        <ul class="plain working-list">
          {files.map(f => (
            <li key={f.path} data-working={f.path} class={seenState(f) === 'seen' ? 'working-seen' : ''}>
              <div class="working-row">
              <label class="working-check" title={t('gui.changes.seen')}>
                <input type="checkbox" checked={seenState(f) === 'seen'} onChange={() => toggleSeen(f)} aria-label={t('gui.changes.seenOf', { path: f.path })} />
              </label>
              <button class={`history-row${open === f.path ? ' on' : ''}`} aria-expanded={open === f.path} onClick={() => setOpen(o => (o === f.path ? null : f.path))}>
                <Tag tone={CHANGE_STATUS_TONE[f.status] ?? 'muted'}>{t(`gui.changes.status.${f.status === '?' ? 'new' : f.status}`)}</Tag>{' '}
                <code>{f.path}</code>{f.from && <span class="muted small"> ← {f.from}</span>}{' '}
                {f.added !== null && <span class="diff-count add">+{f.added}</span>} {f.removed !== null && f.removed > 0 && <span class="diff-count del">−{f.removed}</span>}
                {symbolCounts?.[f.path] && <> <SymbolCountTags counts={symbolCounts[f.path]!} /></>}
                {seenState(f) === 'changed' && <> <span class="badge seen-changed">{t('gui.seen.changed')}</span></>}
              </button>
              </div>
              {f.docs.length > 0 && <WorkingDocs docs={f.docs} changed={symbolCounts?.[f.path]?.names ?? []} />}
              {open === f.path && (
                <>
                  {f.indexed && <p class="small"><a href={codeHref(f.path)}>{t('gui.doc.openInCode')}</a></p>}
                  <WorkingPatchView path={f.path} />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * 바뀐 파일에 걸린 문서. 검토가 필요한 것, 바뀐 심볼에 직접 걸린 것 순으로 앞에 두고, 많으면 앞 몇 개만 펼친다.
 * 큰 파일에는 결정이 수십 개 걸려, 번호 순으로 앞 몇 개만 보이면 이번 변경과 상관없는 결정만 보인다
 */
const WORKING_DOCS_SHOWN = 5;
function WorkingDocs({ docs, changed }: { docs: WorkingChanges['files'][number]['docs']; changed: string[] }) {
  const [all, setAll] = useState(false);
  // 'A'에 건 문서는 'A.m'·'A::m'이 바뀐 것에도 걸린다
  const touched = (d: WorkingChanges['files'][number]['docs'][number]) => d.symbols.filter(s => changed.some(c => c === s || c.startsWith(`${s}.`) || c.startsWith(`${s}::`)));
  const sorted = [...docs].sort((a, b) => Number(a.state === 'ok') - Number(b.state === 'ok') || Number(touched(b).length > 0) - Number(touched(a).length > 0) || a.id.localeCompare(b.id));
  const shown = all ? sorted : sorted.slice(0, WORKING_DOCS_SHOWN);
  return (
    <div class="working-docs">
      {shown.map(d => <span key={d.id} class="working-doc"><DocLink doc={d} />{d.state !== 'ok' && <> <Badge kind="link" value={d.state} /></>}{touched(d).length > 0 && <span class="muted small working-touched" title={touched(d).join(', ')}>{t('gui.changes.touched', { names: touched(d).join(', ') })}</span>}</span>)}
      {!all && sorted.length > shown.length && <button type="button" class="ghost-link" onClick={() => setAll(true)}>+{sorted.length - shown.length}</button>}
    </div>
  );
}

/** 문서 화면: 이 문서가 다루는 코드 중 커밋 전 변경이 있는 파일. 없으면 절을 그리지 않는다 */
function DocWorkingFiles({ id }: { id: string }) {
  const { data } = useLoad(() => get<WorkingChanges>('changes'), [id]);
  const [open, setOpen] = useState<string | null>(null);
  const files = data?.files.filter(f => f.docs.some(d => d.id === id)) ?? [];
  if (files.length === 0) return null;
  return (
    <Section id="sec-working" title={t('gui.doc.workingTitle')} count={files.length}>
      <p class="muted small">{t('gui.doc.workingHint')}</p>
      <ul class="plain history-list">
        {files.map(f => (
          <li key={f.path}>
            <button class={`history-row${open === f.path ? ' on' : ''}`} aria-expanded={open === f.path} onClick={() => setOpen(o => (o === f.path ? null : f.path))}>
              <Tag tone={CHANGE_STATUS_TONE[f.status] ?? 'muted'}>{t(`gui.changes.status.${f.status === '?' ? 'new' : f.status}`)}</Tag>{' '}
              <code>{f.path}</code>{' '}
              {f.added !== null && <span class="diff-count add">+{f.added}</span>} {f.removed !== null && f.removed > 0 && <span class="diff-count del">−{f.removed}</span>}
            </button>
            {open === f.path && <WorkingPatchView path={f.path} />}
          </li>
        ))}
      </ul>
    </Section>
  );
}

/** 코드 파일 화면: 이 파일에 커밋 전 변경이 있으면 배지를 두고, 누르면 diff(바뀐 심볼 요약 포함)를 편다 */
function WorkingFileNote({ path }: { path: string }) {
  const { data } = useLoad(() => get<WorkingChanges>('changes'), [path]);
  const [open, setOpen] = useState(false);
  const file = data?.files.find(f => f.path === path);
  if (!file) return null;
  const size = file.status === '?' ? t('gui.code.workingNew') : t('gui.code.workingSize', { added: file.added ?? 0, removed: file.removed ?? 0 });
  return (
    <div class="working-note">
      <button class={`usage-toggle${open ? ' on' : ''}`} aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <Tag tone="warn">{t('gui.code.historyWorking')}</Tag> {size}
      </button>
      {open && <WorkingPatchView path={path} />}
    </div>
  );
}

function WorkingPatchView({ path }: { path: string }) {
  const { data, error, reload } = useLoad(() => get<FilePatch>(`changes-patch?path=${enc(path)}`), [path]);
  if (!data) return <Loading error={error} retry={reload} />;
  return (
    <>
      <SymbolChangesView query={`path=${enc(path)}`} path={path} current />
      <PatchText data={data} />
    </>
  );
}

/**
 * 바뀐 심볼 한 줄 요약: 추가·수정·삭제. 모르는 언어의 diff도 무엇이 바뀌었는지 이름으로 먼저 본다.
 * current면 바뀐 뒤가 지금 파일이라 이름을 코드 탭의 그 심볼로 잇는다
 */
const SYMBOLS_SHOWN = 12;
function SymbolChangesView({ query, path, current }: { query: string; path: string; current: boolean }) {
  const { data } = useLoad(() => get<SymbolChanges>(`symbol-changes?${query}`), [query]);
  return data ? <SymbolSummary data={data} path={path} current={current} /> : null;
}

function SymbolSummary({ data, path, current }: { data: SymbolChanges; path: string; current: boolean }) {
  const [all, setAll] = useState(false);
  if (!data.supported) return null;
  const groups = (['added', 'modified', 'removed'] as const).filter(k => data[k].length > 0);
  if (groups.length === 0) return <p class="muted small sym-changes">{t('gui.symChanges.none')}</p>;
  return (
    <div class="sym-changes small">
      {groups.map(k => {
        const list = all ? data[k] : data[k].slice(0, SYMBOLS_SHOWN);
        return (
          <div key={k} class="sym-change-group">
            <Tag tone={k === 'added' ? 'ok' : k === 'removed' ? 'danger' : 'info'}>{t(`gui.symChanges.${k}`, { count: data[k].length })}</Tag>{' '}
            {list.map(s => (
              <span key={`${s.name}:${s.line}`} class="sym-change" title={`${s.kind} · ${t('gui.symChanges.line', { line: s.line })}`}>
                {current && k !== 'removed' ? <a href={codeHref(path, s.name)}><code>{s.name}</code></a> : <code>{s.name}</code>}
              </span>
            ))}
            {!all && data[k].length > list.length && <button type="button" class="ghost-link" onClick={() => setAll(true)}>+{data[k].length - list.length}</button>}
          </div>
        );
      })}
    </div>
  );
}

// ── 타임라인 (PLAN.md §13.3) ───────────────────────────────

const clock = (iso: string) => new Date(iso).toLocaleTimeString(dateLocale(), { hour: '2-digit', minute: '2-digit' });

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

/** self: 이 타임라인의 문서. 그 문서의 일은 이름을 되풀이하지 않는다 */
function TimelineItem({ e, self }: { e: TimelineEvent; self: string }) {
  switch (e.kind) {
    case 'doc':
      return (
        <li class={`tl-item tl-doc tl-${e.change}`}>
          <span class="tl-time" />
          <span class={`badge tl-change-${e.change}`}>{t(`gui.timeline.change.${e.change}`, { by: e.by ?? '' })}</span> {e.doc.id !== self && <DocLink doc={e.doc} />}
          {e.reason && <div class="muted small">{noteText(e.reason)}</div>}
        </li>
      );
    case 'review':
      return (
        <li class="tl-item tl-review">
          <span class="tl-time" />
          <span class="badge">{t('gui.timeline.review', { by: t(`gui.timeline.by.${e.by ?? 'ai'}`) })}</span> {e.doc.id !== self && <DocLink doc={e.doc} />} <span class="small"><TargetName target={e.target} /></span>
          {e.note && <div class="muted small">{noteText(e.note)}</div>}
        </li>
      );
    case 'commit':
    case 'uncommitted':
      return (
        <li class={`tl-item tl-${e.kind}`}>
          <span class="tl-time">{clock(e.at)}</span>
          {e.kind === 'commit' ? (
            <>
              <code class="small">{e.hash.slice(0, 7)}</code> {noteText(e.subject)} <span class="muted small">— {e.author}</span>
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

function TimelineList({ events, self }: { events: TimelineEvent[]; self: string }) {
  const [shown, setShown] = useViewState('timeline.shown', TIMELINE_PAGE);
  if (!events.length) return <p class="muted">{t('gui.timeline.empty')}</p>;
  const visible = events.slice(0, shown);
  const days = [...new Set(visible.map(e => e.day))];
  return (
    <div class="timeline">
      {days.map(day => (
        <section key={day} class="tl-day">
          <h3>{day}</h3>
          <ul class="plain">{visible.filter(e => e.day === day).map((e, i) => <TimelineItem key={i} e={e} self={self} />)}</ul>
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
      <TimelineList events={data.events} self={id} />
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
function Tag({ tone, title, children }: { tone: string; title?: string; children: ComponentChildren }) {
  return <span class={`tag tag-${tone}`} title={title}>{children}</span>;
}

const StatusTag = ({ value }: { value: string }) => <Tag tone={STATUS_TONE[value] ?? 'muted'}>{t(`gui.status.${value}`)}</Tag>;
const TypeTag = ({ value }: { value: string }) => <Tag tone={TYPE_TONE[value] ?? 'muted'}>{t(`gui.type.${value}`)}</Tag>;

/** 연결 칸: 연결 수와, stale·끊김이 있으면 색 점과 수 */
function LinkCell({ links, stale, broken }: { links: number; stale: number; broken: number }) {
  if (!links) return <span class="muted">—</span>;
  return (
    <span class="link-cell" title={t('gui.table.linkTitle', { links, stale, broken })}>
      {links}
      {stale > 0 && <span class="link-flag"><Dot tone="warn" />{t('gui.link.stale')} {stale}</span>}
      {broken > 0 && <span class="link-flag"><Dot tone="danger" />{t('gui.link.broken')} {broken}</span>}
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
function TableToolbar({ query, setQuery, shown, total, children, placeholder = t('gui.table.search') }: { query: string; setQuery: (q: string) => void; shown: number; total: number; children: ComponentChildren; placeholder?: string }) {
  return (
    <div class="db-toolbar">
      <input
        type="search"
        class="db-search"
        aria-label={placeholder}
        placeholder={placeholder}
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
const RETIRED = new Set(['superseded', 'rejected', 'retired']);
const inactive = (status: string) => (RETIRED.has(status) ? 'faded' : '');

/**
 * 상태 필터의 기본값 "현재": 대체·거절된 문서를 뺀다. 지난 결정은 기록으로 남지만 표를 볼 때는 대부분 잡음이라
 * 기본으로 숨기고, "전체"나 그 상태를 고르면 다시 보인다.
 */
const CURRENT = 'current';
const statusMatch = (filter: string, status: string) => filter === 'all' || (filter === CURRENT ? !RETIRED.has(status) : status === filter);
const statusOptions = (statuses: string[]): [string, string][] => [[CURRENT, t('gui.table.current')], ...uniq(statuses).map((v): [string, string] => [v, t(`gui.status.${v}`)])];

/** 결정의 강도와 날짜. 아직 없는 값(제안의 결정일 등)은 "-"로 채우지 않고 뺀다 */
const docMeta = (d: { strength?: string | null; decidedAt?: string | null; lastConfirmed?: string | null }) =>
  [
    d.strength && t('gui.doc.metaStrength', { strength: d.strength }),
    d.decidedAt && t('gui.doc.metaDecided', { date: d.decidedAt }),
    d.lastConfirmed && t('gui.doc.metaConfirmed', { date: d.lastConfirmed }),
  ].filter(Boolean).join(' · ');

/** 표가 비었을 때: 검색어에 맞는 것이 필터 때문에 숨었으면 몇 개인지 알리고 바로 풀게 한다 (대체된 결정을 번호로 찾을 때 등) */
function NoMatch({ text, behind, clear }: { text: string; behind: number; clear: () => void }) {
  return <>{text}{behind > 0 && <> {t('gui.table.behindFilter', { n: behind })} <button class="small" onClick={clear}>{t('gui.table.clearFilters')}</button></>}</>;
}

function Decisions() {
  const { data, error, reload } = useLoad(() => get<DecisionRow[]>('decisions'), []);
  const [query, setQuery] = useViewState('decisions.query', '');
  const [status, setStatus] = useViewState('decisions.status', CURRENT);
  const [strength, setStrength] = useViewState('decisions.strength', 'all');
  const [impl, setImpl] = useViewState('decisions.impl', 'all');
  const [topic, setTopic] = useViewState('decisions.topic', 'all');
  const [changed, setChanged] = useViewState('decisions.changed', 'all');
  // 표는 바로 그리고, git을 읽는 '최근 코드 변경'은 따로 받아 채운다
  const changes = useLoad(() => get<LastCodeChanges>('code-changed'), []).data;
  if (!data) return <Loading error={error} retry={reload} />;
  const topics = new Map(data.flatMap(d => d.topics).map(tp => [tp.id, tp.title]));
  const changeOf = (id: string) => changes?.docs[id];
  const changeSort = (id: string) => {
    const c = changeOf(id);
    return c?.uncommitted ? '9999' : (c?.at ?? null);
  };
  const shown = data.filter(
    d =>
      matches(query, d.id, d.title) &&
      statusMatch(status, d.status) &&
      (strength === 'all' || d.strength === strength) &&
      (impl === 'all' || d.implementation === impl) &&
      (topic === 'all' || d.topics.some(tp => tp.id === topic)) &&
      changeMatch(changed, changeOf(d.id)),
  );
  const columns: Column<DecisionRow>[] = [
    { key: 'id', label: 'ID', class: 'col-id', cell: d => <span class="doc-id">{d.id}</span>, sort: d => d.id },
    { key: 'title', label: t('gui.table.title'), class: 'col-title', cell: d => <a href={docHrefOf(d.id)} title={plainText(d.summary) || d.title}>{codeText(d.title)}</a>, sort: d => d.title },
    { key: 'status', label: t('gui.table.status'), cell: d => <StatusTag value={d.status} />, sort: d => d.status },
    { key: 'strength', label: t('gui.decisions.filterStrength'), cell: d => (d.strength ? <span title={t(`gui.strength.${d.strength}`)}><Tag tone={d.strength === 'must' ? 'danger' : 'muted'}>{d.strength}</Tag></span> : null), sort: d => d.strength },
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
    { key: 'changed', label: t('gui.decisions.changed'), class: 'col-date', cell: d => <CodeChangedCell change={changeOf(d.id)} />, sort: d => changeSort(d.id) },
  ];
  return (
    <>
      <TableToolbar query={query} setQuery={setQuery} shown={shown.length} total={data.length}>
        <FilterSelect label={t('gui.table.status')} value={status} set={setStatus} options={statusOptions(data.map(d => d.status))} />
        <FilterSelect label={t('gui.decisions.filterStrength')} value={strength} set={setStrength} options={uniq(data.map(d => d.strength)).map(v => [v, v])} />
        <FilterSelect label={t('gui.decisions.filterImpl')} value={impl} set={setImpl} options={uniq(data.map(d => d.implementation)).map(v => [v, t(`gui.impl.${v}`)])} />
        <FilterSelect label={t('gui.decisions.filterTopic')} value={topic} set={setTopic} options={[...topics].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))} />
        {changes?.available && <FilterSelect label={t('gui.decisions.changed')} value={changed} set={setChanged} options={CHANGE_WINDOWS.map(w => [w, t(`gui.decisions.changed.${w}`)])} />}
      </TableToolbar>
      <DataTable
        viewKey="decisions"
        rows={shown}
        // 구현 상태를 적은 결정이 하나도 없으면 빈 열을 두지 않는다
        columns={columns.filter(c => (c.key !== 'impl' || data.some(d => d.implementation)) && (c.key !== 'changed' || changes?.available !== false))}
        rowKey={d => d.id}
        rowHref={d => docHrefOf(d.id)}
        rowClass={d => inactive(d.status)}
        initialSort={{ key: 'decided', dir: 'desc' }}
        empty={data.length ? <NoMatch text={t('gui.decisions.noMatch')} behind={data.filter(d => matches(query, d.id, d.title)).length} clear={() => [setStatus, setStrength, setImpl, setTopic, setChanged].forEach(set => set('all'))} /> : t('gui.decisions.empty')}
        resetKey={[query, status, strength, impl, topic, changed].join('\u0000')}
        pager={pagerText()}
      />
    </>
  );
}

/** 결정 표의 '최근 코드 변경' 거르기: 커밋 전 변경, 7·30일 안, 30일 넘게 그대로 */
const CHANGE_WINDOWS = ['uncommitted', 'week', 'month', 'old'] as const;
const DAY_MS = 24 * 60 * 60 * 1000;
function changeMatch(filter: string, c: { at: string | null; uncommitted: boolean } | undefined): boolean {
  if (filter === 'all') return true;
  if (!c) return false;
  const age = c.at ? Date.now() - new Date(c.at).getTime() : Infinity;
  if (filter === 'uncommitted') return c.uncommitted;
  if (filter === 'week') return c.uncommitted || age <= 7 * DAY_MS;
  if (filter === 'month') return c.uncommitted || age <= 30 * DAY_MS;
  return !c.uncommitted && age > 30 * DAY_MS;
}

/** 최근 변경 순 정렬 키: 커밋 전 변경이 맨 앞, 기록이 없으면 맨 뒤 */
const recentKey = (c: { at: string | null; uncommitted: boolean } | undefined) => (c?.uncommitted ? '9' : '') + (c?.at ?? '');

/** count: 디렉터리 아래 커밋 전에 바뀐 파일 수 (코드 탭) */
function CodeChangedCell({ change, count }: { change: { at: string | null; uncommitted: boolean } | undefined; count?: number }) {
  if (!change) return null;
  return (
    <span class="muted">
      {change.uncommitted && <Tag tone="warn">{t('gui.decisions.changed.uncommitted')}{count ? ` ${count}` : ''}</Tag>}{' '}
      {change.at && <span title={new Date(change.at).toLocaleString(dateLocale())}>{new Date(change.at).toLocaleDateString('sv-SE')}</span>}
    </span>
  );
}

/** 결정·문서 표의 쪽 나눔 문구 */
const pagerText = (): PagerText => ({
  prev: t('gui.table.prev'),
  next: t('gui.table.next'),
  range: (from, to, total) => t('gui.table.range', { from, to, total }),
  size: n => t('gui.table.pageSize', { count: n }),
  sizeLabel: t('gui.table.pageSizeLabel'),
});

const TYPE_ORDER = ['vision', 'goal', 'non-goal', 'decision', 'topic', 'spec', 'glossary', 'note', 'reference'];

/** 문서 탭 위의 갈래: 문서 표와 용어집 표 */
function DocsTabs({ glossary }: { glossary: boolean }) {
  return (
    <div class="tabs">
      <a href="#/docs" class={`tab ${glossary ? '' : 'selected'}`}>{t('gui.docs.tab.docs')}</a>
      <a href="#/glossary" class={`tab ${glossary ? 'selected' : ''}`}>{t('gui.docs.tab.glossary')}</a>
    </div>
  );
}

/**
 * 검색 별칭 보기·고치기 (주제·자료 페이지, 용어집의 다른 말). 쉼표로 나눠 적고 저장하면 서버가 다듬어 쓴다.
 * 실행기가 켜져 있으면 "LLM 제안"으로 만든 말을 지금 말에 더한다 (REQ-126).
 * 표의 행 안에 놓여도 행으로 넘어가지 않게 누름은 여기서 멈춘다
 */
function AliasEditor({ label, aliases, save, suggest }: { label: string; aliases: string[]; save: (list: string[]) => Promise<unknown>; suggest?: () => Promise<unknown> }) {
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const stop = (e: Event) => e.stopPropagation();
  // 칸을 닫으면 초점을 "고치기"로 돌려준다 (그러지 않으면 키보드로는 페이지 맨 앞으로 간다)
  const back = useRef(false);
  const close = () => { back.current = true; setText(null); };
  if (text === null) {
    const edit = () => {
      setText(aliases.join(', '));
      setError('');
    };
    const ask = () => {
      setBusy(true);
      setError('');
      suggest!().then(
        () => setBusy(false),
        (e: Error) => (setBusy(false), setError(t('gui.aliases.suggestFailed', { message: e.message }))),
      );
    };
    return (
      <span class="aliases small" onClick={stop}>
        {aliases.length ? <><span class="muted">{label}:</span> {aliases.join(', ')} </> : null}
        <span class="alias-actions">
          <button
            type="button"
            class="ghost-link"
            title={t('gui.aliases.hint')}
            disabled={busy}
            onClick={edit}
            ref={el => { if (el && !busy && back.current) { back.current = false; el.focus(); } }}
          >
            {aliases.length ? t('gui.aliases.edit') : `+ ${label}`}
          </button>
          {suggest && llmOn && <button type="button" class="ghost-link" title={t('gui.aliases.suggestHint')} disabled={busy} onClick={ask}>{busy ? t('gui.aliases.suggesting') : t('gui.aliases.suggest')}</button>}
        </span>
        {error && <span class="error"> {error}</span>}
      </span>
    );
  }
  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      await save(text.split(/[,，]/).map(a => a.trim()).filter(Boolean));
      close();
    } catch (e) {
      setError(t('gui.aliases.saveFailed', { message: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      class="alias-edit"
      onClick={stop}
      onSubmit={e => {
        e.preventDefault();
        void submit();
      }}
    >
      <input
        value={text}
        aria-label={label}
        placeholder={t('gui.aliases.placeholder')}
        disabled={busy}
        ref={focusOnMount}
        onInput={e => setText((e.target as HTMLInputElement).value)}
        onKeyDown={e => {
          if (e.key === 'Escape') close();
        }}
      />
      <button type="submit" class="primary" disabled={busy}>{t('gui.action.save')}</button>
      <button type="button" disabled={busy} onClick={close}>{t('gui.action.cancel')}</button>
      <div class="muted small">{t('gui.aliases.hint')}</div>
      {error && <div class="error small">{error}</div>}
    </form>
  );
}

/** 구분자(::, .)가 없는 코드 이름: 이름이 같은 심볼 모두에 맞는다 (DEC-086) */
/** 용어 점검 태그: 용어집 표와 검토 탭 "용어 경고"가 같이 쓴다 */
function TermIssueTag({ g }: { g: GlossaryItem }) {
  if (g.issue === 'missing') return <Tag tone="danger" title={t('gui.glossary.missingHint')}>{t('gui.glossary.missing')}</Tag>;
  if (g.issue === 'ambiguous') {
    const hint = g.shared ? t('gui.glossary.sharedGrew', { from: g.shared, n: g.count }) : t('gui.glossary.ambiguousHint');
    return <Tag tone="warn" title={hint}>{t('gui.glossary.ambiguous', { n: g.count })}</Tag>;
  }
  if (g.shared && g.count > 1) return <Tag tone="muted" title={t('gui.glossary.sharedHint')}>{t('gui.glossary.shared', { n: g.count })}</Tag>;
  return null;
}

/** 검토 탭 "용어 경고"의 흔한 이름을 같은 뜻으로 묶는다 (wiki_term의 shared와 같은 쓰기) */
function ShareTermButton({ g, done }: { g: GlossaryItem; done: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const share = () => {
    setBusy(true);
    setError(undefined);
    post('glossary/shared', { code: g.code, shared: true }).then(done, (e: Error) => (setBusy(false), setError(e.message)));
  };
  return (
    <>
      <button type="button" class="small" title={t('gui.todo.termsShareHint', { n: g.count })} disabled={busy} onClick={share}>{t('gui.todo.termsShare')}</button>
      {error && <span class="error small"> {error}</span>}
    </>
  );
}

/**
 * 용어집 표: 말·정의는 AI가 wiki_term으로만 고치고, 사람은 검색에 걸릴 다른 말만 여기서 고친다 (DEC-086, REQ-114).
 * 코드를 못 찾는 용어와, 여러 심볼에 맞는 흔한 이름을 걸러 볼 수 있게 한다
 */
function GlossaryTable() {
  const { data, error, reload } = useLoad(() => get<GlossaryItem[]>('glossary'), []);
  const [query, setQuery] = useViewState('glossary.query', '');
  const [problem, setProblem] = useViewState('glossary.problem', 'all');
  const narrow = useMedia('(max-width: 700px)');
  if (!data) return <Loading error={error} retry={reload} />;
  const shown = data.filter(
    g =>
      matches(query, g.term, g.code, g.def, ...(g.aliases ?? [])) &&
      (problem === 'all' || g.issue === problem),
  );
  const codeCell = (g: GlossaryItem) => (g.locations[0] ? <a class="code-link" href={codeHref(g.locations[0].path, g.locations[0].symbol)}><code>{g.code}</code></a> : <code>{g.code}</code>);
  const whereCell = (g: GlossaryItem) => (g.issue || (g.shared && g.count > 1) ? <TermIssueTag g={g} /> : <code class="small">{g.locations[0]!.path}</code>);
  const columns: Column<GlossaryItem>[] = [
    {
      key: 'term',
      label: t('gui.glossary.term'),
      class: 'col-term',
      cell: g => (
        <>
          <strong>{g.term}</strong>
          {/* 좁은 화면에서는 정의가 표 오른쪽 밖으로 나가 보이지 않는다. 한 칸에 말·코드 이름·정의를 쌓는다 */}
          {narrow && <> {codeCell(g)}<div>{codeText(g.def)}</div>{g.issue && <div>{whereCell(g)}</div>}</>}
          <div>
            <AliasEditor
              label={t('gui.glossary.aliases')}
              aliases={g.aliases ?? []}
              save={list => post('glossary/aliases', { code: g.code, aliases: list }).then(reload)}
              suggest={() => post('aliases/suggest', { target: `term:${g.code}` }).then(reload)}
            />
          </div>
        </>
      ),
      sort: g => g.term,
    },
    ...(narrow ? [] : [
      { key: 'code', label: t('gui.glossary.code'), cell: codeCell, sort: (g: GlossaryItem) => g.code },
      { key: 'def', label: t('gui.glossary.def'), class: 'col-title', cell: (g: GlossaryItem) => codeText(g.def), sort: (g: GlossaryItem) => g.def },
      { key: 'where', label: t('gui.glossary.where'), cell: whereCell, sort: (g: GlossaryItem) => (g.issue === 'missing' ? -1 : g.count) },
    ]),
  ];
  return (
    <>
      <p class="muted small">{t('gui.glossary.hint')}</p>
      <TableToolbar query={query} setQuery={setQuery} shown={shown.length} total={data.length} placeholder={t('gui.glossary.search')}>
        <FilterSelect
          label={t('gui.glossary.problem')}
          value={problem}
          set={setProblem}
          options={[['missing', t('gui.glossary.missing')], ['ambiguous', t('gui.glossary.ambiguousFilter')]]}
        />
      </TableToolbar>
      <DataTable
        viewKey="glossary"
        rows={shown}
        columns={columns}
        rowKey={g => g.code}
        rowHref={g => (g.locations[0] ? codeHref(g.locations[0].path, g.locations[0].symbol) : '#/glossary')}
        initialSort={{ key: 'term', dir: 'asc' }}
        empty={data.length ? <NoMatch text={t('gui.glossary.noMatch')} behind={data.filter(g => matches(query, g.term, g.code, g.def, ...(g.aliases ?? []))).length} clear={() => setProblem('all')} /> : t('gui.glossary.empty')}
        resetKey={[query, problem].join('\u0000')}
        pager={pagerText()}
      />
    </>
  );
}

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
    { key: 'title', label: t('gui.table.title'), class: 'col-title', cell: d => <a href={docHrefOf(d.id)}>{codeText(d.title)}</a>, sort: d => d.title },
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
      <DocsTabs glossary={false} />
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
        empty={data.length ? <NoMatch text={t('gui.table.noMatch')} behind={data.filter(d => matches(query, d.id, d.title)).length} clear={() => [setType, setStatus].forEach(set => set('all'))} /> : t('gui.docs.empty')}
        resetKey={[query, type, status].join('\u0000')}
        pager={pagerText()}
      />
    </>
  );
}

// ── 최근 탭: 페이지 변경·문서 상태 변화·검토를 한 줄로 ───────────────

// 보고서는 작업 탭에 모아 두고, 최근 탭에는 '전체'의 소식으로만 둔다
const RECENT_KINDS = ['all', 'page', 'doc', 'review'] as const;
const RECENT_PAGE = 50;

function RecentItem({ e }: { e: RecentEvent }) {
  if (e.kind === 'report') return <ReportCard r={e.report} time={clock(e.at)} inFeed />;
  if (e.kind !== 'page') return <ActivityItem e={e} hideTime />;
  const p = e.page;
  const time = p.uncommitted ? t('gui.recent.uncommitted', { at: clock(p.changedAt) }) : p.author ? t('gui.recent.committed', { author: p.author, at: clock(p.changedAt) }) : clock(p.changedAt);
  return (
    <FeedCard tone={p.uncommitted ? 'warn' : 'info'} kind={t('gui.recent.pageChanged')} tag={<SeenBadge id={p.id} hash={p.bodyHash} changedAt={p.changedAt} />} time={time} doc={p}>
      {p.edits ? <DocEditsLine edits={p.edits} /> : p.subject && <div class="card-note clamp">{p.subject}</div>}
    </FeedCard>
  );
}

const EDIT_SECTIONS_SHOWN = 4;
/** 커밋 전 문서 변경 한 줄: 어느 절이 바뀌었는지와 줄 수 */
function DocEditsLine({ edits }: { edits: NonNullable<RecentPage['edits']> }) {
  const more = edits.sections.length - EDIT_SECTIONS_SHOWN;
  return (
    <div class="card-note">
      {edits.isNew ? t('gui.recent.newPage') : edits.sections.length === 0 ? t('gui.recent.headOnly') : t('gui.recent.sections', { list: edits.sections.slice(0, EDIT_SECTIONS_SHOWN).join(' · ') })}
      {!edits.isNew && more > 0 && <> {t('gui.recent.moreSections', { n: more })}</>}
      {!edits.isNew && <> <span class="diff-count add">+{edits.added}</span>{edits.removed > 0 && <> <span class="diff-count del">−{edits.removed}</span></>}</>}
    </div>
  );
}

/** '전체'에서 하루의 AI 검토가 이보다 많으면 한 줄로 묶는다. 한 번 고칠 때 십여 건씩 쌓여 다른 소식을 덮기 때문이다. '검토'에서는 하나씩 보인다 */
const AI_REVIEWS_SHOWN = 3;
type AiReviews = { kind: 'aiReviews'; day: string; items: Extract<RecentEvent, { kind: 'review' }>[] };
function foldAiReviews(events: readonly RecentEvent[]): (RecentEvent | AiReviews)[] {
  const days = new Map<string, AiReviews['items']>();
  for (const e of events) if (e.kind === 'review' && e.by === 'ai') days.set(e.day, [...(days.get(e.day) ?? []), e]);
  return events.flatMap((e): (RecentEvent | AiReviews)[] => {
    const items = e.kind === 'review' && e.by === 'ai' ? days.get(e.day)! : [];
    return items.length <= AI_REVIEWS_SHOWN ? [e] : items[0] === e ? [{ kind: 'aiReviews', day: e.day, items }] : [];
  });
}

function AiReviewsItem({ day, items }: AiReviews) {
  const ids = [...new Set(items.map(e => e.doc.id))];
  return (
    <li>
      <Fold viewKey={`recent.ai.${day}`} class="card ai-reviews" summary={<><Dot tone="info" /> {t('gui.recent.aiReviews', { count: items.length })} <span class="muted small">{ids.join(', ')}</span></>}>
        <ul class="cards">{items.map((e, i) => <ActivityItem key={i} e={e} hideTime />)}</ul>
      </Fold>
    </li>
  );
}

/** 서버가 최근 탭에 주는 최대 개수 (core/api.ts#getRecentFeed의 limit과 같게 둔다). 꽉 차면 전체 수가 아니라 잘린 수라는 것을 알린다 */
const RECENT_LIMIT = 300;
function RecentTab({ kind }: { kind: string }) {
  const { data, error, reload } = useLoad(() => get<RecentEvent[]>('recent'), []);
  const [shown, setShown] = useViewState('recent.shown', RECENT_PAGE);
  if (!data) return <Loading error={error} retry={reload} />;
  const list = kind === 'all' ? foldAiReviews(data) : data.filter(e => e.kind === kind);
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
              {t(`gui.recent.kind.${k}`)} <span class="count">{n}{k === 'all' && n >= RECENT_LIMIT && '+'}</span>
            </a>
          );
        })}
        <a href="#/recent/changes" class={`tab ${kind === 'changes' ? 'selected' : ''}`}>{t('gui.recent.kind.changes')}</a>
      </div>
      {kind === 'changes' ? <WorkingChangesView /> : list.length === 0 ? <p class="muted">{t('gui.none')}</p> : (
        <div class="timeline">
          {days.map(day => (
            <section key={day} class="tl-day">
              <h3>{day} <span class="muted small">· {ago(day)}</span></h3>
              <ul class="cards">{visible.filter(e => e.day === day).map((e, i) => (e.kind === 'aiReviews' ? <AiReviewsItem key={i} {...e} /> : <RecentItem key={i} e={e} />))}</ul>
            </section>
          ))}
        </div>
      )}
      {list.length > shown && <button onClick={() => setShown(n => n + RECENT_PAGE)}>{t('gui.timeline.more', { count: list.length - shown })}</button>}
      {kind !== 'changes' && list.length <= shown && data.length >= RECENT_LIMIT && <p class="muted small">{t('gui.recent.capped', { count: RECENT_LIMIT })}</p>}
    </>
  );
}

// ── 보고서 (DEC-048): 머리(사실·검증) → AI가 쓴 본문(격리) → 꼬리(검토할 것) ─────

/** 본문 iframe이 알릴 수 있는 문서 ID. 본문은 AI가 쓴 것이라 받은 값을 그대로 주소에 넣지 않는다 */
const FRAME_DOC_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;

/**
 * AI가 쓴 본문. 가두는 것은 서버가 그 주소에 붙이는 CSP sandbox(출처 없음·바깥 요청 차단)다.
 * iframe의 sandbox 속성은 일부 내장 브라우저(Electron 계열)가 프레임 자체를 막아 쓰지 않는다. 헤더는 어떻게 열든 적용된다.
 * 본문은 높이와 문서 링크만 postMessage로 알리고, 이 창은 그 iframe의 출처 없는(sandbox) 문서에서 온 메시지만 받는다.
 * 헤더의 sandbox는 그 응답에만 걸려, 본문이 다른 주소로 넘어가면 새 문서는 갇히지 않는다. 그래서 첫 로드 뒤의 로드는
 * 넘어간 것으로 보고 곧바로 본문 주소로 되돌린다 (속성 대신 쓰는 막이, 보안 점검 2026-12-19).
 */
function ReportFrame({ id }: { id: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const loaded = useRef(false);
  const [height, setHeight] = useState(320);
  const src = `/reports/${enc(id)}`;
  const onLoad = () => {
    if (!loaded.current) {
      loaded.current = true;
      return;
    }
    loaded.current = false;
    frame.current?.setAttribute('src', src);
  };
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      // 넘어간 바깥 문서도 같은 contentWindow라, 출처 없는 본문(origin 'null')인지까지 본다
      if (!frame.current || e.source !== frame.current.contentWindow || e.origin !== 'null') return;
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
  return <iframe ref={frame} class="report-frame" title={t('gui.report.frameTitle')} referrerpolicy="no-referrer" src={src} onLoad={onLoad} style={{ height: `${height}px` }} />;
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
  const { data, error, missing, reload } = useLoad(() => get<ReportView>(`reports/${enc(id)}`), [id]);
  useEffect(() => {
    if (data) markSeen(reportSeenKey(data.id), data.createdAt, '');
  }, [data?.id]);
  usePageTitle(data && `${data.id} ${data.title}`);
  if (!data) return <Loading error={error} missing={missing} retry={reload} back={{ href: '#/work/reports', label: t('gui.toList.reports') }} />;
  const f = data.facts;
  const toReview = f ? f.pending.length + f.open.length + f.ai.length + f.stale.length : 0;
  return (
    <article class="report">
      <p class="crumbs"><BackButton /> <a class="ghost-link" href="#/work/reports">{t('gui.toList.reports')}</a></p>
      <h1>{data.title}</h1>
      <p class="muted small">
        <span class="doc-id">{data.id}</span> · {f ? t('gui.report.window', { from: new Date(f.from).toLocaleString(dateLocale()), to: new Date(f.to).toLocaleString(dateLocale()) }) : new Date(data.createdAt).toLocaleString(dateLocale())}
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
                    <Tag tone={REQUEST_TONE[r.status] ?? 'muted'}>{t(r.status === 'open' ? 'gui.report.requestOpen' : `gui.status.${r.status}`)}</Tag> <span class="doc-id">{r.id}</span> {noteText(r.text)}
                    {r.note && <div class="muted small">{noteText(r.note)}</div>}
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
        <ReportFrame key={data.id} id={data.id} />
      </Section>

      {f && (
        <Section title={t('gui.report.review')} count={toReview}>
          {toReview === 0 && <p class="all-clear">{t('gui.report.nothingToReview')}</p>}
          {f.pending.length > 0 && (
            <>
              <h3>{t('gui.report.pending')}</h3>
              {f.pending.map(d => (
                <div key={d.id} class="card decided chip-wrap">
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

/**
 * 심볼을 정의한 타입 아래로 묶는다: 이름 앞부분(`Roles::`, `Foo.`)이 같은 파일의 다른 심볼이면 그 아래에 들여 쓰고
 * 앞부분을 뗀 이름(label)을 준다. 같은 층은 줄 순서다. 그래서 타입과 멀리 떨어진 impl의 메서드도 타입 바로 아래로 온다
 */
function symbolTree<S extends { qualifiedName: string; startLine: number }>(symbols: readonly S[]): { s: S; depth: number; label: string }[] {
  const names = new Set(symbols.map(s => s.qualifiedName));
  const parentOf = (s: S): string | null => {
    const m = /^(.+?)(::|\.)([^.:]+)$/.exec(s.qualifiedName);
    return m && names.has(m[1]!) ? m[1]! : null;
  };
  const children = new Map<string | null, S[]>();
  for (const s of symbols) {
    const p = parentOf(s);
    children.set(p, [...(children.get(p) ?? []), s]);
  }
  const out: { s: S; depth: number; label: string }[] = [];
  const walked = new Set<string>();
  const walk = (parent: string | null, depth: number) => {
    for (const s of [...(children.get(parent) ?? [])].sort((a, b) => a.startLine - b.startLine)) {
      out.push({ s, depth, label: parent ? s.qualifiedName.slice(parent.length).replace(/^(::|\.)/, '') : s.qualifiedName });
      // 같은 이름 심볼이 둘이면(겹치는 정의) 자식은 처음 것 아래에만 붙인다
      if (walked.has(s.qualifiedName)) continue;
      walked.add(s.qualifiedName);
      walk(s.qualifiedName, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

/** 시그니처가 종류와 이름뿐이면(interface Foo 등) 앞 칸과 같은 말이라 보이지 않는다 */
function usefulSignature(s: { kind: string; name: string; qualifiedName: string; signature: string | null }): string {
  if (!s.signature) return '';
  const bare = s.signature.replace(/^(export\s+(default\s+)?|pub(\([^)]*\))?\s+)/, '').replace(/\s*[{;]\s*$/, '').trim();
  return bare === `${s.kind} ${s.name}` || bare === `${s.kind} ${s.qualifiedName}` ? '' : s.signature;
}

/**
 * 심볼 이름이 쓰인 곳 (이름으로만 맞춘다). 파일마다 묶고, 줄마다 그 줄을 품은 심볼을 보여 "누가 부르나"에 답한다.
 * 같은 파일의 줄은 아래 소스로 가고(주소 그대로), 다른 파일은 그 파일 화면의 그 줄로 간다.
 */
function UsageList({ path, symbol, showLine }: { path: string; symbol: string; showLine: (line: number) => void }) {
  const { data, error, reload } = useLoad(() => get<UsageResult>(`usages?path=${enc(path)}&symbol=${enc(symbol)}`), [path, symbol]);
  if (!data) return error ? <Loading error={error} retry={reload} /> : <p class="muted small">{t('gui.code.usagesLoading')}</p>;
  const byFile = new Map<string, UsageResult['usages']>();
  // 한 파일에서도 확인된 줄과 이름만 같은 줄이 갈린다
  for (const u of data.usages) byFile.set(`${u.path}|${u.confirmed}`, [...(byFile.get(`${u.path}|${u.confirmed}`) ?? []), u]);
  return (
    <div class="usages">
      <p class="muted small">{t('gui.code.usagesHint', { name: data.name })}</p>
      {data.usages.length === 0 && <p class="muted">{t('gui.code.usagesNone')}</p>}
      {[...byFile].map(([key, list]) => (
        <div key={key} class="usage-file">
          <a class="code-link" href={codeHref(list[0]!.path)}><code>{list[0]!.path}</code></a> <span class="muted small">{list.length}</span>
          {list[0]!.confirmed
            ? <span class="chip" title={t('gui.code.usageConfirmedHint')}>{t('gui.code.usageConfirmed')}</span>
            : <span class="chip" title={t('gui.code.usageNameOnlyHint')}>{t('gui.code.usageNameOnly')}</span>}
          <ul class="plain">
            {list.map(u => (
              <li key={u.line}>
                <a
                  class="usage-line"
                  href={codeHref(u.path, `@${u.line}`)}
                  onClick={e => {
                    if (u.path !== path) return;
                    e.preventDefault();
                    showLine(u.line);
                  }}
                >
                  <span class="muted small usage-at">{u.line}</span>
                  <span class="muted small usage-in">{u.inside ? t('gui.code.usageInside', { name: u.inside }) : t('gui.code.usageTop')}</span>
                  <code>{u.text}</code>
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {data.total > data.usages.length && <p class="muted small">{t('gui.code.usagesMore', { total: data.total, shown: data.usages.length })}</p>}
      {data.unread.length > 0 && (
        <div class="usage-file">
          <p class="muted small">{t('gui.code.usagesUnread', { n: data.unread.length })}</p>
          <ul class="plain">{data.unread.map(p => <li key={p}><a class="code-link" href={codeHref(p)}><code>{p}</code></a></li>)}</ul>
        </div>
      )}
    </div>
  );
}

/**
 * 이 심볼이 부르는 것: 본문에 쓰인 이름 중 같은 파일이나 이 파일이 import·use한 파일의 심볼과 이름이 맞는 것.
 * 줄 번호는 이 파일의 그 줄(아래 소스)로, 대상은 그 심볼 자리로 간다
 */
function CallList({ path, symbol, showLine }: { path: string; symbol: string; showLine: (line: number) => void }) {
  const { data, error, reload } = useLoad(() => get<CallResult>(`calls?path=${enc(path)}&symbol=${enc(symbol)}`), [path, symbol]);
  if (!data) return error ? <Loading error={error} retry={reload} /> : <p class="muted small">{t('gui.code.usagesLoading')}</p>;
  if (!data.supported) return <p class="muted">{t('gui.code.callsUnsupported')}</p>;
  return (
    <div class="usages">
      <p class="muted small">{t('gui.code.callsHint')}</p>
      {data.calls.length === 0 && <p class="muted">{t('gui.code.callsNone')}</p>}
      <ul class="plain calls">
        {data.calls.map(c => (
          <li key={`${c.name} ${c.targets.map(x => `${x.path}#${x.symbol}`).join()}`}>
            <span class="call-targets">
              {c.targets.map(x => (
                <a key={`${x.path}#${x.symbol}`} class="code-link" href={codeHref(x.path, x.symbol)} title={`${x.path}:${x.line}`}>
                  <code>{x.symbol}</code>
                  {x.path !== path && <span class="muted small"> · {x.path}</span>}
                </a>
              ))}
              {c.targets.length > 1 && <span class="chip" title={t('gui.code.callAmbiguousHint')}>{t('gui.code.callAmbiguous', { n: c.targets.length })}</span>}
            </span>
            <span class="call-lines">
              {c.lines.map(line => (
                <button key={line} type="button" class="line-jump muted small" title={t('gui.code.gotoSource')} onClick={() => showLine(line)}>
                  {line}
                </button>
              ))}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * 이 파일이 쓰는 파일과 이 파일을 쓰는 파일 (import·use·mod 선언). 줄 번호는 그 선언이 있는 자리로 간다:
 * 쓰는 파일은 이 파일의 줄(아래 소스), 쓰이는 파일은 상대 파일의 줄
 */
function DepsView({ path, showLine }: { path: string; showLine: (line: number) => void }) {
  const { data, error, reload } = useLoad(() => get<FileDeps>(`deps?path=${enc(path)}`), [path]);
  if (!data) return error ? <Loading error={error} retry={reload} /> : <p class="muted small">{t('gui.code.usagesLoading')}</p>;
  if (!data.supported) return <p class="muted">{t('gui.code.depsUnsupported')}</p>;
  const lineLinks = (file: string, lines: number[], here: boolean) =>
    lines.map(line => (
      <a
        key={line}
        class="dep-line"
        href={codeHref(file, `@${line}`)}
        title={t('gui.code.depsLine', { line })}
        onClick={e => {
          if (!here) return;
          e.preventDefault();
          showLine(line);
        }}
      >
        :{line}
      </a>
    ));
  const fileList = (list: FileDeps['uses'], here: boolean) =>
    list.length === 0 ? (
      <p class="muted">{t('gui.none')}</p>
    ) : (
      <ul class="plain dep-list">
        {list.map(d => (
          <li key={d.path}>
            <a href={codeHref(d.path)}><code>{d.path}</code></a> <span class="dep-lines">{lineLinks(here ? path : d.path, d.lines, here)}</span>
            {data.about[d.path] && <div class="entry-about dep-about muted small" title={data.about[d.path]!.join('\n')}>{data.about[d.path]!.join(' · ')}</div>}
          </li>
        ))}
      </ul>
    );
  return (
    <>
      <p class="muted small">{t('gui.code.depsHint')}</p>
      <div class="columns">
        <div>
          <h3>{t('gui.code.depsUses')} <span class="count">{data.uses.length}</span></h3>
          {fileList(data.uses, true)}
        </div>
        <div>
          <h3>{t('gui.code.depsUsedBy')} <span class="count">{data.usedBy.length}</span></h3>
          {fileList(data.usedBy, false)}
        </div>
      </div>
      {data.external.length > 0 && (
        <details class="dep-external">
          <summary class="small">{t('gui.code.depsExternal')} <span class="count">{data.external.length}</span></summary>
          <ul class="plain dep-list">
            {data.external.map(x => (
              <li key={x.spec}>
                <code>{x.spec}</code> <span class="dep-lines">{lineLinks(path, x.lines, true)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

/** 디렉터리 밖으로 나가는·밖에서 들어오는 연결을 상대 디렉터리별로. 저장소 전체를 읽어 몇 초 걸릴 수 있다 */
function DirDepsView({ path }: { path: string }) {
  const { data, error, reload } = useLoad(() => get<DirDeps>(`dir-deps?path=${enc(path)}`), [path]);
  if (!data) return error ? <Loading error={error} retry={reload} /> : <p class="muted small">{t('gui.code.dirDepsLoading')}</p>;
  const list = (items: DirDeps['uses']) =>
    items.length === 0 ? (
      <p class="muted">{t('gui.none')}</p>
    ) : (
      <ul class="plain dep-list">
        {items.map(d => (
          <li key={d.dir}>
            <a href={codeHref(d.dir)}><code>{d.dir || '/'}</code></a> <span class="muted small">{t('gui.code.dirDepsItem', { files: d.files, links: d.links })}</span>
          </li>
        ))}
      </ul>
    );
  return (
    <div class="dir-deps">
      <p class="muted small">{t('gui.code.dirDepsHint', { scanned: data.scanned })}</p>
      <div class="columns">
        <div>
          <h3>{t('gui.code.dirDepsUses')} <span class="count">{data.uses.length}</span></h3>
          {list(data.uses)}
        </div>
        <div>
          <h3>{t('gui.code.dirDepsUsedBy')} <span class="count">{data.usedBy.length}</span></h3>
          {list(data.usedBy)}
        </div>
      </div>
    </div>
  );
}

/** 크기를 사람이 읽는 단위로 (코드 파일은 대부분 KB 단위다) */
function formatSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
}

/**
 * 경로 아래에서 주제·자료 페이지가 설명하지 않는 파일 전부를 한 표로. 디렉터리를 하나씩 열지 않고 사각지대를 본다.
 * 기본 정렬은 심볼이 많은 순: 큰 사각지대가 먼저 보인다
 */
/** 마지막으로 받은 패키지 목록. 코드 탭에 다시 올 때 카드가 늦게 끼어들며 표를 밀어 내리지 않게 먼저 그린다 */
let lastPackages: PackageList | undefined;

/**
 * 코드 탭 디렉터리 화면의 패키지: 패키지 디렉터리면 카드(이름·진입점·쓰는·쓰이는 패키지),
 * 루트에서 패키지가 둘 이상이면 목록. 단일 패키지 저장소는 루트에 카드 하나가 보인다
 */
function PackagePanel({ path }: { path: string }) {
  const { data = lastPackages } = useLoad(() => get<PackageList>('packages').then(r => (lastPackages = r)), []);
  if (!data) return null;
  const list = path === '' && data.packages.length >= 2;
  const cards = list ? [] : data.packages.filter(p => p.dir === path);
  const errors = path === '' && data.errors.length > 0;
  if (!list && !cards.length && !errors) return null;
  const nameOf = (e: { name: string; dir: string }) => e.name || e.dir || t('gui.dirGraph.root');
  /** 이어진 패키지가 하나도 없으면(단일 패키지 저장소) 빈 두 칸 대신 정보 줄에 0으로만 적는다 */
  const linked = (p: { uses: PackageEdge[]; usedBy: PackageEdge[] }) => p.uses.length + p.usedBy.length > 0;
  const edges = (title: string, list: PackageEdge[]) => (
    <div>
      <h4>{title} <span class="count">{list.length}</span></h4>
      {list.length ? (
        <ul class="plain dep-list">
          {list.map(e => (
            <li key={e.key}>
              <a href={codeHref(e.dir)}><code>{nameOf(e)}</code></a> <span class="muted small">{t('gui.code.dirDepsItem', { files: e.files, links: e.links })}</span>
            </li>
          ))}
        </ul>
      ) : <p class="muted small">{t('gui.none')}</p>}
    </div>
  );
  return (
    <>
      {cards.map(p => (
        <section class="package-card" key={p.key}>
          <h3>
            {p.name || t('gui.packages.unnamed')} <Tag tone="info">{p.ecosystem}</Tag>
            {p.version && <span class="muted small"> {p.version}</span>}
          </h3>
          {p.description && <p>{p.description}</p>}
          <p class="small">
            {t('gui.packages.manifest')} <a href={codeHref(p.manifest)}><code>{p.manifest}</code></a>
            {p.entry && <>{' · '}{t('gui.packages.entry')} <a href={codeHref(p.entry)}><code>{p.entry}</code></a></>}
            {' · '}{t('gui.code.files', { count: p.files })}
            {!linked(p) && <>{' · '}{t('gui.packages.uses')} 0{' · '}{t('gui.packages.usedBy')} 0</>}
          </p>
          {linked(p) && (
            <div class="columns">
              {edges(t('gui.packages.uses'), p.uses)}
              {edges(t('gui.packages.usedBy'), p.usedBy)}
            </div>
          )}
        </section>
      ))}
      {list && (
        <Section title={t('gui.packages.title')} count={data.packages.length}>
          <div class="db-wrap">
            <table class="db-table">
              <thead>
                <tr><th>{t('gui.packages.name')}</th><th>{t('gui.packages.dir')}</th><th>{t('gui.packages.ecosystem')}</th><th>{t('gui.code.fileCount')}</th><th>{t('gui.packages.uses')}</th><th>{t('gui.packages.usedBy')}</th></tr>
              </thead>
              <tbody>
                {data.packages.map(p => (
                  <tr key={p.key}>
                    <td><a href={codeHref(p.dir)}>{p.name || t('gui.packages.unnamed')}</a>{p.version && <span class="muted small"> {p.version}</span>}</td>
                    <td><code>{p.dir || '/'}</code></td>
                    <td class="small">{p.ecosystem}</td>
                    <td class="muted small">{p.files}</td>
                    <td class="small">{p.uses.map(nameOf).join(', ') || '-'}</td>
                    <td class="small">{p.usedBy.map(nameOf).join(', ') || '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}
      {errors && <p class="muted small">{t('gui.packages.errors', { list: data.errors.map(e => `${e.path} (${e.message})`).join(', ') })}</p>}
    </>
  );
}

/** 폴더 추적 해제·다시 추적 버튼 (REQ-112). 서버가 설정을 바꾸고 코드를 다시 확인한 뒤 답하며, 화면은 변경 알림으로 다시 받는다 */
function TrackToggle({ path, untracked = false }: { path: string; untracked?: boolean }) {
  const [state, setState] = useState<{ busy: boolean; error?: string }>({ busy: false });
  const toggle = () => {
    if (!untracked && !confirm(t('gui.code.untrackConfirm', { path }))) return;
    setState({ busy: true });
    post('code/track', { path, tracked: untracked }).then(
      () => setState({ busy: false }),
      (e: Error) => setState({ busy: false, error: e.message }),
    );
  };
  return (
    <span>
      <button class="gap-toggle" disabled={state.busy} title={t(untracked ? 'gui.code.retrackHint' : 'gui.code.untrackHint')} onClick={toggle}>
        {state.busy ? t('gui.code.trackBusy') : t(untracked ? 'gui.code.retrack' : 'gui.code.untrack')}
      </button>
      {state.error && <span class="error small"> {state.error}</span>}
    </span>
  );
}

/** 추적 해제 폴더 안: 색인 없이 디스크에서 읽은 항목이나 파일 소스, 그 폴더를 설명하는 문서 (REQ-112) */
/**
 * 폴더 자체에 걸린 문서 (REQ-120). 파일 화면과 같이 주제와 결정·문서로 나누고, 한 문서의 여러 연결은 한 줄로 묶는다.
 * 폴더 경로 그대로가 아닌 연결(glob·구조)은 어떤 연결로 걸렸는지 적는다. 없으면 그리지 않는다
 */
function FolderDocs({ path, docs }: { path: string; docs: Extract<CodeView, { kind: 'dir' }>['docs'] }) {
  if (!docs.length) return null;
  const isTopic = (d: (typeof docs)[number]) => d.type === 'topic' || d.type === 'reference';
  const list = (items: typeof docs) => {
    const groups = new Map<string, typeof docs>();
    for (const d of items) groups.set(d.id, [...(groups.get(d.id) ?? []), d]);
    return [...groups.values()].length ? (
      <ul class="plain link-list">
        {[...groups.values()].map(links => (
          <li key={links[0]!.id}>
            <div>
              {links[0]!.type !== 'decision' && !isTopic(links[0]!) && <><Badge kind="type" value={links[0]!.type} /> </>}
              <DocLink doc={links[0]!} />
            </div>
            {links.map(l => (l.target === path && l.state === 'ok' ? null : (
              <div key={l.target} class="muted small link-target">
                {l.state !== 'ok' && <><Badge kind="link" value={l.state} /> </>}
                {l.target !== path && <>{t('gui.code.via')} <TargetName target={l.target} /></>}
              </div>
            )))}
          </li>
        ))}
      </ul>
    ) : (
      <p class="muted">{t('gui.none')}</p>
    );
  };
  return (
    <div class="columns">
      <Section title={t('gui.code.topicsHereDir')} count={new Set(docs.filter(isTopic).map(d => d.id)).size}>{list(docs.filter(isTopic))}</Section>
      <Section title={t('gui.code.rulesHereDir')} count={new Set(docs.filter(d => !isTopic(d)).map(d => d.id)).size}>{list(docs.filter(d => !isTopic(d)))}</Section>
    </div>
  );
}

function UntrackedView({ view }: { view: Extract<CodeView, { kind: 'untracked' }> }) {
  return (
    <>
      <div class="untracked-note">
        <p>
          <Tag tone="info">{t('gui.code.untrackedTag')}</Tag> {t('gui.code.untrackedIntro', { folder: view.folder })}{' '}
          {view.path === view.folder && <TrackToggle path={view.folder} untracked />}
        </p>
        {!view.described && <p class="muted small">{t('gui.code.untrackedNoDoc', { folder: view.folder })}</p>}
      </div>
      <FolderDocs path={view.path} docs={view.docs} />
      {view.entries ? (
        view.entries.length ? (
          <>
            <div class="db-wrap">
              <table class="db-table code-table">
                <thead>
                  <tr><th>{t('gui.code.name')}</th><th>{t('gui.code.gapSize')}</th><th>{t('gui.code.modified')}</th></tr>
                </thead>
                <tbody>
                  {view.entries.map(e => (
                    <tr key={e.path} onClick={ev => { if (!(ev.target as HTMLElement).closest('a, button')) location.hash = codeHref(e.path); }}>
                      <td class={`entry entry-${e.kind}`}><a href={codeHref(e.path)}>{e.kind === 'dir' ? <>{e.name}<span class="muted">/</span></> : e.name}</a></td>
                      <td class="muted small num">{e.kind === 'file' ? formatSize(e.size) : ''}</td>
                      <td class="muted small col-date"><Ago value={new Date(e.mtimeMs).toISOString()} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {view.total !== undefined && view.total > view.entries.length && <p class="muted small">{t('gui.code.untrackedMore', { n: view.entries.length, total: view.total })}</p>}
          </>
        ) : (
          <p class="muted">{t('gui.code.untrackedEmpty')}</p>
        )
      ) : (
        <SourceView path={view.path} focus={null} marks={[]} t={t} />
      )}
    </>
  );
}

function CodeGapList({ path }: { path: string }) {
  const { data, error, reload } = useLoad(() => get<CodeGapsView>(`code-gaps?path=${enc(path)}`), [path]);
  if (!data) return <Loading error={error} retry={reload} />;
  type Gap = CodeGapsView['gaps'][number];
  const prefix = data.path ? `${data.path}/` : '';
  const columns: Column<Gap>[] = [
    {
      key: 'path',
      label: t('gui.code.gapFile'),
      cell: g => (
        <>
          <a href={codeHref(g.path)}><code>{g.path.slice(prefix.length)}{g.untracked && '/'}</code></a>
          {g.untracked && <> <span title={t('gui.code.untrackedTitle')}><Tag tone="info">{t('gui.code.untrackedTag')}</Tag></span></>}
        </>
      ),
      sort: g => g.path,
    },
    { key: 'symbols', label: t('gui.code.gapSymbols'), cell: g => g.symbols || <span class="muted">-</span>, sort: g => g.symbols, class: 'num' },
    { key: 'size', label: t('gui.code.gapSize'), cell: g => <span class="muted small">{formatSize(g.size)}</span>, sort: g => g.size, class: 'num' },
    {
      key: 'other',
      label: t('gui.code.gapOther'),
      cell: g => (g.otherDocs ? <span class="small" title={t('gui.code.gapOtherHint', { count: g.otherDocs })}>{t('gui.code.docs', { count: g.otherDocs })}</span> : <span class="muted">-</span>),
      sort: g => g.otherDocs,
    },
  ];
  return (
    <>
      <p class="muted small">{data.gaps.length ? <>{t('gui.code.gapsSummary', { n: data.gaps.length, total: data.total })} {t('gui.code.gapsHint', { path: data.path || t('gui.code.root') })}</> : t('gui.code.gapsNone')}</p>
      {data.gaps.length > 0 && (
        <DataTable
          viewKey="code.gaps"
          rows={data.gaps}
          columns={columns}
          rowKey={g => g.path}
          rowHref={g => codeHref(g.path)}
          initialSort={{ key: 'symbols', dir: 'desc' }}
          empty={t('gui.none')}
          resetKey={data.path}
          pager={pagerText()}
        />
      )}
    </>
  );
}

const NO_STATS = new Map<string, CodeEntryStats>();

/**
 * 얕게 읽은 디렉터리 화면의 하위 디렉터리 수(문서·설명·stale)를 위에서부터 하나씩 받아 채운다.
 * 파일이 많은 저장소에서 첫 화면을 바로 보이고, 한 요청이 서버를 오래 붙잡지 않게 하려는 것이다.
 * 화면을 떠나거나 경로가 바뀌면 남은 요청을 거둔다. 위키 변경 알림에도 다시 받는다(얕은 목록이 같아도 하위 폴더의 문서 수는 바뀔 수 있다)
 */
function useEntryStats(view: CodeView | undefined): Map<string, CodeEntryStats> {
  const dirPath = view?.kind === 'dir' ? view.path : null;
  const pendingKey = view?.kind === 'dir' ? view.entries.filter(e => e.pending).map(e => e.path).join('\n') : '';
  const [stats, setStats] = useState<{ dir: string | null; map: Map<string, CodeEntryStats> }>({ dir: null, map: NO_STATS });
  const [tick, setTick] = useState(0);
  useEffect(() => onWikiChange(() => setTick(n => n + 1)), []);
  useEffect(() => {
    if (!pendingKey) return;
    const ctl = new AbortController();
    void (async () => {
      for (const p of pendingKey.split('\n')) {
        let s: CodeEntryStats;
        try {
          s = await get<CodeEntryStats>(`code-stats?path=${enc(p)}`, ctl.signal);
        } catch {
          // 그 사이 폴더가 없어졌으면 다음 변경 알림에 얕은 목록부터 다시 받는다
          if (ctl.signal.aborted) return;
          continue;
        }
        if (ctl.signal.aborted) return;
        setStats(prev => ({ dir: dirPath, map: new Map(prev.dir === dirPath ? prev.map : NO_STATS).set(p, s) }));
      }
    })();
    return () => ctl.abort();
  }, [dirPath, pendingKey, tick]);
  return stats.dir === dirPath ? stats.map : NO_STATS;
}

/** 심볼이 이보다 많은 파일에만 거르는 칸을 둔다. 적으면 훑는 것이 더 빠르다 */
const SYM_FILTER_MIN = 15;
/** 블록 보기에서 처음에 보이는 심볼 수. 함수 200개짜리 파일은 의존 관계·소스·이력이 화면 스무 장 아래로 밀린다. 조금 넘으면(SYM_BLOCKS_SLACK) 그냥 다 보인다 */
const SYM_BLOCKS_SHOWN = 40;
const SYM_BLOCKS_SLACK = 10;

function CodePage({ path, symbol = null }: { path: string; symbol?: string | null }) {
  const { data, error, missing, reload } = useLoad(() => get<CodeView>(`code?path=${enc(path)}&shallow=1`), [path]);
  const entryStats = useEntryStats(data);
  const [srcOpen, setSrcOpen] = useViewState('code.source', false);
  const [focus, setFocus] = useState<SourceFocus | null>(null);
  const [usagesOf, setUsagesOf] = useViewState<string | null>('code.usages', null);
  const [callsOf, setCallsOf] = useViewState<string | null>('code.calls', null);
  const [gapsOnly, setGapsOnly] = useViewState('code.gapsOnly', false);
  const [depsOpen, setDepsOpen] = useViewState('code.deps', false);
  const [historyOpen, setHistoryOpen] = useViewState('code.history', false);
  const [dirDepsOpen, setDirDepsOpen] = useViewState('code.dirDeps', false);
  const [byRecent, setByRecent] = useViewState('code.byRecent', false);
  const [onlyWorking, setOnlyWorking] = useViewState('code.onlyWorking', false);
  const [symHistoryOf, setSymHistoryOf] = useViewState<string | null>('code.symHistory', null);
  const [symView, setSymView] = usePreference<'blocks' | 'split'>('code.symView', 'blocks', ['blocks', 'split']);
  // 좁은 화면에는 두 칸을 나란히 둘 자리가 없어, 고른 보기와 상관없이 블록으로 보인다
  const narrow = useMedia('(max-width: 700px)');
  const view = narrow ? 'blocks' : symView;
  const [picked, setPicked] = useViewState<string | null>('code.picked', null);
  const [symQuery, setSymQuery] = useViewState('code.symQuery', '');
  const [allRules, setAllRules] = useViewState('code.allRules', false);
  const [allSyms, setAllSyms] = useViewState('code.allSyms', false);
  const [graphOf, setGraphOf] = useViewState<string | null>('code.graph', null);
  const [sigOpen, setSigOpen] = useState<ReadonlySet<string>>(new Set());
  const glossary = useContext(GlossaryContext);
  // git을 읽는 '최근 변경' 열은 표를 먼저 그린 뒤 채운다
  // 파일에 커밋 전 변경이 있으면 바뀐 심볼을 받아 심볼 표에 표시한다 (바뀐 파일 목록에 없으면 묻지 않는다)
  const filePath = data?.kind === 'file' ? data.path : null;
  const workingSyms = useLoad(
    () => (filePath ? get<WorkingChanges>('changes').then(c => (c.files.some(f => f.path === filePath) ? get<SymbolChanges>(`symbol-changes?path=${enc(filePath)}`) : null)) : Promise.resolve(null)),
    [filePath],
  ).data;
  const crowdedTag = (name: string) => {
    const c = data?.kind === 'file' ? data.crowded.find(x => x.name === name) : undefined;
    return c ? <> <Tag tone="warn" title={t('gui.code.crowdedTitle', { count: c.docs })}>{t('gui.code.crowded', { count: c.docs })}</Tag></> : null;
  };
  const workingTag = (name: string) =>
    workingSyms?.added.some(x => x.name === name) ? <> <Tag tone="ok">{t('gui.code.symWorkingAdded')}</Tag></>
    : workingSyms?.modified.some(x => x.name === name) ? <> <Tag tone="info">{t('gui.code.symWorkingModified')}</Tag></>
    : null;
  // 디렉터리 행의 '커밋 전' 태그에 그 아래 바뀐 파일 수를 붙인다
  const dirWorking = useLoad(() => (data?.kind === 'dir' ? get<WorkingChanges>('changes') : Promise.resolve(null)), [data?.kind === 'dir' ? data.path : null]).data;
  const workingUnder = (dir: string) => dirWorking?.files.filter(f => f.path.startsWith(`${dir}/`)).length ?? 0;
  const recentLoad = useLoad(() => (data?.kind === 'dir' ? get<{ available: boolean; entries: LastCodeChanges['docs'] }>(`code-recent?path=${enc(data.path)}`) : Promise.resolve(null)), [data?.kind === 'dir' ? data.path : null]);
  // 받지 못하면 git이 없는 것과 같이 다룬다 (기다리는 칸이 끝없이 남지 않게)
  const recent = recentLoad.error ? { available: false, entries: {} as LastCodeChanges['docs'] } : recentLoad.data;
  // 심볼 주소(경로#심볼)로 들어오면 소스를 펼쳐 그 범위를 강조하고 그 줄로 간다.
  // 뒤로·앞으로 돌아온 항목은 보던 자리(dwScroll)로 가므로 강조만 하고 끌어가지 않는다 (seq 0)
  const entered = useRef<string | null>(null);
  useEffect(() => {
    const key = symbol && `${path}#${symbol}`;
    // 심볼 없는 주소로 돌아왔으면 잊는다. 그러지 않으면 같은 링크를 다시 눌러도 그 자리로 가지 않는다
    if (!key) entered.current = null;
    if (!key || data?.kind !== 'file' || entered.current === key) return;
    entered.current = key;
    // '@줄'은 "쓰인 곳"에서 다른 파일의 그 줄로 온 것이다 (심볼 이름에는 @가 없다)
    const at = /^@(\d+)$/.exec(symbol);
    if (at) {
      setSrcOpen(true);
      setFocus({ start: Number(at[1]), end: Number(at[1]), seq: scrollSaved ? 0 : Date.now() });
      return;
    }
    const s = namedPlaces(data).find(x => x.qualifiedName === symbol);
    if (!s) return;
    // 목록과 상세 보기의 상세 칸도 따라간다. 뒤로 온 항목은 그때 고른 것을 그대로 쓴다
    if (!scrollSaved) setPicked(`${s.qualifiedName}:${s.startLine}`);
    setSrcOpen(true);
    setFocus({ symbol: s.qualifiedName, start: s.startLine, end: s.endLine, seq: scrollSaved ? 0 : Date.now() });
  }, [data, path, symbol]);
  const showLines = (start: number, end: number, name?: string) => {
    setSrcOpen(true);
    setFocus({ ...(name && { symbol: name }), start, end, seq: Date.now() });
  };
  useFollowSymbol(data, focus, setFocus);
  if (!data) return <Loading error={error} missing={missing} retry={reload} back={{ href: '#/code', label: t('gui.code.root') }}><MovedTo target={path} /></Loading>;
  const parts = data.path ? data.path.split('/') : [];
  const crumbs = (
    <>
    {missing && <GoneNotice><MovedTo target={path} /></GoneNotice>}
    <p class="crumbs">
      <BackButton />{' '}
      <a href="#/code">{t('gui.code.root')}</a>
      {parts.map((name, k) => (
        <span key={k}> / {k === parts.length - 1 ? <strong>{name}</strong> : <a href={codeHref(parts.slice(0, k + 1).join('/'))}>{name}</a>}</span>
      ))}
    </p>
    </>
  );
  if (data.kind === 'untracked') {
    return (
      <>
        {crumbs}
        <UntrackedView view={data} />
      </>
    );
  }
  if (data.kind === 'dir') {
    const toolbar = (
      <div class="code-tools">
        <button class={`gap-toggle${gapsOnly ? ' on' : ''}`} aria-pressed={gapsOnly} onClick={() => setGapsOnly(v => !v)}>
          {t('gui.code.gapsToggle')}
        </button>
        <button class={`gap-toggle${dirDepsOpen ? ' on' : ''}`} aria-pressed={dirDepsOpen} onClick={() => setDirDepsOpen(v => !v)}>
          {t('gui.code.dirDepsToggle')}
        </button>
        <ExplainRequest path={data.path} />
        {data.path && <WatchToggle key={data.path} path={data.path} watched={data.watched} />}
        {data.path && <TrackToggle key={data.path} path={data.path} />}
        {recent?.available && (
          <button class={`gap-toggle${byRecent ? ' on' : ''}`} aria-pressed={byRecent} onClick={() => setByRecent(v => !v)}>
            {t('gui.code.byRecent')}
          </button>
        )}
        {recent?.available && (
          <button class={`gap-toggle${onlyWorking ? ' on' : ''}`} aria-pressed={onlyWorking} onClick={() => setOnlyWorking(v => !v)}>
            {t('gui.code.onlyWorking')}
          </button>
        )}
      </div>
    );
    // 커밋 전 변경만: 그 아래(디렉터리면 하위 어디든)에 커밋 전 변경이 있는 항목만 남긴다
    const entries = data.entries.map(e => {
      const s = entryStats.get(e.path);
      return s ? { ...e, ...s, pending: false } : e;
    });
    const shownEntries = onlyWorking && recent?.available ? entries.filter(e => recent.entries[e.path]?.uncommitted) : entries;
    const dirDepsPanel = dirDepsOpen && <DirDepsView path={data.path} />;
    if (gapsOnly) {
      return (
        <>
          {crumbs}
          {toolbar}
          {dirDepsPanel}
          <CodeGapList path={data.path} />
        </>
      );
    }
    return (
      <>
        {crumbs}
        {toolbar}
        <FolderDocs path={data.path} docs={data.docs} />
        <PackagePanel path={data.path} />
        {dirDepsPanel}
        <div class="db-wrap">
        <table class="db-table code-table">
          <thead>
            <tr><th>{t('gui.code.name')}</th><th>{t('gui.code.fileCount')}</th><th>{t('gui.code.coverage')}</th><th>{t('gui.code.linkedDocs')}</th><th>{t('gui.code.review')}</th>{recent?.available !== false && <th>{t('gui.code.recent')}</th>}</tr>
          </thead>
          <tbody>
            {(byRecent && recent ? [...shownEntries].sort((a, b) => recentKey(recent.entries[b.path]).localeCompare(recentKey(recent.entries[a.path]))) : shownEntries).map(e => (
              // 결정·문서 표처럼 행 어디를 눌러도 그 디렉터리·파일로 간다
              <tr key={e.path} onClick={ev => { if (!(ev.target as HTMLElement).closest('a, button')) location.hash = codeHref(e.path); }}>
                <td class={`entry entry-${e.kind}`}><a href={codeHref(e.path)}>{e.kind === 'dir' ? <>{e.name}<span class="muted">/</span></> : e.name}</a>
                  {/* 모르는 코드는 파일 이름만으로 무엇인지 알 수 없다. 이것을 설명하는 주제의 제목을 붙인다 */}
                  {e.about.length > 0 && <span class="entry-about muted small" title={e.about.map(a => `${a.id} ${a.title}`).join('\n')}>{e.about.map(a => a.title).join(' · ')}</span>}
                </td>
                <td class="muted small">{e.untracked ? <span title={t('gui.code.untrackedTitle')}><Tag tone="info">{t('gui.code.untrackedTag')}</Tag></span> : e.kind === 'dir' ? t('gui.code.files', { count: e.files }) : ''}</td>
                <td class="coverage-cell" title={e.pending ? t('gui.code.statsLoading') : e.describable > 0 ? t('gui.code.described', { n: e.described, total: e.describable }) : t('gui.code.notDescribable')}>
                  {/* 파일 한 개는 설명됨·안 됨뿐이라 막대 대신 점으로 보인다. 설명 대상(글자 파일, describe.exclude 밖)이 없으면 - */}
                  {e.pending ? <span class="muted">…</span> : e.describable === 0 ? <span class="muted">-</span> : e.kind === 'dir' ? (
                    <>
                      <span class="bar">
                        <span class="bar-fill" style={{ width: `${(e.described / e.describable) * 100}%` }} />
                      </span>
                      <span class="muted small">{Math.round((e.described / e.describable) * 100)}%</span>
                    </>
                  ) : e.described > 0 ? <Dot tone="ok" /> : <span class="muted">-</span>}
                </td>
                <td class="small col-docs">{e.pending ? <span class="muted" title={t('gui.code.statsLoading')}>…</span> : e.docs > 0 ? t('gui.code.docs', { count: e.docs }) : <span class="muted">-</span>}</td>
                <td class="small">{e.stale > 0 && <span class="badge link-stale">{t('gui.code.stale', { count: e.stale })}</span>}</td>
                {/* 최근 변경은 표보다 늦게 온다. 칸을 먼저 두어 다른 칸이 밀리지 않게 하고, git이 없다고 오면 뺀다 */}
                {!recent && <td class="small col-date"><span class="muted">…</span></td>}
                {recent?.available && <td class="small col-date"><CodeChangedCell change={recent.entries[e.path]} count={e.kind === 'dir' ? workingUnder(e.path) : undefined} /></td>}
              </tr>
            ))}
          </tbody>
        </table>
        </div>
        {shownEntries.length === 0 && <p class="muted">{t('gui.code.noWorkingHere')}</p>}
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
  // 심볼 표의 두 보기(블록, 목록과 상세)가 같이 쓰는 조각
  type Sym = (typeof data.symbols)[number];
  const symWords = symQuery.trim().toLowerCase();
  // 주소로 짚어 온 심볼은 거른 말에 안 맞아도 남긴다. 링크를 눌렀는데 그 자리가 없으면 안 된다
  const shownSymbols = !symWords ? data.symbols : data.symbols.filter(s => {
    const term = glossary.terms.get(s.qualifiedName) ?? glossary.terms.get(s.name);
    return s.qualifiedName === symbol || [s.qualifiedName, term?.term ?? '', ...(term?.aliases ?? [])].some(x => x.toLowerCase().includes(symWords));
  });
  const tree = symbolTree(shownSymbols);
  // 주소로 짚어 온 심볼은 접힌 뒤쪽에 있어도 그 자리까지 보인다
  const blocksShown = allSyms || tree.length <= SYM_BLOCKS_SHOWN + SYM_BLOCKS_SLACK ? tree.length : Math.max(SYM_BLOCKS_SHOWN, tree.findIndex(x => x.s.qualifiedName === symbol) + 1);
  // 이름이 같은 심볼(오버로드, cfg로 갈린 정의)이 섞이지 않게 시작 줄까지 붙여 기억한다. 코드가 바뀌어 줄이 밀렸으면 이름으로 찾는다
  const symKey = (s: Sym) => `${s.qualifiedName}:${s.startLine}`;
  const symAt = (key: string | null) => (key === null ? undefined : data.symbols.find(s => symKey(s) === key) ?? data.symbols.find(s => s.qualifiedName === key.replace(/:\d+$/, '')));
  const opened = { usages: symAt(usagesOf), calls: symAt(callsOf), graph: symAt(graphOf), history: symAt(symHistoryOf) };
  const pickedSym = symAt(picked) ?? data.symbols.find(s => s.qualifiedName === symbol) ?? tree[0]?.s ?? null;
  const symHead = (s: Sym, label: string) => (
    <div class="sym-head">
      <span class="sym-kind">{s.kind}</span>
      <SymbolTerm qualifiedName={s.qualifiedName} name={s.name} />
      <code title={s.qualifiedName}>{label}</code>
      {s.exported && <span class="muted small">export</span>}
      {workingTag(s.qualifiedName)}{crowdedTag(s.qualifiedName)}
      {docsOfSymbol.get(s.qualifiedName)?.map(d => <IdChip key={d.id} id={d.id} title={d.title} />)}
    </div>
  );
  const symBody = (s: Sym, clamp: boolean) => (
    <>
      {s.explanation && (
        <div class={`sym-explain${s.explanation.stale ? ' stale' : ''}`} title={s.explanation.stale ? t('gui.explain.staleHint') : t('gui.explain.hint')}>
          {s.explanation.text}
          {s.explanation.stale && <> <Tag tone="warn">{t('gui.explain.stale')}</Tag></>}
          {s.explanation.unreviewed && (
            <>
              {' '}<span title={t('gui.explain.unreviewedHint')}><Tag tone="info">{t('gui.explain.unreviewed')}</Tag></span>{' '}
              <ExplanationReview explainKey={`${data.path}#${s.qualifiedName}`} text={s.explanation.text} done={reload} />
            </>
          )}
        </div>
      )}
      {s.doc && <div class={`sym-doc small muted${clamp ? '' : ' full'}`} title={clamp ? s.doc : undefined}>{codeText(s.doc)}</div>}
    </>
  );
  // 블록 보기의 시그니처는 한 줄로 줄이고 누르면 펼친다. 상세 칸은 늘 전문
  const symSig = (s: Sym, full: boolean) => {
    const sig = usefulSignature(s);
    if (!sig) return null;
    if (full) return <code class="sym-sig open">{sig}</code>;
    const open = sigOpen.has(symKey(s));
    const toggle = () => setSigOpen(prev => {
      const next = new Set(prev);
      if (open) next.delete(symKey(s));
      else next.add(symKey(s));
      return next;
    });
    return (
      <button class={`sym-sig${open ? ' open' : ''}`} title={open ? t('gui.code.sigFold') : sig} aria-expanded={open} onClick={toggle}>
        <code>{sig}</code>
      </button>
    );
  };
  const symLines = (s: Sym) => (
    <button class="line-jump small muted" title={t('gui.code.gotoSource')} onClick={() => showLines(s.startLine, s.endLine, s.qualifiedName)}>
      {linesText(s.startLine, s.endLine)}
    </button>
  );
  const symToggle = (s: Sym, on: boolean, set: (f: (u: string | null) => string | null) => void, label: string) => (
    <button class={`usage-toggle${on ? ' on' : ''}`} aria-expanded={on} onClick={() => set(() => (on ? null : symKey(s)))}>{label}</button>
  );
  const symMainActions = (s: Sym) => (
    <>
      {symToggle(s, opened.usages === s, setUsagesOf, t('gui.code.usages'))}
      {symToggle(s, opened.calls === s, setCallsOf, t('gui.code.calls'))}
      {symToggle(s, opened.graph === s, setGraphOf, t('gui.calls.open'))}
    </>
  );
  const symMoreActions = (s: Sym) => (
    <>
      {symToggle(s, opened.history === s, setSymHistoryOf, t('gui.code.symHistory'))}
      <ExplainRequest path={`${data.path}#${s.qualifiedName}`} compact />
    </>
  );
  const symPanels = (s: Sym) => (
    <>
      {opened.history === s && <div class="sym-panel"><SymbolHistoryView path={data.path} symbol={s.qualifiedName} /></div>}
      {opened.usages === s && <div class="sym-panel"><UsageList path={data.path} symbol={s.qualifiedName} showLine={line => showLines(line, line)} /></div>}
      {opened.calls === s && <div class="sym-panel"><CallList path={data.path} symbol={s.qualifiedName} showLine={line => showLines(line, line)} /></div>}
      {opened.graph === s && <div class="sym-panel"><CallGraphInline path={data.path} symbol={s.qualifiedName} /></div>}
    </>
  );
  const sourceMarks: SourceMark[] = namedPlaces(data).flatMap(s => {
    const docs = docsOfSymbol.get(s.qualifiedName);
    return docs ? [{ start: s.startLine, end: s.endLine, ids: docs.map(d => `${d.id} ${d.title}`) }] : [];
  });
  // 한 문서가 이 파일의 여러 곳(파일·심볼)에 이어져 있어도 한 장으로 묶는다.
  // 정상 연결은 태그를 달지 않고(대부분이라 잡음), 문제 있는 연결만 그 줄에 단다. 파일 전체를 가리키는 연결은 대상 경로를 다시 적지 않는다.
  const byDoc = (list: typeof data.docs) => {
    const groups = new Map<string, typeof data.docs>();
    for (const d of list) groups.set(d.id, [...(groups.get(d.id) ?? []), d]);
    return [...groups.values()];
  };
  const topicGroups = byDoc(topics);
  // 결정이 수십 개 걸린 파일에서는 심볼까지 한참 내려가야 하므로 앞의 몇 개만 펼친다. 검토가 필요한 것은 접히지 않게 앞에 둔다
  const ruleGroups = byDoc(rules).sort((a, b) => Number(a.every(l => l.state === 'ok')) - Number(b.every(l => l.state === 'ok')));
  const hiddenRules = allRules ? 0 : Math.max(0, ruleGroups.length - DOC_LIST_SHOWN);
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
              {links.some(l => l.target !== data.path) && (
                <div class="muted small link-target">
                  {t('gui.code.via')}{' '}
                  {/* 이 파일의 심볼은 이름만 적는다. 경로는 지금 보는 파일이라 되풀이할 뿐이다 */}
                  {links.filter(l => l.target !== data.path).map(l => (
                    <span key={l.target} class="link-part">
                      {l.state !== 'ok' && <><Badge kind="link" value={l.state} /> </>}
                      {l.target.startsWith(`${data.path}#`) ? <a class="code-name" href={codeHref(data.path, l.target.slice(data.path.length + 1))}><code>{l.target.slice(data.path.length + 1)}</code></a> : <TargetName target={l.target} />}
                    </span>
                  ))}
                </div>
              )}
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
        {data.lang ?? '-'} {data.basicSupport && <span class="badge" title={t('gui.code.basicHint')}>{t('gui.code.basic')}</span>}{' '}
        {data.parseStatus === 'partial' && <span class="badge link-stale" title={t('gui.code.partialHint')}>{t('gui.code.partial')}</span>}
        {data.parseErrors && data.parseErrors.total > 0 && (
          <span class="parse-errors">
            {' '}{t('gui.code.parseErrorLines')}{' '}
            {data.parseErrors.lines.map((l, i) => <Fragment key={l}>{i > 0 && ' · '}<a href={`${codeHref(data.path)}#@${l}`}>{l}</a></Fragment>)}
            {data.parseErrors.total > data.parseErrors.lines.length && <> {t('gui.code.parseErrorMore', { n: data.parseErrors.total - data.parseErrors.lines.length })}</>}
          </span>
        )}
        {data.symbols.length > 0 && <> <ExplainRequest path={data.path} /></>}{' '}
        <WatchToggle key={data.path} path={data.path} watched={data.watched} />
      </p>
      {symbol && !symbol.startsWith('@') && !namedPlaces(data).some(s => s.qualifiedName === symbol) && (
        <div class="notice">
          <p>{t('gui.code.noSuchSymbol', { name: symbol })}</p>
          <MovedTo target={`${data.path}#${symbol}`} />
        </div>
      )}
      <WorkingFileNote path={data.path} />
      <div class="columns">
        <Section title={t('gui.code.topicsHere')} count={topicGroups.length}>{linkList(topicGroups, false)}</Section>
        <Section title={t('gui.code.rulesHere')} count={ruleGroups.length}>
          {linkList(hiddenRules ? ruleGroups.slice(0, DOC_LIST_SHOWN) : ruleGroups, rules.some(d => d.type !== 'decision'))}
          {hiddenRules > 0 && <button onClick={() => setAllRules(true)}>{t('gui.timeline.more', { count: hiddenRules })}</button>}
        </Section>
      </div>
      <Section title={t('gui.code.symbols')} count={data.symbols.length}>
        {data.symbols.length === 0 ? (
          <p class="muted">{data.keys ? t('gui.code.jsonKeys') : data.parseStatus === 'unsupported' ? t('gui.code.unsupported', { lang: data.lang ?? '-' }) : t('gui.code.noSymbols')}</p>
        ) : (
          <>
          {!narrow && (
            <p class="toggle sym-view-toggle">
              <button class={symView === 'blocks' ? 'primary' : ''} aria-pressed={symView === 'blocks'} onClick={() => setSymView('blocks')}>{t('gui.code.symViewBlocks')}</button>{' '}
              <button class={symView === 'split' ? 'primary' : ''} aria-pressed={symView === 'split'} onClick={() => setSymView('split')}>{t('gui.code.symViewSplit')}</button>
            </p>
          )}
          {workingSyms && workingSyms.removed.length > 0 && (
            <p class="small sym-removed">{t('gui.code.symWorkingRemoved')} {workingSyms.removed.map(r => <Fragment key={r.name}><Tag tone="danger">{r.name}</Tag> </Fragment>)}</p>
          )}
          {data.symbols.length > SYM_FILTER_MIN && (
            <TableToolbar query={symQuery} setQuery={setSymQuery} shown={shownSymbols.length} total={data.symbols.length} placeholder={t('gui.code.symFilter')}>{null}</TableToolbar>
          )}
          {tree.length === 0 ? <p class="muted">{t('gui.code.symFilterNone')}</p> : view === 'blocks' ? (
            <>
            <div class="sym-blocks">
              {tree.slice(0, blocksShown).map(({ s, depth, label }) => (
                <div key={`${s.qualifiedName}:${s.startLine}`} data-sym={s.qualifiedName} class={`sym-block${depth ? ' nested' : ''}${s.qualifiedName === symbol ? ' focused' : ''}`} style={depth ? { '--depth': depth } : undefined}>
                  <div class="sym-main">
                    {symHead(s, label)}
                    {symBody(s, true)}
                    {symSig(s, false)}
                  </div>
                  <div class="sym-side">
                    {symLines(s)}
                    <div class="sym-actions">
                      {symMainActions(s)}
                      <details class="sym-more">
                        <summary class="usage-toggle" title={t('gui.code.symMore')} aria-label={t('gui.code.symMore')}>⋯</summary>
                        <span class="sym-more-menu">{symMoreActions(s)}</span>
                      </details>
                    </div>
                  </div>
                  {symPanels(s)}
                </div>
              ))}
            </div>
            {tree.length > blocksShown && <p><button onClick={() => setAllSyms(true)}>{t('gui.timeline.more', { count: tree.length - blocksShown })}</button></p>}
            </>
          ) : (
            <div class="sym-split">
              <ul class="sym-list">
                {tree.map(({ s, depth, label }) => {
                  const term = glossary.terms.get(s.qualifiedName) ?? glossary.terms.get(s.name);
                  const docs = docsOfSymbol.get(s.qualifiedName)?.length ?? 0;
                  return (
                    <li key={`${s.qualifiedName}:${s.startLine}`}>
                      <button
                        class={`sym-item${s === pickedSym ? ' on' : ''}`}
                        style={depth ? { '--depth': depth } : undefined}
                        aria-current={s === pickedSym ? 'true' : undefined}
                        title={s.qualifiedName}
                        data-sym={s.qualifiedName}
                        onClick={() => setPicked(symKey(s))}
                      >
                        <span class="sym-kind">{s.kind}</span>
                        {term ? <span class="sym-item-term">{term.term}</span> : <code>{label}</code>}
                        {term && <code class="sym-item-code">{label}</code>}
                        {docs > 0 && <span class="sym-item-docs" title={t('gui.code.symDocsCount', { count: docs })}>{docs}</span>}
                        {workingTag(s.qualifiedName)}
                      </button>
                    </li>
                  );
                })}
              </ul>
              {pickedSym && (
                <div class="sym-detail" data-sym={pickedSym.qualifiedName}>
                  <div class="sym-detail-top">
                    {symHead(pickedSym, pickedSym.qualifiedName)}
                    {symLines(pickedSym)}
                  </div>
                  {symBody(pickedSym, false)}
                  {symSig(pickedSym, true)}
                  <div class="sym-actions sym-actions-start">
                    {symMainActions(pickedSym)}
                    {symMoreActions(pickedSym)}
                  </div>
                  {symPanels(pickedSym)}
                </div>
              )}
            </div>
          )}
          </>
        )}
      </Section>
      {data.parseStatus !== 'unsupported' && (
        <Section id="sec-deps" title={t('gui.code.deps')}>
          {depsOpen ? (
            <>
              <button class="small" onClick={() => setDepsOpen(false)}>{t('gui.code.depsHide')}</button>
              <DepsView path={data.path} showLine={line => showLines(line, line)} />
            </>
          ) : (
            <button onClick={() => setDepsOpen(true)}>{t('gui.code.depsShow')}</button>
          )}
        </Section>
      )}
      <Section id="sec-source" title={t('gui.code.source')}>
        {srcOpen ? (
          <>
            <button class="small" onClick={() => setSrcOpen(false)}>{t('gui.code.sourceHide')}</button>
            <SourceView path={data.path} focus={focus} marks={sourceMarks} t={t} />
          </>
        ) : (
          <button onClick={() => setSrcOpen(true)}>{t('gui.code.sourceShow')}</button>
        )}
      </Section>
      <Section id="sec-history" title={t('gui.code.history')}>
        {historyOpen ? (
          <>
            <button class="small" onClick={() => setHistoryOpen(false)}>{t('gui.code.depsHide')}</button>
            <HistoryView path={data.path} />
          </>
        ) : (
          <button onClick={() => setHistoryOpen(true)}>{t('gui.code.historyShow')}</button>
        )}
      </Section>
    </>
  );
}

/** 이 파일을 바꾼 커밋 목록. 커밋을 누르면 그 커밋이 이 파일에서 바꾼 줄을 펼친다 */
/** 문서가 다루는 코드의 최근 커밋. 파일을 누르면 그 커밋이 그 파일에서 바꾼 줄을 편다 */
const ACTIVITY_FILES_SHOWN = 6;
function CodeActivityView({ id }: { id: string }) {
  const { data, error, reload } = useLoad(() => get<CodeActivity>(`code-activity?doc=${enc(id)}`), [id]);
  const [open, setOpen] = useState<string | null>(null);
  const [wide, setWide] = useState<ReadonlySet<string>>(new Set());
  if (!data) return <Loading error={error} retry={reload} />;
  if (!data.available) return <p class="muted">{t('gui.code.historyNoGit')}</p>;
  return (
    <>
      <p class="muted small">{t('gui.activity.scope', { count: data.docs.length })}</p>
      {data.commits.length === 0 ? <p class="muted">{t('gui.none')}</p> : (
        <ul class="plain history-list activity-list">
          {data.commits.map(c => {
            const files = wide.has(c.hash) ? c.files : c.files.slice(0, ACTIVITY_FILES_SHOWN);
            return (
              <li key={c.hash}>
                <div><code class="muted">{c.hash.slice(0, 7)}</code> <span class="history-subject">{noteText(c.subject)}</span> <span class="muted small">{c.author} · <Ago value={c.date} /></span></div>
                <div class="activity-files">
                  {files.map(f => {
                    const key = `${c.hash}|${f.path}`;
                    return (
                      <span key={f.path} class="activity-file">
                        <button class={`usage-toggle inline${open === key ? ' on' : ''}`} aria-expanded={open === key} title={f.docs.join(', ')} onClick={() => setOpen(o => (o === key ? null : key))}><code>{f.path}</code></button>
                      </span>
                    );
                  })}
                  {files.length < c.files.length && <button type="button" class="ghost-link" onClick={() => setWide(s => new Set([...s, c.hash]))}>+{c.files.length - files.length}</button>}
                </div>
                {open?.startsWith(`${c.hash}|`) && <PatchView path={open.slice(c.hash.length + 1)} commit={c.hash} at={open.slice(c.hash.length + 1)} />}
              </li>
            );
          })}
          {data.more && <li class="muted small">{t('gui.activity.more')}</li>}
        </ul>
      )}
    </>
  );
}

/** 심볼 이력의 커밋 하나: 그 심볼 안에서 바뀐 줄만 먼저 보이고, 누르면 그 커밋이 파일에서 바꾼 것 전부를 보인다 */
function SymbolPatchView({ path, symbol, commit, at, subject }: { path: string; symbol: string; commit: string | null; at: string; subject: string | null }) {
  const [whole, setWhole] = useState(false);
  const { data, error, reload } = useLoad(
    () => get<{ before: string | null; after: string | null }>(`symbol-patch?path=${enc(path)}&symbol=${enc(symbol)}&at=${enc(at)}${commit ? `&commit=${commit}` : ''}`),
    [path, symbol, commit, at],
  );
  if (!data) return <Loading error={error} retry={reload} />;
  const found = data.before !== data.after;
  const named = commit && subject ? mentionLinks(subject) : null;
  if (!found) return <PatchView path={path} commit={commit} at={at} subject={subject} />;
  return (
    <>
      <p class="small muted">
        {!whole && <>{t('gui.reviewDiff.onlySymbol', { name: symbol })} </>}
        <button class="usage-toggle inline" aria-pressed={whole} onClick={() => setWhole(v => !v)}>{whole ? t('gui.reviewDiff.showSymbol', { name: symbol }) : t('gui.reviewDiff.showFile')}</button>
      </p>
      {whole ? <PatchView path={path} commit={commit} at={at} subject={subject} /> : (
        <>
          {named && <p class="small">{t('gui.code.historyMentions')} {named}</p>}
          <DiffView before={data.before ?? ''} after={data.after ?? ''} />
        </>
      )}
    </>
  );
}

/** 한 심볼을 추가·수정·삭제한 커밋. 누르면 그 커밋이 이 심볼에서 바꾼 줄을 편다 */
function SymbolHistoryView({ path, symbol }: { path: string; symbol: string }) {
  const { data, error, reload } = useLoad(() => get<{ available: boolean; commits: (FileHistory['commits'][number] & { change: string })[]; more: boolean }>(`symbol-history?path=${enc(path)}&symbol=${enc(symbol)}`), [path, symbol]);
  const [open, setOpen] = useState<string | null>(null);
  if (!data) return <Loading error={error} retry={reload} />;
  if (!data.available) return <p class="muted small">{t('gui.code.historyNoGit')}</p>;
  if (data.commits.length === 0) return <p class="muted small">{t('gui.code.symHistoryNone')}</p>;
  return (
    <ul class="plain history-list">
      {data.commits.map(c => {
        const key = c.hash ?? 'work';
        return (
          <li key={key}>
            <button class={`history-row${open === key ? ' on' : ''}`} aria-expanded={open === key} onClick={() => setOpen(o => (o === key ? null : key))}>
              <Tag tone={c.change === 'added' ? 'ok' : c.change === 'removed' ? 'danger' : 'info'}>{t(`gui.symChanges.${c.change}`, { count: '' }).trim()}</Tag>{' '}
              {c.hash ? <><code class="muted">{c.hash.slice(0, 7)}</code> <span class="history-subject">{c.subject}</span> <span class="muted small">{c.author} · {c.date && <Ago value={c.date} />}</span></> : <Tag tone="warn">{t('gui.code.historyWorking')}</Tag>}
            </button>
            {open === key && <SymbolPatchView path={path} symbol={symbol} commit={c.hash} at={c.path} subject={c.subject} />}
          </li>
        );
      })}
      {data.more && <li class="muted small">{t('gui.code.historyMore')}</li>}
    </ul>
  );
}

/** since를 주면 그 뒤의 커밋과 커밋 전 변경만 보인다 (요청별 바뀐 파일) */
function HistoryView({ path, since }: { path: string; since?: string }) {
  const { data, error, reload } = useLoad(() => get<FileHistory>(`history?path=${enc(path)}`), [path]);
  const [open, setOpen] = useState<string | null>(null);
  if (!data) return <Loading error={error} retry={reload} />;
  if (!data.available) return <p class="muted">{t('gui.code.historyNoGit')}</p>;
  if (data.untracked) return <WorkingPatchView path={path} />;
  const commits = since ? data.commits.filter(c => c.hash === null || (c.date !== null && Date.parse(c.date) >= Date.parse(since))) : data.commits;
  if (commits.length === 0) return <p class="muted">{t(since ? 'gui.requests.noChangeSince' : 'gui.none')}</p>;
  return (
    <ul class="plain history-list">
      {commits.map(c => {
        const key = c.hash ?? 'work';
        return (
          <li key={key}>
            <button class={`history-row${open === key ? ' on' : ''}`} aria-expanded={open === key} onClick={() => setOpen(o => (o === key ? null : key))}>
              {c.hash ? (
                <>
                  <code class="muted">{c.hash.slice(0, 7)}</code> <span class="history-subject">{c.subject}</span>{' '}
                  <span class="muted small">{c.author} · {c.date && <Ago value={c.date} />}</span>
                  {c.path !== path && <span class="muted small"> · {t('gui.code.historyRenamed', { path: c.path })}</span>}
                </>
              ) : (
                <Tag tone="warn">{t('gui.code.historyWorking')}</Tag>
              )}
            </button>
            {open === key && <PatchView path={path} commit={c.hash} at={c.path} subject={c.subject} />}
          </li>
        );
      })}
      {data.more && <li class="muted small">{t('gui.code.historyMore')}</li>}
    </ul>
  );
}

function PatchView({ path, commit, at, subject }: { path: string; commit: string | null; at: string; subject?: string | null }) {
  const { data, error, reload } = useLoad(
    () => get<FilePatch>(`history-patch?path=${enc(path)}&at=${enc(at)}${commit ? `&commit=${commit}` : ''}`),
    [path, commit, at],
  );
  if (!data) return <Loading error={error} retry={reload} />;
  const named = commit && subject ? mentionLinks(subject) : null;
  return (
    <>
      {named && <p class="small">{t('gui.code.historyMentions')} {named}</p>}
      <SymbolChangesView query={`path=${enc(path)}&at=${enc(at)}${commit ? `&commit=${commit}` : ''}`} path={path} current={commit === null} />
      <PatchText data={data} />
    </>
  );
}

/** 통합 diff 본문을 줄 색으로 그린다 (변경 이력·커밋 전 변경이 같이 쓴다) */
function PatchText({ data }: { data: FilePatch }) {
  const lines = useMemo(
    () => (data.patch ?? '').split('\n').map(l => (l[0] === '+' || l[0] === '-' || l[0] === ' ' ? { op: l[0], text: l.slice(1) } as DiffLine : l)),
    [data.patch],
  );
  if (!data.patch) return <p class="muted small">{t('gui.code.historyNoChange')}</p>;
  return (
    <>
      <DiffLines lines={lines} />
      {data.truncated && <p class="muted small">{t('gui.code.historyTruncated')}</p>}
    </>
  );
}

/** 누르면 무엇을 할지 한 줄로 보여 주고, 확인을 한 번 더 받는다 (여러 개를 한 번에 바꾸는 동작용) */
function ConfirmAction({ label, message, run, done, kind = '', said }: { label: string; message: string; run: () => Promise<unknown>; done: () => void; kind?: string; said?: Said }) {
  // null은 아직 연 적 없음 (TextAction과 같다)
  const [open, setOpen] = useState<boolean | null>(null);
  if (!open) return <button class={kind} ref={open === false ? focusOnMount : undefined} onClick={() => setOpen(true)}>{label}</button>;
  return (
    <div class="text-action">
      <p class="small">{message}</p>
      <div class="buttons">
        <ActionButton label={label} kind={kind} run={run} done={done} said={said} />
        <button ref={focusOnMount} onClick={() => setOpen(false)}>{t('gui.action.cancel')}</button>
      </div>
    </div>
  );
}

/**
 * 고른 제안을 하나씩 차례로 처리한다 (서버의 단건 승인·거절을 그대로 부른다). 중간에 실패해도 나머지는 계속하고,
 * 실패한 ID와 이유를 모아 알린다. 이미 처리된 것은 되돌리지 않는다
 */
async function eachProposal(ids: string[], act: (id: string) => Promise<unknown>): Promise<void> {
  const failed: string[] = [];
  for (const id of ids) {
    try {
      await act(id);
    } catch (e) {
      failed.push(`${id}: ${(e as Error).message}`);
    }
  }
  if (failed.length) throw new Error(t('gui.batch.failed', { list: failed.join(' / ') }));
}

/** 제안함 위 묶음 처리 줄. 고르지 않으면 버튼을 숨긴다 */
function BatchBar({ ids, revisions, selected, setSelected, done }: { ids: string[]; revisions: ReadonlyMap<string, string | undefined>; selected: Set<string>; setSelected: (s: Set<string>) => void; done: () => void }) {
  const chosen = ids.filter(id => selected.has(id));
  const finish = () => {
    setSelected(new Set());
    done();
  };
  return (
    <div class="batch-bar">
      <label class="small">
        <input type="checkbox" checked={chosen.length === ids.length} ref={el => { if (el) el.indeterminate = chosen.length > 0 && chosen.length < ids.length; }} onChange={() => setSelected(chosen.length === ids.length ? new Set() : new Set(ids))} />{' '}
        {t('gui.batch.selected', { n: chosen.length, total: ids.length })}
      </label>
      {chosen.length > 0 && (
        <div class="buttons">
          <ConfirmAction label={t('gui.batch.accept', { n: chosen.length })} kind="primary" message={t('gui.batch.acceptAsk', { ids: chosen.join(', ') })} run={() => eachProposal(chosen, id => post(`docs/${enc(id)}/accept`, revisions.get(id) ? { revision: revisions.get(id) } : {}))} done={finish} />
          <TextAction label={t('gui.batch.reject', { n: chosen.length })} prompt={t('gui.batch.rejectReason', { ids: chosen.join(', ') })} required run={reason => eachProposal(chosen, id => post(`docs/${enc(id)}/reject`, { reason }))} done={finish} />
        </div>
      )}
    </div>
  );
}

/** loaded: 카드를 다 그린 뒤 부른다. 할 일 탭이 이 높이가 정해진 다음에 아래 목록으로 스크롤하도록 */
function Proposals({ loaded }: { loaded?: () => void }) {
  const { data, error, reload } = useLoad(async () => {
    const docs = await get<DocSummary[]>('docs');
    // 출처(origin)는 목록에만 있어 상세에 붙인다
    return Promise.all(docs.filter(d => d.status === 'proposed').map(async d => ({ ...(await get<DocDetail>(`docs/${enc(d.id)}`)), ...(d.origin && { origin: d.origin }) })));
  }, []);
  // 묶음 처리로 고른 제안. 화면을 떠나면 잊는다 (승인은 그 자리에서 보고 하는 일이다)
  const [selected, setSelected] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (data) loaded?.();
  }, [data]);
  if (!data) return <Loading error={error} retry={reload} />;
  if (data.length === 0) return <p class="all-clear">{t('gui.home.allClear')}</p>;
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  };
  return (
    <>
      {data.length > 1 && <BatchBar ids={data.map(d => d.id)} revisions={new Map(data.map(d => [d.id, d.revision]))} selected={selected} setSelected={setSelected} done={reload} />}
      {data.map(d => (
        <article key={d.id} class={`card${selected.has(d.id) ? ' picked' : ''}`}>
          <div>
            {data.length > 1 && <input type="checkbox" class="pick" aria-label={t('gui.batch.pick', { id: d.id })} checked={selected.has(d.id)} onChange={() => toggle(d.id)} />}
            <Badge kind="type" value={d.type} /> <span class="doc-id">{d.id}</span>
            {d.origin === 'bootstrap' && <> <Tag tone="info" title={t('gui.proposal.bootstrapHint')}>{t('gui.proposal.bootstrap')}</Tag></>}
          </div>
          <h2>{d.title}</h2>
          {docMeta(d) && <p class="muted small">{docMeta(d)}</p>}
          <ChangedWhileReading doc={d} />
          <Supersession doc={d} />
          <Markdown source={d.body.replace(/^#\s+(?:\S.*)?(\r?\n)+/, '')} links={{ refs: new Map(d.wiki.refs.map(r => [r.target, r.doc])), mentions: new Map(d.wiki.mentions.map(m => [m.id, m.title])), codeNames: new Map(Object.entries(d.codeNames)), docPath: d.path }} />
          {/* 연결을 상태와 함께 보여준다. 대상이 없는 경로는 승인 전에 눈에 띄어야 한다. */}
          <p class="small">
            <strong>{t('gui.doc.links')}</strong>{' '}
            {d.links.length === 0
              ? <span class="muted">{t('gui.doc.noLinks')}</span>
              : d.links.map(l => <span key={l.target} class="link-item" title={l.symbolDoc}><Badge kind="link" value={l.state} /> <TargetName target={l.target} /></span>)}
          </p>
          {/* 같은 코드에 이미 걸린 결정: 승인하기 전에 겹치거나 어긋나는지 본다 */}
          {d.wiki.related.length > 0 && (
            <div class="small related-rules">
              <strong>{t('gui.proposal.related')}</strong>
              <ul class="plain chips">{d.wiki.related.slice(0, RELATED_SHOWN).map(r => <li key={r.id}><DocLink doc={r} /><SharedCode shared={r.shared} /></li>)}</ul>
              {/* src/** 같은 넓은 연결은 거의 모든 결정과 겹친다. 앞의 몇 개만 펼쳐 두고 나머지는 접는다 */}
              {d.wiki.related.length > RELATED_SHOWN && (
                <details class="related-more">
                  <summary>{t('gui.proposal.relatedMore', { count: d.wiki.related.length - RELATED_SHOWN })}</summary>
                  <ul class="plain chips">{d.wiki.related.slice(RELATED_SHOWN).map(r => <li key={r.id}><DocLink doc={r} /><SharedCode shared={r.shared} /></li>)}</ul>
                </details>
              )}
            </div>
          )}
          <ProposalActions id={d.id} revision={d.revision} done={reload} />
        </article>
      ))}
    </>
  );
}

/** 제안 카드에서 바로 보이는 관련 결정 수 */
const RELATED_SHOWN = 8;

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
            <div class="ai-head chip-wrap">
              {/* 문서 칩에 이미 상태 점이 있어 앞에 점을 또 두지 않는다. 해소 뒤 코드가 또 바뀐 것만 표시한다 */}
              <DocLink doc={{ id: r.docId, title: r.title }} />
              {list.some(x => x.state === 'stale') && <Badge kind="link" value="stale" />}
              <span class="muted small"><Ago value={latest} /></span>
            </div>
            <div class="card-codes">{list.map(x => <span key={x.target}><TargetName target={x.target} /> <ReviewDiffToggle docId={x.docId} target={x.target} kind="resolution" /></span>)}</div>
            {r.note ? <blockquote class="ai-note small">{noteText(r.note)}</blockquote> : <p class="muted small">{t('gui.todo.noNote')}</p>}
            <div class="buttons">
              <ActionButton label={t('gui.action.confirmAi')} kind="primary" run={() => post('reviews/confirm', { items: keysOf(list) })} done={done} said={{ id: r.docId, text: t('gui.said.aiConfirmed') }} />
              <ActionButton
                label={t('gui.action.reopenAi')}
                run={() => post('reviews/reopen', { items: keysOf(list) })}
                done={done}
                said={{ id: r.docId, text: t('gui.said.aiReopened') }}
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
  // 한 번 자리를 잡았으면 끝이다. 제안이 없던 화면에 첫 제안이 와도 다시 맞추지 않는다 (쓰던 글이 화면 밖으로 밀린다)
  const settled = useRef(false);
  if (proposalsLoaded || (data && !data.proposals.length)) settled.current = true;
  useScrollOnce(focus && `${focus}|${settled.current}`, !!data, () => document.getElementById(`todo-${focus}`), 'start');
  if (!data) return <Loading error={error} retry={reload} />;
  // 바로가기는 이 순서대로 늘어선다. 아래 절의 순서와 같게 둔다
  const counts = {
    proposals: data.proposals.length,
    edited: data.edited.length,
    links: data.links.length,
    ai: data.ai.length,
    explanations: data.explanations.length,
    stale: data.stale.length,
    drift: data.drift.length,
    broken: data.broken.length,
    milestones: data.milestones.length,
    reconfirm: data.reconfirm.queue.length + data.reconfirm.ai.length,
    open: data.open.length,
    warnings: data.warnings.length,
    crowded: data.crowded.length,
    terms: data.terms.length,
    codeless: data.codeless.length,
  };
  const nothing = Object.values(counts).every(n => n === 0);
  const hintOf = (key: string) =>
    key === 'open' ? t('gui.open.listHint') : key === 'reconfirm' ? t('gui.reconfirm.hint', { days: data.reconfirm.days }) : t(`gui.todo.${key}Hint`, { min: data.crowdedMin });
  // 확인할 것이 없어도 확인 없이 남은 기록 수는 알린다. 그때는 할 일을 밀어내지 않게 맨 아래에 둔다
  const ai = (
    <Section id="todo-ai" title={t('gui.todo.ai')} count={counts.ai}>
      <p class="muted small">{t('gui.todo.aiHint')}</p>
      <AiWatchNote watch={data.aiWatch} outside={data.aiOutside} />
      {counts.ai > 1 && <div class="buttons"><ConfirmAll items={data.ai} done={reload} /></div>}
      <AiList items={data.ai} done={reload} />
    </Section>
  );
  return (
    <>
      <div class="todo-jump">
        {Object.entries(counts).map(([key, n]) => (
          <a key={key} href={`#/review/${key}`} class={n > 0 ? '' : 'faded'} title={hintOf(key)}>{t(`gui.todo.${key}`)} <span class="count">{n}</span></a>
        ))}
      </div>
      {/* 0인 갈래를 고르면 갈 절이 없으니, 그 갈래가 무엇인지라도 알린다 */}
      {focus && counts[focus as keyof typeof counts] === 0 && <p class="notice"><strong>{t(`gui.todo.${focus}`)}</strong> {t('gui.todo.emptyKind')} <span class="muted">{hintOf(focus)}</span></p>}
      {nothing && <><p class="all-clear">{t('gui.home.allClear')}</p><p class="muted small">{t('gui.todo.nothingHint')}</p></>}
      {counts.proposals > 0 && (
        <Section id="todo-proposals" title={t('gui.todo.proposals')} count={counts.proposals}>
          <p class="muted small">{t('gui.todo.proposalsHint')}</p>
          <Proposals loaded={() => setProposalsLoaded(true)} />
        </Section>
      )}
      {counts.edited > 0 && (
        <Section id="todo-edited" title={t('gui.todo.edited')} count={counts.edited}>
          <p class="muted small">{t('gui.todo.editedHint')}</p>
          <ApprovalEdits items={data.edited} done={reload} />
        </Section>
      )}
      {counts.links > 0 && (
        <Section id="todo-links" title={t('gui.todo.links')} count={counts.links}>
          <p class="muted small">{t('gui.todo.linksHint')}</p>
          <LinkProposals items={data.links} done={reload} />
        </Section>
      )}
      {counts.ai > 0 && ai}
      {counts.explanations > 0 && (
        <Section id="todo-explanations" title={t('gui.todo.explanations')} count={counts.explanations}>
          <p class="muted small">{t('gui.todo.explanationsHint')}</p>
          <ul class="plain">
            {data.explanations.map(e => (
              <li key={e.key}>
                <a class="code-link" href={codeHref(e.path, e.symbol)}><code>{e.key}</code></a>
                {e.stale && <> <Tag tone="warn">{t('gui.explain.stale')}</Tag></>}
                <div class="sym-explain small">{e.text}</div>
                <ExplanationReview explainKey={e.key} text={e.text} done={reload} />
              </li>
            ))}
          </ul>
        </Section>
      )}
      {counts.stale > 0 && (
        <Section id="todo-stale" title={t('gui.home.stale')} count={counts.stale}>
          <p class="muted small">{t('gui.todo.staleHint')}</p>
          <StaleList items={data.stale} done={reload} />
        </Section>
      )}
      {counts.drift > 0 && (
        <Section id="todo-drift" title={t('gui.todo.drift')} count={counts.drift}>
          <p class="muted small">{t('gui.todo.driftHint')}</p>
          <StaleList items={data.drift} done={reload} />
        </Section>
      )}
      {counts.broken > 0 && (
        <Section id="todo-broken" title={t('gui.home.broken')} count={counts.broken}>
          <p class="muted small">{t('gui.todo.brokenHint')}</p>
          <ul class="plain">
            {data.broken.map(b => (
              <li key={`${b.docId}|${b.target}`}>
                <DocLink doc={{ id: b.docId, title: b.title ?? b.docId }} /> → <TargetName target={b.target} />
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
      {counts.milestones > 0 && (
        <Section id="todo-milestones" title={t('gui.todo.milestones')} count={counts.milestones}>
          <p class="muted small">{t('gui.todo.milestonesHint')}</p>
          <ul class="plain">
            {data.milestones.map(m => (
              <li key={m.id} class="milestone-confirm">
                <DocLink doc={m} />
                {m.summary && <div class="muted small">{plainText(m.summary)}</div>}
                <MilestoneConfirm id={m.id} done={reload} />
              </li>
            ))}
          </ul>
        </Section>
      )}
      {(counts.reconfirm > 0 || data.reconfirm.triage.count > 0) && (
        <Section id="todo-reconfirm" title={t('gui.todo.reconfirm')} count={counts.reconfirm}>
          <Reconfirm view={data.reconfirm} done={reload} />
        </Section>
      )}
      {counts.open > 0 && (
        <Section id="todo-open" title={t('gui.home.open')} count={counts.open}>
          <p class="muted small">{t('gui.open.listHint')}</p>
          <ul class="plain">{data.open.map(d => <li key={d.id}><DocLink doc={d} /></li>)}</ul>
        </Section>
      )}
      {counts.warnings > 0 && (
        <Section id="todo-warnings" title={t('gui.todo.warnings')} count={counts.warnings}>
          <p class="muted small">{t('gui.todo.warningsHint')}</p>
          <ul class="plain">
            {[...new Set(data.warnings.map(w => w.path))].map(path => {
              const list = data.warnings.filter(w => w.path === path);
              const doc = list.find(w => w.doc)?.doc;
              return (
                <li key={path}>
                  {/* 메시지는 CLI용으로 경로를 앞에 붙여 오므로, 경로를 따로 보이는 여기서는 뗀다.
                      문서 링크는 서버가 색인 경로로 찾은 것만 단다: 파일 이름은 frontmatter id와 다르거나(중복 id) 색인되지 않았을 수 있다 */}
                  {doc ? <DocLink doc={doc} /> : <code class="small">{path}</code>}
                  {list.map((w, k) => <div key={k} class="small doc-warning">{codeText(w.message.startsWith(`${path}: `) ? w.message.slice(path.length + 2) : w.message)}</div>)}
                </li>
              );
            })}
          </ul>
        </Section>
      )}
      {counts.crowded > 0 && (
        <Section id="todo-crowded" title={t('gui.todo.crowded')} count={counts.crowded}>
          <p class="muted small">{t('gui.todo.crowdedHint', { min: data.crowdedMin })}</p>
          <ul class="plain">
            {data.crowded.map(c => {
              const [file, symbol] = [c.target.slice(0, c.target.indexOf('#')), c.target.slice(c.target.indexOf('#') + 1)];
              return (
                <li key={c.target}>
                  <a class="code-link" href={codeHref(file, symbol)}><code>{c.target}</code></a>{' '}
                  <span class="muted small">{t('gui.code.crowded', { count: c.docs.length })}</span>
                  <div>{c.docs.map(id => <span key={id} class="sym-doc-chip"><IdChip id={id} /></span>)}</div>
                </li>
              );
            })}
          </ul>
        </Section>
      )}
      {counts.terms > 0 && (
        <Section id="todo-terms" title={t('gui.todo.terms')} count={counts.terms}>
          <p class="muted small">{t('gui.todo.termsHint')}</p>
          <ul class="plain">
            {data.terms.map(g => (
              <li key={g.code}>
                <code>{g.code}</code> <span class="muted small">{g.term}</span> <TermIssueTag g={g} />
                {g.issue === 'ambiguous' && <> <ShareTermButton g={g} done={reload} /></>}
                {g.locations.length > 0 && (
                  <div class="small">
                    {g.locations.map(l => (
                      <span key={`${l.path}#${l.symbol}`}>
                        <a class="code-link" href={codeHref(l.path, l.symbol)}><code>{l.path}#{l.symbol}</code></a>{' '}
                      </span>
                    ))}
                    {g.count > g.locations.length && <span class="muted">{t('gui.todo.termsMore', { n: g.count - g.locations.length })}</span>}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}
      {counts.codeless > 0 && (
        <Section id="todo-codeless" title={t('gui.todo.codeless')} count={counts.codeless}>
          <p class="muted small">{t('gui.todo.codelessHint')}</p>
          <ul class="plain">
            {data.codeless.map(d => (
              <li key={d.id} class="split-row">
                <DocLink doc={d} /> <CodelessButton id={d.id} done={reload} />
              </li>
            ))}
          </ul>
        </Section>
      )}
      {counts.ai === 0 && data.aiOutside > 0 && ai}
    </>
  );
}

/** 코드를 걸지 않은 목표·비목표를 사람이 "코드와 무관함"으로 확인한다. 검토 탭과 문서 페이지에 같이 둔다 (DEC-105) */
function CodelessButton({ id, done }: { id: string; done: () => void }) {
  return <ActionButton label={t('gui.codeless.confirm')} run={() => post(`docs/${enc(id)}/codeless`, {})} done={done} />;
}

/** 승인 뒤 직접 바뀐 문서 (DEC-095): 승인 때와의 diff를 보고 받아들이거나 되돌린다 */
function ApprovalEdits({ items, done, inDoc = false }: { items: Todo['edited']; done: () => void; /** 그 문서 페이지 안이라 문서 이름을 되풀이하지 않는다 */ inDoc?: boolean }) {
  return (
    <ul class="plain">
      {items.map(c => {
        // 제목·covers는 frontmatter에 있어 본문 diff에 안 보이므로, 바뀌었을 때만 첫 줄들로 보인다
        const coversChanged = !!c.before?.covers && c.before.covers.join('\n') !== (c.after.covers ?? []).join('\n');
        // "코드와 무관함" 확인일도 사람만 적는 칸이라, 바뀌었으면 보인다 (칸을 넣기 전의 기준점은 확인일이 없었다)
        const codelessChanged = !!c.before && (c.before.codeless ?? null) !== (c.after.codeless ?? null);
        const text = (x: ApprovedContent) =>
          (c.before && c.before.title !== c.after.title ? `title: ${x.title}\n\n` : '') +
          (coversChanged ? `covers:\n${(x.covers ?? []).map(k => `- ${k}`).join('\n')}\n\n` : '') +
          (codelessChanged ? `codeless_confirmed: ${x.codeless ?? ''}\n\n` : '') +
          x.body;
        return (
          <li key={c.docId}>
            {!inDoc && <DocLink doc={{ id: c.docId, title: c.title }} />} <span class="muted small">{t('gui.todo.editedSince', { date: c.approvedAt })}</span>
            {c.before ? <DiffView before={text(c.before)} after={text(c.after)} /> : <p class="muted small">{t('gui.todo.editedNoBefore')}</p>}
            <div class="buttons">
              <ActionButton label={t('gui.action.acceptEdit')} kind="primary" run={() => post(`approvals/${enc(c.docId)}/confirm`, { revision: c.revision })} done={done} said={{ id: c.docId, text: t('gui.said.editAccepted') }} />
              {/* 고친 글을 파일에서 지우는 동작이라 한 번 더 묻는다 */}
              {c.before && <ConfirmAction label={t('gui.action.revertEdit')} message={t('gui.todo.revertAsk')} run={() => post(`approvals/${enc(c.docId)}/revert`, {})} done={done} said={{ id: c.docId, text: t('gui.said.editReverted') }} />}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** 연결 제안 (DEC-102): AI가 승인된 문서의 연결 대상을 더하거나 빼자고 한 것. 승인하면 문서의 covers가 바뀐다 */
function LinkProposals({ items, done }: { items: LinkProposalView[]; done: () => void }) {
  const target = (k: string, sign: '+' | '−', missing: boolean) => {
    const at = k.indexOf('#');
    const href = k.includes('*') || k.startsWith('structure:') ? undefined : at < 0 ? codeHref(k) : codeHref(k.slice(0, at), k.slice(at + 1));
    return (
      <li key={sign + k} class={sign === '+' ? 'link-add' : 'link-remove'}>
        {sign} {href ? <a class="code-link" href={href}><code>{k}</code></a> : <TargetName target={k} link={!missing} />}
        {missing && <span class="muted small"> — {t('gui.todo.linksMissing')}</span>}
      </li>
    );
  };
  return (
    <ul class="plain">
      {items.map(p => (
        <li key={p.id}>
          <DocLink doc={{ id: p.doc, title: p.title }} /> <span class="muted small">{p.id} · {p.at}</span>
          <ul class="plain link-change">
            {p.add.map(k => target(k, '+', p.missing.includes(k)))}
            {p.remove.map(k => target(k, '−', false))}
          </ul>
          <div class="small">{p.reason}</div>
          {p.stale && <p class="muted small">{t('gui.todo.linksStale')}</p>}
          <div class="buttons">
            {!p.stale && <ActionButton label={t('gui.action.acceptLinks')} kind="primary" run={() => post(`links/${enc(p.id)}/accept`, {})} done={done} said={{ id: p.doc, text: t('gui.said.linksAccepted') }} />}
            <TextAction label={t('gui.action.reject')} prompt={t('gui.prompt.rejectLinksReason')} required={false}
              run={reason => post(`links/${enc(p.id)}/reject`, reason ? { reason } : {})} done={done} said={{ id: p.doc, text: t('gui.said.linksRejected') }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * 결정 재확인 (DEC-084). 재확인함 항목은 사람이 유지·수정 요청·폐기하고, 새 영역 항목은 적용·예외를 정한다.
 * AI가 바로 기록한 판단(유지, 새 영역 적용·예외)은 아래에서 확인하거나 되돌린다.
 */
function Reconfirm({ view, done }: { view: ReconfirmView; done: () => void }) {
  const act = (id: string, action: string, body: Record<string, string> = {}) => post(`reconfirm/${enc(id)}/${action}`, body);
  const meta = (d: { strength: string; lastConfirmed: string | null; decidedAt: string | null }) =>
    <span class="muted small"> {d.strength} · {t('gui.reconfirm.confirmedAt', { date: d.lastConfirmed ?? d.decidedAt ?? '-' })}</span>;
  return (
    <>
      <p class="muted small">{t('gui.reconfirm.hint', { days: view.days })}</p>
      {view.triage.count > 0 && <p class="small">{t('gui.reconfirm.triage', { count: view.triage.count, date: view.triage.oldest ?? '-' })}</p>}
      {view.queue.length > 0 && (
        <ul class="plain">
          {view.queue.map(q => (
            <li key={`${q.doc}|${q.trigger}|${q.area ?? ''}`} class="reconfirm-item">
              <DocLink doc={{ id: q.doc, title: q.title }} />{meta(q)}
              <div class="small">
                <span class="badge reconfirm-trigger">{t(`reconfirm.trigger.${q.trigger}`)}</span>
                {q.area && <> <code>{q.area}</code></>}
                {q.reason && <span class="muted"> — {q.reason}</span>}
              </div>
              {q.revise ? (
                <>
                  <div class="small warn-text">{t(q.proposal ? 'gui.reconfirm.proposed' : 'gui.reconfirm.revising', { reason: q.revise.reason, date: q.revise.at })}{q.proposal && <> <DocLink doc={q.proposal} /></>}</div>
                  {/* 잘못 눌렀거나 대체 제안을 거절하고 지금 결정을 두기로 했을 때 끝낼 길 */}
                  <div class="buttons">
                    <TextAction label={t('gui.reconfirm.keep')} prompt={t('gui.prompt.reconfirmKeep')} required={false} run={note => act(q.doc, 'keep', note ? { note } : {})} done={done} />
                  </div>
                </>
              ) : q.trigger === 'new_area' ? (
                <div class="buttons">
                  <TextAction label={t('gui.reconfirm.applies')} kind="primary" prompt={t('gui.prompt.reconfirmArea')} required run={reason => act(q.doc, 'applies', { area: q.area!, reason })} done={done} />
                  <TextAction label={t('gui.reconfirm.excepts')} prompt={t('gui.prompt.reconfirmArea')} required run={reason => act(q.doc, 'excepts', { area: q.area!, reason })} done={done} />
                </div>
              ) : (
                <div class="buttons">
                  <TextAction label={t('gui.reconfirm.keep')} kind="primary" prompt={t('gui.prompt.reconfirmKeep')} required={false} run={note => act(q.doc, 'keep', note ? { note } : {})} done={done} />
                  <TextAction label={t('gui.reconfirm.revise')} prompt={t('gui.prompt.reconfirmRevise')} required run={reason => act(q.doc, 'revise', { reason })} done={done} />
                  <TextAction label={t('gui.reconfirm.retire')} kind="danger" prompt={t('gui.prompt.reconfirmRetire')} required run={reason => act(q.doc, 'retire', { reason })} done={done} />
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {view.ai.length > 0 && (
        <>
          <h3 class="sub">{t('gui.reconfirm.aiTitle')}</h3>
          <ul class="plain">
            {view.ai.map(a => (
              <li key={`${a.doc}|${a.action}|${a.area ?? ''}`} class="reconfirm-item">
                <DocLink doc={{ id: a.doc, title: a.title }} />{meta(a)}
                <div class="small">
                  <span class="badge reconfirm-trigger">{t(`gui.reconfirm.ai.${a.action}`)}</span>
                  {a.area && <> <code>{a.area}</code></>}
                  <span class="muted"> — {a.note} ({a.at})</span>
                </div>
                <div class="buttons">
                  <ActionButton label={t('gui.action.confirm')} kind="primary" run={() => act(a.doc, 'confirmAi', { record: a.action, ...(a.area ? { area: a.area } : {}) })} done={done} />
                  <ActionButton label={t('gui.reconfirm.revert')} run={() => act(a.doc, 'revertAi', { record: a.action, ...(a.area ? { area: a.area } : {}) })} done={done} />
                </div>
              </li>
            ))}
          </ul>
        </>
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
/** 적어 둔 자리가 없으면 맨 위 자리에서 시작한다. 아직 화면을 그리기 전이라 높이가 모자라 첫 그림 뒤에 간다 */
let startAtTop = false;
{
  const y = savedScrollOf(history.state);
  if (y !== null) { scrollSaved = true; restoreScroll(y); }
  else startAtTop = true;
}

/**
 * 새 항목을 만들지 않고 주소를 바꾼다 (예전 주소를 옮길 때, 목차로 같은 문서 안을 옮길 때). 깊이를 그대로 두어 뒤로 버튼이
 * 앱 밖을 가리키지 않게 한다. 펼침·필터(dwView)는 남기고, 스크롤은 지금 옮겨 가는 곳이 정하므로 지운다.
 * stay: 같은 화면에서 보기만 바꾸는 것이라 보던 자리에 그대로 둔다
 */
function replaceHash(hash: string, stay = false) {
  const { dwScroll: _drop, ...kept } = (history.state ?? {}) as Record<string, unknown>;
  const rest = stay ? { ...kept, dwScroll: scrollY } : kept;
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

const BASE_TITLE = document.title;

/** 브라우저 탭 제목. 여러 화면을 탭으로 띄우거나 방문 기록에서 고를 때 구별되게 화면 이름을 앞에 둔다. 빈 값이면 프로젝트 이름만 보인다 */
function usePageTitle(title: string | undefined): void {
  useEffect(() => {
    if (title !== undefined) document.title = title ? `${title} · ${BASE_TITLE}` : BASE_TITLE;
  }, [title]);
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
        scrollToPageTop();
      } else {
        navDepth = known;
        const y = savedScrollOf(history.state);
        scrollSaved = y !== null;
        // 보던 자리를 적기 전에 떠난 항목은 맨 위에서 다시 시작한다 (앞 페이지 위치가 남지 않게)
        if (y === null) scrollToPageTop();
        else restoreScroll(y);
      }
      setHash(location.hash || '#/');
    };
    addEventListener('hashchange', onChange);
    return () => removeEventListener('hashchange', onChange);
  }, []);
  return hash;
}

/** go: g 다음에 누르면 그 탭으로 가는 키 */
const NAV = [
  { hash: '#/', key: 'gui.nav.home', go: 'h' },
  { hash: '#/recent', key: 'gui.nav.recent', go: 'r' },
  { hash: '#/structure', key: 'gui.nav.structure', go: 's' },
  { hash: '#/decisions', key: 'gui.nav.decisions', go: 'd' },
  { hash: '#/code', key: 'gui.nav.code', go: 'c' },
  { hash: '#/docs', key: 'gui.nav.docs', go: 'w' },
  { hash: '#/review', key: 'gui.nav.todo', go: 't' },
  { hash: '#/work', key: 'gui.nav.work', go: 'p' },
];

/** 글자를 받는 입력칸에 초점이 있나. 체크박스·라디오·버튼은 글자를 받지 않으므로 단축키를 막지 않는다 */
const typing = (el: EventTarget | null) =>
  el instanceof HTMLElement &&
  (el.isContentEditable || /^(TEXTAREA|SELECT)$/.test(el.tagName) || (el instanceof HTMLInputElement && !/^(checkbox|radio|button|submit|reset)$/.test(el.type)));

/** 전역 단축키: ? 도움말, g+글자 탭 이동. 입력 중이거나 Ctrl·Alt·Meta를 같이 누르면 받지 않는다 */
/**
 * 코드 다시 확인: 서버는 코드 전체를 1분마다 뒤에서 확인한다. 사람이 에디터로 고친 것을 바로 보고 싶을 때 누른다.
 * 바뀐 파일이 있으면 서버가 변경 알림을 보내 열린 화면이 다시 불러온다
 */
/** 코드 확인이 이보다 길어질 때만 상단 알림을 띄운다. 1분마다 도는 짧은 확인에 화면이 깜빡이지 않게 */
const SCAN_BANNER_DELAY_MS = 400;

/**
 * 서버가 코드를 다시 확인하는 동안 상단에 눈에 띄게 알린다. 그동안 화면은 바뀌기 전 데이터를 보이고, 끝나면 바뀐 것이 있을 때 다시 불러온다
 */
function ScanBanner() {
  const [running, setRunning] = useState(false);
  const [shown, setShown] = useState(false);
  useEffect(() => onCodeScan(setRunning), []);
  useEffect(() => {
    if (!running) {
      setShown(false);
      return;
    }
    const timer = setTimeout(() => setShown(true), SCAN_BANNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [running]);
  return shown ? (
    <div class="scan-banner" role="status">
      {t('gui.scan.running')}
    </div>
  ) : null;
}

/** 서버가 다시 뜨는 잠깐은 알리지 않는다 */
const OFFLINE_BANNER_DELAY_MS = 4000;

/** 서버와 끊긴 동안 알린다. 화면은 끊기기 전 내용이라 그대로 믿으면 안 되고, 다시 이어지면 저절로 새로 불러온다 */
function OfflineBanner() {
  const [connected, setConnected] = useState(true);
  const [shown, setShown] = useState(false);
  useEffect(() => onConnection(setConnected), []);
  useEffect(() => {
    if (connected) {
      setShown(false);
      return;
    }
    const timer = setTimeout(() => setShown(true), OFFLINE_BANNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [connected]);
  return shown ? <div class="scan-banner" role="status">{t('gui.offline')}</div> : null;
}

/** ↻가 다시 확인할 범위: 코드 화면은 그 경로, 문서 화면은 그 문서가 연결한 코드. 없으면 전체 */
type RefreshScope = { code: string } | { doc: string } | null;

function RefreshButton({ scope }: { scope: RefreshScope }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(''), 4000);
    return () => clearTimeout(timer);
  }, [note]);
  const run = () => {
    setBusy(true);
    post<{ changed: number; removed: number }>('refresh', scope ?? {})
      .then(r => {
        setNote(t('gui.refresh.done', { count: r.changed + r.removed }));
        // 커밋처럼 파일이 그대로인 변화는 서버가 알리지 않는다. 눌렀으면 이 화면은 늘 다시 불러온다
        reloadViews();
      }, (e: Error) => setNote(e.message))
      .finally(() => setBusy(false));
  };
  return (
    <span class="refresh">
      <button class="refresh-open" disabled={busy} title={t(scope ? 'gui.refresh.hintScope' : 'gui.refresh.hint')} aria-label={t('gui.refresh.label')} onClick={run}>
        {busy ? '…' : '↻'}
      </button>
      {note && <span class="refresh-note small" role="status">{note}</span>}
    </span>
  );
}

function Shortcuts() {
  const [open, setOpen] = useState(false);
  const close = useRef<HTMLButtonElement>(null);
  const back = useRef<Element | null>(null);
  useEffect(() => {
    let pendingG = 0;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || typing(e.target)) return;
      if (e.key === '?') {
        e.preventDefault();
        setOpen(o => !o);
        return;
      }
      if (e.key === 'Escape') {
        setOpen(false);
        return;
      }
      const target = Date.now() - pendingG < 1500 && NAV.find(n => n.go === e.key);
      pendingG = e.key === 'g' ? Date.now() : 0;
      if (target) {
        e.preventDefault();
        setOpen(false);
        location.hash = target.hash;
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    if (open) {
      back.current = document.activeElement;
      close.current?.focus();
    } else if (back.current instanceof HTMLElement) {
      back.current.focus();
      back.current = null;
    }
  }, [open]);
  const rows: [string[], string][] = [
    [['/'], t('gui.keys.search')],
    [['↑', '↓', 'Enter', 'Esc'], t('gui.keys.searchNav')],
    ...NAV.map(n => [['g', n.go], t('gui.keys.go', { tab: t(n.key) })] as [string[], string]),
    [['j', 'k'], t('gui.keys.changesMove')],
    [['x'], t('gui.keys.changesSeen')],
    [['?'], t('gui.keys.help')],
  ];
  return (
    <>
      <button class="keys-open" title={t('gui.keys.title')} aria-label={t('gui.keys.title')} onClick={() => setOpen(o => !o)}>?</button>
      {open && (
        <div class="keys-backdrop" onClick={e => e.target === e.currentTarget && setOpen(false)}>
          <div class="keys card" role="dialog" aria-modal="true" aria-labelledby="keys-title" onKeyDown={e => {
            // 대화 상자 안에서 Tab이 밖으로 나가지 않게 한다 (버튼이 하나뿐이다)
            if (e.key === 'Tab') e.preventDefault();
          }}>
            <h2 id="keys-title">{t('gui.keys.title')}</h2>
            <table>
              <tbody>
                {rows.map(([keys, label]) => (
                  <tr key={label}>
                    <td class="keys-combo">{keys.map((k, i) => <Fragment key={k}>{i > 0 && ' '}<kbd>{k}</kbd></Fragment>)}</td>
                    <td>{label}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p class="muted small">{t('gui.keys.note')}</p>
            <button ref={close} onClick={() => setOpen(false)}>{t('gui.keys.close')}</button>
          </div>
        </div>
      )}
    </>
  );
}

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
  const [termHits, setTermHits] = useState<TermHit[]>([]);
  const [recordHits, setRecordHits] = useState<RecordHit[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  // 지금 목록이 어느 검색어의 답인가. 답이 오기 전에 Enter를 누르면 옛 검색어의 결과로 가지 않고 답을 기다린다
  const [answered, setAnswered] = useState('');
  const entered = useRef('');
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
      setTermHits([]);
      setRecordHits([]);
      setAnswered('');
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      Promise.all([
        get<DocHit[]>(`search?q=${enc(q)}`).catch(() => []),
        get<TermHit[]>(`search/terms?q=${enc(q)}`).catch(() => []),
        get<CodeHit[]>(`search/code?q=${enc(q)}`).catch(() => []),
        get<RecordHit[]>(`search/records?q=${enc(q)}`).catch(() => []),
      ]).then(([h, terms, c, records]) => {
        if (!alive) return;
        setHits(h);
        setTermHits(terms);
        setCodeHits(c);
        setRecordHits(records);
        setActive(0);
        setAnswered(q);
      });
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [q]);
  // 화살표로 고른 결과가 목록 아래로 넘어가면 보이게 민다
  const results = useRef<HTMLUListElement>(null);
  useEffect(() => results.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }), [active, hits, open]);
  // 용어는 그 코드의 자리로 간다 (용어집 표의 행과 같다). 코드를 못 찾는 용어는 용어집으로
  const termHref = (x: TermHit) => (x.location ? codeHref(x.location.path, x.location.symbol) : '#/glossary');
  const groups: { id: string; title: string; items: { key: string; href: string; body: ComponentChildren }[] }[] = [
    {
      id: 'docs',
      title: t('gui.search.docs'),
      items: hits.map(h => ({
        key: h.id,
        href: `#/docs/${enc(h.id)}`,
        body: (
          <>
            <div class={RETIRED.has(h.status) ? 'faded' : ''}>
              <Badge kind="type" value={h.type} /> <span class="doc-id">{h.id}</span> {codeText(h.title)}
              {!['accepted', 'open'].includes(h.status) && <> <Badge kind="status" value={h.status} /></>}
            </div>
            <div class="muted small"><Snippet text={h.snippet} /></div>
            {h.via && <div class="muted small">{t('gui.search.via', { terms: h.via.join(', ') })}</div>}
            {h.alias && <div class="muted small">{t('gui.search.alias', { aliases: h.alias.join(', ') })}</div>}
          </>
        ),
      })),
    },
    {
      id: 'terms',
      title: t('gui.search.terms'),
      items: termHits.map(x => ({
        key: `term:${x.code}`,
        href: termHref(x),
        body: (
          <>
            <div>
              <strong>{x.term}</strong> <code>{x.code}</code>
              {x.aliases?.length ? <span class="muted small"> · {x.aliases.join(', ')}</span> : null}
            </div>
            <div class="muted small sym-doc">{codeText(x.def)}</div>
          </>
        ),
      })),
    },
    {
      id: 'code',
      title: t('gui.search.code'),
      items: codeHits.map(c => ({
        key: `${c.path}#${c.symbol ?? ''}:${c.line ?? ''}`,
        href: codeHref(c.path, c.symbol),
        body: (
          <>
            <div>
              <span class="muted small">{c.kind}</span> <code>{c.symbol ?? c.path}</code>
              {c.symbol && <span class="muted small"> · {c.path}{c.line ? `:${c.line}` : ''}</span>}
            </div>
            {c.doc && <div class="muted small sym-doc">{codeText(c.doc)}</div>}
          </>
        ),
      })),
    },
    {
      id: 'records',
      title: t('gui.search.records'),
      items: recordHits.map(r => ({
        key: r.id,
        href: r.kind === 'report' ? `#/reports/${enc(r.id)}` : `#/work/${enc(r.id)}`,
        body: (
          <div class="sym-doc">
            <span class="doc-id">{r.id}</span> {r.title} {r.status && r.status !== 'open' && <Badge kind="status" value={r.status} />}
          </div>
        ),
      })),
    },
  ];
  // 파일·심볼 이름이나 요청·보고서 번호를 그대로 쳤으면 그것을 맨 앞에 둔다. 언급한 문서 수십 개 뒤에 묻히지 않게
  const asked = q.trim();
  const named = (c: CodeHit) => [c.symbol, c.symbol ? `${c.path}#${c.symbol}` : c.path].some(x => x === asked || x?.endsWith(`/${asked}`));
  const lead = recordHits.some(r => r.id.toLowerCase() === asked.toLowerCase()) ? 'records' : codeHits.some(named) ? 'code' : 'docs';
  const shown = groups.filter(g => g.items.length).sort((x, y) => Number(y.id === lead) - Number(x.id === lead));
  const grep = asked.length >= 2 ? `#/grep/${enc(asked)}` : null;
  const found = shown.flatMap(g => g.items.map(x => x.href));
  const hrefs = answered === q ? [...found, ...(grep ? [grep] : [])] : [];
  const go = (href: string) => {
    entered.current = '';
    location.hash = href;
    setOpen(false);
    setQ('');
    input.current?.blur();
  };
  useEffect(() => {
    if (entered.current && entered.current === answered && hrefs[0]) go(hrefs[0]);
  }, [answered]);
  return (
    <div class="search">
      <input
        ref={input}
        type="search"
        aria-controls="search-results"
        aria-activedescendant={open && hrefs.length > 0 ? `search-${active}` : undefined}
        aria-label={t('gui.search.label')}
        placeholder={t('gui.search.placeholder')}
        value={q}
        onInput={e => {
          entered.current = '';
          setQ((e.target as HTMLInputElement).value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={e => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive(i => Math.min(i + 1, Math.max(0, hrefs.length - 1)));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive(i => Math.max(i - 1, 0));
          } else if (e.key === 'Enter') {
            if (hrefs[active]) go(hrefs[active]!);
            else if (answered !== q) entered.current = q;
          } else if (e.key === 'Escape') {
            setOpen(false);
            input.current?.blur();
          }
        }}
      />
      {open && q.trim() && (
        <ul class="search-results" id="search-results" role="listbox" ref={results}>
          {found.length === 0 && <li class="muted small" role="presentation">{t(answered === q ? 'gui.search.none' : 'gui.loading')}</li>}
          {shown.map((g, gi) => {
            const from = shown.slice(0, gi).reduce((n, x) => n + x.items.length, 0);
            return [
              // 문서만 있거나 문서가 맨 앞이면 머리글이 없어도 알아본다
              !(g.id === 'docs' && gi === 0) && <li key={`group:${g.id}`} class="search-group muted small" role="presentation">{g.title}</li>,
              ...g.items.map((x, k) => {
                const i = from + k;
                return (
                  <li
                    key={x.key}
                    role="option"
                    id={`search-${i}`}
                    aria-selected={i === active}
                    class={i === active ? 'active' : ''}
                    onMouseDown={e => {
                      e.preventDefault();
                      go(x.href);
                    }}
                  >
                    {x.body}
                  </li>
                );
              }),
            ];
          })}
          {grep && (
            <li
              class={`search-grep small${active === found.length && hrefs.length > 0 ? ' active' : ''}`}
              role="option"
              id={`search-${found.length}`}
              aria-selected={active === found.length && hrefs.length > 0}
              onMouseDown={e => { e.preventDefault(); go(grep); }}
            >
              {t('gui.grep.fromBox', { q: asked })}
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

/** 코드 본문 검색 결과: 파일별로 묶어 줄 번호와 그 줄을 보이고, 줄을 누르면 코드 탭의 그 줄로 간다 */
/** 본문 검색 주소. 범위·낱말·대소문자는 주소에 두어 다음 검색에도 이어지고 링크로 나눌 수 있다 */
function grepHref(q: string, o: { path: string; word: boolean; caseSensitive: boolean }): string {
  const params = new URLSearchParams();
  if (o.path) params.set('path', o.path);
  if (o.word) params.set('word', '1');
  if (o.caseSensitive) params.set('case', '1');
  const rest = params.toString();
  return `#/grep/${enc(q)}${rest ? `?${rest}` : ''}`;
}

/** 심볼 하나 중심의 호출 그래프 페이지. 왼쪽은 부르는 쪽, 오른쪽은 불리는 쪽이고 노드마다 그 방향으로 펼친다 */
function CallGraphPage({ path, symbol }: { path: string; symbol: string }) {
  const { data, error, missing, reload } = useLoad(() => get<CallNeighbors>(`call-graph?path=${enc(path)}&symbol=${enc(symbol)}`), [path, symbol]);
  const title = data?.center.term ?? symbol;
  return (
    <>
      {/* 심볼 자리에서 "크게 보기"로 왔으면 뒤로 가야 보던 심볼·스크롤·고른 보기가 그대로다. 주소로 바로 왔으면 그 심볼의 코드로 간다 */}
      <p class="small">
        {navDepth > 0
          ? <button type="button" class="ghost-link" onClick={() => history.back()}>{t('gui.calls.back')}</button>
          : <a class="ghost-link" href={codeHref(path, symbol)}>{t('gui.calls.toCode')}</a>}
      </p>
      <h1>{t('gui.calls.title', { name: title })}</h1>
      <p class="muted small"><code>{path}#{symbol}</code></p>
      {!data ? (
        missing ? <><p>{t('gui.code.noSuchSymbol', { name: symbol })}</p><MovedTo target={`${path}#${symbol}`} /></>
        : error ? <Loading error={error} retry={reload} /> : <p class="muted small">{t('gui.code.usagesLoading')}</p>
      ) : (
        <CallGraphBody data={data} path={path} symbol={symbol} inline={false} />
      )}
    </>
  );
}

/** 심볼 자리(블록 아래·상세 칸)에 펼치는 호출 그래프. 넓게 보려면 전용 페이지로 간다 */
function CallGraphInline({ path, symbol }: { path: string; symbol: string }) {
  const { data, error, reload } = useLoad(() => get<CallNeighbors>(`call-graph?path=${enc(path)}&symbol=${enc(symbol)}`), [path, symbol]);
  if (!data) return error ? <Loading error={error} retry={reload} /> : <p class="muted small">{t('gui.code.usagesLoading')}</p>;
  return <CallGraphBody data={data} path={path} symbol={symbol} inline />;
}

function CallGraphBody({ data, path, symbol, inline }: { data: CallNeighbors; path: string; symbol: string; inline: boolean }) {
  const [unconfirmed, setUnconfirmed] = useViewState('calls.unconfirmed', false);
  const [other, setOther] = useViewState('calls.other', false);
  const filters = useMemo(() => ({ unconfirmed, other }), [unconfirmed, other]);
  const labels = useMemo<CallGraphLabels>(
    () => ({
      expand: t('gui.calls.expand'),
      collapse: t('gui.calls.collapse'),
      loading: t('gui.code.usagesLoading'),
      failed: t('gui.calls.failed'),
      docs: n => t('gui.calls.docs', { n }),
      more: n => t('gui.calls.more', { n }),
      edge: (from, to, lines, confirmed) => t(confirmed ? 'gui.calls.edge' : 'gui.calls.edgeUnconfirmed', { from, to, lines }),
    }),
    [],
  );
  if (!data.supported) return <p class="muted small">{t('gui.calls.unsupported')}</p>;
  // 숨긴 것이 있다고 알리지 않으면, 불리는 함수가 아무도 안 부르는 함수로 보인다
  const hidden = (links: CallNeighbors['callers'], more: number) => {
    const n = links.filter(l => l.node.callable && !l.confirmed).length;
    return n && n + more;
  };
  const [callersHidden, calleesHidden] = [hidden(data.callers, data.callersMore.callable), hidden(data.callees, data.calleesMore.callable)];
  return (
    <>
      {inline ? <p class="small cg-inline-top"><span class="muted">{t('gui.calls.hintShort')}</span> <a href={callsHref(path, symbol)}>{t('gui.calls.enlarge')}</a></p> : <p class="muted small">{t('gui.calls.hint')}</p>}
      <div class="grep-opts small">
        <label><input type="checkbox" checked={unconfirmed} onChange={e => setUnconfirmed((e.target as HTMLInputElement).checked)} /> {t('gui.calls.showUnconfirmed')}{callersHidden + calleesHidden > 0 && <span class="muted"> {t('gui.calls.hiddenCount', { callers: callersHidden, callees: calleesHidden })}</span>}</label>
        <label><input type="checkbox" checked={other} onChange={e => setOther((e.target as HTMLInputElement).checked)} /> {t('gui.calls.showOther')}</label>
      </div>
      {data.topLevel > 0 && <p class="muted small">{t('gui.calls.topLevel', { n: data.topLevel })}</p>}
      {data.truncated && <p class="muted small">{t('gui.calls.truncated')}</p>}
      <CallGraphView key={`${path}#${symbol}`} initial={data} filters={filters} labels={labels} />
    </>
  );
}

/** 파일 하나에서 처음에 보이는 줄 수. 한 파일이 수십 줄이면 다음 파일이 화면 밖으로 밀린다 */
const GREP_LINES_SHOWN = 8;
function GrepFile({ path, hits, about, mark }: { path: string; hits: TextSearch['hits']; about: string[] | undefined; mark: (h: TextSearch['hits'][number]) => ComponentChildren }) {
  const [all, setAll] = useViewState(`grep.all.${path}`, false);
  const shown = all ? hits : hits.slice(0, GREP_LINES_SHOWN);
  return (
    <section class="grep-file">
      <h3><a href={codeHref(path)}><code>{path}</code></a> <span class="count">{hits.length}</span>{about && <span class="grep-about muted small">{about.join(' · ')}</span>}</h3>
      <ul class="plain grep-lines">
        {shown.map(h => (
          <li key={h.line}>
            <a href={`${codeHref(path)}#@${h.line}`}><span class="grep-no">{h.line}</span><code>{mark(h)}</code>{h.inside && <span class="grep-inside muted small">{t('gui.code.usageInside', { name: h.inside })}</span>}</a>
          </li>
        ))}
      </ul>
      {hits.length > GREP_LINES_SHOWN && <button class="usage-toggle inline grep-more" aria-expanded={all} onClick={() => setAll(v => !v)}>{all ? t('gui.code.depsHide') : t('gui.grep.moreLines', { count: hits.length - GREP_LINES_SHOWN })}</button>}
    </section>
  );
}

function GrepPage({ query, options }: { query: string; options: URLSearchParams }) {
  const [q, setQ] = useState(query);
  const path = options.get('path') ?? '';
  const word = options.get('word') === '1';
  const caseSensitive = options.get('case') === '1';
  // 범위 칸은 찾기를 누를 때 반영한다
  const [pathDraft, setPathDraft] = useState(path);
  const opts = `&path=${enc(path)}${word ? '&word=1' : ''}${caseSensitive ? '&case=1' : ''}`;
  const go = (next: Partial<{ q: string; path: string; word: boolean; caseSensitive: boolean }>) => {
    const target = next.q ?? query;
    if (target.trim()) location.hash = grepHref(target.trim(), { path, word, caseSensitive, ...next });
  };
  const { data, error, reload } = useLoad(() => (query.trim().length >= 2 ? get<TextSearch>(`search/text?q=${enc(query)}${opts}`) : Promise.resolve(null)), [query, opts]);
  const groups = new Map<string, TextSearch['hits']>();
  for (const h of data?.hits ?? []) groups.set(h.path, [...(groups.get(h.path) ?? []), h]);
  const len = query.trim().length;
  const mark = (h: TextSearch['hits'][number]) =>
    h.at < 0 || h.at + len > h.text.length ? h.text : <>{h.text.slice(0, h.at)}<mark>{h.text.slice(h.at, h.at + len)}</mark>{h.text.slice(h.at + len)}</>;
  const submit = (e: Event) => {
    e.preventDefault();
    go({ q, path: pathDraft.trim().replace(/^\/+|\/+$/g, '') });
  };
  return (
    <>
      <h1>{t('gui.grep.title')}</h1>
      <form class="grep-form" onSubmit={submit}>
        <input type="search" value={q} aria-label={t('gui.grep.title')} onInput={e => setQ((e.target as HTMLInputElement).value)} />{' '}
        <button type="submit" class="primary">{t('gui.grep.go')}</button>
        <div class="grep-opts small">
          <label>{t('gui.grep.path')} <input class="grep-path" value={pathDraft} placeholder="src/web" onInput={e => setPathDraft((e.target as HTMLInputElement).value)} /></label>
          <label><input type="checkbox" checked={word} onChange={e => go({ word: (e.target as HTMLInputElement).checked })} /> {t('gui.grep.word')}</label>
          <label><input type="checkbox" checked={caseSensitive} onChange={e => go({ caseSensitive: (e.target as HTMLInputElement).checked })} /> {t('gui.grep.case')}</label>
        </div>
      </form>
      <p class="muted small">{t('gui.grep.hint')}</p>
      {query.trim().length < 2 ? null : !data ? <Loading error={error} retry={reload} /> : (
        <>
          <p class="small">{t('gui.grep.summary', { lines: data.hits.length, files: data.files, scanned: data.scanned })}{data.more && <> · <strong>{t('gui.grep.more')}</strong></>}</p>
          {data.hits.length === 0 ? <p class="muted">{t('gui.search.none')}</p> : (
            [...groups].map(([path, hits]) => <GrepFile key={`${path}|${query}`} path={path} hits={hits} about={data.about[path]} mark={mark} />)
          )}
        </>
      )}
    </>
  );
}

/** 주소의 퍼센트 인코딩을 푼다. 사람이 고친 주소의 잘못된 인코딩(%E0 등)으로 화면 전체가 깨지지 않게, 못 풀면 그대로 둔다 */
const decode = (part: string): string => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

/** 용어집을 불러와 모든 Markdown과 코드 화면에 넣는다. 위키가 바뀌면(wiki_term) 다시 불러온다 */
function useGlossary(): GlossaryView {
  const { data } = useLoad(() => get<GlossaryItem[]>('glossary'), []);
  const [view, setView] = useState<GlossaryView>({ terms: new Map(), gotoLabel: '', markLabels: { old: t('gui.code.markOld'), ext: t('gui.code.markExt') } });
  useEffect(() => {
    if (data) setView({ terms: new Map(data.map(i => [i.code, i])), gotoLabel: t('gui.term.gotoCode'), markLabels: { old: t('gui.code.markOld'), ext: t('gui.code.markExt') } });
  }, [data]);
  return view;
}

/** 코드 이름 옆에 붙이는 용어 (코드 탭 심볼 행). 완전한 이름이 같거나, 구분자 없는 용어는 마지막 이름이 같으면 붙인다 */
function SymbolTerm({ qualifiedName, name }: { qualifiedName: string; name: string }) {
  const glossary = useContext(GlossaryContext);
  const item = glossary.terms.get(qualifiedName) ?? glossary.terms.get(name);
  return item ? <span class="sym-term"><TermText item={item} gotoLabel={glossary.gotoLabel} /></span> : null;
}

/** 설정 화면: 실행기 켜기·끄기와 API 키 보관. 키 값은 보내기만 하고 받아 오지 않으며, 보낸 뒤 입력칸을 비운다 */
function SettingsPage() {
  const [s, setS] = useState<LlmSettings | null>(null);
  const [language, setLanguage] = useState<LanguageSettings | null>(null);
  // at: 결과 문구를 그 동작을 누른 칸 아래에 보인다
  const [state, setState] = useState<{ busy: boolean; at?: string; error?: string; note?: string }>({ busy: false });
  const [consent, setConsent] = useState(false);
  const [key, setKey] = useState('');
  const [models, setModels] = useState<LlmModels | null>(null);
  const reload = () => get<LlmSettings>('settings').then(setS);
  // 키를 넣거나 지우면 쓸 수 있는 모델이 바뀌므로 다시 묻는다
  const loadModels = () => get<LlmModels>('settings/models').then(setModels, () => undefined);
  useEffect(() => {
    reload().catch((e: Error) => setState({ busy: false, error: e.message }));
    loadModels();
    get<LanguageSettings>('settings/language').then(setLanguage, () => undefined);
  }, []);
  // 화면 문구는 처음 열 때 받아 오므로, 언어를 바꾸면 페이지를 새로 연다
  const changeLanguage = (value: string) => {
    setState({ busy: true, at: 'settings/language' });
    post('settings/language', { language: value })
      .then(() => location.reload())
      .catch((e: Error) => setState({ busy: false, at: 'settings/language', error: e.message }));
  };
  const act = (path: string, body: Record<string, unknown>, note?: (r: { model?: string }) => string) => {
    setState({ busy: true, at: path });
    post<{ model?: string }>(path, body)
      .then(r => reload().then(() => (path === 'settings/key' && loadModels(), setState({ busy: false, at: path, ...(note && { note: note(r) }) }))))
      .catch((e: Error) => setState({ busy: false, at: path, error: e.message }));
  };
  const result = (path: string) =>
    state.at === path && (
      <>
        {state.note && <p class="small">{state.note}</p>}
        {state.error && <p class="error small">{state.error}</p>}
      </>
    );
  if (!s) return state.error ? <p class="error">{state.error}</p> : <p class="muted">{t('gui.loading')}</p>;
  const on = s.provider !== 'none';
  const secure = s.key.secureAvailable;
  // 설정에 적힌 모델이 목록에 없어도(옛 모델·조회 실패) 선택지로 보인다
  const choices = [...(models?.models ?? [])];
  if (s.configuredModel && !choices.some(m => m.id === s.configuredModel)) choices.push({ id: s.configuredModel, name: s.configuredModel });
  return (
    <div class="settings">
      <h1>{t('gui.settings.title')}</h1>
      {language && (
        <section class="card">
          <h2>{t('gui.settings.language')}</h2>
          <p class="muted small">{t('gui.settings.languageHint')}</p>
          <select disabled={state.busy} value={language.setting} aria-label={t('gui.settings.language')} onChange={e => changeLanguage(e.currentTarget.value)}>
            <option value="auto">{t('gui.settings.languageAuto')}</option>
            <option value="ko">한국어</option>
            <option value="en">English</option>
          </select>
          {language.env && <p class="small settings-warn">{t('gui.settings.languageEnv', { lang: language.env })}</p>}
          {result('settings/language')}
        </section>
      )}
      <UpdatePanel t={t} subscribe={onUpdateEvent} />
      <section class="card">
        <h2>{t('gui.settings.llm')}</h2>
        <p class="muted small">{t('gui.settings.llmHint')}</p>
        <p>{on ? t('gui.settings.llmOn', { model: s.model, effort: s.effort }) : t('gui.settings.llmOff')}</p>
        {on ? (
          <button disabled={state.busy} onClick={() => act('settings/llm', { provider: 'none' })}>{t('gui.settings.turnOff')}</button>
        ) : consent ? (
          <div>
            <p class="small settings-warn">{t('gui.settings.consent')}</p>
            <div class="buttons">
              <button class="primary" disabled={state.busy} onClick={() => (setConsent(false), act('settings/llm', { provider: 'claude' }))}>{t('gui.settings.consentYes')}</button>
              <button onClick={() => setConsent(false)}>{t('gui.action.cancel')}</button>
            </div>
          </div>
        ) : (
          <button disabled={state.busy} onClick={() => setConsent(true)}>{t('gui.settings.turnOn')}</button>
        )}
        {result('settings/llm')}
        <div class="settings-row">
          <label>
            {t('gui.settings.model')}{' '}
            <select disabled={state.busy} value={s.configuredModel} onChange={e => act('settings/model', { model: e.currentTarget.value })}>
              <option value="">{t('gui.settings.modelDefault', { model: s.defaultModel })}</option>
              {choices.map(m => <option key={m.id} value={m.id}>{m.name === m.id ? m.id : `${m.name} (${m.id})`}</option>)}
            </select>
          </label>{' '}
          <label title={t('gui.settings.effortHint')}>
            {t('gui.settings.effort')}{' '}
            <select disabled={state.busy} value={s.effort} onChange={e => act('settings/model', { effort: e.currentTarget.value })}>
              {['low', 'medium', 'high'].map(v => <option key={v} value={v}>{v}</option>)}
            </select>
          </label>
        </div>
        {models?.source === 'builtin' && models.error && <p class="muted small">{t('gui.settings.modelsBuiltin', { error: models.error })}</p>}
        {result('settings/model')}
      </section>
      <section class="card">
        <h2>{t('gui.settings.key')}</h2>
        <p class="muted small">{t('gui.settings.keyHint')}</p>
        <p>
          {s.key.stored ? t('gui.settings.keyStored', { last4: s.key.last4 ?? '', backend: t(`llm.backend.${s.key.backend}`) }) : t('gui.settings.keyNone')}
          {s.key.stored && <> <button disabled={state.busy} onClick={() => act('settings/key', { action: 'remove' })}>{t('gui.settings.keyRemove')}</button></>}
        </p>
        {s.key.env && <p class="small settings-warn">{t('gui.settings.keyEnv', { name: s.key.env })}</p>}
        {s.key.endpoint && <p class="small settings-warn">{t('gui.settings.endpoint', { url: s.key.endpoint })}</p>}
        {!secure && <p class="small settings-warn">{s.key.secureProblem ? t('gui.settings.keyNoKeyring', { detail: s.key.secureProblem }) : t('gui.settings.keyNoSecure')}</p>}
        <form
          onSubmit={e => {
            e.preventDefault();
            const value = key;
            setKey('');
            act('settings/key', { key: value, allowPlaintext: !secure });
          }}
        >
          <input type="password" autocomplete="off" spellcheck={false} value={key} aria-label={t('gui.settings.key')} onInput={e => setKey(e.currentTarget.value)} />{' '}
          <button class={secure ? 'primary' : ''} type="submit" disabled={state.busy || !key.trim()} title={key.trim() ? '' : t('gui.settings.keyEmpty')}>{t(secure ? 'gui.settings.keySave' : 'gui.settings.keyPlain')}</button>
        </form>
        {result('settings/key')}
      </section>
      <section class="card">
        <button disabled={state.busy} onClick={() => act('settings/check', {}, r => t('gui.settings.checkOk', { model: r.model ?? '' }))}>{t('gui.settings.check')}</button>
        <span class="muted small"> {t('gui.settings.checkHint')}</span>
        {result('settings/check')}
      </section>
    </div>
  );
}

function App() {
  const glossary = useGlossary();
  const hash = useHash();
  // 문서 주소 뒤의 '#절'은 [[ID#절]] 링크가 붙인다 (docHref)
  const doc = /^#\/docs\/([^#]+)(?:#(.*))?$/.exec(hash);
  const code = /^#\/code(?:\/([^#]*))?(?:#(.*))?$/.exec(hash);
  const todo = /^#\/review(?:\/(\w+))?$/.exec(hash);
  const recent = /^#\/recent(?:\/(\w+))?$/.exec(hash);
  const grep = /^#\/grep(?:\/([^#]*))?$/.exec(hash);
  // 호출 그래프: '#/calls/경로#심볼' (코드 탭의 한 화면)
  const calls = /^#\/calls\/([^#]+)#(.+)$/.exec(hash);
  const report = /^#\/reports\/([^/#]+)$/.exec(hash);
  const work = /^#\/work(?:\/([\w-]+))?$/.exec(hash);
  const structure = /^#\/structure(?:\/(graph|deps|packages))?$/.exec(hash);
  // 관계 그래프 뒤에 문서 ID가 붙으면 그 문서를 가운데 둔 보기
  const relation = /^#\/structure\/graph\/([^/#]+)$/.exec(hash);
  const codePath = code ? (code[1] ?? '').split('/').map(decode).join('/') : '';
  // 예전 주소(제안함)는 검토 탭의 그 목록으로 보낸다. 할 일 탭(#/todo)과 요청은 아래 효과에서 새 주소로 바꾼다
  const legacy = hash === '#/proposals' ? 'proposals' : null;
  // key: 다른 문서로 옮기면 펼침 상태(더 보기·대체 접기)를 새로 시작한다
  const page = doc ? <DocPage key={decode(doc[1]!)} id={decode(doc[1]!)} section={doc[2] ? decode(doc[2]) : null} />
    // 파일마다 새로 만든다: 소스를 펼친 상태와 강조한 줄이 다른 파일로 넘어가지 않게
    : code ? <CodePage key={codePath} path={codePath} symbol={code[2] ? decode(code[2]) : null} />
    : todo || legacy ? <TodoPage focus={todo?.[1] ?? legacy} />
    // 다른 요청으로 옮기면 그 요청이 든 접는 칸을 펼치도록 새로 만든다
    : work ? <WorkPage key={work[1]?.includes('-') ? work[1] : ''} focus={work[1] ?? null} />
    : recent ? <RecentTab kind={recent[1] ?? 'all'} />
    : calls ? <CallGraphPage key={hash} path={calls[1]!.split('/').map(decode).join('/')} symbol={decode(calls[2]!)} />
    : grep ? <GrepPage key={grep[1] ?? ''} query={decode((grep[1] ?? '').split('?')[0]!)} options={new URLSearchParams((grep[1] ?? '').split('?')[1] ?? '')} />
    : report ? <ReportPage id={decode(report[1]!)} />
    : hash === '#/docs' ? <Docs />
    : hash === '#/glossary' ? <><DocsTabs glossary /><GlossaryTable /></>
    : relation ? <RelationPage id={decode(relation[1]!)} />
    : structure ? <Structure view={(structure[1] ?? 'tree') as StructureView} />
    : hash === '#/decisions' ? <Decisions />
    : hash === '#/settings' ? <SettingsPage />
    : <Home />;
  // 예전 주소 '#/home/recent'(홈의 최근 바뀐 페이지 절)는 최근 탭으로 옮겼다. 보고서 목록은 작업 탭에 있다
  useEffect(() => {
    if (hash === '#/home/recent') replaceHash('#/recent/page');
    else if (hash === '#/reports' || hash === '#/recent/report') replaceHash('#/work/reports');
    // 할 일 탭은 검토(판정할 것)와 작업(요청·마일스톤)으로 나뉘었다 (DEC-082)
    else if (hash === '#/requests' || hash === '#/todo/requests') replaceHash('#/work');
    else if (/^#\/todo(\/\w+)?$/.test(hash)) replaceHash(hash.replace('#/todo', '#/review'));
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
  // 결정 문서는 "결정 목록으로"가 가는 결정 탭에 속한 것으로 보인다
  const current = doc ? (isDecisionId(decode(doc[1]!)) ? '#/decisions' : '#/docs') : code || calls || grep ? '#/code' : todo || legacy ? '#/review' : work || report ? '#/work' : recent ? '#/recent' : relation || structure ? '#/structure' : hash.startsWith('#/home') ? '#/' : hash === '#/glossary' ? '#/docs' : hash;
  // 좁은 화면에서는 탭 줄이 옆으로 밀린다. 지금 탭이 가려져 있으면 보이게 민다 (세로 스크롤은 건드리지 않는다)
  const tabs = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const row = tabs.current;
    const on = row?.querySelector<HTMLElement>('a.current');
    if (row && on && row.scrollWidth > row.clientWidth) row.scrollLeft = on.offsetLeft - row.offsetLeft - (row.clientWidth - on.offsetWidth) / 2;
  }, [current]);
  const tab = NAV.find(n => n.hash === current);
  // 문서와 보고서는 제목을 받은 뒤 그 화면이 다시 정한다
  const pageName = doc ? decode(doc[1]!) : report ? decode(report[1]!) : relation ? decode(relation[1]!) : structure?.[1] ? t(`gui.structure.${structure[1]}`) : codePath ? codePath : calls ? decode(calls[2]!) : grep ? t('gui.grep.title') : hash === '#/settings' ? t('gui.settings.title') : hash === '#/glossary' ? t('gui.docs.tab.glossary') : tab ? t(tab.key) : '';
  // 중심 보기는 받은 그래프로 문서 제목까지 스스로 붙인다. 여기서 번호만으로 덮지 않는다
  usePageTitle(relation ? undefined : tab?.hash === '#/' ? '' : pageName);
  // 탭 화면은 눈에 보이는 큰 제목이 없다. 화면 낭독기가 어느 화면인지 읽게 글자로만 둔다
  const ownHeading = doc || report || calls || grep || hash === '#/settings';
  // 없는 주소는 홈을 보이되, 말없이 바뀌어 헷갈리지 않게 알린다. 위 효과가 새 주소로 옮기는 예전 주소는 뺀다
  const unknown = page.type === Home && !/^(#\/?(home.*|todo.*|requests|reports|recent\/report)?)?$/.test(hash);
  return (
    <GlossaryContext.Provider value={glossary}>
      <nav ref={nav}>
        {/* 키보드로 쓰면 화면마다 상단 막대의 열세 곳을 지나야 본문에 닿는다. 초점을 받을 때만 보인다. '#main' 링크는 화면 주소로 읽혀 쓸 수 없다 */}
        <button class="skip-nav" onClick={() => document.querySelector('main')?.focus()}>{t('gui.skipNav')}</button>
        <span class="brand" title={t(devBuild ? 'gui.brand.dev' : 'gui.brand.release')}>
          <span class={devBuild ? 'brand-dev' : 'brand-release'}>Dev</span>Wiki
        </span>
        {hubUrl ? (
          <a class="project hub-link" href={hubUrl} title={t('gui.hubLinkTitle')}>
            {t('gui.hubLink')} <span class="muted">· {PROJECT.name}</span>
          </a>
        ) : hubAvailable ? (
          <ProjectMenu />
        ) : (
          PROJECT.name && (
            <span class="project" title={t('gui.project', { root: PROJECT.root })}>
              {PROJECT.name}
            </span>
          )
        )}
        <span class="nav-tabs" ref={tabs}>
          {NAV.map(n => <a key={n.hash} href={n.hash} class={current === n.hash ? 'current' : ''} aria-current={current === n.hash ? 'page' : undefined}>{t(n.key)}</a>)}
        </span>
        <Shortcuts />
        <span class="nav-end">
        <SearchBox />
        <RefreshButton scope={doc ? { doc: decode(doc[1]!) } : code && codePath ? { code: codePath } : calls ? { code: calls[1]!.split('/').map(decode).join('/') } : null} />
        <a href="#/settings" class={current === '#/settings' ? 'nav-settings current' : 'nav-settings'} title={t('gui.settings.open')} aria-label={t('gui.settings.open')}>⚙</a>
        <UpdateBadge t={t} href="#/settings" subscribe={onUpdateEvent} />
        </span>
        <ScanBanner />
        <OfflineBanner />
      </nav>
      {/* 본문 앞에 두어야 키보드로도 본문을 다 지나기 전에 닿는다 */}
      <PageOutline root={mainEl} label={t('gui.page.toc')} topLabel={t('gui.page.top')} />
      <main tabIndex={-1} class={doc ? 'page wide' : 'page'}>{!ownHeading && <h1 class="sr-only">{pageName}</h1>}{unknown && <p class="notice warn">{t('gui.unknownPage', { hash })}</p>}{page}</main>
      <ActionNotice />
    </GlossaryContext.Provider>
  );
}

/** 이 GUI가 보여주는 프로젝트 (서버가 페이지에 심는다). 여러 프로젝트의 GUI를 함께 띄울 때 가리는 표시다 */
const projectMeta = document.querySelector('meta[name="devwiki-project"]');
const PROJECT = { name: projectMeta?.getAttribute('content') ?? '', root: projectMeta?.getAttribute('data-root') ?? '' };

/** 페이지 목차가 제목을 읽는 본문. App은 한 번만 그려지므로 고정된 함수로 넘긴다 */
const mainEl = () => document.querySelector('main');

const root = document.getElementById('app')!;
get<{ lang: string; messages: Record<string, string>; hub?: boolean; source?: boolean; hubUrl?: string; llm?: boolean }>('messages').then(
  ({ lang, messages: loaded, hub, source, hubUrl: remoteHub, llm }) => {
    messages = loaded;
    setUnreachableText(t('gui.unreachable'));
    llmOn = llm === true;
    hubAvailable = hub === true;
    hubUrl = remoteHub ?? '';
    devBuild = source === true;
    document.documentElement.lang = lang;
    render(<App />, root);
    if (startAtTop) scrollToPageTop();
  },
  (e: Error) => {
    root.textContent = e.message;
  },
);
