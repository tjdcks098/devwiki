// 언어 모듈의 import 해석이 같이 쓰는 경로 도우미. 인덱스 경로는 저장소 루트 기준 '/' 구분이고 루트 자체는 ''이다.
import { posix } from 'node:path';

/** posix.join과 같되 루트를 '.'이 아니라 ''로 둔다 */
export function joinRepo(...parts: string[]): string {
  const p = posix.join(...parts.filter(Boolean));
  return p === '.' ? '' : p.replace(/^\.\//, '');
}

export function dirOf(path: string): string {
  const d = posix.dirname(path);
  return d === '.' ? '' : d;
}

/** 확장자를 뺀 파일 이름 */
export function stemOf(path: string): string {
  return posix.basename(path).replace(/\.[^.]+$/, '');
}
