// 판별 설치 (MS-006): 판마다 ~/.devwiki-hub/versions/<버전>/에 설치하고, 버전과 상관없는 런처(bin/devwiki.mjs)가
// current에 적힌 판을 불러온다. hook·MCP·post-commit·바로가기·허브 목록은 런처만 가리키므로, 판을 바꿔도 다시 설치하지 않는다.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { DevWikiError } from './errors.ts';
import { writeFileAtomic } from './fsx.ts';
import { devwikiHome } from './registry.ts';

/** Release를 올리는 GitHub 저장소 (owner/name) */
export const RELEASE_REPO = 'tjdcks098/devwiki';

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

/** 판 번호 모양인지 (1.2.3, 1.2.3-alpha.4) */
export function isVersion(value: string): boolean {
  return VERSION_PATTERN.test(value);
}

/**
 * 자식 프로세스를 기다린다. GUI 서버가 업데이트 버튼으로 설치할 때도 부르므로, 기다리는 동안 다른 요청을 막지 않게 비동기로 돈다
 */
function run(command: string, args: string[], options: { cwd?: string; shell?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<{ status: number | null; stdout: string; stderr: string; error?: Error }> {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    const child = spawn(command, args, { ...options, windowsHide: true });
    child.stdout?.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', error => resolve({ status: null, stdout, stderr, error }));
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

export interface VersionPaths {
  home: string;
  versions: string;
  bin: string;
  /** 지금 쓰는 판 번호가 적힌 파일 */
  current: string;
  /** 버전과 상관없는 진입점. hook·MCP·post-commit·바로가기가 이것을 가리킨다 */
  launcher: string;
}

export function versionPaths(home = devwikiHome()): VersionPaths {
  const bin = join(home, 'bin');
  return { home, versions: join(home, 'versions'), bin, current: join(home, 'current'), launcher: join(bin, 'devwiki.mjs') };
}

/** 한 판의 CLI 진입 파일 */
export function versionCli(version: string, home = devwikiHome()): string {
  return join(versionPaths(home).versions, version, 'node_modules', 'devwiki', 'dist', 'cli', 'main.js');
}

/**
 * 이 Node가 package.json engines.node의 하한(>=N[.N.N])보다 낮은지. 낮아도 막지 않고 경고만 한다.
 * 범위를 읽지 못하면 경고하지 않는다
 */
export function nodeBelowRequired(range: string, current: string = process.versions.node): boolean {
  const min = /^\s*>=\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?\s*$/.exec(range);
  const now = /^v?(\d+)\.(\d+)\.(\d+)/.exec(current);
  if (!min || !now) return false;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(now[i]) - Number(min[i] ?? 0);
    if (diff !== 0) return diff < 0;
  }
  return false;
}

/** 지금 쓰는 판. 판별 설치를 하지 않았으면 undefined */
export function currentVersion(home = devwikiHome()): string | undefined {
  const file = versionPaths(home).current;
  if (!existsSync(file)) return undefined;
  const v = readFileSync(file, 'utf8').trim();
  return VERSION_PATTERN.test(v) ? v : undefined;
}

/**
 * 이 프로세스를 런처가 띄웠으면 그 런처 파일. 런처는 판을 불러오기 전에 전역 값으로 자기 경로를 남긴다.
 * 환경 변수가 아니라 전역 값을 쓰는 이유: 자식 프로세스(다른 판 CLI로 띄운 서버 등)에 물려주지 않기 위해서다.
 */
export function launcherEntry(): string | undefined {
  const value = (globalThis as { __devwikiLauncher?: unknown }).__devwikiLauncher;
  return typeof value === 'string' ? value : undefined;
}

/**
 * 설정 파일(hook·MCP·post-commit)에 적을 node. fnm은 셸마다 임시 링크(fnm_multishells)로 node를 잡고, Windows의 execPath는 그 링크 그대로다.
 * 그 링크는 셸에서 판을 바꾸면 다른 Node를 가리키고 지워지면 hook이 말없이 꺼지므로, 그 링크가 가리키는 자리를 적는다.
 * 끝까지 풀지는 않는다: 대개 fnm의 기본 판(aliases/default)을 가리키고, 그 자리는 nvm-windows의 링크처럼 판을 바꿔도 남는다
 */
export function nodeEntry(node = process.execPath): string {
  const at = /^(.*[\\/]fnm_multishells[\\/][^\\/]+)[\\/](.+)$/i.exec(node);
  return at ? resolve(dirname(at[1]!), readlinkSync(at[1]!), at[2]!) : node;
}

export function releaseAssetUrl(version: string, file: string): string {
  return `https://github.com/${RELEASE_REPO}/releases/download/v${version}/${file}`;
}

const tgzName = (version: string) => `devwiki-${version}.tgz`;
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

async function download(url: string): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await fetch(url, { redirect: 'follow' });
  } catch (e) {
    throw new DevWikiError('install.downloadFailed', { url, error: e instanceof Error ? e.message : String(e) });
  }
  if (!res.ok) throw new DevWikiError('install.downloadFailed', { url, error: `HTTP ${res.status}` });
  return new Uint8Array(await res.arrayBuffer());
}

