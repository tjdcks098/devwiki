// 업데이트 칸과 상단 표시 (MS-006): 프로젝트 설정 화면과 허브 화면이 같이 쓴다. 서버의 GET/POST update API만 부른다.
import { useEffect, useState } from 'preact/hooks';
import { get, post, dateLocale } from './api.ts';

export interface ReleaseInfo {
  version: string;
  url: string;
  publishedAt?: string;
}

/** 서버의 UpdateStatus */
export interface UpdateStatus {
  running: string;
  current?: string;
  managed: boolean;
  restartable: boolean;
  remote: boolean;
  autoCheck: boolean;
  checkedAt?: string;
  latest?: ReleaseInfo | null;
  checkError?: string;
  checking: boolean;
  installing?: string;
  installError?: string;
  installed: string[];
  newer: boolean;
  installCommand?: string;
}

type Translate = (key: string, params?: Record<string, string | number>) => string;
/** 서버가 확인·설치 상태가 바뀌었다고 알릴 때 fn을 부르게 하고, 구독을 끝내는 함수를 돌려준다 */
type Subscribe = (fn: () => void) => () => void;

function useUpdateStatus(subscribe: Subscribe): [UpdateStatus | null, (s: UpdateStatus) => void, () => void] {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const load = () => void get<UpdateStatus>('update').then(setStatus, () => undefined);
  useEffect(() => {
    load();
    const stop = subscribe(load);
    // 다른 창·터미널에서 판을 바꿨을 수 있다(서버는 그것을 알리지 못한다). 이 창으로 돌아오면 다시 묻는다
    window.addEventListener('focus', load);
    return () => {
      stop();
      window.removeEventListener('focus', load);
    };
  }, []);
  return [status, setStatus, load];
}

/** 판별 설치의 지금 판이 이 서버의 판과 다르면(다른 창에서 업데이트·되돌림) 이 서버는 다시 떠야 새 판을 쓴다 */
const needsRestart = (s: UpdateStatus) => s.current !== undefined && s.current !== s.running;

/** 상단 막대의 작은 표시: 새 판이 있거나, 새 판으로 바뀌었는데 이 서버가 아직 옛 판일 때만 보인다 */
export function UpdateBadge({ t, href, subscribe }: { t: Translate; href: string; subscribe: Subscribe }) {
  const [status] = useUpdateStatus(subscribe);
  if (!status) return null;
  const label = needsRestart(status) ? t('update.badgeRestart') : status.newer && status.latest ? t('update.badgeNew', { version: status.latest.version }) : null;
  return label ? (
    <a class="update-badge" href={href} title={t('update.title')}>
      {label}
    </a>
  ) : null;
}

export function UpdatePanel({ t, subscribe }: { t: Translate; subscribe: Subscribe }) {
  const [status, setStatus, load] = useUpdateStatus(subscribe);
  const [busy, setBusy] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!status) return null;

  const act = (path: string, body: Record<string, unknown> = {}, restartAfter = false) => {
    setBusy(true);
    setError(null);
    post<UpdateStatus>(path, body).then(
      s => {
        setStatus(s);
        setBusy(false);
        // 서버가 곧 끝나고 새 판으로 다시 뜬다. 다시 이어지면 판이 달라 페이지가 새로 고쳐진다
        if (restartAfter && s.restartable) setRestarting(true);
      },
      (e: Error) => {
        setBusy(false);
        setError(e.message);
        load();
      },
    );
  };
  const latest = status.latest;
  const base = status.current ?? status.running;

  return (
    <section class="card update" id="update">
      <h2>{t('update.title')}</h2>
      <p>{t('update.running', { version: status.running })}</p>
      {needsRestart(status) && (
        <div>
          <p class="small settings-warn">{t('update.currentDiffers', { version: status.current!, running: status.running })}</p>
          {status.restartable ? (
            <button class="primary" disabled={busy || restarting} onClick={() => act('update/restart', {}, true)}>
              {t('update.restart')}
            </button>
          ) : (
            <p class="small muted">{t('update.restartManual')}</p>
          )}
        </div>
      )}
      {restarting ? (
        <p class="small">{t('update.restarting')}</p>
      ) : status.installing ? (
        <p class="small">{t('update.installing', { version: status.installing })}</p>
      ) : status.newer && latest ? (
        <div>
          <p>
            {t('update.available', { version: latest.version })}{' '}
            <a href={latest.url} target="_blank" rel="noreferrer noopener">
              {t('update.releaseNotes')}
            </a>
          </p>
          {status.managed ? (
            <button
              class="primary"
              disabled={busy}
              onClick={() => confirm(t('update.installConfirm', { version: latest.version })) && act('update/install', { version: latest.version }, true)}
            >
              {t('update.install', { version: latest.version })}
            </button>
          ) : status.remote ? (
            <p class="small muted">{t('update.remoteHint')}</p>
          ) : (
            <>
              <p class="small muted">{t('update.notManagedHint')}</p>
              {status.installCommand && <pre class="update-command">{status.installCommand}</pre>}
            </>
          )}
        </div>
      ) : (
        status.checkedAt && !status.checkError && <p class="small">{t('update.upToDate', { version: base })}</p>
      )}
      {status.installError && <p class="error small">{t('update.installFailed', { error: status.installError })}</p>}
      {error && <p class="error small">{error}</p>}
      <p class="muted small">
        {status.checkError
          ? t('update.checkFailed', { error: status.checkError })
          : status.checkedAt
            ? t('update.checkedAt', { time: new Date(status.checkedAt).toLocaleString(dateLocale()) })
            : t('update.never')}
      </p>
      <div class="settings-row">
        <button disabled={busy || status.checking} onClick={() => act('update/check')}>
          {status.checking ? t('update.checking') : t('update.check')}
        </button>
        <label>
          <input type="checkbox" checked={status.autoCheck} disabled={busy} onChange={e => act('update/settings', { autoCheck: e.currentTarget.checked })} /> {t('update.autoCheck')}
        </label>
      </div>
      {status.managed && status.installed.length > 1 && (
        <div>
          <h3>{t('update.installedTitle')}</h3>
          <ul class="update-versions">
            {status.installed.map(v => (
              <li key={v}>
                <code>{v}</code>{' '}
                {v === status.current ? (
                  <span class="tag tag-ok">{t('update.currentTag')}</span>
                ) : (
                  <button
                    disabled={busy || restarting || !!status.installing}
                    onClick={() => confirm(t('update.activateConfirm', { version: v })) && act('update/activate', { version: v }, true)}
                  >
                    {t('update.activate')}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {status.managed && <p class="muted small">{t('update.mcpHint')}</p>}
    </section>
  );
}
