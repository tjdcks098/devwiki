import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from 'node:path';
import { parse } from 'yaml';
import { DevWikiError } from './errors.ts';
import { guardWikiWrite } from './format.ts';
import type { MessageKey } from './i18n/index.ts';
import { isGitDirName } from './paths.ts';

/** 잠금을 기다리는 최대 시간. hook이 오래 막히지 않게 짧게 둔다 */
export const LOCK_WAIT_MS = 3000;
/** 이보다 오래된 잠금은 죽은 프로세스가 남긴 것으로 보고 회수한다. 잠금 안의 일은 동기라 정상이면 이만큼 걸리지 않는다 */
export const LOCK_STALE_MS = 10_000;
/** 잠금 파일이 없는데도 만들지 못하는 상태가 이만큼 이어지면, 잠깐 잡힌 것이 아니라 쓸 수 없는 폴더로 보고 그 오류로 멈춘다 */
const DENIED_WAIT_MS = 500;

// Windows에서 다른 프로세스(백신·색인기·읽는 쪽)가 잠깐 파일을 잡고 있을 때 나는 오류
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const held = new Set<string>();

/** 이벤트 루프 없이 기다린다. 동기 API(파일 잠금·SQLite) 재시도 사이에 쓴다 */
export function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code ?? '';

const parsedFiles = new Map<string, { size: number; mtimeMs: number; text: string; value: unknown }>();

/**
 * 파일을 읽어 parse한 값. 크기·수정 시각이 지난번과 같으면 다시 읽지 않는다 (문서 지문 docsFingerprint와 같은 기준).
 * 오래 떠 있는 GUI 서버가 요청마다 같은 YAML·문서를 다시 파싱하지 않게 한다. kind는 같은 파일을 다르게 읽는 쪽을 나눈다.
 * 돌려준 값은 사본이라 고쳐도 기억한 값이 바뀌지 않는다. parse가 던지면 기억하지 않고 그대로 던진다.
 * 그 파일의 잠금(updateFile) 안에서는 늘 디스크에서 읽는다: 읽고 고치고 쓰는 동안 다른 프로세스의 변경을 놓치면 되돌릴 수 없다 (DEC-093).
 * 다만 읽은 글자가 기억한 글자와 똑같으면 다시 parse하지 않는다. 코드가 바뀐 동기화마다 잠금 안에서 검토 기록(약 170KB)을
 * 다시 parse해 25ms쯤 들었다
 */
export function readParsed<T>(file: string, kind: string, parse: (text: string) => T): T {
  const s = statSync(file);
  const key = `${kind}\0${file}`;
  const hit = parsedFiles.get(key);
  if (hit && hit.size === s.size && hit.mtimeMs === s.mtimeMs && !held.has(`${file}.lock`)) return structuredClone(hit.value) as T;
  const text = readFileSync(file, 'utf8');
  if (hit && hit.text === text) {
    parsedFiles.set(key, { ...hit, size: s.size, mtimeMs: s.mtimeMs });
    return structuredClone(hit.value) as T;
  }
  const value = parse(text);
  parsedFiles.set(key, { size: s.size, mtimeMs: s.mtimeMs, text, value: structuredClone(value) });
  return value;
}

