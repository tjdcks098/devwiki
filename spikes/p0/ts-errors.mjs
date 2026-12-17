// P0 실측: 파싱 오류가 난 파일의 분포와 첫 오류 위치를 본다.
import { Parser, Language } from 'web-tree-sitter';
import { readFileSync, readdirSync } from 'node:fs';
import { join, extname, resolve, relative } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const wasm = (pkg, file) => join(require.resolve(`${pkg}/package.json`), '..', file);
await Parser.init();
const langs = {
  ts: await Language.load(wasm('tree-sitter-typescript', 'tree-sitter-typescript.wasm')),
  tsx: await Language.load(wasm('tree-sitter-typescript', 'tree-sitter-tsx.wasm')),
  js: await Language.load(wasm('tree-sitter-javascript', 'tree-sitter-javascript.wasm')),
};
const extLang = { '.ts': 'ts', '.mts': 'ts', '.cts': 'ts', '.tsx': 'tsx', '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'js' };
const parsers = Object.fromEntries(Object.entries(langs).map(([k, l]) => { const x = new Parser(); x.setLanguage(l); return [k, x]; }));
const root = resolve(process.argv[2] ?? './node_modules');
const byPkg = {};
const samples = [];
(function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) { walk(full); continue; }
    const lang = extLang[extname(e.name)];
    if (!lang) continue;
    const src = readFileSync(full, 'utf8');
    const tree = parsers[lang].parse(src);
    if (tree.rootNode.hasError) {
      const rel = relative(root, full);
      const parts = rel.split(/[\\/]/);
      const pkg = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
      byPkg[pkg] = (byPkg[pkg] ?? 0) + 1;
      // 첫 ERROR 또는 MISSING 노드를 찾는다.
      const stack = [tree.rootNode];
      let bad = null;
      while (stack.length && !bad) {
        const n = stack.pop();
        if (n.isError || n.isMissing) bad = n;
        else for (let i = n.childCount - 1; i >= 0; i--) stack.push(n.child(i));
      }
      if (samples.length < 8 && bad) {
        const line = src.split('\n')[bad.startPosition.row] ?? '';
        samples.push({ file: rel, row: bad.startPosition.row + 1, snippet: line.trim().slice(0, 110) });
      }
    }
    tree.delete();
  }
})(root);
console.log(JSON.stringify({ errorFilesByPackage: byPkg }, null, 1));
console.log(JSON.stringify(samples, null, 1));
