import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Language, Parser, type Tree } from 'web-tree-sitter';
import { DevWikiError } from '../errors.ts';
import type { ParseLang } from './lang.ts';
import { parsedLanguages } from './languages/index.ts';

// src/core/code/와 dist/core/code/ 모두 세 단계 위가 패키지 루트다.
const GRAMMAR_DIR = fileURLToPath(new URL('../../../grammars/', import.meta.url));

const GRAMMAR_FILES: Record<ParseLang, string> = Object.fromEntries(parsedLanguages().map(l => [l.id, l.parse!.wasm]));

export interface Parsers {
  parse(lang: ParseLang, source: string): Tree;
}

/** 파싱하고 fn이 끝나면 트리를 지운다. WASM 메모리는 GC가 회수하지 않는다 */
export function withTree<T>(parsers: Parsers, lang: ParseLang, source: string, fn: (root: Tree['rootNode']) => T): T {
  const tree = parsers.parse(lang, source.replace(/^\uFEFF/, ''));
  try {
    return fn(tree.rootNode);
  } finally {
    tree.delete();
  }
}

let loading: Promise<Parsers> | undefined;

/** WASM 로드는 비싸므로 프로세스당 한 번만 한다. 이후 파싱은 동기다. */
export function loadParsers(): Promise<Parsers> {
  loading ??= load();
  return loading;
}

async function load(): Promise<Parsers> {
  for (const file of Object.values(GRAMMAR_FILES)) {
    if (!existsSync(GRAMMAR_DIR + file)) throw new DevWikiError('code.grammarsMissing', { dir: GRAMMAR_DIR });
  }
  await Parser.init();
  const parsers = {} as Record<ParseLang, Parser>;
  for (const [lang, file] of Object.entries(GRAMMAR_FILES) as [ParseLang, string][]) {
    const parser = new Parser();
    parser.setLanguage(await Language.load(GRAMMAR_DIR + file));
    parsers[lang] = parser;
  }
  return {
    parse(lang, source) {
      const parser = parsers[lang];
      if (!parser) throw new Error(`no grammar for ${lang}`);
      const tree = parser.parse(source);
      if (!tree) throw new Error(`tree-sitter returned no tree for ${lang}`);
      return tree;
    },
  };
}
