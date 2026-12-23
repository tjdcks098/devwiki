import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { offDisk } from '../fsx.ts';
import { devwikiHome } from '../home.ts';
import { isGitDirName } from '../paths.ts';
import { fromTop, gitAsync, gitAt, loadGitPrefix } from '../wiki/page.ts';
import { globMatches } from './glob.ts';

/**
 * 경로가 glob과 맞으면 true. 경로는 루트 기준 '/' 표기여야 한다.
 * '**'는 점으로 시작하는 이름과 맞지 않아 '.devwiki/**'가 '.devwiki/.gitignore'와 맞지 않는다.
 * 그래서 상위 디렉터리 안의 가상 파일('dir/_')이 맞으면 그 아래 전부가 맞는 것으로 본다.
 * 제외 규칙과 의도 문서의 covers가 같은 규칙을 쓴다.
 */
export function matchesPattern(relPath: string, pattern: string): boolean {
  return matchesAny(patternCandidates(relPath), pattern);
}

/** 경로 자신과 상위 디렉터리마다의 가상 파일('dir/_') */
function patternCandidates(relPath: string): string[] {
  const parts = relPath.split('/');
  const candidates = [relPath];
  for (let i = 1; i < parts.length; i++) candidates.push(`${parts.slice(0, i).join('/')}/_`);
  return candidates;
}

function matchesAny(candidates: Iterable<string>, pattern: string): boolean {
  // 파일마다 불리는 곳이 많아 판정 함수를 만들지 않고 바로 댄다 (candidateTest와 같은 판정)
  const prefix = literalPrefix(pattern);
  const parts = literalParts(pattern);
  for (const c of candidates) if (c.startsWith(prefix) && parts.every(p => c.includes(p)) && globMatches(c, pattern)) return true;
  return false;
}

/** 후보 하나가 glob에 맞는가 */
function candidateTest(pattern: string): (candidate: string) => boolean {
  // 빠른 길: glob의 고정 앞부분으로 시작하지 않는 후보는 절대 맞지 않는다. 비싼 glob 대조를 대부분 건너뛴다.
  // (파일 1만 개에서 의도 문서 동기화가 290ms 걸리던 주원인이 이 대조였다.)
  const prefix = literalPrefix(pattern);
  const parts = literalParts(pattern);
  return c => c.startsWith(prefix) && parts.every(p => c.includes(p)) && globMatches(c, pattern);
}

const candidateLists = new WeakMap<readonly { path: string }[], string[][]>();

/**
 * 항목 가운데 경로가 glob에 맞는 것. 결과는 경로마다 matchesPattern을 부른 것과 같다.
 * 같은 목록(배열)에 glob을 여럿 대볼 때 경로마다 후보(상위 디렉터리 가상 파일)를 한 번만 만든다:
 * 연결 다시 계산이 glob 연결마다 파일 5000개의 후보를 새로 만들어, 파일 하나를 고쳐도 100ms가 넘게 들었다.
 * 목록은 만든 뒤 고치지 않는 배열이어야 한다(기억이 배열에 붙는다)
 */
export function filterByPattern<T extends { path: string }>(items: readonly T[], pattern: string): T[] {
  let lists = candidateLists.get(items);
  if (!lists) candidateLists.set(items, (lists = items.map(item => patternCandidates(item.path))));
  const found = lists;
  // 상위 폴더 가상 파일은 같은 폴더의 파일마다 되풀이되므로 이 대조 안에서 답을 기억한다
  const test = candidateTest(pattern);
  const dirs = new Map<string, boolean>();
  const dirTest = (c: string) => {
    let hit = dirs.get(c);
    if (hit === undefined) dirs.set(c, (hit = test(c)));
    return hit;
  };
  return items.filter((_, i) => found[i]!.some((c, j) => (j === 0 ? test(c) : dirTest(c))));
}

const partsCache = new Map<string, string[]>();

/** 경로 조각에 '.'·'..'이 있는 패턴: matchesGlob은 그 조각을 풀어 맞추므로('a/./b'가 'a/b'에 맞음) 글자 비교 지름길을 쓰지 않는다 */
const hasDotSegment = (pattern: string) => /(^|\/)\.\.?(\/|$)/.test(pattern);