/** .sha256 파일(sha256sum 출력: "<hex>  <파일 이름>")에서 해시만 꺼낸다 */
function expectedHash(text: string): string {
  return text.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
}

/** 묶음과 체크섬을 얻는다. from이 있으면 그 파일과 옆의 .sha256(있을 때만)을, 없으면 Release에서 받는다 */
async function fetchPackage(version: string, from: string | undefined): Promise<{ data: Uint8Array; checked: boolean }> {
  if (from) {
    if (!existsSync(from)) throw new DevWikiError('install.fromMissing', { file: from });
    const data = new Uint8Array(readFileSync(from));
    const sum = `${from}.sha256`;
    if (existsSync(sum) && expectedHash(readFileSync(sum, 'utf8')) !== sha256(data)) throw new DevWikiError('install.checksumMismatch', { file: from });
    return { data, checked: existsSync(sum) };
  }
  const data = await download(releaseAssetUrl(version, tgzName(version)));
  const expected = expectedHash(new TextDecoder().decode(await download(releaseAssetUrl(version, `${tgzName(version)}.sha256`))));
  if (expected !== sha256(data)) throw new DevWikiError('install.checksumMismatch', { file: releaseAssetUrl(version, tgzName(version)) });
  return { data, checked: true };
}

/**
 * npm을 부르는 법. 지금 node와 함께 설치된 npm을 먼저 쓴다: fnm·nvm은 터미널을 열 때만 PATH에 넣으므로, 바로가기로 뜬 허브와 GUI 서버는
 * npm을 이름으로 찾지 못한다. 배포판이 npm을 따로 두는 곳(Debian 등)만 이름으로 부르고, 그때는 Windows에서 .cmd라 셸을 거친다
 */
function npmRunner(): { command: string; first: string[]; shell: boolean } {
  const dir = dirname(process.execPath);
  const cli = [join(dir, 'node_modules'), join(dir, '..', 'lib', 'node_modules')].map(modules => join(modules, 'npm', 'bin', 'npm-cli.js')).find(existsSync);
  if (cli) return { command: process.execPath, first: [cli], shell: false };
  const name = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  if (!(process.env['PATH'] ?? '').split(delimiter).some(at => at && existsSync(join(at, name)))) throw new DevWikiError('install.noNpm', { node: process.execPath });
  return { command: 'npm', first: [], shell: true };
}

export interface InstallVersionResult {
  version: string;
  dir: string;
  /** 이미 설치돼 있어 아무것도 받지 않았는지 */
  already: boolean;
  /** 체크섬을 확인했는지 (--from에 .sha256이 없으면 false) */
  checked: boolean;
}

/**
 * 한 판을 versions/<버전>/에 설치한다. 임시 폴더에 묶음을 npm으로 설치하고, 그 판의 --version이 맞는지 본 뒤에 이름을 바꿔 끼운다.
 * 그래서 중간에 실패해도 versions/<버전>/은 생기지 않고, 지금 쓰는 판에는 손대지 않는다.
 */
