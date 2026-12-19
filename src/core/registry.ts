// 사용자 전체 프로젝트 목록 (~/.devwiki-hub/projects.json). 허브가 이 목록에서 프로젝트를 골라 GUI를 띄운다.
// 목록은 부가 기능이라, 쓰지 못해도 init·serve 같은 본 동작은 막지 않는다(부르는 쪽이 오류를 경고로 바꾼다).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { loadConfig } from './config/index.ts';
import { wikiPaths } from './paths.ts';

export interface RegisteredProject {
  root: string;
  /** 목록에 보이는 이름 (저장소 폴더 이름) */
  name: string;
  /** 이 프로젝트의 GUI를 띄울 DevWiki CLI. 없으면 허브를 띄운 CLI를 쓴다. 고정본을 쓰는 검증 대상만 적는다 (DEC-031) */
  cli?: string;
  addedAt: string;
}

/** 허브 서버의 고정 포트. 프로젝트 GUI 포트 범위(GUI_PORT_MIN~MAX) 바로 앞이다 */
export const HUB_PORT = 7810;
export const GUI_PORT_MIN = 7811;
export const GUI_PORT_MAX = 7899;

/**
 * 사용자 전체 DevWiki 폴더. DEVWIKI_HOME으로 바꿀 수 있다 (테스트가 실제 목록을 건드리지 않게).
 * 프로젝트의 `.devwiki`와 이름을 다르게 둔다. 같으면 홈 폴더가 프로젝트로 보인다(옛 판 DevWiki에도).
 */
export function devwikiHome(): string {
  return process.env['DEVWIKI_HOME'] || join(homedir(), '.devwiki-hub');
}

/** DevWiki 프로젝트인가: init이 만드는 설정 파일로 판단한다. `.devwiki` 폴더만으로는 다른 것과 헷갈린다 */
export function isWikiRoot(root: string): boolean {
  return existsSync(wikiPaths(root).config);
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
 * 사람이 앱(`devwiki app`)을 띄운 CLI. 프로젝트 서버가 허브나 다른 프로젝트 서버를 띄울 때 자기 CLI 대신 이것을 쓴다.
 * 고정본 화면에서 띄워도 허브·다른 프로젝트가 그 고정본 판으로 뜨지 않게 하려는 것이다. 파일이 없어졌으면 없는 것으로 본다.
 */
export function hubCli(): string | undefined {
  const cli = readRegistry().hubCli;
  return cli && existsSync(cli) ? cli : undefined;
}

/** 앱을 띄운 CLI를 기록한다. 같으면 쓰지 않는다 */
export function setHubCli(cli: string): void {
  const data = readRegistry();
  if (data.hubCli === resolve(cli)) return;
  writeRegistry({ ...data, hubCli: resolve(cli) });
}

export function findProject(root: string): RegisteredProject | undefined {
  const key = rootKey(root);
  return listProjects().find(p => rootKey(p.root) === key);
}

/**
 * 목록에 넣는다. 이미 있으면 그대로 두되, cli를 주면 그것만 바꾼다(null이면 지운다).
 * 새로 넣었거나 바꿨으면 true.
 */
export function registerProject(root: string, options: { cli?: string | null } = {}): boolean {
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

/** 목록에서 뺀다. 프로젝트 폴더는 건드리지 않는다. 뺐으면 true */
export function unregisterProject(root: string): boolean {
  const projects = listProjects();
  const kept = projects.filter(p => rootKey(p.root) !== rootKey(root));
  if (kept.length === projects.length) return false;
  saveProjects(kept);
  return true;
}

/**
 * 프로젝트의 GUI 포트. 설정(gui.port)이 있으면 그것, auto면 경로로 정한 GUI_PORT_MIN~MAX 중 하나다.
 * 경로가 같으면 늘 같은 포트라 바로가기·북마크 주소가 바뀌지 않는다.
 */
export function projectGuiPort(root: string): { port: number; fixed: boolean } {
  const { port } = loadConfig(wikiPaths(root).config).config.gui;
  if (port !== 'auto') return { port, fixed: true };
  // FNV-1a: 의존성 없이 짧은 문자열을 고르게 흩는다
  let h = 0x811c9dc5;
  for (const ch of rootKey(root)) {
    h ^= ch.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return { port: GUI_PORT_MIN + (h % (GUI_PORT_MAX - GUI_PORT_MIN + 1)), fixed: false };
}
