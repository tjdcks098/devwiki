// 문법 패키지에서 .wasm만 grammars/로 복사한다.
// 문법 패키지를 런타임 의존성으로 두면 설치 시 네이티브 빌드 스크립트가 돌아 일부 환경에서 설치가 실패하기 때문이다.
// npm의 prepare 단계(개발 설치, pack, publish 전)에 실행된다.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'grammars');

const sources = [
  { pkg: 'tree-sitter-typescript', files: ['tree-sitter-typescript.wasm', 'tree-sitter-tsx.wasm'] },
  { pkg: 'tree-sitter-javascript', files: ['tree-sitter-javascript.wasm'] },
  { pkg: 'tree-sitter-rust', files: ['tree-sitter-rust.wasm'] },
];

mkdirSync(out, { recursive: true });
const notices = ['# Third-party grammar licenses', ''];
for (const { pkg, files } of sources) {
  const pkgDir = dirname(require.resolve(`${pkg}/package.json`));
  const version = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;
  for (const file of files) copyFileSync(join(pkgDir, file), join(out, file));
  notices.push(`## ${pkg}@${version}`, '', `Files: ${files.join(', ')}`, '', '```', readFileSync(join(pkgDir, 'LICENSE'), 'utf8').trim(), '```', '');
}
writeFileSync(join(out, 'LICENSES.md'), notices.join('\n'));
console.log(`grammars copied to ${out}`);
