// P0 실측: web-tree-sitter 0.27 + 문법 WASM ABI 호환, 심볼 추출 쿼리 동작, 코퍼스 스캔 시간.
// 사용: node ts-scan.mjs [코퍼스 루트]  (기본: ./node_modules)
import { Parser, Language, Query, LANGUAGE_VERSION, MIN_COMPATIBLE_VERSION } from 'web-tree-sitter';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const wasm = (pkg, file) => join(require.resolve(`${pkg}/package.json`), '..', file);

const t0 = performance.now();
await Parser.init();
const langs = {
  ts: await Language.load(wasm('tree-sitter-typescript', 'tree-sitter-typescript.wasm')),
  tsx: await Language.load(wasm('tree-sitter-typescript', 'tree-sitter-tsx.wasm')),
  js: await Language.load(wasm('tree-sitter-javascript', 'tree-sitter-javascript.wasm')),
};
const initMs = performance.now() - t0;

console.log(JSON.stringify({
  runtime: { LANGUAGE_VERSION, MIN_COMPATIBLE_VERSION },
  grammars: Object.fromEntries(Object.entries(langs).map(([k, l]) => [k, { name: l.name, abi: l.abiVersion }])),
  initMs: Math.round(initMs),
}));

// 심볼 추출 쿼리: 언어별로 노드 타입 이름이 다를 수 있어 공통 부분만 사용한다.
const jsQuery = `
(function_declaration name: (identifier) @name) @def
(class_declaration name: (_) @name) @def
(method_definition name: (_) @name) @def
(import_statement source: (string) @import)
`;
const tsQuery = jsQuery + `
(interface_declaration name: (_) @name) @def
(type_alias_declaration name: (_) @name) @def
`;
const queries = {
  ts: new Query(langs.ts, tsQuery),
  tsx: new Query(langs.tsx, tsQuery),
  js: new Query(langs.js, jsQuery),
};

// 샘플 파일로 추출 결과를 눈으로 확인한다.
const sample = `
import { a } from './a';
/** 로그인 처리 */
export class AuthService { login(user: string): boolean { return true; } }
export function helper(x: number) { return x; }
interface Opts { k: string }
type Id = string;
`;
const p = new Parser();
p.setLanguage(langs.ts);
const st = p.parse(sample);
console.log(JSON.stringify({
  sampleCaptures: queries.ts.captures(st.rootNode).filter(c => c.name !== 'def').map(c => `${c.name}:${c.node.text}`),
  hasError: st.rootNode.hasError,
}));
st.delete();

// 코퍼스 스캔
const root = resolve(process.argv[2] ?? './node_modules');
const extLang = { '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx', '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'js' };
const files = [];
(function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else if (extLang[extname(e.name)]) files.push(full);
  }
})(root);

let bytes = 0, lines = 0, symbols = 0, errors = 0, maxMs = 0, maxFile = '';
const parsers = Object.fromEntries(Object.entries(langs).map(([k, l]) => { const x = new Parser(); x.setLanguage(l); return [k, x]; }));
const t1 = performance.now();
for (const f of files) {
  const src = readFileSync(f, 'utf8');
  bytes += Buffer.byteLength(src);
  lines += src.split('\n').length;
  const lang = extLang[extname(f)];
  const s = performance.now();
  const tree = parsers[lang].parse(src);
  symbols += queries[lang].captures(tree.rootNode).filter(c => c.name === 'name').length;
  if (tree.rootNode.hasError) errors++;
  tree.delete();
  const ms = performance.now() - s;
  if (ms > maxMs) { maxMs = ms; maxFile = f; }
}
const scanMs = performance.now() - t1;
console.log(JSON.stringify({
  corpus: root,
  files: files.length,
  mb: +(bytes / 1048576).toFixed(1),
  kloc: Math.round(lines / 1000),
  symbols,
  filesWithParseErrors: errors,
  scanSec: +(scanMs / 1000).toFixed(1),
  msPerFile: +(scanMs / files.length).toFixed(2),
  slowest: { ms: Math.round(maxMs), file: maxFile.replace(root, ''), kb: Math.round(statSync(maxFile).size / 1024) },
  rssMB: Math.round(process.memoryUsage().rss / 1048576),
}));