/** 이 PC의 디스크가 아닌 Windows 경로: \\서버\공유와 장치. \\?\C:\와 \\?\Volume{…}\은 이 PC의 디스크다 */
const OFF_DISK = /^\\\\(?!\?\\(?:[a-z]:|volume\{))/i;

/** 물어보기만 해도 네트워크로 나가는 경로인가. 저장소 자체가 공유 폴더(\\wsl.localhost\… 등)에 있을 수 있어, from과 같은 공유 안은 아니다 */
export const offDisk = (path: string, from: string): boolean => OFF_DISK.test(path) && parsePath(path).root.toLowerCase() !== parsePath(from).root.toLowerCase();

/** 따라가면 네트워크로 나가는 링크 */
export class NetworkLinkError extends Error {}

/**
 * realpathSync와 같은 답을 내되, 링크가 네트워크 경로(\\서버\공유)를 가리키면 그곳을 건드리지 않고 던진다.
 * git은 링크도 커밋하고, Windows는 그런 경로를 stat만 해도 그 서버로 로그인 정보(NTLM)를 보낸다. 받은 저장소의 링크는 이것으로 따라간다
 */
export function realpathLocal(path: string): string {
  if (process.platform !== 'win32') return realpathSync(path);
  let at = resolve(path);
  for (let hops = 0; hops < 40; hops++) {
    const { root } = parsePath(at);
    const names = at.slice(root.length).split(sep).filter(Boolean);
    let dir = root;
    let next: string | undefined;
    for (const [i, name] of names.entries()) {
      const child = join(dir, name);
      if (lstatSync(child).isSymbolicLink()) {
        const target = resolve(dir, readlinkSync(child));
        if (offDisk(target, at)) throw new NetworkLinkError(`link to a network path: ${child}`);
        next = join(target, ...names.slice(i + 1));
        break;
      }
      dir = child;
    }
    if (next === undefined) return at;
    at = next;
  }
  throw new Error(`too many links: ${path}`);
}

/**
 * existsSync와 같되 네트워크 경로를 가리키는 링크는 가 보지 않고 있는 것으로 본다: 공유 폴더로 이은 데이터 폴더의 연결을 끊김으로 잘못
 * 알리지 않게 한다. 저장소 밖(다른 디스크의 데이터 폴더 등)은 따라간다
 */
export function existsLocal(path: string): boolean {
  try {
    realpathLocal(path);
    return true;
  } catch (e) {
    return e instanceof NetworkLinkError;
  }
}

/**
 * 링크가 가리키는 실제 자리가 root 안인가. 끊긴 링크는 쓰는 순간 가리킨 자리에 파일이 생기므로 밖으로 본다.
 * OS가 푼 경로(native)를 믿는다. JS판은 subst 드라이브·공유 폴더·짧은 이름(8.3)을 풀지 않아 안을 가리키는 정션도 밖으로 보고,
 * Linux·macOS의 Node 24에서는 링크에 적힌 'x/..'를 글자로만 지워 밖을 가리키는 링크도 안으로 본다. native가 실패하는 가상 드라이브에서만 쓴다.
 * native는 네트워크 링크까지 따라가므로, 그런 링크인지는 realpathLocal로 먼저 가려낸다.
 * .git 안도 밖으로 본다: git 설정(토큰이 든 원격 주소)이 저장소의 파일로 옮겨지거나 git hook이 망가진다
 */
function linkInside(root: string, link: string): boolean {
  let from: string;
  let to: string;
  try {
    const walked = realpathLocal(link);
    try {
      [from, to] = [realpathSync.native(root), realpathSync.native(link)];
    } catch {
      [from, to] = [realpathSync(root), walked];
    }
  } catch {
    return false;
  }
  const rel = relative(from, to);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && !rel.split(sep).some(isGitDirName);
}

/**
 * root에서 file까지 가는 길(file 자신 포함)에서 처음 만나는, root 밖이나 .git 안을 가리키는 링크. 없으면 undefined다.
 * git은 링크도 커밋한다. 받은 저장소의 링크를 그대로 따라 쓰면 저장소 밖의 파일을 덮거나 지운다
 */
export function outsideLink(root: string, file: string): string | undefined {
  let at = root;
  for (const part of relative(root, file).split(sep)) {
    at = join(at, part);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (stat.isSymbolicLink() && !linkInside(root, at)) return at;
  }
  return undefined;
}

export function leadsOutside(root: string, file: string): boolean {
  return outsideLink(root, file) !== undefined;
}

/** 저장소의 파일(root 아래)을 고치거나 그 내용을 옮기기 전에 부른다. 밖을 가리키는 링크를 지나면 멈추고, 아니면 그 경로를 그대로 돌려준다 */
export function insideRepo(root: string, file: string, key: MessageKey = 'wiki.linkOutside'): string {
  const link = outsideLink(root, file);
  if (link) throw new DevWikiError(key, { path: link });
  return file;
}

/** .devwiki 안의 파일을 쓰거나 지우기 전에 부른다. 위키 폴더가 저장소 밖을, 그 안의 것이 위키 폴더 밖을 가리키는 링크면 멈춘다 */
export function guardWikiLinks(file: string): void {
  // 링크 너머에 또 .devwiki가 있을 수 있어(다른 프로젝트의 위키) 길에 있는 .devwiki마다 본다
  for (const m of file.matchAll(/[\\/]\.devwiki(?=[\\/])/g)) {
    const dir = file.slice(0, m.index + m[0].length);
    const link = outsideLink(dirname(dir), dir) ?? outsideLink(dir, file);
    if (link) throw new DevWikiError('wiki.linkOutside', { path: link });
  }
}

/**
 * 위키를 읽기 전에 부른다. .devwiki나 그 안의 것이 저장소 밖을 가리키는 링크면 멈춘다: 그대로 읽으면 다른 프로젝트의 결정이 이 저장소의
 * 위키로 읽혀, 커밋되는 지시 파일(AGENTS.md)과 AI에게 실린다. 저장소 안을 가리키는 링크는 읽는다.
 * 문서 폴더(docs·proposals) 안쪽의 링크는 문서 목록에서 빠지고, 그림(assets)은 내줄 때 따로 본다 (DEC-182).
 * `.#이름`은 Emacs가 고치는 동안 옆에 두는, 없는 곳을 가리키는 링크다. DevWiki는 그런 이름을 읽지 않는다
 */
export function guardWikiReads(root: string): void {
  const dir = join(root, '.devwiki');
  insideRepo(root, dir);
  for (const at of [dir, join(dir, 'sessions'), join(dir, 'reports')]) {
    if (!existsSync(at)) continue;
    for (const e of readdirSync(at, { withFileTypes: true })) if (e.isSymbolicLink() && e.name !== 'assets' && !e.name.startsWith('.#')) insideRepo(root, join(at, e.name));
  }
}

/** dir 아래의 모든 이름(dir 기준 경로). 링크는 따라가지 않는다: node의 recursive 목록은 따라가서, 자기 폴더를 가리키는 링크가 둘이면 끝나지 않는다 */
export function namesUnder(dir: string): string[] {
  const names: string[] = [];
  const visit = (rel: string) => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const at = join(rel, e.name);
      names.push(at);
      if (e.isDirectory()) visit(at);
    }
  };
  visit('');
  return names;
}

