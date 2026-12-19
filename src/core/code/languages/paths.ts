// 언어 모듈의 import 해석이 같이 쓰는 경로 도우미. 인덱스 경로는 저장소 루트 기준 '/' 구분이고 루트 자체는 ''이다.
import { posix } from 'node:path';
import type { PackageIndex, PackageInfo } from './types.ts';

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

/** 경로가 속한 패키지: 디렉터리가 경로를 품는 것 중 가장 깊은 것. ecosystem을 주면 그 생태계 안에서만 */
export function packageOf(index: PackageIndex, path: string, ecosystem?: string): PackageInfo | undefined {
  let best: PackageInfo | undefined;
  for (const p of index.packages) {
    if (ecosystem && p.ecosystem !== ecosystem) continue;
    if (p.dir && path !== p.dir && !path.startsWith(`${p.dir}/`)) continue;
    if (!best || p.dir.length > best.dir.length) best = p;
  }
  return best;
}
