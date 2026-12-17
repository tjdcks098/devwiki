// P0 실측: 문법 패키지가 특정 구문을 지원하는지 하나씩 확인한다.
import { Parser, Language } from 'web-tree-sitter';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const wasm = (pkg, file) => join(require.resolve(`${pkg}/package.json`), '..', file);
await Parser.init();
const ts = await Language.load(wasm('tree-sitter-typescript', 'tree-sitter-typescript.wasm'));
const js = await Language.load(wasm('tree-sitter-javascript', 'tree-sitter-javascript.wasm'));
const cases = [
  ['js', "import { $ as A } from './x';"],
  ['js', "import { $n as A } from './x';"],
  ['js', "import { a as A, b as B } from './x';"],
  ['js', "export { A as $n };"],
  ['ts', "export type * from './types.js';"],
  ['ts', "interface I<in T> { f(x: T): void }"],
  ['ts', "interface I<out T = unknown> { f(): T }"],
  ['ts', "type M = { [K in keyof readonly any[]]?: boolean };"],
  ['ts', "function f<const T>(x: T) { return x; }"],
  ['ts', "using res = getResource();"],
  ['ts', "const x = y satisfies Z;"],
  ['ts', "@dec class C { @dec m() {} }"],
];
for (const [lang, src] of cases) {
  const p = new Parser();
  p.setLanguage(lang === 'ts' ? ts : js);
  const t = p.parse(src);
  console.log(`${t.rootNode.hasError ? 'ERROR' : 'ok   '}  [${lang}] ${src}`);
  t.delete();
}
