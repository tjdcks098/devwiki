// 런처: 프로젝트 GUI 서버와 허브 서버가 떠 있는지 확인하고, 없으면 백그라운드로 띄우고, 브라우저 앱 창으로 연다.
// 사람이 서버를 손으로 켜지 않아도 되게 하는 편의 기능이다. 서버 자체의 보안 규칙(DEC-020)은 바꾸지 않는다.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, realpathSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DevWikiError } from '../core/errors.ts';
import { userEnv } from '../core/exe-path.ts';
import { byRecentUse, GUI_PORT_MAX, GUI_PORT_MIN, HUB_PORT, isWikiRoot, listProjects, markProjectUsed, projectGuiPort, rootKey, windowsPowerShellEnv, type RegisteredProject } from '../core/api.ts';

/** 런처가 띄운 서버는 보는 창이 없으면 이만큼 뒤에 스스로 끝난다 */
export const IDLE_EXIT_SECONDS = 300;
const START_TIMEOUT_MS = 15_000;
/** 포트를 조사할 때 읽는 답의 한도 (글자). hello와 첫 페이지는 훨씬 작다 */
const MAX_PROBE_BODY = 1024 * 1024;
const ICON = fileURLToPath(new URL('../../web-dist/devwiki.ico', import.meta.url));
/**
 * 띄울 dev CLI(src/cli/main.ts) 옆의 감시 스크립트. 띄우는 쪽의 위치로 찾으면 안 된다: 고정본 서버가 프로젝트 메뉴로
 * dev 판(앱 CLI)을 띄울 때 고정본 안에는 .ts 감시 스크립트가 없어 감시 없이 떴다
 */
/** 이 코드를 소스(.ts)로 실행 중인가 (dev 판). 고정본·설치본은 빌드한 .js다. 화면 로고가 판을 구별해 보인다 */
export const FROM_SOURCE = import.meta.url.endsWith('.ts');

function devWatchOf(cli: string): string {
  return join(dirname(cli), '..', 'web', 'devwatch.ts');
}

/**
 * 소스(.ts)로 실행한 CLI면 dev다: 서버를 감시(devwatch)로 띄워 코드를 고치면 바로 다시 뜨게 한다.
 * 테스트는 DEVWIKI_DEVWATCH=0으로 끈다(감시가 남지 않게).
 */
export function isDevCli(cli: string): boolean {
  return cli.endsWith('.ts') && process.env['DEVWIKI_DEVWATCH'] !== '0' && existsSync(devWatchOf(cli));
}

export type Probe = { kind: 'free' } | { kind: 'project'; root: string } | { kind: 'hub' } | { kind: 'other' };

function get(port: number, path: string, timeoutMs: number): Promise<{ status: number; body: string } | 'refused' | 'error'> {
  return new Promise(resolve => {
    // keep-alive 연결을 남기지 않는다: 런처가 바로 끝나고, 상대 서버도 닫을 때 기다리지 않게
    // timeout은 조용한 시간만 잰다. 조금씩 계속 답하는 프로그램도 끝내게 전체 시간(signal)도 둔다
    const req = request({ host: '127.0.0.1', port, path, agent: false, headers: { host: `127.0.0.1:${port}` }, timeout: timeoutMs, signal: AbortSignal.timeout(timeoutMs * 2) }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => {
        body += c;
        // 그 포트의 다른 프로그램이나 원격이 끝없이 답하면 문자열 한도를 넘겨 이 프로세스가 죽는다
        if (body.length > MAX_PROBE_BODY) res.destroy();
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      // 다 받기 전에 끊기면 end도 req의 error도 오지 않는다. 'end' 뒤에 오는 close는 이미 정한 답을 바꾸지 않는다
      res.on('close', () => resolve('error'));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', e => resolve((e as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? 'refused' : 'error'));
    req.end();
  });
}

const unescapeHtml = (s: string) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]!);

/** 이 포트에 무엇이 떠 있나. /api/hello가 없는 옛 판(고정본)은 첫 페이지에 심은 data-root로 알아본다 */
export async function probe(port: number, timeoutMs = 1500): Promise<Probe> {
  const hello = await get(port, '/api/hello', timeoutMs);
  if (hello === 'refused') return { kind: 'free' };
  if (hello === 'error') return { kind: 'other' };
  if (hello.status === 200) {
    try {
      const info = JSON.parse(hello.body) as { app?: string; root?: string };
      if (info.app === 'devwiki-hub') return { kind: 'hub' };
      if (info.app === 'devwiki' && typeof info.root === 'string') return { kind: 'project', root: info.root };
    } catch {
      // JSON이 아니면 다른 프로그램이다
    }
    return { kind: 'other' };
  }
  const page = await get(port, '/', timeoutMs);
  const root = typeof page === 'object' ? /<meta name="devwiki-project"[^>]*data-root="([^"]*)"/.exec(page.body)?.[1] : undefined;
  return root === undefined ? { kind: 'other' } : { kind: 'project', root: unescapeHtml(root) };
}

