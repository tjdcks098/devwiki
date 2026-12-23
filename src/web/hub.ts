// 허브 서버: 사용자 전체 프로젝트 목록(~/.devwiki-hub)을 보여 주고, 고른 프로젝트의 GUI 서버를 띄워 그 주소를 넘긴다.
// 보안 규칙은 프로젝트 GUI 서버와 같다(DEC-020): 127.0.0.1 전용, Host 검사, 쓰기 요청의 Origin·토큰 검사.
// 프로세스를 띄우는 요청은 목록에 등록된 프로젝트만 받는다. 목록에 넣는 길은 화면의 "로컬 프로젝트 추가"(이 PC의 절대 경로, 위키가 아니면 확인 뒤 init)와
// "원격 프로젝트 추가"(DEC-144: 원격에 ssh로 확인해 DevWiki 프로젝트일 때만 넣고, 열면 ssh로 원격 GUI와 터널을 띄운다)다.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname } from 'node:path';
import { DevWikiError } from '../core/errors.ts';
import { en } from '../core/i18n/en.ts';
import { createTranslator, resolveLang } from '../core/i18n/index.ts';
import { addLocalProject, findProject, getUserLanguage, hubAccessLogFile, setUserLanguage, unregisterProject } from '../core/api.ts';
import { describeProjects, markUsed, openAppWindow, openProject } from './launch.ts';
import { addRemote, createRemoteConnections } from './remote.ts';
import { HttpError, isLoopbackHost, isSameOrigin, noteAccessReason, parsePath, tokenMatches, PACKAGE_VERSION, readJson, REQUIRED_NODE, retireServiceWorker, send, staticFile, trackAccess, TYPES, type ServeHandle } from './server.ts';
import { createUpdateApi } from './update-api.ts';

export interface HubOptions {
  port: number;
  /** 프로젝트가 자기 CLI를 적지 않았을 때 GUI 서버를 띄울 DevWiki CLI */
  selfCli: string;
  idleExitMs?: number;
  onIdle?: () => void;
  /** 새 창으로 열 때 쓸 창. 기본은 앱 창 (테스트가 실제 창을 띄우지 않게 바꾼다) */
  openWindow?: (url: string) => void;
  /** 요청 한 줄을 받을 곳 (devwiki hub를 실행한 터미널) */
  log?: (line: string) => void;
  /** 감독 아래면 허브를 끝내고 새 판으로 다시 띄우는 함수 (ServeOptions.restart와 같다) */
  restart?: () => void;
}

