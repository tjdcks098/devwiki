// 원격 프로젝트 (DEC-144): 허브가 ssh로 원격 서버의 GUI(serve)를 띄우고, 내 PC 포트로 터널을 열어 그 주소를 넘긴다.
// ssh 설정(~/.ssh/config)은 건드리지 않고, 키·에이전트 로그인만 쓴다(BatchMode: 비밀번호를 묻지 않는다).
// Windows ssh는 연결 재사용(ControlMaster)을 못 해서 serve를 띄우는 연결과 터널 연결을 따로 둔다.
import { spawn, type ChildProcess } from 'node:child_process';
import { DevWikiError } from '../core/errors.ts';
import { nodeBelowRequired, portForKey, registerRemote, REMOTE_PORT_MAX, REMOTE_PORT_MIN, releaseAssetUrl, type RegisteredProject, type RemoteInfo } from '../core/api.ts';
import { IDLE_EXIT_SECONDS, probe } from './launch.ts';

const START_TIMEOUT_MS = 30_000;
/** 다시 띄울 때 끝낸 터널의 내 PC 포트가 풀리기를 기다리는 시간. 넘으면 다음 칸 포트로 연다 */
const PORT_RELEASE_MS = 3_000;
const PROBE_TIMEOUT_MS = 30_000;
/** 원격이 찍은 글을 이만큼만(끝부분) 둔다. 끝없이 쏟는 원격이 문자열 한도를 넘겨 허브를 죽이고 다른 원격까지 끊지 않게 */
const MAX_OUTPUT = 64 * 1024;
const append = (text: string, chunk: string) => (text + chunk).slice(-MAX_OUTPUT);
const BEGIN = '__DEVWIKI_BEGIN__';
const END = '__DEVWIKI_END__';

/** ssh 대상: `host`나 `user@host`만 받는다. 어느 부분도 '-'로 시작하면 ssh 옵션으로 읽히므로 거절한다 */
export function validHost(host: string): boolean {
  return /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9._-]+$/.test(host) && host.split('@').every(part => !part.startsWith('-'));
}

/** 원격 경로: POSIX 절대 경로만. 끝의 '/'는 뗀다. 맞지 않으면 undefined */
export function cleanRemotePath(path: string): string | undefined {
  if (!/^\/[^\0\r\n]*$/.test(path)) return undefined;
  return path.length > 1 ? path.replace(/\/+$/, '') || '/' : path;
}

