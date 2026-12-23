// 사용자 전체 프로젝트 목록 (~/.devwiki-hub/projects.json). 허브가 이 목록에서 프로젝트를 골라 GUI를 띄운다.
// 목록은 부가 기능이라, 쓰지 못해도 init·serve 같은 본 동작은 막지 않는다(부르는 쪽이 오류를 경고로 바꾼다).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { loadConfig } from './config/index.ts';
import { existsLocal, updateFile } from './fsx.ts';
import { devwikiHome } from './home.ts';
import { wikiPaths } from './paths.ts';

export interface RegisteredProject {
  root: string;
  /** 목록에 보이는 이름 (저장소 폴더 이름) */
  name: string;
  /** 이 프로젝트의 GUI를 띄울 DevWiki CLI. 없으면 허브를 띄운 CLI를 쓴다. 고정본을 쓰는 검증 대상만 적는다 (DEC-031) */
  cli?: string;
  /** 원격 프로젝트(DEC-144). 있으면 root는 `호스트:경로`이고, 허브가 ssh로 연다 */
  remote?: RemoteInfo;
  addedAt: string;
  /** 마지막으로 연 때. 프로젝트 메뉴·허브가 최근에 쓴 순으로 보인다 */
  usedAt?: string;
}

/** 원격 프로젝트를 여는 데 쓰는 것: 등록할 때 원격 로그인 셸로 찾은 절대 경로와 판 */
export interface RemoteInfo {
  host: string;
  /** 원격 프로젝트 루트 (POSIX 절대 경로) */
  path: string;
  node: string;
  nodeVersion: string;
  cli: string;
  version: string;
}

/** 원격 프로젝트의 목록 열쇠 */
export const remoteRoot = (host: string, path: string): string => `${host}:${path}`;

/** 허브 서버의 고정 포트. 프로젝트 GUI 포트 범위(GUI_PORT_MIN~MAX) 바로 앞이다 */
export const HUB_PORT = 7810;
export const GUI_PORT_MIN = 7811;
export const GUI_PORT_MAX = 7899;
/**
 * 원격 프로젝트의 내 PC 쪽 포트 범위. 로컬 프로젝트와 겹치지 않게 나눈다: 브라우저는 주소(포트까지)마다 서비스 워커를 기억하므로,
 * 같은 포트를 돌려 쓰면 뚫린 원격이 심은 워커가 나중에 그 포트로 뜬 로컬 프로젝트의 화면과 쓰기 토큰을 가로챈다
 */
export const REMOTE_PORT_MIN = 7900;
export const REMOTE_PORT_MAX = 7988;

export { devwikiHome };

/** DevWiki 프로젝트인가: init이 만드는 설정 파일로 판단한다. `.devwiki` 폴더만으로는 다른 것과 헷갈린다 */
export function isWikiRoot(root: string): boolean {
  return existsLocal(wikiPaths(root).config);
}

/** dir의 위쪽 폴더 가운데 가장 가까운 위키. git 저장소 밖으로는 나가지 않는다: 거기 있는 위키는 다른 저장소의 것이다 */
export function parentWikiRoot(dir: string): string | undefined {
  for (let at = dir; !existsSync(join(at, '.git')); ) {
    const up = dirname(at);
    if (up === at) return undefined;
    if (isWikiRoot(up)) return up;
    at = up;
  }
  return undefined;
}

const registryFile = () => join(devwikiHome(), 'projects.json');

/** 허브 서버의 접근 기록. 허브는 프로젝트 밖이라 사용자 전체 폴더에 둔다 */
export function hubAccessLogFile(): string {
  return join(devwikiHome(), 'access.log');
}