export async function installVersion(version: string, options: { from?: string; home?: string } = {}): Promise<InstallVersionResult> {
  if (!VERSION_PATTERN.test(version)) throw new DevWikiError('install.badVersion', { version });
  const paths = versionPaths(options.home);
  const dir = join(paths.versions, version);
  if (existsSync(versionCli(version, paths.home))) return { version, dir, already: true, checked: false };
  const { data, checked } = await fetchPackage(version, options.from);
  const staging = join(paths.versions, `.${version}.${process.pid}.partial`);
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  try {
    writeFileSync(join(staging, tgzName(version)), data);
    writeFileSync(join(staging, 'package.json'), `${JSON.stringify({ name: `devwiki-version-${version}`, private: true }, null, 2)}\n`);
    // 셸을 거칠 수도 있다. 인자는 위에서 모양을 확인한 버전으로 만든 고정 문자열뿐이다.
    // 묶음 체크섬은 의존성을 덮지 않는다. 설치 스크립트가 필요한 실행 의존성은 없으므로 꺼서, 바뀐 의존성이 설치하는 순간에 돌지 않게 한다
    const { command, first, shell } = npmRunner();
    const args = [...first, 'install', `./${tgzName(version)}`, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'];
    const npm = shell ? await run([command, ...args].join(' '), [], { cwd: staging, shell }) : await run(command, args, { cwd: staging });
    if (npm.status !== 0) throw new DevWikiError('install.npmFailed', { error: (npm.stderr || npm.error?.message || '').trim().slice(0, 2000) });
    const cli = join(staging, 'node_modules', 'devwiki', 'dist', 'cli', 'main.js');
    const got = (await run(process.execPath, [cli, '--version'])).stdout.trim();
    if (got !== version) throw new DevWikiError('install.verifyFailed', { version, got: got || '?' });
    rmSync(dir, { recursive: true, force: true });
    renameSync(staging, dir);
  } catch (e) {
    rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw e;
  }
  return { version, dir, already: false, checked };
}

// 런처는 버전과 상관없이 한 번 쓰면 바뀌지 않는 작은 파일이다. 어느 판이 만들어도 같은 내용이어야 한다.
const LAUNCHER = `// DevWiki 런처: devwiki install이 만든다. 고치지 마세요.
// current에 적힌 판을 불러온다. 첫 인자가 --hook이면 Claude Code hook 진입점을 부른다.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const self = fileURLToPath(import.meta.url);
const home = dirname(dirname(self));
let version;
try {
  version = readFileSync(join(home, 'current'), 'utf8').trim();
} catch {
  console.error('DevWiki: ' + join(home, 'current') + ' 파일이 없습니다. devwiki install을 다시 실행하세요.');
  process.exit(1);
}
const dist = join(home, 'versions', version, 'node_modules', 'devwiki', 'dist');
const hook = process.argv[2] === '--hook';
if (hook) process.argv.splice(2, 1);
globalThis.__devwikiLauncher = self;
await import(pathToFileURL(join(dist, hook ? 'hooks/main.js' : 'cli/main.js')).href);
`;

/** 0.1.0-alpha.13까지 쓴 devwiki.cmd의 길이 */
const OLD_CMD_BYTES = 29;

/** 터미널에서 devwiki로 부르는 짧은 실행 파일들. PATH에 bin을 더하면 쓴다 */
function writeShims(bin: string): void {
  // cmd는 이름만 적은 node를 지금 폴더에서 먼저 찾는다. 받은 저장소의 node.cmd가 돌지 않게 PATH에서만 찾게 한다
  // DEVWIKI_EXE_PATH는 그 값을 사용자가 아니라 우리가 넣었다는 표시다 (exe-path.ts).
  // cmd는 배치 파일을 한 줄 돌릴 때마다 다시 열어 읽던 자리부터 잇는다. 이 파일로 부른 install·upgrade가 이 파일을 바꾸므로, 옛 파일이 끝나는
  // 자리에서 새 줄이 시작해 그대로 끝나게 한다. 그러지 않으면 글자 가운데부터 이어져 오류를 내고 같은 명령을 한 번 더 돌린다.
  // 이 글을 다시 바꿀 때는 지금 글이 끝나는 자리도 같게 한다
  writeFileAtomic(join(bin, 'devwiki.cmd'), `${'@goto run'.padEnd(OLD_CMD_BYTES - 2)}\r\n@exit /b %errorlevel%\r\n:run\r\n` + '@setlocal\r\n@if not defined NoDefaultCurrentDirectoryInExePath set "DEVWIKI_EXE_PATH=1"\r\n@set "NoDefaultCurrentDirectoryInExePath=1"\r\n@node "%~dp0devwiki.mjs" %*\r\n');
  const sh = join(bin, 'devwiki');
  writeFileAtomic(sh, '#!/bin/sh\nexec node "$(dirname "$0")/devwiki.mjs" "$@"\n');
  chmodSync(sh, 0o755);
}

/** 런처와 짧은 실행 파일을 쓰고 current를 이 판으로 바꾼다. 판이 설치돼 있어야 한다 */
export function activateVersion(version: string, home = devwikiHome()): VersionPaths {
  if (!existsSync(versionCli(version, home))) throw new DevWikiError('install.notInstalled', { version });
  const paths = versionPaths(home);
  mkdirSync(paths.bin, { recursive: true });
  writeFileAtomic(paths.launcher, LAUNCHER);
  writeShims(paths.bin);
  writeFileAtomic(paths.current, `${version}\n`);
  return paths;
}
