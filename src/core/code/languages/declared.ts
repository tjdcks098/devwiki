// package·namespace를 선언해 쓰는 언어(Java·Kotlin·C#)의 import 해석. 이 언어들은 파일 경로가 package 이름과 달라도 되므로
// 경로가 아니라 색인의 module 심볼(파일이 선언한 package·namespace, ResolveContext.declaring)로 찾는다.
import type { DepsSupport, ResolveContext } from './types.ts';

/** Java와 Kotlin은 서로 import하므로 한 묶음(usage.group)이다 */
export const JVM_GROUP = 'jvm';

/**
 * 점 이름을 그 이름이 닿는 파일들로 푼다.
 * - 이름 전체가 package면 그 package의 파일 전부다 (Java·Kotlin 'a.b.*', C# 'using A.B')
 * - 아니면 가장 긴 package 접두사를 찾고 그다음 조각을 정의한 파일이다 ('a.b.Bar', static import 'a.b.Bar.run')
 * - 그 조각을 정의한 파일이 없으면 package의 파일 전부다 (기본 지원이 뽑지 않는 선언일 수 있다: Java enum·record)
 * 저장소 안 어느 파일도 선언하지 않은 package면 null (외부: 표준 라이브러리, 의존 패키지)
 */
export function resolveDeclared(group: string, spec: string, ctx: ResolveContext): readonly string[] | null {
  const segs = spec.replace(/\.\*$/, '').split('.').filter(Boolean);
  for (let i = segs.length; i >= 1; i--) {
    const files = ctx.declaring(group, segs.slice(0, i).join('.'));
    if (!files.length) continue;
    const name = segs[i];
    if (name === undefined) return files;
    const defining = files.filter(f => ctx.symbolsOf(f).has(name));
    return defining.length ? defining : files;
  }
  return null;
}

/** 같은 package·namespace를 선언한 파일들 (자기 포함). 아무것도 선언하지 않은 파일(기본 package)은 자기만 */
export function declaredMates(group: string): NonNullable<DepsSupport['packageMates']> {
  return (path, ctx) => [...new Set([path, ...ctx.declaredBy(path).flatMap(name => ctx.declaring(group, name))])];
}