/**
 * 상태 파일의 YAML을 읽는다. 빈 파일은 null이다. 형식이 깨졌거나 맵·목록이 아니면 오류를 낸다: UTF-16으로 다시 쓴 파일(PowerShell 5.1의 `>`)이나
 * 키 가운데서 잘린 파일은 글자 하나로 읽혀, 빈 것으로 보면 다음 쓰기가 나머지 기록을 지운다
 * @param wellFormed 안쪽 모양까지 봐야 하는 파일의 확인. 거짓이면 형식이 깨진 것으로 본다
 */
export function parseYaml(file: string, text: string, wellFormed: (data: object) => boolean = () => true): object | null {
  let data: unknown;
  try {
    data = parse(text);
  } catch (e) {
    throw new DevWikiError('config.parseError', { file, detail: (e as Error).message });
  }
  if (data === null || data === undefined) return null;
  if (typeof data !== 'object' || !wellFormed(data)) throw new DevWikiError('config.parseError', { file }, { key: 'config.expected.object' });
  return data;
}

/**
 * 남의 도구가 읽는 JSON 설정(.mcp.json 등)을 읽는다. 없거나 비었으면 빈 값이다. 깨졌으면 파일 이름을 대고 멈춘다:
 * Node가 그대로 찍는 JSON 오류에는 파일 이름이 없고, 그 줄(다른 서버의 토큰이 든 줄일 수 있다)이 통째로 실린다
 */
export function readJsonFile(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, 'utf8').trim();
  try {
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch (e) {
    throw new DevWikiError('config.parseError', { file, detail: (e as Error).message });
  }
}

