// 업데이트 API (MS-006): 프로젝트 GUI 서버와 허브가 같이 쓴다. 판·확인 결과는 사용자 전체 값이라 어느 쪽에서 보든 같다.
// GET update, POST update/check·update/settings·update/install·update/activate·update/restart
import { activateVersion, checkForUpdate, compareVersions, currentVersion, installedVersions, installVersion, launcherEntry, pruneVersions, readUpdateState, releaseAssetUrl, setAutoCheck, updateCheckDue, type ReleaseInfo } from '../core/api.ts';
import { DevWikiError } from '../core/errors.ts';
import type { Translate } from '../core/i18n/index.ts';
import { HttpError } from './server.ts';

export interface UpdateStatus {
  /** 이 서버가 도는 판 */
  running: string;
  /** 판별 설치의 지금 판(current). 판별 설치가 아니면 없다 */
  current?: string;
  /** 판별 설치(런처)로 도는지. 아니면 버튼 대신 설치 명령을 보인다 */
  managed: boolean;
  /** 감독 아래라 버튼으로 이 서버를 다시 띄울 수 있는지 */
  restartable: boolean;
  /** 허브가 ssh로 띄운 원격 서버인지. 원격 판은 허브 판을 따라가므로 화면에서 바꾸지 않는다 */
  remote: boolean;
  autoCheck: boolean;
  checkedAt?: string;
  latest?: ReleaseInfo | null;
  checkError?: string;
  checking: boolean;
  /** 받는 중인 판 */
  installing?: string;
  installError?: string;
  /** 설치된 판 (새것부터) */
  installed: string[];
  /** 지금 판보다 새로운 판이 Release에 있는지 */
  newer: boolean;
  /** 판별 설치가 아닐 때 보일, 새 판을 설치하는 명령 */
  installCommand?: string;
}

export interface UpdateApiOptions {
  version: string;
  t: Translate;
  /** 감독 아래면 서버를 끝내고 새 판으로 다시 띄우는 함수 */
  restart?: () => void;
  /**
   * 허브가 ssh로 띄운 원격 서버. 설치·판 바꾸기·다시 시작을 받지 않는다: 감독이 `--port 0`으로 다시 띄우면 포트가 바뀌어
   * 허브 터널이 끊기고, 원격 판이 허브 판과 어긋난다 (DEC-146)
   */
  remote?: boolean;
  /** 확인·설치 상태가 바뀌면 열린 화면에 알린다 */
  broadcast: (chunk: string) => void;
}

export const UPDATE_EVENT = 'event: update\ndata: {}\n\n';
/** 응답을 보낸 뒤 서버를 닫는다 (화면이 결과를 받고 나서 다시 이어 붙게) */
const RESTART_DELAY_MS = 300;

export function createUpdateApi(options: UpdateApiOptions) {
  let checking: Promise<unknown> | undefined;
  let installing: string | undefined;
  let installError: string | undefined;
  const managed = !options.remote && launcherEntry() !== undefined;

  const status = (): UpdateStatus => {
    const state = readUpdateState();
    const current = managed ? currentVersion() : undefined;
    const base = current ?? options.version;
    const newer = !!state.latest && compareVersions(state.latest.version, base) > 0;
    return {
      running: options.version,
      ...(current && { current }),
      managed,
      restartable: !options.remote && options.restart !== undefined,
      remote: options.remote === true,
      autoCheck: state.autoCheck,
      ...(state.checkedAt && { checkedAt: state.checkedAt }),
      ...(state.latest !== undefined && { latest: state.latest }),
      ...(state.error && { checkError: state.error }),
      checking: checking !== undefined,
      ...(installing && { installing }),
      ...(installError && { installError }),
      installed: managed ? installedVersions() : [],
      newer,
      ...(!managed && !options.remote && newer && state.latest && { installCommand: `npx --yes --package ${releaseAssetUrl(state.latest.version, `devwiki-${state.latest.version}.tgz`)} -- devwiki install` }),
    };
  };

  const check = (): Promise<unknown> => {
    checking ??= checkForUpdate(options.version).finally(() => {
      checking = undefined;
      options.broadcast(UPDATE_EVENT);
    });
    options.broadcast(UPDATE_EVENT);
    return checking;
  };

  const restartSoon = () => {
    if (options.restart) setTimeout(options.restart, RESTART_DELAY_MS);
  };

  const requireManaged = () => {
    if (options.remote) throw new HttpError(409, options.t('update.remoteHint'));
    if (!managed) throw new HttpError(409, options.t('update.notManaged'));
  };

  const install = (version: string) => {
    installing = version;
    installError = undefined;
    options.broadcast(UPDATE_EVENT);
    installVersion(version)
      .then(() => {
        activateVersion(version);
        pruneVersions([options.version]);
        installing = undefined;
        options.broadcast(UPDATE_EVENT);
        restartSoon();
      })
      .catch((e: unknown) => {
        installing = undefined;
        installError = e instanceof DevWikiError ? e.format(options.t) : e instanceof Error ? e.message : String(e);
        options.broadcast(UPDATE_EVENT);
      });
  };

  return {
    /** GET update. 자동 확인할 때가 됐으면 뒤에서 묻기 시작하고, 지금 아는 것을 바로 돌려준다 */
    get(): UpdateStatus {
      // 뒤에서 하는 확인이 실패해도 서버가 죽지 않게 받아 둔다 (실패는 상태 파일의 error로 보인다)
      if (!checking && updateCheckDue(readUpdateState())) check().catch(() => undefined);
      return status();
    },
    /** POST update/<action> */
    async post(action: string | undefined, body: Record<string, unknown>): Promise<UpdateStatus> {
      if (action === 'check') {
        await check();
        return status();
      }
      if (action === 'settings') {
        if (typeof body['autoCheck'] !== 'boolean') throw new HttpError(400, 'autoCheck must be a boolean');
        setAutoCheck(body['autoCheck']);
        return status();
      }
      if (action === 'install') {
        requireManaged();
        if (installing) throw new HttpError(409, options.t('update.busy'));
        // 확인에서 찾은 새 판만 받는다. 화면이 아무 판이나 받게 하지 않는다
        const latest = readUpdateState().latest;
        if (!latest || body['version'] !== latest.version || compareVersions(latest.version, currentVersion() ?? options.version) <= 0) throw new HttpError(409, options.t('update.notLatest'));
        install(latest.version);
        return status();
      }
      if (action === 'activate') {
        requireManaged();
        if (installing) throw new HttpError(409, options.t('update.busy'));
        const version = body['version'];
        if (typeof version !== 'string' || !installedVersions().includes(version)) throw new HttpError(400, options.t('update.notInstalled'));
        activateVersion(version);
        restartSoon();
        return status();
      }
      if (action === 'restart') {
        if (options.remote) throw new HttpError(409, options.t('update.remoteHint'));
        if (!options.restart) throw new HttpError(409, options.t('update.notRestartable'));
        restartSoon();
        return status();
      }
      throw new HttpError(404, 'not found');
    },
  };
}