// 다른 판 CLI(고정본)는 git을 창 숨김 없이 부를 수 있다. 콘솔 없이 띄우면 그 git마다 콘솔 창이 깜빡인다.
// 그래서 떼어 놓은 중계 node가 서버를 숨은 콘솔(windowsHide → CREATE_NO_WINDOW)로 띄우고, 서버가 끝나면 같이 끝난다.
// 서버 아래의 git은 이 숨은 콘솔을 물려받아 새 창을 만들지 않는다.
// 중계가 필요한 이유: Node는 떼어 놓은 자식에게는 콘솔을 주지 않고, 떼어 놓지 않은 자식은 부모가 끝날 때 함께 끝낸다.
const HIDDEN_CONSOLE_RELAY =
  "const c=require('node:child_process').spawn(process.execPath,process.argv.slice(1),{stdio:'ignore',windowsHide:true});" +
  "c.on('exit',k=>process.exit(k??0));c.on('error',()=>process.exit(1))";

function spawnDetached(args: string[], how: { hiddenConsole?: boolean; devWatch?: 'server' | 'hub' | undefined } = {}): void {
  // 창 없이 떼어 놓는다: 런처(와 바로가기의 콘솔)가 끝나도 서버는 남는다.
  // 작업 폴더는 홈으로 둔다. 프로젝트 폴더로 두면 Windows에서 서버가 떠 있는 동안 그 폴더를 옮기거나 지울 수 없다 (--root로 넘기니 상관없다)
  // dev 감시는 서버를 숨은 콘솔로 띄우므로 중계가 따로 필요 없다
  const argv = how.devWatch
    ? [devWatchOf(args[0]!), ...(how.devWatch === 'hub' ? ['--vite'] : []), '--', ...args]
    : how.hiddenConsole && process.platform === 'win32'
      ? ['-e', HIDDEN_CONSOLE_RELAY, ...args]
      : args;
  // 띄우기 실패(홈 폴더 없음 등)는 비동기 'error'로 온다. 듣지 않으면 띄우라고 한 GUI 서버가 죽는다 (DEC-160)
  spawn(process.execPath, argv, { cwd: homedir(), detached: true, stdio: 'ignore', windowsHide: true })
    .on('error', () => {})
    .unref();
}

async function waitFor(port: number, ok: (p: Probe) => boolean): Promise<boolean> {
  const until = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < until) {
    if (ok(await probe(port, 500))) return true;
    await new Promise(r => setTimeout(r, 200));
  }
  return false;
}

export interface Ensured {
  url: string;
  /** 이번에 새로 띄웠는지 */
  started: boolean;
}

/**
 * 프로젝트 GUI 서버를 보장한다. 이 프로젝트의 서버가 이미 있으면 그대로 쓰고, 없으면 띄운다.
 * 포트가 auto이고 다른 것이 차지했으면 범위 안의 다음 칸을 쓴다. 정한 포트(gui.port)는 옮기지 않는다.
 * 프로젝트가 자기 CLI(고정본)를 적어 두었으면 그것으로 띄운다. 옛 판은 유휴 종료를 몰라 그 옵션은 자기 CLI에만 주고,
 * 창 숨김 없이 git을 부를 수 있어 숨은 콘솔 중계로 띄운다.
 */
export async function ensureProjectServer(project: RegisteredProject, selfCli: string): Promise<Ensured> {
  if (!isWikiRoot(project.root)) throw new DevWikiError('app.projectMissing', { root: project.root });
  const cli = project.cli ?? selfCli;
  if (!existsSync(cli)) throw new DevWikiError('app.cliMissing', { cli });
  const { port: first, fixed } = projectGuiPort(project.root);
  const range = GUI_PORT_MAX - GUI_PORT_MIN + 1;
  const candidates = fixed ? [first] : Array.from({ length: range }, (_, i) => GUI_PORT_MIN + ((first - GUI_PORT_MIN + i) % range));
  const key = rootKey(project.root);
  for (const port of candidates) {
    const found = await probe(port);
    const url = `http://127.0.0.1:${port}/`;
    if (found.kind === 'project' && rootKey(found.root) === key) return { url, started: false };
    if (found.kind !== 'free') continue;
    const args = [cli, 'serve', '--root', project.root, '--port', String(port)];
    const own = cli === selfCli;
    if (own) args.push('--idle-exit', String(IDLE_EXIT_SECONDS));
    spawnDetached(args, own ? { devWatch: isDevCli(cli) ? 'server' : undefined } : { hiddenConsole: true });
    if (await waitFor(port, p => p.kind === 'project' && rootKey(p.root) === key)) return { url, started: true };
    throw new DevWikiError('app.startFailed', { root: project.root, port });
  }
  throw new DevWikiError(fixed ? 'app.portBusy' : 'app.noFreePort', { port: first, min: GUI_PORT_MIN, max: GUI_PORT_MAX });
}

