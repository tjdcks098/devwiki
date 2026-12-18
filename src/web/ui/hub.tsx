// 허브 화면: 사용자 전체 프로젝트 목록에서 하나를 골라 같은 창에서 그 프로젝트 GUI로 간다.
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { get, post, reloadIfServerRestarted } from './api.ts';
import './style.css';

interface HubProject {
  root: string;
  name: string;
  exists: boolean;
  port: number;
  running: boolean;
  pinned: boolean;
}

let messages: Record<string, string> = {};
const t = (key: string, params: Record<string, string | number> = {}) =>
  (messages[key] ?? key).replace(/\{(\w+)\}/g, (m, k: string) => (k in params ? String(params[k]) : m));

function Hub() {
  const [projects, setProjects] = useState<HubProject[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => get<{ projects: HubProject[] }>('projects').then(r => setProjects(r.projects), (e: Error) => setError(e.message));
  useEffect(() => {
    void load();
    // 이 연결이 하나라도 있으면 허브 서버가 유휴 종료하지 않는다. 다시 이어지면 목록(실행 상태)을 새로 읽는다
    const events = new EventSource('/api/events');
    let opened = false;
    events.addEventListener('open', () => {
      const again = opened;
      opened = true;
      void reloadIfServerRestarted().then(reloaded => {
        if (again && !reloaded) void load();
      });
    });
    // 다른 프로젝트 창을 닫고 돌아오면 실행 상태가 바뀌었을 수 있다
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);
    return () => {
      events.close();
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  const open = (p: HubProject, newWindow: boolean) => {
    setBusy(p.root);
    setError(null);
    post<{ url: string; newWindow: boolean }>('open', { root: p.root, newWindow }).then(
      r => {
        if (!r.newWindow) return location.assign(r.url);
        // 새 창은 서버가 열었다. 이 창은 목록에 남는다
        setBusy(null);
        void load();
      },
      (e: Error) => {
        setBusy(null);
        setError(t('hub.failed', { error: e.message }));
      },
    );
  };
  const remove = (p: HubProject) => {
    if (!confirm(t('hub.removeConfirm', { name: p.name }))) return;
    post('remove', { root: p.root }).then(() => load(), (e: Error) => setError(t('hub.failed', { error: e.message })));
  };

  return (
    <main class="hub">
      <h1>{t('hub.title')}</h1>
      <p class="muted">{t('hub.intro')}</p>
      {error && <p class="tag tag-danger">{error}</p>}
      {projects?.length === 0 && <p>{t('hub.empty')}</p>}
      <ul class="hub-list">
        {projects?.map(p => (
          <li key={p.root} class="card hub-item">
            <div class="hub-main">
              <div>
                <span class="hub-name">{p.name}</span>{' '}
                {!p.exists ? (
                  <span class="tag tag-danger">{t('hub.missing')}</span>
                ) : p.running ? (
                  <span class="tag tag-ok">{t('hub.running')}</span>
                ) : (
                  <span class="tag tag-muted">{t('hub.stopped')}</span>
                )}{' '}
                {p.pinned && (
                  <span class="tag tag-purple" title={t('hub.pinnedTitle')}>
                    {t('hub.pinned')}
                  </span>
                )}{' '}
                {p.exists && p.port > 0 && <span class="muted">{t('hub.port', { port: p.port })}</span>}
              </div>
              <div class="hub-root muted">{p.root}</div>
            </div>
            <div class="hub-actions">
              {/* 고정본 화면에는 허브로 돌아오는 링크가 없어 현재 창으로는 열지 않는다 */}
              <button
                class={p.pinned ? undefined : 'primary'}
                disabled={!p.exists || busy !== null || p.pinned}
                title={p.pinned ? t('hub.openHereDisabled') : undefined}
                onClick={() => open(p, false)}
              >
                {busy === p.root ? t('hub.opening') : t('hub.open')}
              </button>
              <button class={p.pinned ? 'primary' : undefined} disabled={!p.exists || busy !== null} onClick={() => open(p, true)}>
                {t('hub.openNewWindow')}
              </button>
              <button disabled={busy !== null} onClick={() => remove(p)}>
                {t('hub.remove')}
              </button>
            </div>
          </li>
        ))}
      </ul>
    </main>
  );
}

const root = document.getElementById('app')!;
get<{ messages: Record<string, string> }>('messages').then(
  r => {
    messages = r.messages;
    document.title = t('hub.title');
    render(<Hub />, root);
  },
  (e: Error) => {
    root.textContent = e.message;
  },
);