export function startHub(options: HubOptions): Promise<ServeHandle> {
  const token = randomBytes(24).toString('hex');
  // 설정 화면에서 사용자 전체 언어를 바꾸면 이 허브의 문구도 바로 바꾼다 (화면은 새로 연다, DEC-135와 같다)
  let translate = createTranslator(resolveLang('auto'));
  const t: typeof translate = (key, params) => translate(key, params);
  const accessFile = hubAccessLogFile();


  // 허브 화면이 하나도 없으면 유휴 타이머를 돌린다 (프로젝트 GUI 서버와 같은 방식).
  // 원격 연결이 있는 동안은 끝나지 않는다: 허브가 터널을 들고 있어, 원격 화면을 보는 중에 허브가 끝나면 그 화면이 끊긴다
  const listeners = new Set<ServerResponse>();
  let idle: NodeJS.Timeout | undefined;
  const armIdle = () => {
    const { idleExitMs, onIdle } = options;
    if (idleExitMs === undefined || !onIdle) return;
    clearTimeout(idle);
    idle = setTimeout(() => {
      if (remotes.size === 0) onIdle();
    }, idleExitMs);
  };
  let address = '';
  const remotes = createRemoteConnections(() => address, { version: PACKAGE_VERSION }, () => {
    if (listeners.size === 0) armIdle();
  });
  const ping = setInterval(() => {
    for (const res of listeners) res.write(': ping\n\n');
  }, 25_000);
  const updates = createUpdateApi({
    version: PACKAGE_VERSION,
    t,
    broadcast: chunk => {
      for (const res of listeners) res.write(chunk);
    },
    ...(options.restart && { restart: options.restart }),
  });

  const server = createServer(async (req, res) => {
    trackAccess(req, res, accessFile, options.log);
    try {
      if (!isLoopbackHost(req.headers.host)) throw new HttpError(403, 'forbidden host');
      const url = parsePath(() => new URL(req.url ?? '/', 'http://localhost'));
      // GUI 서버와 같은 규칙(DEC-092): 다른 사이트의 페이지가 이미지 등으로 읽기 API를 부르지 못하게 한다.
      // 막지 않으면 SSE 연결을 붙들어 유휴 종료를 막거나 포트 조사·업데이트 확인을 일으켰다. 화면으로 옮겨 오는 이동만 받는다
      if (req.headers['sec-fetch-site'] === 'cross-site' && !(req.headers['sec-fetch-mode'] === 'navigate' && !url.pathname.startsWith('/api/'))) {
        throw new HttpError(403, 'cross-site request');
      }
      if (retireServiceWorker(req, res)) return;
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET') throw new HttpError(405, 'method not allowed');
        const found = staticFile(url.pathname, 'hub.html');
        if (!found) {
          send(res, url.pathname === '/' ? 503 : 404, url.pathname === '/' ? t('gui.notBuilt') : 'not found', 'text/plain; charset=utf-8');
          return;
        }
        if (found.rel === 'hub.html') {
          send(res, 200, readFileSync(found.file, 'utf8').replace('</head>', () => `<meta name="devwiki-token" content="${token}" />\n</head>`), TYPES['.html']);
          return;
        }
        send(res, 200, readFileSync(found.file), TYPES[extname(found.file)] ?? 'application/octet-stream');
        return;
      }
      const path = url.pathname.slice('/api/'.length);
      if (req.method === 'GET') {
        if (path === 'hello') return send(res, 200, { app: 'devwiki-hub', pid: process.pid, dev: process.env['DEVWIKI_DEV'] === '1', version: PACKAGE_VERSION });
        if (path === 'update') return send(res, 200, updates.get());
        if (path === 'messages') {
          const keys = (Object.keys(en) as (keyof typeof en)[]).filter(k => k.startsWith('hub.') || k.startsWith('update.'));
          return send(res, 200, { lang: resolveLang('auto'), messages: Object.fromEntries(keys.map(k => [k, t(k)])) });
        }
        if (path === 'settings/language') return send(res, 200, getUserLanguage());
        if (path === 'projects') return send(res, 200, { version: PACKAGE_VERSION, projects: await describeProjects(root => remotes.port(root)) });
        if (path === 'events') {
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          res.write('retry: 2000\n\n');
          listeners.add(res);
          clearTimeout(idle);
          req.on('close', () => {
            listeners.delete(res);
            if (listeners.size === 0) armIdle();
          });
          return;
        }
        throw new HttpError(404, 'not found');
      }
      if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
      const origin = req.headers.origin;
      if (!isSameOrigin(origin, req.headers.host)) throw new HttpError(403, 'forbidden origin');
      if (!tokenMatches(req.headers['x-devwiki-token'], token)) throw new HttpError(403, 'missing or wrong token');
      const body = await readJson(req);
      if (path === 'update' || path.startsWith('update/')) return send(res, 200, await updates.post(path.split('/')[1], body));
      if (path === 'settings/language') {
        const settings = setUserLanguage(typeof body['language'] === 'string' ? body['language'] : '');
        translate = createTranslator(settings.lang);
        return send(res, 200, settings);
      }
      if (path === 'projects/add') {
        const added = await addLocalProject(typeof body['path'] === 'string' ? body['path'] : '', { init: body['init'] === true });
        return send(res, 200, added);
      }
      if (path === 'remote/add') {
        const host = typeof body['host'] === 'string' ? body['host'].trim() : '';
        const remotePath = typeof body['path'] === 'string' ? body['path'].trim() : '';
        const added = await addRemote(host, remotePath, { version: PACKAGE_VERSION, requiredNode: REQUIRED_NODE });
        return send(res, 200, { root: added.project.root, name: added.project.name, warnings: added.warnings.map(w => t(w.key as Parameters<typeof t>[0], w.params)) });
      }
      const project = typeof body['root'] === 'string' ? findProject(body['root']) : undefined;
      if (!project) throw new HttpError(404, 'not registered');
      const newWindow = body['newWindow'] === true;
      if (path === 'open' && project.remote) {
        const { url } = await remotes.open(project);
        markUsed(project.root);
        if (newWindow) (options.openWindow ?? openAppWindow)(url);
        return send(res, 200, { url, newWindow });
      }
      if (path === 'restart' && project.remote) {
        const { url } = await remotes.restart(project);
        markUsed(project.root);
        return send(res, 200, { url, version: findProject(project.root)?.remote?.version ?? null });
      }
      if (path === 'open') return send(res, 200, await openProject(project, options.selfCli, newWindow, options.openWindow));
      if (path === 'remove') {
        remotes.close(project.root);
        return send(res, 200, { removed: unregisterProject(project.root) });
      }
      throw new HttpError(404, 'not found');
    } catch (e) {
      // 응답을 보내기 시작한 뒤의 예외는 오류로 답할 수 없다. 다시 보내려 하면 허브가 죽어 원격 터널이 모두 끊긴다
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (e instanceof HttpError) {
        noteAccessReason(res, e.message);
        send(res, e.status, { error: e.message });
      } else if (e instanceof DevWikiError) send(res, 400, { error: e.format(t), key: e.key });
      else send(res, 500, { error: (e as Error).message });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      address = `http://127.0.0.1:${port}/`;
      armIdle();
      resolve({
        url: `http://127.0.0.1:${port}/`,
        token,
        close: () =>
          new Promise(done => {
            for (const res of listeners) res.end();
            listeners.clear();
            clearInterval(ping);
            clearTimeout(idle);
            remotes.closeAll();
            server.close(() => done());
          }),
      });
    });
  });
}