export const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * 같은 폴더의 임시 파일에 쓴 뒤 이름을 바꿔 끼운다. 다른 프로세스는 옛 파일이나 새 파일 중 하나만 온전히 보고,
 * 쓰다 만 빈 파일을 읽지 않는다.
 * 임시 파일 이름은 미리 알 수 없어야 한다: 번호로 지으면 받은 저장소가 그 이름마다 밖을 가리키는 링크를 심어 둘 수 있다
 * @param options.mode 만들 때의 권한. 쓴 뒤 chmod하면 그 사이 다른 계정이 읽을 수 있다
 * @param options.outdated 판 기록을 적기 전과 바꿔 끼우기 직전마다 부른다. 참이면 쓰지 않고 거짓을 돌려준다 (data를 만든 근거가 그새 바뀌었을 때)
 */
export function writeFileAtomic(file: string, data: string, { mode, outdated }: { mode?: number; outdated?: (() => boolean) | undefined } = {}): boolean {
  // 검사 순서: 링크가 먼저다. 판 확인도 format.yaml을 쓸 수 있어, 위키 폴더가 저장소 밖을 가리키면 그것부터 밖에 써진다 (DEC-213).
  // outdated는 이름을 바꾸기 바로 앞에 둔다: 확인하고 임시 파일을 쓰는 사이에 git이 시작하는 틈을 남기지 않는다.
  // 판 확인 앞에서도 본다: 쓰지 않을 것인데 format.yaml만 고치면, 사용자의 git stash pop이 그 파일 때문에 거절된다
  guardWikiLinks(file);
  if (outdated?.()) return false;
  // 위키를 더 새 판 DevWiki가 고쳤으면 옛 판은 쓰지 않는다 (DEC-114)
  guardWikiWrite(file);
  // 수정 시각이 거친 파일 시스템에서 같은 크기로 다시 써도 이 프로세스는 새 내용을 읽게 한다
  for (const key of parsedFiles.keys()) if (key.endsWith(`\0${file}`)) parsedFiles.delete(key);
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(tmp, data, { encoding: 'utf8', flag: 'wx', ...(mode !== undefined && { mode }) });
  for (let attempt = 0; ; attempt++) {
    try {
      if (outdated?.()) {
        rmSync(tmp, { force: true });
        return false;
      }
      renameSync(tmp, file);
      return true;
    } catch (e) {
      if (attempt >= 9 || !BUSY.has(codeOf(e))) {
        rmSync(tmp, { force: true });
        throw e;
      }
      sleep(10 * (attempt + 1));
    }
  }
}