/**
 * glob의 글자 그대로인 경로 조각들(예: '**\/node_modules/**'의 'node_modules'). 맞는 경로는 이 조각을 모두 경로 조각으로
 * 가지므로 글자로도 포함한다. 앞부분 고정 문자열이 없는 '**\/이름/**' 규칙에서 비싼 glob 대조를 대부분 건너뛰는 데 쓴다.
 * 특수 문자가 든 조각은 빼고, 이스케이프나 '!'로 시작하는 패턴은 조각을 쓰지 않는다
 */
function literalParts(pattern: string): string[] {
  let parts = partsCache.get(pattern);
  if (parts === undefined) {
    parts = pattern.includes('\\') || pattern.startsWith('!') || hasDotSegment(pattern) ? [] : pattern.split('/').filter(s => s !== '' && !/[*?[\]{}()!+@]/.test(s));
    partsCache.set(pattern, parts);
  }
  return parts;
}

/**
 * 경로 여럿 중 하나라도 glob에 맞는지 묻는 함수. 같은 경로 묶음에 glob을 여럿 대볼 때 쓴다:
 * 후보(상위 디렉터리 가상 파일 포함)를 한 번만 만들고 겹치는 것은 합친다. 결과는 경로마다 matchesPattern을 부른 것과 같다
 */
export function pathsMatcher(paths: Iterable<string>): (pattern: string) => boolean {
  const candidates = new Set<string>();
  for (const p of paths) for (const c of patternCandidates(p)) candidates.add(c);
  return pattern => matchesAny(candidates, pattern);
}

const prefixCache = new Map<string, string>();

/** glob에서 첫 특수 문자 앞까지의 고정 문자열. 이스케이프가 있으면 안전하게 빈 문자열로 둔다. */
export function literalPrefix(pattern: string): string {
  let prefix = prefixCache.get(pattern);
  if (prefix === undefined) {
    const i = pattern.search(/[*?[\]{}()!+@\\]/);
    prefix = pattern.includes('\\') || hasDotSegment(pattern) ? '' : i < 0 ? pattern : pattern.slice(0, i);
    prefixCache.set(pattern, prefix);
  }
  return prefix;
}

/**
 * 이름을 그 글자 그대로만 맞는 glob으로 바꾼다. 특수 문자를 한 글자 묶음(`[(]`)으로 감싼다:
 * node의 matchesGlob은 백슬래시 이스케이프를 받지 않는다. `foo[1]`·`app/(auth)`·`a{b}` 같은 폴더 이름용
 */
export function globEscape(name: string): string {
  return name.replace(/[*?[\]{}()]/g, c => `[${c}]`);
}

/** globEscape를 되돌린다 */
export function globUnescape(pattern: string): string {
  return pattern.replace(/\[([*?[\]{}()])\]/g, '$1');
}

/** 모듈을 이루는 파일 이름: 이 이름의 파일은 폴더가 모듈이다 (a/b/mod.rs, a/b/index.ts, a/b/__init__.py) */
const MODULE_FILES = new Set(['mod', 'index', '__init__', 'lib']);

/**
 * 경로가 모듈 경로(조각들)의 파일인가: a/b.rs, a/b/mod.rs, a/b/index.ts, a/b/__init__.py 등.
 * 경로 끝이 맞으면 된다(`cert_expiry`는 app/alarms/cert_expiry.py). 본문 이름 검사와 용어집이 같은 판정을 쓴다
 */
export function isModuleFile(path: string, segs: readonly string[]): boolean {
  const want = segs.join('/');
  const stem = path.replace(/\.[^./]+$/, '');
  const slash = stem.lastIndexOf('/');
  const body = MODULE_FILES.has(stem.slice(slash + 1)) ? stem.slice(0, Math.max(slash, 0)) : stem;
  return body === want || body.endsWith(`/${want}`);
}

/** 제외 glob 중 하나라도 맞으면 true. */
export function isExcluded(relPath: string, exclude: readonly string[]): boolean {
  return exclude.some(pattern => matchesPattern(relPath, pattern));
}

/**
 * isExcluded와 같은 답을 내는 판정 함수. 파일을 많이 훑는 한 번의 작업에 쓴다: 상위 폴더(가상 파일 'dir/_')의 답을 기억해
 * 같은 폴더의 파일마다 glob을 다시 대보지 않는다. node의 matchesGlob은 부를 때마다 패턴을 새로 해석해, 파일 5천 개의
 * 색인 확인에서 이 대조가 50ms를 넘었다
 */
