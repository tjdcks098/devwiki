// 코드 화면의 소스 보기 (GUI). 인덱스에 있는 파일과 추적 해제 폴더 안의 파일만, 저장소 안의 실제 파일만 읽는다.
import { lstat, lstatSync, readdirSync, readFileSync, realpathSync, statSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { realpathLocal } from '../fsx.ts';
import { isGitDirName } from '../paths.ts';
import { langOf } from './lang.ts';

/** 브라우저가 한 번에 그리고 강조할 수 있는 크기. 넘으면 보여주지 않는다 */
export const SOURCE_MAX_BYTES = 2 * 1024 * 1024;

export interface SourceFile {
  path: string;
  lang: string | null;
  text: string;
}

const realRoots = new Map<string, string>();

/**
 * 저장소 안의 실제 경로. 링크를 따라 저장소 밖이나 .git 안(config에 토큰이 든 원격 주소가 있을 수 있다)으로 가거나 없는 파일이면 null이다.
 * 색인·소스 보기·검색·diff가 링크를 통해 밖 파일(비밀 등)을 읽지 않게 하는 공통 관문이다.
 *
 * dirs는 파일을 많이 훑는 한 번의 작업(색인 갱신) 동안 폴더의 실제 경로를 기억하는 곳이다. 주면 파일 자체가 링크가 아닐 때
 * 부모 폴더의 실제 경로에 이름을 붙여 쓴다. 파일마다 경로 전체를 단계별 lstat으로 따라가면 파일 1만 3천 개에 3.7초가 걸렸다.
 * 이때 이름 부분은 받은 그대로라 대소문자가 디스크와 다를 수 있다. 그 작업이 끝나면 버려, 오래 떠 있는 서버가 그사이 링크로
 * 바뀐 폴더를 놓치지 않게 한다
 */
export function realInside(root: string, path: string, dirs?: Map<string, string>): string | null {
  return resolveInside(root, path, dirs)?.real ?? null;
}

/**
 * realInside를 통과한 파일의 stat. 없거나 저장소 밖이면 null이다.
 * dirs를 주면 realInside가 이미 한 lstat을 그대로 쓴다: 파일 자체가 링크가 아니면 lstat과 stat은 같다(중간 폴더의 링크는 둘 다 따라간다).
 * 색인 갱신이 파일마다 stat을 한 번 더 하지 않게 한다
 */
export function statInside(root: string, path: string, dirs?: Map<string, string>, lstatted?: Stats): Stats | null {
  const inside = resolveInside(root, path, dirs, lstatted);
  if (!inside) return null;
  try {
    return inside.lstat ?? statSync(inside.real);
  } catch {
    return null;
  }
}

/** 루트의 실제 경로에 구분자를 붙인 것. 저장소 안 경로는 모두 이것으로 시작한다 */
function realPrefix(root: string): string {
  let realRoot = realRoots.get(root);
  if (realRoot === undefined) {
    realRoot = realpathSync(root);
    realRoots.set(root, realRoot);
  }
  // 드라이브 루트(D:\)는 이미 구분자로 끝난다
  return realRoot.endsWith(sep) ? realRoot : realRoot + sep;
}

/** 루트의 실제 경로 아래로 글자로 먼저 본 절대 경로. 밖이면 null이다 */
function insideAbs(root: string, path: string): { abs: string; prefix: string } | null {
  const prefix = realPrefix(root);
  const abs = resolve(prefix, path);
  // 실제 경로를 찾기 전에 글자로 먼저 본다. UNC(\\host\share) 같은 바깥 경로를 realpath가 네트워크로 찾아가
  // 인증 정보를 보내거나 수십 초 멈추지 않게 하기 위해서다. Windows 경로는 대소문자를 가리지 않는다
  return (sep === '\\' ? abs.toLowerCase().startsWith(prefix.toLowerCase()) : abs.startsWith(prefix)) ? { abs, prefix } : null;
}

/**
 * 파일들의 lstat을 libuv 스레드에서 함께 구한다. 실패한 파일은 빠진다(그 파일은 statInside가 지금처럼 직접 본다).
 * 색인 전체 확인이 git 파일 목록을 기다리는 동안 지난번 색인한 파일들을 미리 stat해, 파일 5000개 저장소에서 40ms쯤 겹친다.
 * 결과는 statInside의 lstatted로 넘긴다: 저장소 밖 판정·폴더 실제 경로·링크 따라가기는 그때 그대로 한다
 */
export async function lstatInsideAll(root: string, paths: Iterable<string>): Promise<Map<string, Stats>> {
  const out = new Map<string, Stats>();
  let prefix: string;
  try {
    prefix = realPrefix(root);
  } catch {
    return out;
  }
  // 파일 수천 개마다 resolve를 돌리면 그것만 30ms라, 저장소 기준 상대 경로(색인 경로)는 접두에 이어 붙인다.
  // ..·절대 경로처럼 붙여서는 안 되는 경로는 미리 보지 않는다(statInside가 직접 본다).
  // 약속(promise) 판 lstat은 부를 때마다 드는 값이 커 5000개면 그것만 20ms라 콜백 판을 쓴다
  let pending = 1;
  let done!: () => void;
  const finished = new Promise<void>(r => (done = r));
  const settle = () => void (--pending === 0 && done());
  for (const path of paths) {
    if (!path || isAbsolute(path) || path.includes('\\') || /(^|\/)\.\.?(\/|$)/.test(path)) continue;
    pending++;
    lstat(prefix + path, (err, s) => {
      if (!err) out.set(path, s);
      settle();
    });
  }
  settle();
  await finished;
  return out;
}

/**
 * 루트 아래 폴더의 실제 경로. 위 폴더의 실제 경로에 이름을 붙이고, 그 폴더 자신이 링크일 때만 realpath로 따라간다.
 * realpathSync는 부를 때마다 드라이브부터 경로 조각마다 lstat해, 깊은 곳의 저장소에서 폴더 수십 개에 20ms쯤 들었다.
 * 루트와 그 위는 realpathSync로 구한다. 답은 dirs에 기억한다 (realpathSync(dir)와 같은 글자)
 */
function realDirOf(dir: string, prefix: string, dirs: Map<string, string>): string {
  let real = dirs.get(dir);
  if (real !== undefined) return real;
  const parent = dirname(dir);
  if (dir.length < prefix.length || parent === dir) real = realpathSync(dir);
  else real = lstatSync(dir).isSymbolicLink() ? realpathLocal(dir) : join(realDirOf(parent, prefix, dirs), basename(dir));
  dirs.set(dir, real);
  return real;
}

function resolveInside(root: string, path: string, dirs?: Map<string, string>, lstatted?: Stats): { real: string; lstat?: Stats } | null {
  try {
    const inside = insideAbs(root, path);
    if (!inside) return null;
    const { abs, prefix } = inside;
    if (dirs) {
      // 폴더부터 본다: 폴더가 네트워크로 가는 링크면 그 안의 파일을 lstat만 해도 접속한다
      const dir = realDirOf(dirname(abs), prefix, dirs);
      const lstat = lstatted ?? lstatSync(abs);
      if (!lstat.isSymbolicLink()) {
        const real = join(dir, basename(abs));
        return real.startsWith(prefix) ? { real, lstat } : null;
      }
    }
    const real = realpathLocal(abs);
    return real.startsWith(prefix) && !real.slice(prefix.length).split(sep).some(isGitDirName) ? { real } : null;
  } catch {
    return null;
  }
}

/**
 * 저장소를 훑는 계산(쓰인 곳·의존 관계)이 파일 하나를 읽을 때. 너무 크거나 인덱스 뒤에 지워졌으면 null이고 그 파일은 건너뛴다.
 * dirs는 realInside와 같다: 파일 여럿을 한 번에 훑을 때 폴더 실제 경로를 기억할 곳
 */
export function readCodeText(root: string, path: string, dirs?: Map<string, string>, onReadError?: () => void): string | null {
  const abs = realInside(root, path, dirs);
  if (abs === null) return null;
  try {
    if (statSync(abs).size > SOURCE_MAX_BYTES) return null;
    return readFileSync(abs, 'utf8');
  } catch {
    onReadError?.();
    return null;
  }
}

/**
 * 인덱스에 있는 파일의 지금 내용. 제외 설정으로 인덱스에서 뺀 파일(비밀 등)은 읽지 않고,
 * 링크를 따라 저장소 밖으로 나가는 경로도 막는다 (실제 경로로 확인).
 */
/** 글자 파일이 아닌가. 앞 8000바이트에 NUL이 있으면 이진 파일로 본다 (소스 보기와 설명 비율이 같은 기준을 쓴다) */
export function isBinaryContent(buf: Uint8Array): boolean {
  return buf.subarray(0, 8000).includes(0);
}

export function readSource(db: Db, root: string, path: string): SourceFile {
  const row = db.get<{ lang: string | null }>('SELECT lang FROM files WHERE path = ?', path);
  if (!row) throw new DevWikiError('code.notFound', { path });
  return readTextFile(root, path, row.lang);
}

/** 추적 해제 폴더 안 파일의 소스 보기 (REQ-112). 색인에 없으므로 언어는 확장자로만 본다. 부르는 쪽이 그 폴더 안인지 확인한다 */
export function readUntrackedSource(root: string, path: string): SourceFile {
  return readTextFile(root, path, langOf(path));
}

function readTextFile(root: string, path: string, lang: string | null): SourceFile {
  const real = realInside(root, path);
  if (real === null) throw new DevWikiError('code.notFound', { path });
  const size = statSync(real).size;
  if (size > SOURCE_MAX_BYTES) throw new DevWikiError('code.tooLarge', { path, size: Math.round(size / 1024), max: SOURCE_MAX_BYTES / 1024 });
  const buf = readFileSync(real);
  if (isBinaryContent(buf)) throw new DevWikiError('code.binary', { path });
  return { path, lang, text: buf.toString('utf8') };
}

/** 추적 해제 폴더 화면이 디스크에서 바로 읽은 항목 하나 */
export interface DiskEntry {
  kind: 'dir' | 'file';
  path: string;
  name: string;
  /** 파일 크기(바이트). 폴더는 0 */
  size: number;
  mtimeMs: number;
}

/** 추적 해제 폴더 화면이 한 번에 보이는 항목 수. 데이터 폴더 하나에 파일이 수만 개일 수 있어 앞쪽만 읽는다 */
export const DISK_ENTRIES_MAX = 1000;

/**
 * 색인하지 않는 경로를 디스크에서 바로 본다 (REQ-112). 폴더면 바로 아래 항목(폴더 먼저, 이름순, 앞 DISK_ENTRIES_MAX개)과 전체 수.
 * 링크와 .git은 보이지 않는다(저장소 밖이나 git 내부로 가지 않게). 없거나 저장소 밖이면 null
 */
export function readDiskPath(root: string, path: string): { kind: 'file' } | { kind: 'dir'; entries: DiskEntry[]; total: number } | null {
  const real = realInside(root, path);
  if (real === null) return null;
  try {
    const st = statSync(real);
    if (st.isFile()) return { kind: 'file' };
    if (!st.isDirectory()) return null;
    const items = readdirSync(real, { withFileTypes: true })
      .filter(d => !isGitDirName(d.name) && !d.isSymbolicLink() && (d.isDirectory() || d.isFile()))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    const entries: DiskEntry[] = [];
    for (const d of items.slice(0, DISK_ENTRIES_MAX)) {
      let s;
      try {
        s = statSync(join(real, d.name));
      } catch {
        continue;
      }
      entries.push({ kind: d.isDirectory() ? 'dir' : 'file', path: `${path}/${d.name}`, name: d.name, size: d.isFile() ? s.size : 0, mtimeMs: s.mtimeMs });
    }
    return { kind: 'dir', entries, total: items.length };
  } catch {
    return null;
  }
}
