// 허브 서버: 사용자 전체 프로젝트 목록(~/.devwiki-hub)을 보여 주고, 고른 프로젝트의 GUI 서버를 띄워 그 주소를 넘긴다.
// 보안 규칙은 프로젝트 GUI 서버와 같다(DEC-020): 127.0.0.1 전용, Host 검사, 쓰기 요청의 Origin·토큰 검사.
// 프로세스를 띄우는 요청은 목록에 등록된 프로젝트만 받는다. 화면에서 새 경로를 넣는 길은 두지 않는다(등록은 CLI로).
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname } from 'node:path';
import { DevWikiError } from '../core/errors.ts';
import { en } from '../core/i18n/en.ts';
import { createTranslator, resolveLang } from '../core/i18n/index.ts';
import { findProject, hubAccessLogFile, unregisterProject } from '../core/api.ts';
import { describeProjects, openProject } from './launch.ts';
import { HttpError, isLoopbackHost, isSameOrigin, noteAccessReason, readJson, send, staticFile, trackAccess, TYPES, type ServeHandle } from './server.ts';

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
}

export function startHub(options: HubOptions): Promise<ServeHandle> {
  const token = randomBytes(24).toString('hex');
  const t = createTranslator(resolveLang('auto'));
  const accessFile = hubAccessLogFile();


  // 허브 화면이 하나도 없으면 유휴 타이머를 돌린다 (프로젝트 GUI 서버와 같은 방식)
  const listeners = new Set<ServerResponse>();
  let idle: NodeJS.Timeout | undefined;
  const armIdle = () => {
    if (options.idleExitMs === undefined || !options.onIdle) return;
    clearTimeout(idle);
    idle = setTimeout(options.onIdle, options.idleExitMs);
  };
  const ping = setInterval(() => {
    for (const res of listeners) res.write(': ping\n\n');
  }, 25_000);

  const server = createServer(async (req, res) => {
    trackAccess(req, res, accessFile, options.log);
    try {
      if (!isLoopbackHost(req.headers.host)) throw new HttpError(403, 'forbidden host');
      const url = new URL(req.url ?? '/', 'http://localhost');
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
        if (path === 'hello') return send(res, 200, { app: 'devwiki-hub', pid: process.pid, dev: process.env['DEVWIKI_DEV'] === '1' });
        if (path === 'messages') {
          const keys = (Object.keys(en) as (keyof typeof en)[]).filter(k => k.startsWith('hub.'));
          return send(res, 200, { messages: Object.fromEntries(keys.map(k => [k, t(k)])) });
        }
        if (path === 'projects') return send(res, 200, { projects: await describeProjects() });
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
      if (req.headers['x-devwiki-token'] !== token) throw new HttpError(403, 'missing or wrong token');
      const body = await readJson(req);
      const project = typeof body['root'] === 'string' ? findProject(body['root']) : undefined;
      if (!project) throw new HttpError(404, 'not registered');
      if (path === 'open') return send(res, 200, await openProject(project, options.selfCli, body['newWindow'] === true, options.openWindow));
      if (path === 'remove') return send(res, 200, { removed: unregisterProject(project.root) });
      throw new HttpError(404, 'not found');
    } catch (e) {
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
            server.close(() => done());
          }),
      });
    });
  });
}