export function excludeFilter(exclude: readonly string[]): (relPath: string) => boolean {
  // 폴더 경로 → 그 폴더나 상위 폴더의 가상 파일('dir/_')이 맞는가. 파일마다 바로 위 폴더 하나만 찾는다
  const dirs = new Map<string, boolean>();
  // '**/이름글롭' 꼴(기본 describe.exclude가 모두 이렇다)은 마지막 이름이 그 이름글롭과 맞아야만 맞을 수 있다.
  // 이름별 답을 기억해 두고, 이름이 맞는 경로만 전체 glob을 댄다 (점 폴더 규칙 등은 전체 대조가 그대로 판단한다)
  const nameGlobs = exclude.map(pattern => /^\*\*\/([^/]+)$/.exec(pattern)?.[1]);
  const nameHits = exclude.map(() => new Map<string, boolean>());
  const mayMatch = (i: number, candidate: string): boolean => {
    const glob = nameGlobs[i];
    if (glob === undefined) return true;
    const name = candidate.slice(candidate.lastIndexOf('/') + 1);
    let hit = nameHits[i]!.get(name);
    if (hit === undefined) nameHits[i]!.set(name, (hit = globMatches(name, glob)));
    return hit;
  };
  const hits = (candidate: string) => exclude.some((pattern, i) => mayMatch(i, candidate) && matchesAny([candidate], pattern));
  const dirHit = (dir: string): boolean => {
    let hit = dirs.get(dir);
    if (hit === undefined) {
      const up = dir.lastIndexOf('/');
      hit = (up !== -1 && dirHit(dir.slice(0, up))) || hits(`${dir}/_`);
      dirs.set(dir, hit);
    }
    return hit;
  };
  return relPath => {
    if (hits(relPath)) return true;
    const slash = relPath.lastIndexOf('/');
    return slash !== -1 && dirHit(relPath.slice(0, slash));
  };
}

/** 추적 해제 폴더로 보지 않는 이름: git 저장소와 위키 자신 */
const NOT_UNTRACKED = new Set(['.git', '.devwiki']);

/**
 * 추적 해제한 폴더: 제외 규칙 중 `폴더/**`처럼 와일드카드 없는 폴더 하나를 통째로 뺀 것 (REQ-112).
 * `**\/node_modules/**` 같은 일반 규칙은 생성물 제외라 넣지 않는다. 다른 추적 해제 폴더 안의 것은 바깥 것에 합친다
 */
