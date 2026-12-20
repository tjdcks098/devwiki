import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Tree } from 'web-tree-sitter';
import { DevWikiError } from '../errors.ts';
import { loadTreeSitter } from './treesitter.ts';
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

/**
 * 파서가 읽지 못한 자리(ERROR·MISSING 노드)의 줄 번호(1부터). 오류가 없는 가지는 건너뛴다.
 * 일부만 파싱된 파일에서 어디를 못 읽었는지 사람이 확인하게 하려는 것이다
 */
export function errorLines(root: Tree['rootNode']): number[] {
  const lines = new Set<number>();
  const walk = (n: Tree['rootNode']) => {
    if (n.type === 'ERROR' || n.isMissing) {
      lines.add(n.startPosition.row + 1);
      return;
    }
    if (!n.hasError) return;
    for (const c of n.children) if (c) walk(c);
  };
  walk(root);
  return [...lines].sort((a, b) => a - b);
}

let loading: Promise<Parsers> | undefined;

/** WASM 로드는 비싸므로 프로세스당 한 번만 한다. 이후 파싱은 동기다. */
export function loadParsers(): Promise<Parsers> {
  // 실패는 기억하지 않는다: 문법 파일을 되살리면 서버를 다시 켜지 않아도 다음 갱신이 다시 시도한다
  loading ??= load().catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

async function load(): Promise<Parsers> {
  for (const file of Object.values(GRAMMAR_FILES)) {
    if (!existsSync(GRAMMAR_DIR + file)) throw new DevWikiError('code.grammarsMissing', { dir: GRAMMAR_DIR });
  }
  const { Language, Parser } = await loadTreeSitter();
  await Parser.init();
  const parsers = {} as Record<ParseLang, InstanceType<typeof Parser>>;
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
