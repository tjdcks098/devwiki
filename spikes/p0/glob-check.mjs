// P0 실측: path.matchesGlob 동작과, 내장 모듈이 내는 경고(stderr)를 확인한다.
import path from 'node:path';

const cases = [
  ['src/auth/service.ts', 'src/auth/**'],
  ['src/auth/deep/x.ts', 'src/auth/**'],
  ['src/auth/service.ts', 'src/**/*.ts'],
  ['src/authx/service.ts', 'src/auth/**'],
  ['src/a.tsx', 'src/*.{ts,tsx}'],
  ['src/.hidden/a.ts', 'src/**'],
  ['src\\auth\\service.ts', 'src/auth/**'],
];
console.log(JSON.stringify({
  node: process.version,
  hasMatchesGlob: typeof path.matchesGlob,
  results: cases.map(([p, g]) => `${path.matchesGlob(p, g) ? 'T' : 'F'}  ${p}  ~  ${g}`),
  posixResults: cases.map(([p, g]) => `${path.posix.matchesGlob(p, g) ? 'T' : 'F'}  ${p}  ~  ${g}`),
}, null, 1));
