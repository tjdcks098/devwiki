import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fromTop } from '../wiki/page.ts';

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
  // 빠른 길: glob의 고정 앞부분으로 시작하지 않는 후보는 절대 맞지 않는다. 비싼 glob 대조를 대부분 건너뛴다.
  // (파일 1만 개에서 의도 문서 동기화가 290ms 걸리던 주원인이 이 대조였다.)
  const prefix = literalPrefix(pattern);
  for (const c of candidates) if (c.startsWith(prefix) && posix.matchesGlob(c, pattern)) return true;
  return false;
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
    prefix = pattern.includes('\\') ? '' : i < 0 ? pattern : pattern.slice(0, i);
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
function globUnescape(pattern: string): string {
  return pattern.replace(/\[([*?[\]{}()])\]/g, '$1');
}

/** 제외 glob 중 하나라도 맞으면 true. */
export function isExcluded(relPath: string, exclude: readonly string[]): boolean {
  return exclude.some(pattern => matchesPattern(relPath, pattern));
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
  if (path.includes('\\') || path.split('/').some(part => part === '' || part === '.' || part === '..' || part === '.git')) return undefined;
  return folders.find(f => path === f || path.startsWith(`${f}/`));
}

/**
 * 스캔 대상 파일 목록(루트 기준 '/' 표기).
 * git 저장소면 git에게 받는다. 중첩 .gitignore와 전역 제외 규칙까지 git과 똑같이 적용하기 위해서다.
 * git이 없거나 저장소가 아니면 폴더를 직접 돌며 config의 exclude만 적용한다.
 */
export function listFiles(root: string, exclude: readonly string[]): string[] {
  const fromGit = listWithGit(root);
  const all = fromGit ?? walk(root, exclude);
  return all.filter(p => !isExcluded(p, exclude)).sort();
}

function listWithGit(root: string): string[] | undefined {
  // 콘솔 없이 뜬 GUI 서버(런처·허브가 띄움)에서 부르면 git마다 콘솔 창이 깜빡인다. 창을 만들지 않게 한다
  const r = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) return undefined;
  return r.stdout.split('\0').filter(Boolean);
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

export interface GitStatusEntry {
  /** porcelain v1의 두 글자 상태 (X: 스테이지, Y: 작업 트리) */
  xy: string;
  /** 루트 기준 경로. 루트 밖이면 null */
  path: string | null;
  /** 이름 바꿈·복사의 원래 경로(루트 기준). 없거나 루트 밖이면 null */
  from: string | null;
}

/** `git status`를 루트 기준 경로로 읽는다. git 저장소가 아니면 undefined다 */
export function gitStatus(root: string): GitStatusEntry[] | undefined {
  const r = spawnSync('git', ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error || r.status !== 0) return undefined;
  const tokens = r.stdout.split('\0');
  const out: GitStatusEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    // 이름 바꿈·복사는 다음 토큰이 원래 경로다. 스테이지 쪽('R ')뿐 아니라 작업 트리 쪽(' R', add -N 뒤)에도 온다
    const from = /[RC]/.test(xy) ? (tokens[++i] ?? '') : '';
    // status는 저장소 최상위 기준으로 낸다. 루트가 하위 폴더면 루트 기준으로 바꾼다
    out.push({ xy, path: fromTop(root, entry.slice(3)), from: from ? fromTop(root, from) : null });
  }
  return out;
}

/**
 * git 기준으로 바뀌었을 수 있는 파일(수정·추가·삭제·새 파일, 이름 바꿈의 원래 경로 포함). git 저장소가 아니면 undefined다.
 * 셸 명령 뒤에 어떤 파일을 다시 확인할지 좁히는 데 쓴다. 전체 스캔보다 훨씬 싸다.
 * indexed(색인에 있는 경로)를 주면, 그중 git이 추적하지 않는데 status에도 없는 것(추적 안 된 새 파일을 지운 경우)도 함께 낸다.
 */
export function gitChangedFiles(root: string, indexed: Iterable<string> = []): string[] | undefined {
  const status = gitStatus(root);
  if (!status) return undefined;
  const out = new Set<string>();
  for (const e of status) {
    if (e.path) out.add(e.path);
    if (e.from) out.add(e.from);
  }
  const rest = [...indexed].filter(p => !out.has(p));
  if (rest.length) {
    const r = spawnSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    if (!r.error && r.status === 0) {
      const tracked = new Set(r.stdout.split('\0'));
      for (const p of rest) if (!tracked.has(p)) out.add(p);
    }
  }
  return [...out];
}

/**
 * git이 무시하는 경로를 골라낸다. 경로를 지정한 증분 갱신에서 새 파일에만 쓴다.
 * git 저장소가 아니면 아무것도 무시하지 않는다.
 */
export function gitIgnored(root: string, relPaths: readonly string[]): Set<string> {
  if (relPaths.length === 0) return new Set();
  const r = spawnSync('git', ['-C', root, 'check-ignore', '-z', '--stdin'], {
    input: relPaths.join('\0') + '\0',
    encoding: 'utf8',
    windowsHide: true,
  });
  // check-ignore는 무시된 경로가 없으면 종료 코드 1을 낸다. 128은 저장소가 아닌 경우다.
  if (r.error || (r.status !== 0 && r.status !== 1)) return new Set();
  return new Set(r.stdout.split('\0').filter(Boolean));
}
