// C·C++의 #include 해석. 빌드 설정(include 경로)을 읽지 않으므로 다음 순서로 찾는다.
// 1. "a/b.h"는 이 파일의 디렉터리 기준 경로
// 2. 경로가 'a/b.h'로 끝나는 저장소 안 파일. 여럿이면 이 파일과 디렉터리를 가장 많이 같이 쓰는 것 하나 (같으면 못 정한다)
// <vector>처럼 꺾쇠로 쓴 것도 2로 찾는다: 저장소 안 헤더를 꺾쇠로 쓰는 프로젝트가 많고, 표준 헤더는 저장소에 없으니 외부로 남는다.
import { posix } from 'node:path';
import { dirOf, joinRepo } from './paths.ts';
import type { ResolveContext } from './types.ts';

/** 두 경로가 앞에서부터 같이 쓰는 디렉터리 수 */
function sharedDirs(a: string, b: string): number {
  const x = dirOf(a).split('/');
  const y = dirOf(b).split('/');
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  return n;
}

export function resolveInclude(from: string, spec: string, ctx: ResolveContext): string | null {
  const quoted = !spec.startsWith('<');
  const path = spec.replace(/^<|>$/g, '').replace(/\\/g, '/');
  if (quoted) {
    const near = joinRepo(dirOf(from), path);
    if (!near.startsWith('../') && ctx.has(near)) return near;
  }
  // 경로 앞의 './', '../'는 기준이 없으면 뜻이 없어 떼고 나머지 꼬리로 찾는다
  const tail = path.replace(/^(\.\.?\/)+/, '');
  const candidates = ctx.named(posix.basename(tail)).filter(p => p === tail || p.endsWith(`/${tail}`));
  if (candidates.length <= 1) return candidates[0] ?? null;
  const scored = candidates.map(p => ({ p, n: sharedDirs(from, p) })).sort((a, b) => b.n - a.n);
  return scored[0]!.n > scored[1]!.n ? scored[0]!.p : null;
}
