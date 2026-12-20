// 업데이트 확인 (MS-006): GitHub Release 목록에서 지금 판보다 새로운 판을 찾고, 결과를 사용자 전체 폴더에 남긴다.
// 확인 결과·자동 확인 설정은 판·프로젝트와 상관없는 사용자 전체 값이라 ~/.devwiki-hub/update.json 하나에 둔다.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './fsx.ts';
import { devwikiHome } from './registry.ts';
import { currentVersion, isVersion, RELEASE_REPO, versionCli, versionPaths } from './versions.ts';

/** 자동 확인 간격: 하루 */
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** 옛 판은 새것부터 이만큼만 남긴다 (지금 판과 이 프로세스가 도는 판은 따로 남긴다) */
export const KEEP_VERSIONS = 3;
const CHECK_TIMEOUT_MS = 15_000;

export interface ReleaseInfo {
  version: string;
  /** Release 페이지 주소 */
  url: string;
  publishedAt?: string;
}

export interface UpdateState {
  /** 하루 한 번 자동으로 확인하는지 (사용자 전체 설정, 기본 켬) */
  autoCheck: boolean;
  /** 마지막으로 확인을 시도한 시각 (ISO). 실패해도 남겨 하루 안에 다시 묻지 않는다 */
  checkedAt?: string;
  /** 마지막 확인에서 찾은 가장 새로운 판. 없으면 null */
  latest?: ReleaseInfo | null;
  /** 마지막 확인이 실패했으면 그 이유 */
  error?: string;
}

const stateFile = (home: string) => join(home, 'update.json');

export function readUpdateState(home = devwikiHome()): UpdateState {
  try {
    const raw = JSON.parse(readFileSync(stateFile(home), 'utf8')) as Partial<UpdateState>;
    return {
      autoCheck: raw.autoCheck !== false,
      ...(typeof raw.checkedAt === 'string' && { checkedAt: raw.checkedAt }),
      ...(raw.latest !== undefined && { latest: raw.latest }),
      ...(typeof raw.error === 'string' && { error: raw.error }),
    };
  } catch {
    return { autoCheck: true };
  }
}

function writeUpdateState(state: UpdateState, home: string): void {
  // 처음 쓰는 PC는 사용자 전체 폴더가 아직 없다(허브만 띄우고 프로젝트를 넣기 전)
  mkdirSync(home, { recursive: true });
  writeFileAtomic(stateFile(home), `${JSON.stringify(state, null, 2)}\n`);
}

export function setAutoCheck(on: boolean, home = devwikiHome()): UpdateState {
  const state = { ...readUpdateState(home), autoCheck: on };
  writeUpdateState(state, home);
  return state;
}

/** 자동 확인할 때가 됐는지: 켜져 있고, 마지막 시도에서 하루가 지났으면 */
export function updateCheckDue(state: UpdateState, now = Date.now()): boolean {
  if (!state.autoCheck) return false;
  const last = state.checkedAt ? Date.parse(state.checkedAt) : NaN;
  return !Number.isFinite(last) || now - last >= UPDATE_CHECK_INTERVAL_MS;
}

/** semver 우선순위 비교. a가 새로우면 양수. 모양이 다르면 글자로 비교한다 */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core = '', pre] = v.replace(/^v/, '').split(/-(.*)/s, 2);
    return { core: core.split('.').map(Number), pre: pre === undefined ? undefined : pre.split('.') };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (d) return d;
  }
  // 프리릴리스가 없는 쪽이 더 새롭다 (1.0.0 > 1.0.0-alpha.1)
  if (!x.pre || !y.pre) return x.pre ? -1 : y.pre ? 1 : 0;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

interface GithubRelease {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  html_url?: unknown;
  published_at?: unknown;
  assets?: { name?: unknown }[];
}

/**
 * Release 목록에서 지금 판보다 새로운 가장 새 판을 고른다. 묶음과 체크섬이 모두 올라간 Release만 본다.
 * 지금 판이 프리릴리스(알파 등)면 프리릴리스도 보고, 정식 판이면 정식 판만 본다
 */
export function pickLatest(releases: GithubRelease[], current: string): ReleaseInfo | null {
  const withPre = current.includes('-');
  let best: ReleaseInfo | null = null;
  for (const r of releases) {
    const version = typeof r.tag_name === 'string' ? r.tag_name.replace(/^v/, '') : '';
    if (!isVersion(version) || r.draft === true || (r.prerelease === true && !withPre)) continue;
    const names = new Set((r.assets ?? []).map(a => a.name));
    if (!names.has(`devwiki-${version}.tgz`) || !names.has(`devwiki-${version}.tgz.sha256`)) continue;
    if (compareVersions(version, current) <= 0 || (best && compareVersions(version, best.version) <= 0)) continue;
    best = {
      version,
      url: typeof r.html_url === 'string' ? r.html_url : `https://github.com/${RELEASE_REPO}/releases/tag/v${version}`,
      ...(typeof r.published_at === 'string' && { publishedAt: r.published_at }),
    };
  }
  return best;
}

/** Release 목록 주소. 시험은 DEVWIKI_RELEASE_API로 로컬 서버를 가리킨다 */
function releasesUrl(): string {
  return process.env['DEVWIKI_RELEASE_API'] || `https://api.github.com/repos/${RELEASE_REPO}/releases?per_page=30`;
}

/** GitHub에 바로 묻고 결과를 남긴다. 실패해도 던지지 않고 error에 남긴다 (화면이 이유를 보인다) */
export async function checkForUpdate(current: string, home = devwikiHome()): Promise<UpdateState> {
  const base = readUpdateState(home);
  const checkedAt = new Date().toISOString();
  let state: UpdateState;
  try {
    const res = await fetch(releasesUrl(), {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'devwiki' },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = (await res.json()) as unknown;
    if (!Array.isArray(list)) throw new Error('unexpected response');
    state = { autoCheck: base.autoCheck, checkedAt, latest: pickLatest(list as GithubRelease[], current) };
  } catch (e) {
    // 실패하면 전에 찾은 판은 그대로 보인다
    state = { autoCheck: base.autoCheck, checkedAt, ...(base.latest !== undefined && { latest: base.latest }), error: e instanceof Error ? e.message : String(e) };
  }
  writeUpdateState(state, home);
  return state;
}

/** 판 폴더에 설치를 마친 판들 (새것부터). 설치 중인 임시 폴더는 뺀다 */
export function installedVersions(home = devwikiHome()): string[] {
  const dir = versionPaths(home).versions;
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(v => isVersion(v) && existsSync(versionCli(v, home)))
    .sort((a, b) => compareVersions(b, a));
}

/**
 * 옛 판 폴더를 지운다. 새것부터 KEEP_VERSIONS개와, 지금 판(current)·keep에 준 판(이 프로세스가 도는 판)은 남긴다.
 * 지우지 못한 폴더(다른 프로세스가 쓰는 중 등)는 건너뛴다
 */
export function pruneVersions(keep: string[] = [], home = devwikiHome()): string[] {
  const all = installedVersions(home);
  const current = currentVersion(home);
  const kept = new Set([...all.slice(0, KEEP_VERSIONS), ...keep, ...(current ? [current] : [])]);
  const removed: string[] = [];
  for (const v of all) {
    if (kept.has(v)) continue;
    try {
      rmSync(join(versionPaths(home).versions, v), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed.push(v);
    } catch {
      // 다음 업데이트 때 다시 시도한다
    }
  }
  return removed;
}