/** 허브 목록과 프로젝트 화면의 프로젝트 메뉴가 보여 주는 한 항목 */
export interface ProjectEntry {
  root: string;
  name: string;
  /** 프로젝트 폴더가 아직 DevWiki 프로젝트인지 */
  exists: boolean;
  port: number;
  running: boolean;
  /** 자기 CLI(고정본)로 띄우는 프로젝트 */
  pinned: boolean;
  /** 원격 프로젝트의 ssh 대상. 허브에서만 열린다 */
  remote?: string;
  /** 원격 프로젝트의 DevWiki 판 (마지막으로 찾은 것) */
  remoteVersion?: string;
  /** 마지막으로 연 때. 열어 본 적이 없으면 없다 */
  usedAt?: string;
}

/**
 * 등록된 프로젝트와 각 GUI 서버가 떠 있는지. 최근에 연 순이다.
 * @param remotePort 원격 프로젝트의 지금 연결된 내 PC 포트 (허브만 안다)
 */
export async function describeProjects(remotePort: (root: string) => number | undefined = () => undefined): Promise<ProjectEntry[]> {
  return Promise.all(
    // 거꾸로 놓고 정렬한다: 시각이 같으면(빠른 PC에서 같은 밀리초에 넣음) 정렬이 순서를 지키므로 나중에 넣은 것이 위다
    [...listProjects()].reverse().sort(byRecentUse).map(async p => {
      const used = p.usedAt ? { usedAt: p.usedAt } : {};
      if (p.remote) {
        const port = remotePort(p.root) ?? 0;
        return { root: p.root, name: p.name, exists: true, port, running: port > 0, pinned: false, remote: p.remote.host, remoteVersion: p.remote.version, ...used };
      }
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
      return { root: p.root, name: p.name, exists, port, running, pinned: p.cli !== undefined, ...used };
    }),
  );
}

/** 프로젝트를 연 때를 적는다. 목록은 부가 기능이라 쓰지 못해도 여는 동작은 막지 않는다 */
export function markUsed(root: string): void {
  try {
    markProjectUsed(root);
  } catch {
    // 목록 파일을 쓰지 못함: 정렬만 어긋난다
  }
}

/** 등록된 프로젝트를 연다: GUI 서버를 보장하고, 새 창을 고르면 앱 창을 연다 */
export async function openProject(
  project: RegisteredProject,
  selfCli: string,
  newWindow: boolean,
  openWindow: (url: string) => void = openAppWindow,
): Promise<{ url: string; newWindow: boolean }> {
  if (project.remote) throw new DevWikiError('app.remoteViaHub', { root: project.root });
  const { url } = await ensureProjectServer(project, selfCli);
  markUsed(project.root);
  if (newWindow) openWindow(url);
  return { url, newWindow };
}

/** 허브 서버를 보장한다 (고정 포트 HUB_PORT) */
export async function ensureHub(selfCli: string, port = HUB_PORT): Promise<Ensured> {
  const url = `http://127.0.0.1:${port}/`;
  const found = await probe(port);
  if (found.kind === 'hub') return { url, started: false };
  if (found.kind !== 'free') throw new DevWikiError('app.hubPortBusy', { port });
  // dev 허브는 화면 코드도 vite build --watch로 함께 빌드한다
  spawnDetached([selfCli, 'hub', '--port', String(port), '--idle-exit', String(IDLE_EXIT_SECONDS)], { devWatch: isDevCli(selfCli) ? 'hub' : undefined });
  if (await waitFor(port, p => p.kind === 'hub')) return { url, started: true };
  throw new DevWikiError('app.hubStartFailed', { port });
}

function findInPath(names: string[]): string | undefined {
  for (const dir of (process.env['PATH'] ?? '').split(delimiter)) {
    for (const name of names) if (dir && existsSync(join(dir, name))) return join(dir, name);
  }
  return undefined;
}