export function untrackedFolders(exclude: readonly string[]): string[] {
  const folders = exclude
    .filter(p => p.endsWith('/**'))
    .map(p => p.slice(0, -3).replace(/^\.\//, ''))
    .filter(body => !body.includes('\\') && globEscape(globUnescape(body)) === body)
    .map(globUnescape)
    .filter(f => f && !f.split('/').some(part => part === '' || part === '..' || NOT_UNTRACKED.has(part)));
  const unique = [...new Set(folders)].sort();
  return unique.filter(f => !unique.some(o => f.startsWith(`${o}/`)));
}

/**
 * 경로가 든 추적 해제 폴더 (경로 자신이거나 그 위). 없으면 undefined.
 * 이 답으로 색인 밖 파일을 디스크에서 읽으므로, '..'·'.'·빈 마디나 역슬래시가 든 경로는 글자만 폴더 안이고 실제로는 밖일 수 있어 받지 않는다
 */
export function untrackedFolderOf(folders: readonly string[], path: string): string | undefined {
  // .git은 둘러보지 않는다: 안쪽 저장소의 config에 토큰이 든 원격 주소가 있을 수 있다
  if (path.includes('\\') || path.split('/').some(part => part === '' || part === '.' || part === '..' || isGitDirName(part))) return undefined;
  return folders.find(f => path === f || path.startsWith(`${f}/`));
}

/**
 * 스캔 대상 파일 목록(루트 기준 '/' 표기).
 * git 저장소면 git에게 받는다. 중첩 .gitignore와 전역 제외 규칙까지 git과 똑같이 적용하기 위해서다.
 * git이 없거나 저장소가 아니면 폴더를 직접 돌며 config의 exclude만 적용한다. 그때 .gitignore는 listFilesAsync와 gitIgnored가 댄다.
 */
export function listFiles(root: string, exclude: readonly string[]): string[] {
  return filterListed(root, exclude, listWithGit(root));
}

export interface FileListing {
  files: string[];
  /** git이 없거나 실패해 .gitignore를 적용하지 못했다 */
  gitignoreSkipped: boolean;
  /** git 저장소가 아닐 때만: 적용한 .gitignore들의 지문(경로·크기·시각). 적용하지 못했으면 빈 글이다 */
  rules?: string;
}

/** 지난 전체 확인에서 .gitignore를 통과한 파일과 그때의 지문(FileListing.rules) */
export interface PassedIgnore {
  has(path: string): boolean;
  rules: string | undefined;
}

/**
 * listFiles와 같은 목록을 git을 기다리지 않고 받는다. 부르는 즉시 git을 띄우므로, 색인 확인은 git이 도는 동안
 * 파일 lstat 요청을 함께 낸다 (파일 5000개에서 lstat 요청만 20ms쯤 든다). git 저장소가 아니면 돌아서 만든 목록에 .gitignore를 댄다
 */
export async function listFilesAsync(root: string, exclude: readonly string[], passed?: PassedIgnore): Promise<FileListing> {
  let noGit = false;
  const out = await new Promise<string | undefined>(done =>
    execFile('git', [...gitAt(root), ...LS_FILES], LS_OPTIONS, (err, stdout) => {
      noGit = err?.code === 'ENOENT';
      done(err ? undefined : stdout);
    }),
  );
  if (out !== undefined) return { files: filterListed(root, exclude, splitListed(out)), gitignoreSkipped: false };
  const all = walk(root, exclude);
  const files = filterListed(root, exclude, all);
  // 설정 exclude로 뺀 .gitignore도 규칙은 git 저장소일 때처럼 듣는다
  const rules = ignoreRules(root, all);
  const ignored = noGit ? undefined : await ignoredFiles(root, rules === '' ? [] : rules === passed?.rules ? files.filter(f => !passed.has(f)) : files);
  if (!ignored) return { files, gitignoreSkipped: rules !== '', rules: '' };
  return { files: files.filter(f => !ignored.has(f)), gitignoreSkipped: false, rules };
}

/** 목록에 있는 .gitignore들의 지문. 하나도 없으면 빈 글이다 */
function ignoreRules(root: string, files: readonly string[]): string {
  return files
    .filter(f => f === '.gitignore' || f.endsWith('/.gitignore'))
    .map(f => {
      const s = statSync(join(root, f), { throwIfNoEntry: false });
      return `${f}:${s?.size}:${s?.mtimeMs}`;
    })
    .join('\n');
}

/**
 * git 저장소가 아닌 폴더에서 .gitignore가 무시한 파일. git에 묻지 못하면 undefined다.
 * git은 물은 경로마다 stat을 하므로(Windows에서 파일 13,500개에 1초쯤) 부르는 쪽이 이미 통과한 파일을 빼고 넘긴다
 */
async function ignoredFiles(root: string, files: readonly string[]): Promise<Set<string> | undefined> {
  const dirOf = (f: string) => f.slice(0, Math.max(f.lastIndexOf('/'), 0));
  // 폴더부터 물어, 무시된 폴더(.venv 등) 안의 파일 수만 개는 넘기지 않는다
  const dirs = new Set<string>();
  for (const f of files) for (let d = dirOf(f); d && !dirs.has(d); d = dirOf(d)) dirs.add(d);
  const ignoredDirs = await checkIgnore(outsideRepo(root), [...dirs]);
  const ignored = ignoredDirs && (await checkIgnore(outsideRepo(root), files.filter(f => !ignoredDirs.has(dirOf(f)))));
  if (!ignored) return undefined;
  for (const f of files) if (ignoredDirs.has(dirOf(f))) ignored.add(f);
  return ignored;
}

function filterListed(root: string, exclude: readonly string[], fromGit: string[] | undefined): string[] {
  const all = fromGit ?? walk(root, exclude);
  const excluded = excludeFilter(exclude);
  return all.filter(p => !excluded(p)).sort();
}

const LS_FILES = ['ls-files', '-z', '--cached', '--others', '--exclude-standard'];
// 콘솔 없이 뜬 GUI 서버(런처·허브가 띄움)에서 부르면 git마다 콘솔 창이 깜빡인다. 창을 만들지 않게 한다
const LS_OPTIONS = { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true } as const;
const splitListed = (out: string) => out.split('\0').filter(Boolean);

function listWithGit(root: string): string[] | undefined {
  const r = spawnSync('git', [...gitAt(root), ...LS_FILES], LS_OPTIONS);
  if (r.error || r.status !== 0) return undefined;
  return splitListed(r.stdout);
}

function walk(root: string, exclude: readonly string[]): string[] {
  const out: string[] = [];
  const visit = (rel: string) => {
    let entries;
    try {
      entries = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true });
    } catch (e) {
      // 읽을 수 없는 폴더 하나(권한·docker 볼륨 등)로 색인 전체가 실패하지 않게 건너뛴다 (DEC-097). 루트는 그대로 실패시킨다
      if (!rel) throw e;
      return;
    }
    for (const entry of entries) {
      // 링크는 따라가지 않는다 (순환 방지).
      if (entry.isSymbolicLink()) continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        // 폴더 안의 가상 파일이 제외되면 폴더 전체를 건너뛴다 (예: '**/node_modules/**').
        if (!isExcluded(`${child}/_`, exclude)) visit(child);
      } else if (entry.isFile()) {
        out.push(child);
      }
    }
  };
  visit('');
  return out;
}

