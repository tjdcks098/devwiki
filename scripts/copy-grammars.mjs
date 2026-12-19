// 문법 패키지에서 .wasm만 grammars/로 복사한다. 기본 지원 언어(DEC-089)는 패키지의 queries/tags.scm도 <언어>.tags.scm으로 복사한다.
// 문법 패키지를 런타임 의존성으로 두면 설치 시 네이티브 빌드 스크립트가 돌아 일부 환경에서 설치가 실패하기 때문이다.
// npm의 prepare 단계(개발 설치, pack, publish 전)에 실행된다.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'grammars');

// 어떤 문법을 복사할지는 언어 모듈 목록(src/core/code/languages/)이 정한다. 패키지 하나에 문법이 여럿일 수 있다(typescript·tsx).
const { parsedLanguages } = await import('../src/core/code/languages/index.ts');
const { tagsFileOf } = await import('../src/core/code/languages/query.ts');
const byPackage = new Map();
const tags = new Map();
for (const { id, parse } of parsedLanguages()) {
  byPackage.set(parse.package, [...(byPackage.get(parse.package) ?? []), parse.wasm]);
  if (parse.basic) tags.set(parse.package, tagsFileOf(id));
}
const sources = [...byPackage].map(([pkg, files]) => ({ pkg, files }));

mkdirSync(out, { recursive: true });
const notices = ['# Third-party grammar licenses', ''];
for (const { pkg, files } of sources) {
  const pkgDir = dirname(require.resolve(`${pkg}/package.json`));
  const version = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;
  for (const file of files) copyFileSync(join(pkgDir, file), join(out, file));
  const tagsFile = tags.get(pkg);
  if (tagsFile) copyFileSync(join(pkgDir, 'queries', 'tags.scm'), join(out, tagsFile));
  notices.push(`## ${pkg}@${version}`, '', `Files: ${[...files, ...(tagsFile ? [tagsFile] : [])].join(', ')}`, '', '```', readFileSync(join(pkgDir, 'LICENSE'), 'utf8').trim(), '```', '');
}
writeFileSync(join(out, 'LICENSES.md'), notices.join('\n'));
console.log(`grammars copied to ${out}`);
