#!/usr/bin/env node
// npx로 설치된 상태에서 node:sqlite와 문법 WASM 경로 해석이 되는지 확인한다.
import { DatabaseSync } from 'node:sqlite';
import { Parser, Language } from 'web-tree-sitter';
import { createRequire } from 'node:module';
import { join } from 'node:path';
const require = createRequire(import.meta.url);
await Parser.init();
const ts = await Language.load(join(require.resolve('tree-sitter-typescript/package.json'), '..', 'tree-sitter-typescript.wasm'));
const p = new Parser(); p.setLanguage(ts);
const db = new DatabaseSync(':memory:'); db.exec("CREATE VIRTUAL TABLE t USING fts5(x)");
console.log(JSON.stringify({ ok: true, node: process.version, abi: ts.abiVersion, parsed: !p.parse('const a: number = 1;').rootNode.hasError, cwd: process.cwd(), self: import.meta.url }));