/** 줄 단위 파일(.gitignore 등)에 그 줄이 없으면 끝에 더한다. 예전에 만든 위키에 나중에 생긴 줄을 채울 때 쓴다 */
export function ensureLine(file: string, line: string): void {
  insideRepo(dirname(file), file);
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (text.split(/\r?\n/).includes(line)) return;
  writeFileAtomic(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`);
}

/**
 * 잠금 파일을 새로 만든다. 그 자리에 있는 링크는 이미 있는 잠금으로 본다: Windows는 새로 만들 때도 끊긴 링크를 따라가,
 * 받은 저장소가 심은 링크가 가리키는 저장소 밖에 파일이 생긴다 (DEC-213). 오래된 링크는 다른 잠금처럼 링크만 걷어 낸다
 */
function createLock(lock: string, token: string): void {
  if (lstatSync(lock, { throwIfNoEntry: false })?.isSymbolicLink()) throw Object.assign(new Error(lock), { code: 'EEXIST' });
  writeFileSync(lock, token, { flag: 'wx' });
}

/** 버려진(LOCK_STALE_MS를 넘긴) 잠금인가. 없으면 null. 링크는 따라가지 않고 그 링크의 시각을 본다 */
function abandoned(lock: string): boolean | null {
  try {
    return Date.now() - lstatSync(lock).mtimeMs > LOCK_STALE_MS;
  } catch {
    return null;
  }
}

/**
 * 버려진 잠금을 지운다. 여럿이 함께 회수하면 늦은 쪽이 앞선 쪽이 방금 만든 잠금을 지워 둘이 함께 쓰게 된다.
 * 그래서 회수 표시를 만든 하나만 지우고, 그 안에서 버려졌는지 다시 본다. 이름은 *.lock으로 끝나야 커밋·감시에서 빠진다
 */
function reclaim(lock: string): void {
  const steal = `${lock}.steal.lock`;
  // 다른 프로세스가 잠깐 잡아 못 지운 것은 그냥 둔다. 부른 쪽이 다시 돌고, 끝내 남은 표시는 LOCK_STALE_MS 뒤에 버려진 것으로 본다
  const drop = (file: string): void => {
    try {
      // 받은 저장소가 이 이름의 폴더를 커밋해 두었을 수 있다
      rmSync(file, { force: true, recursive: true });
    } catch (e) {
      if (!BUSY.has(codeOf(e))) throw e;
    }
  };
  try {
    createLock(steal, '');
  } catch {
    if (abandoned(steal)) drop(steal);
    return;
  }
  try {
    if (abandoned(lock)) drop(lock);
  } finally {
    drop(steal);
  }
}

/** 잠금을 만들고, 풀 때 제 것인지 볼 표를 돌려준다 */
function acquire(lock: string): string {
  const token = randomUUID();
  const deadline = Date.now() + LOCK_WAIT_MS;
  let deniedAt: number | undefined;
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    let denied: unknown;
    try {
      createLock(lock, token);
      return token;
    } catch (e) {
      // 지우는 중인 잠금 파일은 Windows에서 EPERM으로 보인다
      if (codeOf(e) !== 'EEXIST' && !BUSY.has(codeOf(e))) throw e;
      if (codeOf(e) !== 'EEXIST') denied = e;
    }
    const old = abandoned(lock);
    deniedAt = denied && old === null ? (deniedAt ?? Date.now()) : undefined;
    if (deniedAt !== undefined && Date.now() - deniedAt >= DENIED_WAIT_MS) throw denied;
    if (old) reclaim(lock);
    if (Date.now() >= deadline) throw new DevWikiError('fs.lockTimeout', { file: lock });
    // 버려진 잠금을 회수하지 못했을 때도(다른 쪽이 회수 중이거나 쓰기 금지 폴더) 쉬었다 본다
    if (old !== null || denied) sleep(wait);
  }
}

/** 제 잠금일 때만 지운다. LOCK_STALE_MS를 넘겨 남이 회수해 갔으면 지금 있는 것은 그쪽의 잠금이다 */
function release(lock: string, token: string, since: number): void {
  for (let attempt = 0; ; attempt++) {
    try {
      // 회수될 만큼 쥐지 않았으면 읽지 않고 지운다: 방금 만든 파일을 여는 데 Windows에서 4ms가 든다(백신 검사)
      if (Date.now() - since < LOCK_STALE_MS / 2 || readFileSync(lock, 'utf8') === token) rmSync(lock, { force: true });
      return;
    } catch (e) {
      // 이미 없거나 끝내 지우지 못했다. 남은 것은 LOCK_STALE_MS 뒤에 회수된다
      if (attempt >= 9 || !BUSY.has(codeOf(e))) return;
      sleep(10 * (attempt + 1));
    }
  }
}

/**
 * file의 잠금(`<file>.lock`)을 잡은 동안 fn을 부른다. fn 안에서 파일을 다시 읽고 고치고 써야
 * 여러 프로세스(GUI 서버·MCP·hook)가 동시에 고쳐도 한쪽 변경이 사라지지 않는다.
 * fn은 동기여야 한다(돌려준 Promise를 기다리지 않고 잠금을 푼다). 같은 프로세스에서 겹쳐 부르면 다시 잡지 않는다.
 */
export function updateFile<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  if (held.has(lock)) return fn();
  guardWikiLinks(file);
  const token = acquire(lock);
  const since = Date.now();
  held.add(lock);
  try {
    return fn();
  } finally {
    held.delete(lock);
    release(lock, token, since);
  }
}
