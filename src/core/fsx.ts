import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DevWikiError } from './errors.ts';
import { guardWikiWrite } from './format.ts';

/** 잠금을 기다리는 최대 시간. hook이 오래 막히지 않게 짧게 둔다 */
export const LOCK_WAIT_MS = 3000;
/** 이보다 오래된 잠금은 죽은 프로세스가 남긴 것으로 보고 회수한다. 잠금 안의 일은 동기라 정상이면 이만큼 걸리지 않는다 */
export const LOCK_STALE_MS = 10_000;

// Windows에서 다른 프로세스(백신·색인기·읽는 쪽)가 잠깐 파일을 잡고 있을 때 나는 오류
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);
const held = new Set<string>();
let seq = 0;

/** 이벤트 루프 없이 기다린다. 동기 API(파일 잠금·SQLite) 재시도 사이에 쓴다 */
export function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code ?? '';

/**
 * 같은 폴더의 임시 파일에 쓴 뒤 이름을 바꿔 끼운다. 다른 프로세스는 옛 파일이나 새 파일 중 하나만 온전히 보고,
 * 쓰다 만 빈 파일을 읽지 않는다.
 */
export function writeFileAtomic(file: string, data: string): void {
  // 위키를 더 새 판 DevWiki가 고쳤으면 옛 판은 쓰지 않는다 (DEC-114)
  guardWikiWrite(file);
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${++seq}.tmp`);
  writeFileSync(tmp, data, 'utf8');
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, file);
      return;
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
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (text.split(/\r?\n/).includes(line)) return;
  writeFileAtomic(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`);
}

function acquire(lock: string): void {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (let wait = 5; ; wait = Math.min(wait * 2, 100)) {
    try {
      closeSync(openSync(lock, 'wx'));
      return;
    } catch (e) {
      // 지우는 중인 잠금 파일은 Windows에서 EPERM으로 보인다
      if (codeOf(e) !== 'EEXIST' && !BUSY.has(codeOf(e))) throw e;
    }
    let age = 0;
    try {
      age = Date.now() - statSync(lock).mtimeMs;
    } catch {
      continue; // 방금 풀렸다
    }
    if (age > LOCK_STALE_MS) {
      rmSync(lock, { force: true });
      continue;
    }
    if (Date.now() >= deadline) throw new DevWikiError('fs.lockTimeout', { file: lock });
    sleep(wait);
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
  acquire(lock);
  held.add(lock);
  try {
    return fn();
  } finally {
    held.delete(lock);
    rmSync(lock, { force: true });
  }
}
