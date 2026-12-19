// 코드 화면의 소스 보기 (GUI). 인덱스에 있는 파일만, 저장소 안의 실제 파일만 읽는다.
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';

/** 브라우저가 한 번에 그리고 강조할 수 있는 크기. 넘으면 보여주지 않는다 */
export const SOURCE_MAX_BYTES = 2 * 1024 * 1024;

export interface SourceFile {
  path: string;
  lang: string | null;
  text: string;
}

const realRoots = new Map<string, string>();

/**
 * 저장소 안의 실제 경로. 링크를 따라 저장소 밖으로 나가거나 없는 파일이면 null이다.
 * 색인·소스 보기·검색·diff가 링크를 통해 밖 파일(비밀 등)을 읽지 않게 하는 공통 관문이다.
 *
 * dirs는 파일을 많이 훑는 한 번의 작업(색인 갱신) 동안 폴더의 실제 경로를 기억하는 곳이다. 주면 파일 자체가 링크가 아닐 때
 * 부모 폴더의 실제 경로에 이름을 붙여 쓴다. 파일마다 경로 전체를 단계별 lstat으로 따라가면 파일 1만 3천 개에 3.7초가 걸렸다.
 * 이때 이름 부분은 받은 그대로라 대소문자가 디스크와 다를 수 있다. 그 작업이 끝나면 버려, 오래 떠 있는 서버가 그사이 링크로
 * 바뀐 폴더를 놓치지 않게 한다
 */
export function realInside(root: string, path: string, dirs?: Map<string, string>): string | null {
  try {
    let realRoot = realRoots.get(root);
    if (realRoot === undefined) {
      realRoot = realpathSync(root);
      realRoots.set(root, realRoot);
    }
    // 드라이브 루트(D:\)는 이미 구분자로 끝난다
    const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
    const abs = resolve(realRoot, path);
    // 실제 경로를 찾기 전에 글자로 먼저 본다. UNC(\\host\share) 같은 바깥 경로를 realpath가 네트워크로 찾아가
    // 인증 정보를 보내거나 수십 초 멈추지 않게 하기 위해서다. Windows 경로는 대소문자를 가리지 않는다
    if (!(sep === '\\' ? abs.toLowerCase().startsWith(prefix.toLowerCase()) : abs.startsWith(prefix))) return null;
    if (dirs && !lstatSync(abs).isSymbolicLink()) {
      const dir = dirname(abs);
      let realDir = dirs.get(dir);
      if (realDir === undefined) {
        realDir = realpathSync(dir);
        dirs.set(dir, realDir);
      }
      const real = join(realDir, basename(abs));
      return real.startsWith(prefix) ? real : null;
    }
    const real = realpathSync(abs);
    return real.startsWith(prefix) ? real : null;
  } catch {
    return null;
  }
}

/** 저장소를 훑는 계산(쓰인 곳·의존 관계)이 파일 하나를 읽을 때. 너무 크거나 인덱스 뒤에 지워졌으면 null이고 그 파일은 건너뛴다 */
export function readCodeText(root: string, path: string): string | null {
  const abs = realInside(root, path);
  if (abs === null) return null;
  try {
    if (statSync(abs).size > SOURCE_MAX_BYTES) return null;
    return readFileSync(abs, 'utf8');
  } catch {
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
  const real = realInside(root, path);
  if (real === null) throw new DevWikiError('code.notFound', { path });
  const size = statSync(real).size;
  if (size > SOURCE_MAX_BYTES) throw new DevWikiError('code.tooLarge', { path, size: Math.round(size / 1024), max: SOURCE_MAX_BYTES / 1024 });
  const buf = readFileSync(real);
  if (isBinaryContent(buf)) throw new DevWikiError('code.binary', { path });
  return { path, lang: row.lang, text: buf.toString('utf8') };
}