/** 같은 프로젝트인지 비교할 열쇠. Windows 경로는 대소문자를 가리지 않는다 */
export function rootKey(root: string): string {
  const abs = resolve(root);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

interface RegistryData {
  projects: RegisteredProject[];
  hubCli?: string;
}

function readRegistry(): RegistryData {
  const file = registryFile();
  if (!existsSync(file)) return { projects: [] };
  const data = JSON.parse(readFileSync(file, 'utf8')) as { projects?: RegisteredProject[]; hubCli?: string };
  return { projects: Array.isArray(data.projects) ? data.projects : [], ...(typeof data.hubCli === 'string' ? { hubCli: data.hubCli } : {}) };
}

function writeRegistry(data: RegistryData): void {
  const file = registryFile();
  mkdirSync(devwikiHome(), { recursive: true });
  // 다른 프로세스가 동시에 읽어도 반쯤 쓴 파일을 보지 않게 임시 파일을 옮겨 바꾼다
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  renameSync(tmp, file);
}

export function listProjects(): RegisteredProject[] {
  return readRegistry().projects;
}

function saveProjects(projects: RegisteredProject[]): void {
  writeRegistry({ ...readRegistry(), projects });
}

/**
 * 목록을 읽고 고치고 쓰는 일은 잠금 안에서 한다. 프로젝트 화면을 열 때마다 사용 시각을 적으므로,
 * 다른 프로세스(init·허브·다른 프로젝트 서버)의 등록과 겹치면 잠금 없이는 한쪽 변경이 사라진다
 */
function editRegistry<T>(fn: () => T): T {
  mkdirSync(devwikiHome(), { recursive: true });
  return updateFile(registryFile(), fn);
}

/**
 * 사람이 앱(`devwiki app`)을 띄운 CLI. 프로젝트 서버가 허브나 다른 프로젝트 서버를 띄울 때 자기 CLI 대신 이것을 쓴다.
 * 고정본 화면에서 띄워도 허브·다른 프로젝트가 그 고정본 판으로 뜨지 않게 하려는 것이다. 파일이 없어졌으면 없는 것으로 본다.
 */
export function hubCli(): string | undefined {
  const cli = readRegistry().hubCli;
  return cli && existsSync(cli) ? cli : undefined;
}

/** 앱을 띄운 CLI를 기록한다. 같으면 쓰지 않는다 */
export function setHubCli(cli: string): void {
  if (readRegistry().hubCli === resolve(cli)) return;
  editRegistry(() => writeRegistry({ ...readRegistry(), hubCli: resolve(cli) }));
}

/** 같은 프로젝트인가. 원격은 `호스트:경로` 글자 그대로 비교한다(내 PC 경로로 풀면 안 된다) */
const sameProject = (p: RegisteredProject, root: string): boolean => (p.remote ? p.root === root : rootKey(p.root) === rootKey(root));

export function findProject(root: string): RegisteredProject | undefined {
  return listProjects().find(p => sameProject(p, root));
}

/** 원격 프로젝트를 넣거나, 이미 있으면 찾은 경로·판을 바꾼다 */
export function registerRemote(info: RemoteInfo): RegisteredProject {
  return editRegistry(() => registerRemoteLocked(info));
}

function registerRemoteLocked(info: RemoteInfo): RegisteredProject {
  const root = remoteRoot(info.host, info.path);
  const projects = listProjects();
  const existing = projects.find(p => p.remote && p.root === root);
  const entry: RegisteredProject = existing ?? { root, name: `${info.path.split('/').filter(Boolean).pop() ?? info.path} (${info.host})`, addedAt: new Date().toISOString() };
  entry.remote = info;
  saveProjects(existing ? projects : [...projects, entry]);
  return entry;
}

/**
 * 목록에 넣는다. 이미 있으면 그대로 두되, cli를 주면 그것만 바꾼다(null이면 지운다).
 * 새로 넣었거나 바꿨으면 true.
 */
export function registerProject(root: string, options: { cli?: string | null } = {}): boolean {
  return editRegistry(() => registerProjectLocked(root, options));
}

function registerProjectLocked(root: string, options: { cli?: string | null }): boolean {
  const abs = resolve(root);
  const projects = listProjects();
  const existing = projects.find(p => rootKey(p.root) === rootKey(abs));
  if (existing) {
    if (options.cli === undefined || (options.cli ?? undefined) === existing.cli) return false;
    if (options.cli === null) delete existing.cli;
    else existing.cli = resolve(options.cli);
  } else {
    projects.push({ root: abs, name: basename(abs) || abs, ...(options.cli ? { cli: resolve(options.cli) } : {}), addedAt: new Date().toISOString() });
  }
  saveProjects(projects);
  return true;
}

/** 같은 프로젝트를 이 간격 안에 다시 열면 적지 않는다: 화면을 새로 고칠 때마다 목록 파일을 쓰지 않으려는 것이다 */
const USED_AT_MIN_GAP_MS = 60_000;

/** 프로젝트를 연 때를 적는다. 목록에 없으면 아무것도 하지 않는다 */
export function markProjectUsed(root: string, now = new Date()): void {
  const recent = (p: RegisteredProject | undefined) => !p || (p.usedAt !== undefined && now.getTime() - Date.parse(p.usedAt) < USED_AT_MIN_GAP_MS);
  // 대부분의 열기는 1분 안이라 쓰지 않는다. 그때는 잠금도 잡지 않는다
  if (recent(findProject(root))) return;
  editRegistry(() => {
    const projects = listProjects();
    const project = projects.find(p => sameProject(p, root));
    if (recent(project)) return;
    project!.usedAt = now.toISOString();
    saveProjects(projects);
  });
}

/** 최근에 연 순. 열어 본 적이 없으면 넣은 때로 센다 */
export function byRecentUse(a: RegisteredProject, b: RegisteredProject): number {
  const at = (p: RegisteredProject) => p.usedAt ?? p.addedAt;
  return at(b).localeCompare(at(a));
}

/** 목록에서 뺀다. 프로젝트 폴더는 건드리지 않는다. 뺐으면 true */
export function unregisterProject(root: string): boolean {
  return editRegistry(() => {
    const projects = listProjects();
    const kept = projects.filter(p => !sameProject(p, root));
    if (kept.length === projects.length) return false;
    saveProjects(kept);
    return true;
  });
}

/**
 * 프로젝트의 GUI 포트. 설정(gui.port)이 있으면 그것, auto면 경로로 정한 GUI_PORT_MIN~MAX 중 하나다.
 * 경로가 같으면 늘 같은 포트라 바로가기·북마크 주소가 바뀌지 않는다.
 */
export function projectGuiPort(root: string): { port: number; fixed: boolean } {
  const { port } = loadConfig(wikiPaths(root).config).config.gui;
  if (port !== 'auto') return { port, fixed: true };
  return { port: portForKey(rootKey(root)), fixed: false };
}

/** 열쇠(경로)로 정한 min~max 중 하나. 원격 프로젝트의 내 PC 쪽 포트는 REMOTE_PORT_MIN~MAX로 부른다 */
export function portForKey(key: string, min = GUI_PORT_MIN, max = GUI_PORT_MAX): number {
  // FNV-1a: 의존성 없이 짧은 문자열을 고르게 흩는다
  let h = 0x811c9dc5;
  for (const ch of key) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return min + (h % (max - min + 1));
}
