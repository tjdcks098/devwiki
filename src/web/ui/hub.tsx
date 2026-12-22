// 허브 화면: 사용자 전체 프로젝트 목록에서 하나를 골라 같은 창에서 그 프로젝트 GUI로 간다.
// 상단 막대는 프로젝트 화면과 같은 모양이고, ⚙ 설정(#settings)에 언어와 업데이트를 둔다. 프로젝트는 위의 두 버튼이 여는 추가 창으로 넣는다.
import { render, type ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { errorKey, format, get, post, reloadIfServerRestarted, setUnreachableText, type ProjectItem, dateLocale } from './api.ts';
import './style.css';
import { UpdateBadge, UpdatePanel } from './update.tsx';

interface HubProject extends ProjectItem {
  port: number;
  remoteVersion?: string;
}

interface LanguageSettings {
  setting: 'auto' | 'ko' | 'en';
  lang: 'ko' | 'en';
  env?: 'ko' | 'en';
}

let messages: Record<string, string> = {};
// 허브 화면은 SSE 연결을 Hub 안에서 하나 연다. 업데이트 칸·표시는 여기에 구독한다
const updateListeners = new Set<() => void>();
const onUpdateEvent = (fn: () => void) => {
  updateListeners.add(fn);
  return () => void updateListeners.delete(fn);
};
const t = (key: string, params: Record<string, string | number> = {}) => format(messages, key, params);

const useHash = () => {
  const [hash, setHash] = useState(location.hash);
  useEffect(() => {
    const on = () => setHash(location.hash);
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return hash;
};

function Hub() {
  const hash = useHash();
  const settings = hash === '#settings';
  useEffect(() => {
    // 이 연결이 하나라도 있으면 허브 서버가 유휴 종료하지 않는다
    const events = new EventSource('/api/events');
    events.addEventListener('update', () => {
      for (const l of updateListeners) l();
    });
    let opened = false;
    events.addEventListener('open', () => {
      const again = opened;
      opened = true;
      void reloadIfServerRestarted().then(reloaded => {
        if (again && !reloaded) for (const l of reconnectListeners) l();
      });
    });
    return () => events.close();
  }, []);
  return (
    <>
      <nav>
        <span class="brand">
          <span class="brand-release">Dev</span>Wiki
        </span>
        <a class={`project hub-link${settings ? '' : ' current'}`} href="#">
          {t('hub.title')}
        </a>
        <span class="nav-end">
          <a href="#settings" class={settings ? 'nav-settings current' : 'nav-settings'} title={t('hub.settings')} aria-label={t('hub.settings')}>
            ⚙
          </a>
          <UpdateBadge t={t} href="#settings" subscribe={onUpdateEvent} />
        </span>
      </nav>
      <main class="hub">{settings ? <SettingsPage /> : <ProjectsPage />}</main>
    </>
  );
}

// SSE가 다시 이어지면(서버는 그대로) 목록의 실행 상태를 새로 읽는다
const reconnectListeners = new Set<() => void>();

type Note = { ok: boolean; text: string };

function ProjectsPage() {
  const [projects, setProjects] = useState<HubProject[] | null>(null);
  const [version, setVersion] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [restarting, setRestarting] = useState<string | null>(null);
  const [note, setNote] = useState<Note | null>(null);
  const [adding, setAdding] = useState<'local' | 'remote' | null>(null);
  const load = () => get<{ version: string; projects: HubProject[] }>('projects').then(r => (setVersion(r.version), setProjects(r.projects)), (e: Error) => setNote({ ok: false, text: e.message }));
  useEffect(() => {
    void load();
    reconnectListeners.add(load);
    // 다른 프로젝트 창을 닫고 돌아오면 실행 상태가 바뀌었을 수 있다
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);
    return () => {
      reconnectListeners.delete(load);
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  const open = (p: HubProject, newWindow: boolean) => {
    setBusy(p.root);
    setNote(null);
    post<{ url: string; newWindow: boolean }>('open', { root: p.root, newWindow }).then(
      r => {
        if (!r.newWindow) return location.assign(r.url);
        // 새 창은 서버가 열었다. 이 창은 목록에 남는다
        setBusy(null);
        void load();
      },
      (e: Error) => {
        setBusy(null);
        setNote({ ok: false, text: t('hub.failed', { error: e.message }) });
      },
    );
  };
  const restart = (p: HubProject) => {
    setBusy(p.root);
    setRestarting(p.root);
    setNote(null);
    post<{ url: string; version: string | null }>('restart', { root: p.root }).then(
      r => {
        setBusy(null);
        setRestarting(null);
        setNote({ ok: true, text: t('hub.restarted', { name: p.name, version: r.version ?? '?' }) });
        void load();
      },
      (e: Error) => {
        setBusy(null);
        setRestarting(null);
        setNote({ ok: false, text: t('hub.failed', { error: e.message }) });
      },
    );
  };
  const remove = (p: HubProject) => {
    if (!confirm(t('hub.removeConfirm', { name: p.name }))) return;
    post('remove', { root: p.root }).then(() => load(), (e: Error) => setNote({ ok: false, text: t('hub.failed', { error: e.message }) }));
  };
  const added = (text: string) => {
    setAdding(null);
    setNote({ ok: true, text });
    void load();
  };
  const addButtons = (
    <div class="hub-add">
      <button class="primary" onClick={() => setAdding('local')}>
        + {t('hub.addLocal')}
      </button>
      <button onClick={() => setAdding('remote')}>+ {t('hub.addRemote')}</button>
    </div>
  );

  return (
    <>
      <header class="hub-head">
        <div>
          <h1>{t('hub.listTitle')}</h1>
          <p class="muted small">
            {projects && projects.length > 0 ? `${t('hub.summary', { count: projects.length, running: projects.filter(p => p.running).length })} · ` : ''}
            {t('hub.intro')}
          </p>
        </div>
        {projects && projects.length > 0 && addButtons}
      </header>
      {note && (
        <p class={note.ok ? 'hub-note hub-ok' : 'hub-note hub-error'}>
          {note.text}{' '}
          <button type="button" class="hub-note-close" aria-label={t('hub.cancel')} onClick={() => setNote(null)}>
            ×
          </button>
        </p>
      )}
      {projects?.length === 0 && (
        <section class="card hub-empty">
          <h2>{t('hub.emptyTitle')}</h2>
          <p class="muted">{t('hub.emptyHint')}</p>
          {addButtons}
        </section>
      )}
      <ul class="hub-list">
        {projects?.map(p => {
          const state = !p.exists ? 'missing' : p.running ? 'running' : 'stopped';
          return (
            <li key={p.root} class="card hub-item">
              <span class={`hub-dot hub-dot-${state}`} aria-hidden="true" />
              <div class="hub-main">
                <div class="hub-title">
                  <span class="hub-name">{p.name}</span>
                  {p.remote && (
                    <span class="tag tag-info" title={t('hub.remoteTitleTag', { host: p.remote })}>
                      {t('hub.remote')} · {p.remote}
                    </span>
                  )}
                  {state === 'missing' ? (
                    <span class="tag tag-danger">{t('hub.missing')}</span>
                  ) : state === 'running' ? (
                    <span class="tag tag-ok">{t(p.remote ? 'hub.connected' : 'hub.running')}</span>
                  ) : (
                    <span class="tag tag-muted">{t('hub.stopped')}</span>
                  )}
                  {p.remoteVersion && p.remoteVersion !== version && (
                    <span class="tag tag-warn" title={t('hub.versionDiffersTitle', { remote: p.remoteVersion, local: version })}>
                      {t('hub.versionDiffers')}
                    </span>
                  )}
                  {p.pinned && (
                    <span class="tag tag-purple" title={t('hub.pinnedTitle')}>
                      {t('hub.pinned')}
                    </span>
                  )}
                </div>
                <div class="hub-root muted">
                  <code>{p.root}</code>
                  {p.exists && p.port > 0 && <span> · {t('hub.port', { port: p.port })}</span>}
                  {p.exists && p.usedAt && <span> · {t('hub.usedAt', { at: new Date(p.usedAt).toLocaleString(dateLocale(), { dateStyle: 'medium', timeStyle: 'short' }) })}</span>}
                </div>
                {!p.exists && <div class="hub-root">{t('hub.missingHint')}</div>}
              </div>
              <div class="hub-actions">
                <button class="primary" disabled={!p.exists || busy !== null} onClick={() => open(p, false)}>
                  {busy === p.root ? t('hub.opening') : t('hub.open')}
                </button>
                <button disabled={!p.exists || busy !== null} onClick={() => open(p, true)}>
                  {t('hub.openNewWindow')}
                </button>
                {p.remote && state === 'running' && (
                  <button disabled={busy !== null} title={t('hub.restartTitle')} onClick={() => restart(p)}>
                    {restarting === p.root ? t('hub.restarting') : t('hub.restart')}
                  </button>
                )}
                <button class="hub-remove" disabled={busy !== null} title={t('hub.remove')} aria-label={t('hub.remove')} onClick={() => remove(p)}>
                  ✕
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {adding === 'local' && <LocalDialog onClose={() => setAdding(null)} onAdded={added} />}
      {adding === 'remote' && <RemoteDialog onClose={() => setAdding(null)} onAdded={added} />}
    </>
  );
}

/** 추가 창의 틀: 바깥을 누르거나 Esc를 누르면 닫고, 열 때 첫 입력 칸에, 닫을 때 원래 자리에 초점을 둔다. 일하는 중에는 닫지 않는다 */
function Dialog({ title, busy, onClose, children }: { title: string; busy: boolean; onClose: () => void; children: ComponentChildren }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const back = document.activeElement;
    box.current?.querySelector<HTMLInputElement>('input')?.focus();
    return () => {
      if (back instanceof HTMLElement) back.focus();
    };
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !busy && onClose();
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [busy]);
  return (
    <div class="modal-backdrop" onClick={e => e.target === e.currentTarget && !busy && onClose()}>
      <div class="modal card" role="dialog" aria-modal="true" aria-labelledby="modal-title" ref={box}>
        <h2 id="modal-title">{title}</h2>
        {children}
      </div>
    </div>
  );
}

function Field({ label, value, onInput, placeholder }: { label: string; value: string; onInput: (v: string) => void; placeholder: string }) {
  return (
    <label class="modal-field">
      {label}
      <input value={value} onInput={e => onInput((e.target as HTMLInputElement).value)} placeholder={placeholder} autocomplete="off" spellcheck={false} required />
    </label>
  );
}

/** 이 PC의 폴더 넣기: DevWiki 프로젝트면 바로 넣고, 아니면 확인을 받아 그 자리에 DevWiki를 만든다 */
function LocalDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (text: string) => void }) {
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState<'add' | 'init' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needsInit, setNeedsInit] = useState(false);
  const submit = (init: boolean) => {
    setBusy(init ? 'init' : 'add');
    setError(null);
    post<{ name: string; initialized: boolean; added: boolean }>('projects/add', { path, init }).then(
      r => onAdded(t(r.initialized ? 'hub.localInitialized' : r.added ? 'hub.localAdded' : 'hub.localAlready', { name: r.name })),
      (e: Error) => {
        setBusy(null);
        if (!init && errorKey(e) === 'hub.notWiki') setNeedsInit(true);
        else setError(e.message);
      },
    );
  };
  return (
    <Dialog title={t('hub.localTitle')} busy={busy !== null} onClose={onClose}>
      <p class="muted small">{t('hub.localIntro')}</p>
      <form
        onSubmit={e => {
          e.preventDefault();
          submit(false);
        }}
      >
        <Field
          label={t('hub.localPath')}
          value={path}
          onInput={v => (setPath(v), setNeedsInit(false), setError(null))}
          placeholder={navigator.platform.startsWith('Win') ? 'D:\\work\\my-project' : '/home/me/my-project'}
        />
        {needsInit && (
          <div class="modal-warn">
            <strong>{t('hub.localInitTitle')}</strong>
            <p class="small">{t('hub.localInitHint')}</p>
          </div>
        )}
        {error && <p class="hub-error small">{error}</p>}
        <div class="modal-actions">
          <button type="button" disabled={busy !== null} onClick={onClose}>
            {t('hub.cancel')}
          </button>
          {needsInit ? (
            <button type="button" class="primary" disabled={busy !== null} onClick={() => submit(true)}>
              {busy === 'init' ? t('hub.localIniting') : t('hub.localInit')}
            </button>
          ) : (
            <button type="submit" class="primary" disabled={busy !== null || !path.trim()}>
              {busy === 'add' ? t('hub.localAdding') : t('hub.localAdd')}
            </button>
          )}
        </div>
      </form>
    </Dialog>
  );
}

/** 원격 프로젝트 넣기 (DEC-144): 허브가 ssh로 원격을 확인해 DevWiki 프로젝트일 때만 넣는다 */
function RemoteDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (text: string) => void }) {
  const [host, setHost] = useState('');
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    post<{ name: string; warnings: string[] }>('remote/add', { host, path }).then(
      r => onAdded([t('hub.remoteAdded', { name: r.name }), ...r.warnings].join('\n')),
      (err: Error) => {
        setBusy(false);
        setError(err.message);
      },
    );
  };
  return (
    <Dialog title={t('hub.remoteTitle')} busy={busy} onClose={onClose}>
      <p class="muted small">{t('hub.remoteIntro')}</p>
      <form onSubmit={submit}>
        <Field label={t('hub.remoteHost')} value={host} onInput={setHost} placeholder="user@server" />
        <Field label={t('hub.remotePath')} value={path} onInput={setPath} placeholder="/home/user/project" />
        {error && <p class="hub-error small">{error}</p>}
        <div class="modal-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            {t('hub.cancel')}
          </button>
          <button class="primary" type="submit" disabled={busy || !host.trim() || !path.trim()}>
            {busy ? t('hub.remoteAdding') : t('hub.remoteAdd')}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** 허브 설정: 사용자 전체 언어와 업데이트. 언어를 바꾸면 서버 문구가 바뀌므로 화면을 새로 연다 */
function SettingsPage() {
  const [language, setLanguage] = useState<LanguageSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => void get<LanguageSettings>('settings/language').then(setLanguage, (e: Error) => setError(e.message)), []);
  const change = (value: string) => {
    setBusy(true);
    setError(null);
    post('settings/language', { language: value }).then(
      () => location.reload(),
      (e: Error) => {
        setBusy(false);
        setError(e.message);
      },
    );
  };
  return (
    <div class="settings">
      <a class="muted small" href="#">
        {t('hub.backToList')}
      </a>
      <h1>{t('hub.settings')}</h1>
      <section class="card">
        <h2>{t('hub.language')}</h2>
        <p class="muted small">{t('hub.languageHint')}</p>
        {language && (
          <select disabled={busy} value={language.setting} aria-label={t('hub.language')} onChange={e => change(e.currentTarget.value)}>
            <option value="auto">{t('hub.languageAuto')}</option>
            <option value="ko">한국어</option>
            <option value="en">English</option>
          </select>
        )}
        {language?.env && <p class="small settings-warn">{t('hub.languageEnv', { lang: language.env })}</p>}
        {error && <p class="hub-error small">{error}</p>}
      </section>
      <UpdatePanel t={t} subscribe={onUpdateEvent} />
    </div>
  );
}

const root = document.getElementById('app')!;
get<{ lang: string; messages: Record<string, string> }>('messages').then(
  r => {
    messages = r.messages;
    setUnreachableText(t('gui.unreachable'));
    document.title = t('hub.title');
    document.documentElement.lang = r.lang;
    render(<Hub />, root);
  },
  (e: Error) => {
    root.textContent = e.message;
  },
);