const gitDirs = new Map<string, string>();

/**
 * 루트를 담은 저장소의 git 폴더. 위키 루트는 저장소의 하위 폴더일 수 있고, 워크트리와 서브모듈은 .git이 폴더가 아니라 진짜 자리를 적은 파일이다.
 * gitAt처럼 .git으로만 찾는다: 맨 저장소 모양의 폴더는 저장소로 보지 않는다. 여기서 읽은 자리는 잠금이 있는지와 그 시각만 보는 데 쓰고,
 * 명령을 부르거나 파일을 쓰는 데 쓰지 않는다 (DEC-213)
 */
function gitDirOf(root: string): string | undefined {
  const known = gitDirs.get(root);
  if (known !== undefined) return known;
  for (let dir = root; ; dir = dirname(dir)) {
    const at = join(dir, '.git');
    if (existsSync(at)) {
      const found = statSync(at).isDirectory() ? at : resolve(dir, /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(at, 'utf8'))?.[1] ?? '.git');
      // 받은 저장소의 .git 파일이 네트워크를 가리키면 물어보기만 해도 접속한다. 잠금이 없는 것으로 본다
      if (offDisk(found, root)) return undefined;
      gitDirs.set(root, found);
      return found;
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/** 이보다 오래된 index.lock은 죽은 git이 남긴 것으로 보고 무시한다. 그러지 않으면 누가 지울 때까지 동기화가 멈춘다 */
const INDEX_LOCK_STALE_MS = 60_000;

/**
 * git이 지금 작업 트리를 바꾸고 있을 수 있는가. 브랜치 이동·병합·stash는 끝날 때까지 index.lock을 쥔 채 파일을 하나씩 바꾸므로,
 * 그동안 읽은 위키는 두 판이 섞인 모습이다. git status도 이 잠금을 몇 ms 쥔다.
 * stash pop은 추적하는 파일을 되돌리고 잠금을 푼 뒤, 새 파일(stash -u)을 임시 색인 index.stash.<번호>로 따로 되돌린다
 */
export function gitWriting(root: string): boolean {
  try {
    const dir = gitDirOf(root);
    if (dir === undefined) return false;
    return ['index.lock', ...readdirSync(dir).filter(name => name.startsWith('index.stash.'))].some(name => {
      const lock = statSync(join(dir, name), { throwIfNoEntry: false });
      return lock !== undefined && Math.abs(Date.now() - lock.mtimeMs) < INDEX_LOCK_STALE_MS;
    });
  } catch {
    return false;
  }
}

export interface GitStatusEntry {
  /** porcelain v1 꼴의 두 글자 상태 (X: 스테이지, Y: 작업 트리, 새 파일은 '??') */
  xy: string;
  /** 루트 기준 경로. 루트 밖이면 null */
  path: string | null;
  /** 이름 바꿈·복사의 원래 경로(루트 기준). 없거나 루트 밖이면 null */
  from: string | null;
}

/** `git status`를 루트 기준 경로로 읽는다. git 저장소가 아니면 undefined다 */
export function gitStatus(root: string): GitStatusEntry[] | undefined {
  return gitStatusAt(root)?.entries;
}

/** porcelain v2 한 줄의 종류별로 경로 앞에 오는 칸 수 (1: 보통 변경, 2: 이름 바꿈·복사, u: 충돌, ?: 새 파일) */
const V2_FIELDS: Record<string, number> = { '1': 8, '2': 9, u: 10, '?': 1 };

/**
 * `git status`와 HEAD 커밋을 한 번의 git 호출로 읽는다 (porcelain v2의 branch 머리). 커밋이 아직 없으면 head는 undefined다.
 * Windows에서 git 프로세스 하나가 30~40ms라, HEAD를 따로 묻지 않으려고 같이 받는다. paths를 주면 그 아래만 본다.
 * git 저장소가 아니면 undefined다
 */
export function gitStatusAt(root: string, paths: readonly string[] = []): GitRepoStatus | undefined {
  const r = spawnSync('git', [...gitAt(root), ...statusArgs(paths)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (r.error || r.status !== 0) return undefined;
  return parseStatus(root, r.stdout);
}

/** gitStatusAt을 기다리지 않고 부른다. 루트의 접두(gitPrefix)도 함께 구해, 다른 git과 나란히 띄울 수 있다 */
export async function gitStatusAtAsync(root: string, paths: readonly string[] = []): Promise<GitRepoStatus | undefined> {
  const [out] = await Promise.all([gitAsync(root, statusArgs(paths)), loadGitPrefix(root)]);
  return out === undefined ? undefined : parseStatus(root, out);
}

/** git이 추적하는 파일(루트 기준). git 저장소가 아니거나 읽지 못하면 null이다 */
export async function gitTrackedFiles(root: string): Promise<Set<string> | null> {
  const out = await gitAsync(root, ['ls-files', '-z']);
  return out === undefined ? null : new Set(out.split('\0'));
}

export interface GitRepoStatus {
  head: string | undefined;
  entries: GitStatusEntry[];
}

const statusArgs = (paths: readonly string[]) => ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', ...(paths.length ? ['--', ...paths] : [])];

function parseStatus(root: string, stdout: string): GitRepoStatus {
  const tokens = stdout.split('\0');
  let head: string | undefined;
  const entries: GitStatusEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const line = tokens[i]!;
    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice('# branch.oid '.length);
      head = oid === '(initial)' ? undefined : oid;
      continue;
    }
    const fields = V2_FIELDS[line[0] ?? ''];
    if (fields === undefined) continue;
    let at = 0;
    for (let k = 0; k < fields; k++) at = line.indexOf(' ', at) + 1;
    // v2는 바뀌지 않은 쪽을 '.'로 쓴다. 쓰는 쪽이 v1 꼴('M ', ' D', '??')을 보므로 맞춘다
    const xy = line[0] === '?' ? '??' : line.slice(2, 4).replace(/\./g, ' ');
    // 이름 바꿈·복사는 다음 토큰이 원래 경로다
    const from = line[0] === '2' ? (tokens[++i] ?? '') : '';
    // status는 저장소 최상위 기준으로 낸다. 루트가 하위 폴더면 루트 기준으로 바꾼다
    entries.push({ xy, path: fromTop(root, line.slice(at)), from: from ? fromTop(root, from) : null });
  }
  return { head, entries };
}

/**
 * git 기준으로 바뀌었을 수 있는 파일(수정·추가·삭제·새 파일, 이름 바꿈의 원래 경로 포함). git 저장소가 아니면 undefined다.
 * 셸 명령 뒤에 어떤 파일을 다시 확인할지 좁히는 데 쓴다. 전체 스캔보다 훨씬 싸다.
 * indexed(색인에 있는 경로)를 주면, 그중 git이 추적하지 않는데 status에도 없는 것(추적 안 된 새 파일을 지운 경우)도 함께 낸다.
 * 이미 읽은 status가 있으면 넘겨 git을 다시 부르지 않는다
 */
export function gitChangedFiles(
  root: string,
  indexed: Iterable<string> = [],
  status = gitStatus(root),
  /** 미리 읽은 추적 파일(gitTrackedFiles). null은 읽지 못한 것이고, 주지 않으면 필요할 때 읽는다 */
  tracked?: Set<string> | null,
): string[] | undefined {
  if (!status) return undefined;
  const out = new Set<string>();
  for (const e of status) {
    if (e.path) out.add(e.path);
    if (e.from) out.add(e.from);
  }
  const rest = [...indexed].filter(p => !out.has(p));
  if (rest.length) {
    if (tracked === undefined) {
      const r = spawnSync('git', [...gitAt(root), 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
      tracked = !r.error && r.status === 0 ? new Set(r.stdout.split('\0')) : null;
    }
    if (tracked) for (const p of rest) if (!tracked.has(p)) out.add(p);
  }
  return [...out];
}

/**
 * git이 무시하는 경로를 골라낸다. 경로를 지정한 증분 갱신에서 새 파일에만 쓴다.
 * git 저장소가 아니면 전체 스캔처럼 그 폴더의 .gitignore만 대고, git이 없으면 아무것도 무시하지 않는다.
 */
export async function gitIgnored(root: string, relPaths: readonly string[]): Promise<Set<string>> {
  return (await checkIgnore(gitAt(root), relPaths)) ?? (await checkIgnore(outsideRepo(root), relPaths)) ?? new Set();
}

/** 그 파일이 저장소(하위 폴더여도) 안에 있고 아직 무시되지 않아 커밋될 수 있는가. 저장소가 아니면(종료 코드 128) false다 */
export function committable(root: string, relPath: string): boolean {
  return spawnSync('git', [...gitAt(root), 'check-ignore', '-q', relPath], { windowsHide: true }).status === 1;
}

/** 무시된 경로. 저장소가 아니거나 git이 없으면 undefined다 */
function checkIgnore(where: readonly string[], relPaths: readonly string[]): Promise<Set<string> | undefined> {
  if (relPaths.length === 0) return Promise.resolve(new Set());
  return new Promise(done => {
    // -v로 맞은 패턴까지 받아 되살림(!) 패턴을 직접 거른다. git 2.26 전에는 -v 없이 되살린 경로도 무시된 것으로 낸다
    const child = execFile('git', [...where, 'check-ignore', '-v', '-z', '--stdin'], LS_OPTIONS, (err, stdout) => {
      // 무시된 경로가 없으면 종료 코드 1을 낸다. 128은 저장소가 아닌 경우다.
      if (err && err.code !== 1) return done(undefined);
      // 경로마다 네 칸: 규칙 파일, 줄 번호, 패턴, 경로
      const cells = stdout.split('\0');
      const ignored = new Set<string>();
      for (let i = 3; i < cells.length; i += 4) if (!cells[i - 1]!.startsWith('!')) ignored.add(cells[i]!);
      done(ignored);
    });
    // 저장소가 아니거나 git이 없으면 다 쓰기 전에 닫힌다. 결과는 위에서 판단한다
    child.stdin?.on('error', () => {});
    child.stdin?.end(`${relPaths.join('\0')}\0`);
  });
}

/**
 * git 저장소가 아닌 폴더에서 .gitignore 규칙을 묻는 git 인자. git은 저장소 밖에서 규칙을 읽지 않아 빈 git 폴더를 대신 댄다.
 * 이 방법으로 파일 목록까지 받지는 않는다: 안쪽에 있는 다른 저장소의 파일이 빠지고, Windows에서는 폴더 링크를 따라가 같은 파일을 여러 번 낸다.
 * 빈 폴더는 사용자 전체 폴더에 둔다. 남이 만들 수 있는 임시 폴더면 그 안의 git 설정이 실행될 수 있다.
 * 저장소가 아니므로 사용자 전체 무시 규칙은 끄고 .gitignore만 본다. 대소문자는 git init이 그 OS에서 정하는 대로 가린다
 */
function outsideRepo(root: string): string[] {
  const dir = resolve(devwikiHome(), 'empty.git');
  try {
    if (!existsSync(join(dir, 'HEAD'))) {
      for (const sub of ['objects', 'refs']) mkdirSync(join(dir, sub), { recursive: true });
      writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n');
    }
  } catch {
    // 만들지 못하면 git이 실패해 .gitignore 없이 간다
  }
  const ignoreCase = process.platform === 'win32' || process.platform === 'darwin';
  return ['-c', 'core.excludesFile=', '-c', `core.ignoreCase=${ignoreCase}`, '-C', root, `--git-dir=${dir}`, '--work-tree=.'];
}