/** 주소창 없는 앱 창(--app)을 열 수 있는 Chromium 계열 브라우저. Chrome을 먼저, 없으면 Edge */
function appBrowser(): string | undefined {
  const env = process.env;
  const candidates =
    process.platform === 'win32'
      ? [env['ProgramFiles'], env['ProgramFiles(x86)'], env['LOCALAPPDATA']].filter((d): d is string => !!d).flatMap(d => [join(d, 'Google', 'Chrome', 'Application', 'chrome.exe')])
          .concat([env['ProgramFiles(x86)'], env['ProgramFiles']].filter((d): d is string => !!d).map(d => join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe')))
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium']
        : [];
  return candidates.find(p => existsSync(p)) ?? (process.platform === 'linux' ? findInPath(['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge']) : undefined);
}

/** 창을 띄울 화면이 있는가. Linux는 X·Wayland 표시가 없으면(SSH로 붙은 서버 등) 없다고 본다 */
export function hasDisplay(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
  return platform !== 'linux' || !!(env['DISPLAY'] || env['WAYLAND_DISPLAY']);
}

/** 떼어 놓고 띄운다. 실행 파일이 없거나 실행하지 못해도 이 프로세스(허브·GUI 서버)가 끝나지 않게 오류를 받아 둔다 */
export function launchDetached(cmd: string, args: string[]): void {
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, env: userEnv() });
  child.on('error', () => {});
  child.unref();
}

/**
 * 주소를 앱 창으로 연다. 앱 창을 열 브라우저가 없으면 기본 브라우저 탭으로 연다
 * (Chrome이 명령줄 플래그를 줄여 가는 중이라, --app이 사라져도 GUI는 열리게).
 * 화면이 없거나 기본 브라우저를 여는 명령(xdg-open)이 없으면 열지 않고 'none'을 돌려준다.
 */
export function openAppWindow(url: string): 'app' | 'browser' | 'none' {
  if (!hasDisplay()) return 'none';
  const browser = appBrowser();
  if (browser) {
    launchDetached(browser, [`--app=${url}`]);
    return 'app';
  }
  const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  if (process.platform === 'linux' && !findInPath(['xdg-open'])) return 'none';
  launchDetached(cmd, args);
  return 'browser';
}

const SHORTCUT_NAME = 'DevWiki.lnk';

/** 바탕화면과 시작 메뉴 폴더 (Windows). OneDrive로 옮긴 바탕화면도 OS에 물어 찾는다 */
function shortcutDirs(): string[] {
  // Windows PowerShell은 콘솔 코드 페이지(한국어 Windows는 CP949)로 출력한다. '바탕 화면' 같은 경로가 깨지지 않게 UTF-8로 내보내게 한다
  const script = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Environment]::GetFolderPath('Desktop'); [Environment]::GetFolderPath('Programs')";
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, env: windowsPowerShellEnv() });
  if (r.status !== 0) throw new DevWikiError('app.shortcutFailed', { detail: r.stderr.trim() });
  return r.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

/**
 * "DevWiki" 바로가기를 만든다 (Windows만). 누르면 `devwiki app`으로 허브를 연다.
 * node 콘솔 창은 최소화로 띄워, 런처가 끝날 때까지 잠깐만 작업 표시줄에 보인다. 만든 파일들을 돌려준다.
 */
export function installShortcut(selfCli: string): string[] {
  if (process.platform !== 'win32') throw new DevWikiError('app.installUnsupported', {});
  const files = shortcutDirs().map(d => join(d, SHORTCUT_NAME));
  // 경로는 환경 변수로 넘겨 PowerShell 따옴표 규칙에 걸리지 않게 한다
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$s = New-Object -ComObject WScript.Shell',
    'foreach ($f in $env:DW_FILES -split [char]10) {',
    '  $l = $s.CreateShortcut($f)',
    '  $l.TargetPath = $env:DW_NODE',
    '  $l.Arguments = $env:DW_ARGS',
    '  $l.WorkingDirectory = $env:USERPROFILE',
    '  $l.WindowStyle = 7',
    '  $l.Description = "DevWiki"',
    '  if ($env:DW_ICON) { $l.IconLocation = $env:DW_ICON }',
    '  $l.Save()',
    '}',
  ].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    env: windowsPowerShellEnv({
      DW_FILES: files.join('\n'),
      // fnm 같은 버전 관리자는 셸마다 임시 링크로 node를 잡는다. 실제 경로로 풀어야 셸이 닫혀도 바로가기가 산다
      DW_NODE: realpathSync(process.execPath),
      DW_ARGS: `"${selfCli}" app`,
      DW_ICON: existsSync(ICON) ? ICON : '',
    }),
  });
  // 실패해도 PowerShell이 0으로 끝나는 경우가 있어, 만들었다고 말하기 전에 파일을 직접 확인한다
  const missing = files.filter(f => !existsSync(f));
  if (r.status !== 0 || missing.length > 0) throw new DevWikiError('app.shortcutFailed', { detail: r.stderr.trim() || missing.join(', ') });
  return files;
}

/** installShortcut이 만든 바로가기를 지운다. 지운 파일들을 돌려준다 */
export function uninstallShortcut(): string[] {
  if (process.platform !== 'win32') throw new DevWikiError('app.installUnsupported', {});
  const files = shortcutDirs().map(d => join(d, SHORTCUT_NAME)).filter(f => existsSync(f));
  for (const f of files) rmSync(f);
  return files;
}
