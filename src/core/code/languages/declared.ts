// package·namespace를 선언해 쓰는 언어(Java·Kotlin·C#)의 import 해석. 이 언어들은 파일 경로가 package 이름과 달라도 되므로
// 경로가 아니라 색인의 module 심볼(파일이 선언한 package·namespace, ResolveContext.declaring)로 찾는다.
import { stemOf } from './paths.ts';
import type { DepsSupport, ResolveContext } from './types.ts';

/** Java와 Kotlin은 서로 import하므로 한 묶음(usage.group)이다 */
export const JVM_GROUP = 'jvm';

/**
 * 점 이름을 그 이름이 닿는 파일들로 푼다.
 * - 이름 전체가 package면 그 package의 파일 전부다 (Java·Kotlin 'a.b.*', C# 'using A.B')
 * - 아니면 가장 긴 package 접두사를 찾고 그다음 조각을 정의한 파일이다 ('a.b.Bar', static import 'a.b.Bar.run')
 * - 그 조각을 정의한 파일이 없으면 C#은 package의 파일 전부다 (DEC-211이 그대로 둔 규칙).
 *   Java·Kotlin은 최상위 타입을 모두 뽑으므로 저장소 밖이다: 빌드가 만든 것(Android R·BuildConfig, protobuf)이거나 앞부분이 같은 다른
 *   라이브러리다. 다만 그 package에 일부만 읽힌 파일이 있으면 거기 있을 수 있어 그 파일들로 푼다
 * 저장소 안 어느 파일도 선언하지 않은 package면 null (외부: 표준 라이브러리, 의존 패키지)
 */
export function resolveDeclared(group: string, spec: string, ctx: ResolveContext): readonly string[] | null {
  const segs = spec.replace(/\.\*$/, '').split('.').filter(Boolean);
  for (let i = segs.length; i >= 1; i--) {
    const files = ctx.declaring(group, segs.slice(0, i).join('.'));
    if (!files.length) continue;
    const name = segs[i];
    if (name === undefined) return files;
    const defining = files.filter(f => ctx.symbolsOf(f).has(name) || kotlinFacade(f) === name);
    if (defining.length) return defining;
    if (group !== JVM_GROUP) return files;
    const unread = files.filter(ctx.partial);
    return unread.length ? unread : null;
  }
  return null;
}

/**
 * Java·Kotlin spec에서 가져온 이름을 뗀 package: 'a.b.Bar'·'a.b.Bar.run'·'a.b.Bar.*' → 'a.b', 'a.b.run'(Kotlin 최상위 함수)·'a.b.*' → 'a.b'.
 * 타입 이름은 대문자로 시작한다고 본다
 */
export function jvmPackageOf(spec: string): string {
  const segs = spec.split('.');
  const type = segs.findIndex(s => /^\p{Lu}/u.test(s));
  return segs.slice(0, type < 0 ? -1 : type).join('.') || spec;
}

/** Java가 Kotlin 최상위 함수를 부를 때 쓰는 클래스 이름: 'string-utils.kt' → 'String_utilsKt'. @file:JvmName으로 바꾼 이름은 색인에 있다 */
function kotlinFacade(path: string): string | null {
  if (!path.endsWith('.kt')) return null;
  const stem = stemOf(path).replace(/[^\p{L}\p{N}_$]/gu, '_');
  return `${stem.charAt(0).toUpperCase()}${stem.slice(1)}Kt`;
}

/** 바깥 namespace를 선언한 파일들. C#의 'Shop.Core.Tests'는 'Shop.Core'와 'Shop'의 타입을 using 없이 쓴다 (Java·Kotlin의 package는 그렇지 않다) */
export function outerMates(group: string): NonNullable<DepsSupport['reachable']> {
  return (path, ctx) => new Set(ctx.declaredBy(path).flatMap(name => {
    const segs = name.split('.');
    return segs.slice(1).flatMap((_, i) => ctx.declaring(group, segs.slice(0, i + 1).join('.')));
  }));
}

/** 같은 package·namespace를 선언한 파일들 (자기 포함). 아무것도 선언하지 않은 파일(기본 package)은 자기만 */
export function declaredMates(group: string): NonNullable<DepsSupport['packageMates']> {
  return (path, ctx) => [...new Set([path, ...ctx.declaredBy(path).flatMap(name => ctx.declaring(group, name))])];
}