/** 원격 셸(sh)에 넘길 한 낱말: 작은따옴표로 감싸고 안의 작은따옴표는 '\''로 바꾼다 */
export function shellQuote(word: string): string {
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/** 실행할 ssh. 테스트는 DEVWIKI_SSH에 JSON 배열(예: [node, 가짜 ssh 스크립트])을 넣어 바꾼다 */
function sshArgv(): string[] {
  const env = process.env['DEVWIKI_SSH'];
  if (env) {
    const argv = JSON.parse(env) as unknown;
    if (Array.isArray(argv) && argv.length > 0 && argv.every(a => typeof a === 'string')) return argv as string[];
  }
  return ['ssh'];
}

/** -a -x: 허브가 오래 여는 연결에 ssh 설정의 에이전트·X11 전달을 물려주지 않는다 (원격이 뚫리면 내 키로 다른 서버에 들어갈 수 있다) */
const BASE_OPTIONS = ['-a', '-x', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15'];

function startSsh(args: string[]): ChildProcess {
  const [cmd, ...pre] = sshArgv();
  return spawn(cmd!, [...pre, ...BASE_OPTIONS, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

/** ssh로 명령 하나를 돌리고 출력을 모은다 */
function runSsh(host: string, command: string, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = startSsh(['--', host, command]);
    let stdout = '';
    let stderr = '';
    child.stdout!.setEncoding('utf8').on('data', c => (stdout = append(stdout, c)));
    child.stderr!.setEncoding('utf8').on('data', c => (stderr = append(stderr, c)));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', e => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr || e.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** 원격에서 찾은 것. 못 찾은 칸은 빈 문자열 */
export interface RemoteProbe {
  node: string;
  nodeVersion: string;
  cli: string;
  version: string;
  wiki: boolean;
}

/**
 * 원격 로그인 셸(bash -lic)이 잡는 node·devwiki의 실제 경로와 판, 프로젝트가 DevWiki 프로젝트인지.
 * fnm은 셸마다 사라지는 임시 링크로 node를 잡아 readlink -f로 실제 파일까지 푼다. devwiki가 판별 설치의 sh 실행 파일이면
 * 옆의 런처(devwiki.mjs)를 쓴다(node로 바로 부를 수 있게). .bashrc가 무엇을 찍어도 표시 줄 사이만 읽는다
 */
export function probeScript(path: string): string {
  return [
    `echo ${BEGIN}`,
    'n=$(command -v node 2>/dev/null); [ -n "$n" ] && n=$(readlink -f "$n" 2>/dev/null || echo "$n"); echo "$n"',
    '[ -n "$n" ] && "$n" --version 2>/dev/null || echo',
    'p=$(command -v devwiki 2>/dev/null); if [ -n "$p" ]; then d=$(dirname "$p"); [ -f "$d/devwiki.mjs" ] && p="$d/devwiki.mjs"; p=$(readlink -f "$p" 2>/dev/null || echo "$p"); fi; echo "$p"',
    '[ -n "$n" ] && [ -n "$p" ] && "$n" "$p" --version 2>/dev/null || echo',
    `[ -f ${shellQuote(`${path}/.devwiki/config.yaml`)} ] && echo yes || echo no`,
    `echo ${END}`,
  ].join('\n');
}

export function parseProbe(stdout: string): RemoteProbe | undefined {
  const lines = stdout.split(/\r?\n/);
  const start = lines.indexOf(BEGIN);
  const end = lines.indexOf(END, start + 1);
  if (start < 0 || end - start !== 6) return undefined;
  const [node = '', nodeVersion = '', cli = '', version = '', wiki = ''] = lines.slice(start + 1, end).map(l => l.trim());
  return { node, nodeVersion: nodeVersion.replace(/^v/, ''), cli, version, wiki: wiki === 'yes' };
}

export async function probeRemote(host: string, path: string): Promise<RemoteProbe> {
  const r = await runSsh(host, `bash -lic ${shellQuote(probeScript(path))}`, PROBE_TIMEOUT_MS);
  const found = parseProbe(r.stdout);
  if (!found) throw new DevWikiError('remote.unreachable', { host, detail: lastLines(r.stderr) || `exit ${r.code}` });
  return found;
}

/** 설치 안내 명령: 내 PC와 같은 판을 원격에 설치한다 */
export function remoteInstallCommand(version: string): string {
  return `npx --yes --package ${releaseAssetUrl(version, `devwiki-${version}.tgz`)} -- devwiki install`;
}

export interface AddedRemote {
  project: RegisteredProject;
  /** 막지는 않는 알림: 원격 Node가 낮음, 판이 다름 */
  warnings: { key: string; params: Record<string, string> }[];
}

/**
 * 원격 프로젝트를 찾아 목록에 넣는다. node·devwiki가 없거나 DevWiki 프로젝트가 아니면 넣지 않는다.
 * @param local 내 PC의 판과 요구 Node 범위
 */
export async function addRemote(host: string, rawPath: string, local: { version: string; requiredNode: string }): Promise<AddedRemote> {
  if (!validHost(host)) throw new DevWikiError('remote.badHost', { host });
  const path = cleanRemotePath(rawPath);
  if (!path) throw new DevWikiError('remote.badPath', { path: rawPath });
  const found = await probeRemote(host, path);
  const install = remoteInstallCommand(local.version);
  if (!found.node) throw new DevWikiError('remote.noNode', { host });
  if (!found.cli || !found.version) throw new DevWikiError('remote.noDevwiki', { host, install });
  if (!found.wiki) throw new DevWikiError('remote.notWiki', { host, path });
  const project = registerRemote({ host, path, node: found.node, nodeVersion: found.nodeVersion, cli: found.cli, version: found.version });
  const warnings: AddedRemote['warnings'] = [];
  if (local.requiredNode && nodeBelowRequired(local.requiredNode, found.nodeVersion)) warnings.push({ key: 'remote.nodeOld', params: { current: found.nodeVersion, required: local.requiredNode } });
  if (found.version !== local.version) warnings.push({ key: 'remote.versionDiffers', params: { remote: found.version, local: local.version, install } });
  return { project, warnings };
}

interface Connection {
  port: number;
  serve: ChildProcess;
  tunnel: ChildProcess;
}

export interface RemoteConnections {
  /** 원격 프로젝트를 연다: 이미 이어져 있으면 그 주소, 아니면 원격 serve와 터널을 띄운다 */
  open(project: RegisteredProject): Promise<{ url: string }>;
  /** 이어진 원격의 내 PC 포트 */
  port(root: string): number | undefined;
  /** 이어진 원격을 끝내고 원격의 지금 판으로 바로 다시 띄운다. 원격 판을 다시 찾아 목록에 적는다 */
  restart(project: RegisteredProject): Promise<{ url: string }>;
  close(root: string): void;
  closeAll(): void;
  readonly size: number;
}

/**
 * 원격 연결들. 원격 serve는 보는 화면이 없으면 IDLE_EXIT_SECONDS 뒤 스스로 끝나고, 그러면 그 연결 ssh가 끝나 터널도 닫는다.
 * @param hubUrl 원격 화면의 프로젝트 메뉴 대신 보일 내 PC 허브 주소
 * @param local 내 PC 판: 원격 판이 달라도 열고(허브 목록이 판 차이를 알린다), 띄우지 못하면 설치 명령을 안내한다
 * @param onChange 연결이 생기거나 끝날 때 (허브의 유휴 종료 판단)
 */
export function createRemoteConnections(hubUrl: () => string, local: { version: string }, onChange: () => void = () => {}): RemoteConnections {
  const live = new Map<string, Connection>();
  const drop = (root: string) => {
    const c = live.get(root);
    if (!c) return;
    live.delete(root);
    c.serve.kill();
    c.tunnel.kill();
    onChange();
  };

  const start = async (project: RegisteredProject, info: RemoteInfo): Promise<{ url: string } | { failed: string }> => {
    const command = [shellQuote(info.node), shellQuote(info.cli), 'serve', '--root', shellQuote(info.path), '--port', '0', '--idle-exit', String(IDLE_EXIT_SECONDS), '--hub-url', shellQuote(hubUrl())].join(' ');
    const serve = startSsh(['--', info.host, command]);
    const remotePort = await new Promise<number | { failed: string }>(resolve => {
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        serve.kill();
        resolve({ failed: lastLines(err) || 'timeout' });
      }, START_TIMEOUT_MS);
      const onData = (chunk: string) => {
        out = append(out, chunk);
        const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(out);
        if (!m) return;
        clearTimeout(timer);
        // 그 뒤로 원격 serve가 찍는 접근 기록은 읽지 않고 흘려 버린다 (파이프가 차서 원격이 멈추지 않게)
        serve.stdout!.off('data', onData).resume();
        resolve(Number(m[1]));
      };
      serve.stdout!.setEncoding('utf8').on('data', onData);
      serve.stderr!.setEncoding('utf8').on('data', chunk => (err = append(err, chunk)));
      serve.on('error', e => {
        clearTimeout(timer);
        resolve({ failed: e.message });
      });
      serve.on('close', code => {
        clearTimeout(timer);
        resolve({ failed: lastLines(err) || `exit ${code}` });
      });
    });
    if (typeof remotePort !== 'number') return remotePort;

    const first = portForKey(project.root, REMOTE_PORT_MIN, REMOTE_PORT_MAX);
    const range = REMOTE_PORT_MAX - REMOTE_PORT_MIN + 1;
    for (let i = 0; i < range; i++) {
      const port = REMOTE_PORT_MIN + ((first - REMOTE_PORT_MIN + i) % range);
      if ((await probe(port, 500)).kind !== 'free') continue;
      const tunnel = startSsh(['-N', '-o', 'ExitOnForwardFailure=yes', '-L', `127.0.0.1:${port}:127.0.0.1:${remotePort}`, '--', info.host]);
      let tunnelErr = '';
      let tunnelDone = false;
      tunnel.stderr!.setEncoding('utf8').on('data', c => (tunnelErr = append(tunnelErr, c)));
      tunnel.on('close', () => (tunnelDone = true));
      tunnel.on('error', e => ((tunnelErr += e.message), (tunnelDone = true)));
      const until = Date.now() + START_TIMEOUT_MS;
      while (!tunnelDone && Date.now() < until) {
        if ((await probe(port, 500)).kind === 'project') {
          const conn = { port, serve, tunnel };
          live.set(project.root, conn);
          // 끝난 연결이 그 뒤에 새로 연 같은 원격의 연결을 끊지 않게, 자기 연결일 때만 정리한다
          const dropMine = () => live.get(project.root) === conn && drop(project.root);
          serve.on('close', dropMine);
          tunnel.on('close', dropMine);
          onChange();
          return { url: `http://127.0.0.1:${port}/` };
        }
        await new Promise(r => setTimeout(r, 200));
      }
      const bindFailed = tunnelDone;
      tunnel.kill();
      // 그 사이 다른 프로그램이 포트를 잡았으면 다음 칸으로, 아니면 터널 자체가 안 된다. 스스로 끝나지 않은 터널은 포트를 잡은 것이다:
      // 방금 끝낸 터널이 아직 답하는 것을 남의 프로그램으로 보고 칸마다 다시 기다리지 않는다
      if (bindFailed && (await probe(port, 500)).kind !== 'free') continue;
      serve.kill();
      throw new DevWikiError('remote.tunnelFailed', { host: info.host, detail: lastLines(tunnelErr) || 'timeout' });
    }
    serve.kill();
    throw new DevWikiError('app.noFreePort', { port: first, min: REMOTE_PORT_MIN, max: REMOTE_PORT_MAX });
  };

  /** @param fresh 원격 판을 늘 다시 찾는다(다시 띄우기: 원격에서 판을 올렸어도 허브와 같은 판이면 찾지 않던 것을 막는다) */
  const openOnce = async (project: RegisteredProject, fresh = false): Promise<{ url: string }> => {
    const existing = live.get(project.root);
    if (!fresh && existing && (await probe(existing.port, 500)).kind === 'project') return { url: `http://127.0.0.1:${existing.port}/` };
    drop(project.root);
    let info = project.remote;
    if (!info) throw new DevWikiError('remote.notRemote', { root: project.root });
    const refresh = async (): Promise<RemoteInfo> => {
      const found = await probeRemote(info!.host, info!.path);
      if (!found.node || !found.cli || !found.version) throw new DevWikiError('remote.noDevwiki', { host: info!.host, install: remoteInstallCommand(local.version) });
      return registerRemote({ ...info!, node: found.node, nodeVersion: found.nodeVersion, cli: found.cli, version: found.version }).remote!;
    };
    // 판이 다르면 그 사이 원격을 올렸을 수 있어 한 번 다시 찾는다(목록이 보이는 판도 맞춘다)
    if (fresh || info.version !== local.version) info = await refresh();
    let started = await start(project, info);
    // 저장한 경로로 실행하지 못하면(원격에서 node·devwiki를 옮김) 한 번 다시 찾아 띄운다
    if ('failed' in started) {
      const again = await refresh();
      if (again.node !== info.node || again.cli !== info.cli) started = await start(project, again);
    }
    if ('failed' in started) {
      // 판이 다르면 옛 판이 이 판의 serve 옵션(--hub-url 등)을 모를 수 있다: 같은 판 설치를 안내한다
      if (info.version !== local.version) throw new DevWikiError('remote.versionMismatch', { remote: info.version, local: local.version, install: remoteInstallCommand(local.version), detail: started.failed });
      throw new DevWikiError('remote.startFailed', { host: info.host, detail: started.failed });
    }
    return started;
  };

  // 같은 원격을 동시에 여는 요청(더블클릭·두 탭)은 진행 중인 열기 하나를 함께 기다린다.
  // 따로 열면 serve·터널이 둘 생기고, 앞 연결이 끝날 때 뒤 연결을 지웠다
  const opening = new Map<string, Promise<{ url: string }>>();
  const track = (root: string, p: Promise<{ url: string }>) => {
    // 여는 도중에 다시 띄우면 줄은 다시 띄우기의 것이다. 먼저 끝난 쪽이 지우면 그 뒤에 온 열기가 serve를 하나 더 띄운다
    const tracked = p.finally(() => {
      if (opening.get(root) === tracked) opening.delete(root);
    });
    opening.set(root, tracked);
    return tracked;
  };

  /**
   * 다시 띄우기: 진행 중인 열기를 기다린 뒤 연결을 끝내고 다시 연다. 내 PC 포트가 풀릴 때까지 잠깐 기다려 같은 주소로 열면,
   * 열려 있던 원격 창이 그 주소로 다시 이어지고 판이 바뀌었으면 스스로 새로 고친다
   */
  const restartOnce = async (project: RegisteredProject): Promise<{ url: string }> => {
    const old = live.get(project.root)?.port;
    drop(project.root);
    for (const until = Date.now() + PORT_RELEASE_MS; old !== undefined && Date.now() < until; ) {
      if ((await probe(old, 300)).kind === 'free') break;
      await new Promise(r => setTimeout(r, 100));
    }
    return openOnce(project, true);
  };

  return {
    open(project) {
      return opening.get(project.root) ?? track(project.root, openOnce(project));
    },
    restart(project) {
      const before = opening.get(project.root)?.catch(() => undefined) ?? Promise.resolve();
      return track(project.root, before.then(() => restartOnce(project)));
    },
    port: root => live.get(root)?.port,
    close: drop,
    closeAll() {
      for (const root of [...live.keys()]) drop(root);
    },
    get size() {
      return live.size;
    },
  };
}

const lastLines = (text: string, n = 5) => text.trim().split(/\r?\n/).slice(-n).join('\n');
