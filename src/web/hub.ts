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
import { findProject, isWikiRoot, listProjects, projectGuiPort, rootKey, unregisterProject } from '../core/api.ts';
import { ensureProjectServer, openAppWindow, probe } from './launch.ts';
import { HttpError, readJson, send, staticFile, TYPES, type ServeHandle } from './server.ts';

export interface HubOptions {
  port: number;
  /** 프로젝트가 자기 CLI를 적지 않았을 때 GUI 서버를 띄울 DevWiki CLI */
  selfCli: string;
  idleExitMs?: number;
  onIdle?: () => void;
  /** 고정본 프로젝트를 따로 열 창. 기본은 앱 창 (테스트가 실제 창을 띄우지 않게 바꾼다) */
  openWindow?: (url: string) => void;
}

export interface HubProject {
  root: string;
  name: string;
  /** 프로젝트 폴더에 .devwiki가 아직 있는지 */
  exists: boolean;
  port: number;
  running: boolean;
  /** 자기 CLI(고정본)로 띄우는 프로젝트 */
  pinned: boolean;
}

export function startHub(options: HubOptions): Promise<ServeHandle> {
  const token = randomBytes(24).toString('hex');
  const t = createTranslator(resolveLang('auto'));
  let allowedHosts = new Set<string>();

  const projects = async (): Promise<HubProject[]> =>
    Promise.all(
      listProjects().map(async p => {
        const exists = isWikiRoot(p.root);
        let port = 0;
        let running = false;
        if (exists) {
          try {
            port = projectGuiPort(p.root).port;
            const found = await probe(port, 500);
            running = found.kind === 'project' && rootKey(found.root) === rootKey(p.root);
          } catch {
            // 설정이 깨진 프로젝트도 목록에는 보인다. 열 때 오류를 알린다
          }
        }
        return { root: p.root, name: p.name, exists, port, running, pinned: p.cli !== undefined };
      }),
    );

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
    try {
      if (!allowedHosts.has(req.headers.host ?? '')) throw new HttpError(403, 'forbidden host');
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
        if (path === 'projects') return send(res, 200, { projects: await projects() });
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
      if (origin !== undefined && !allowedHosts.has(origin.replace(/^https?:\/\//, ''))) throw new HttpError(403, 'forbidden origin');
      if (req.headers['x-devwiki-token'] !== token) throw new HttpError(403, 'missing or wrong token');
      const body = await readJson(req);
      const project = typeof body['root'] === 'string' ? findProject(body['root']) : undefined;
      if (!project) throw new HttpError(404, 'not registered');
      if (path === 'open') {
        const { url } = await ensureProjectServer(project, options.selfCli);
        // 고정본(다른 판)의 화면에는 허브로 돌아오는 링크가 없다. 허브 창은 두고 따로 연다
        if (project.cli === undefined) return send(res, 200, { url, newWindow: false });
        (options.openWindow ?? openAppWindow)(url);
        return send(res, 200, { url, newWindow: true });
      }
      if (path === 'remove') return send(res, 200, { removed: unregisterProject(project.root) });
      throw new HttpError(404, 'not found');
    } catch (e) {
      if (e instanceof HttpError) send(res, e.status, { error: e.message });
      else if (e instanceof DevWikiError) send(res, 400, { error: e.format(t), key: e.key });
      else send(res, 500, { error: (e as Error).message });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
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
