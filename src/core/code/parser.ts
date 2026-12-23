import { existsSync } from 'node:fs';
import type { Tree } from 'web-tree-sitter';
import { DevWikiError } from '../errors.ts';
import { PACKAGE_DIR } from '../paths.ts';
import { cpuMs, dropTreeSitter, limitTree, loadTreeSitter, readLimit } from './treesitter.ts';
import { sha1 } from './extract.ts';
import type { ParseLang } from './lang.ts';
import { parsedLanguages } from './languages/index.ts';

const GRAMMAR_DIR = `${PACKAGE_DIR}grammars/`;

const GRAMMAR_FILES: Record<ParseLang, string> = Object.fromEntries(parsedLanguages().map(l => [l.id, l.parse!.wasm]));
const REPAIRS = new Map(parsedLanguages().map(l => [l.id, l.parse!.repair]));
const MASKS = new Map(parsedLanguages().map(l => [l.id, l.parse!.mask]));

export interface Parsers {
  /** 시간 한도를 넘기면 빈 트리를 준다 (treesitter.ts의 gaveUpOn). 부르는 쪽은 심볼이 없는 파일로 보게 된다 */
  parse(lang: ParseLang, source: string): Tree;
}

/** 파싱하고 fn이 끝나면 트리를 지운다. WASM 메모리는 GC가 회수하지 않는다 */
export function withTree<T>(parsers: Parsers, lang: ParseLang, source: string, fn: (root: Tree['rootNode']) => T): T {
  let tree: Tree | undefined;
  try {
    tree = parsers.parse(lang, source.replace(/^\uFEFF/, ''));
    return fn(tree.rootNode);
  } catch (e) {
    if (parserDied(e, tree)) tree = undefined;
    throw e;
  } finally {
    tree?.delete();
  }
}

/**
 * 파서가 죽은 오류인가. 깊게 쌓이는 글(Java의 'a<' 1만 3천 번, 26KB)에 WASM의 스택이 넘치면 그 뒤의 멀쩡한 파일에서도 실패한다.
 * 그래서 버리고, 다음 loadParsers가 새로 띄우게 한다
 */
export function parserDied(e: unknown, tree?: Tree): boolean {
  if (!isWasmDeath(e)) return false;
  // 놓아주면 GC가 죽은 WASM의 해제 함수를 불러, 받을 곳 없는 예외로 프로세스가 끝난다
  dead.push(tree, ...ready.values());
  ready.clear();
  loading.clear();
  engine = undefined;
  dropTreeSitter();
  return true;
}
/** WASM이 죽은 오류(WebAssembly.RuntimeError)인가. 배포용 빌드의 타입에는 그 이름이 없어 오류의 이름으로 본다 */
export const isWasmDeath = (e: unknown): boolean => e instanceof Error && e.name === 'RuntimeError';

const dead: unknown[] = [];
/** 파서를 죽인 글의 해시. 화면을 열 때마다 다시 죽여 메모리를 쌓지 않게, 다음부터는 읽지 않는다 */
const killers = new Set<string>();

/**
 * 파서가 읽지 못한 자리(ERROR·MISSING 노드)의 줄 번호(1부터). 오류가 없는 가지는 건너뛴다.
 * 일부만 파싱된 파일에서 어디를 못 읽었는지 사람이 확인하게 하려는 것이다
 */
export function errorLines(root: Tree['rootNode']): number[] {
  const lines = new Set<number>();
  // 재귀로 돌면 깊이 겹친 괄호에서 스택이 넘친다
  const left = [root];
  for (let n = left.pop(); n; n = left.pop()) {
    if (n.type === 'ERROR' || n.isMissing) lines.add(n.startPosition.row + 1);
    else if (n.hasError) for (const c of n.children) if (c) left.push(c);
  }
  return [...lines].sort((a, b) => a - b);
}

/** 못 읽은 자리의 글자 수. 고쳐 읽은 트리가 나은지 견준다. 빠진 구분자처럼 노드로 나오지 않는 오류는 1로 센다 */
function errorSpan(root: Tree['rootNode']): number {
  let span = 0;
  const left = root.hasError ? [root] : [];
  for (let n = left.pop(); n; n = left.pop()) {
    const before = left.length;
    if (n.type !== 'ERROR') for (const c of n.children) if (c?.hasError) left.push(c);
    if (left.length === before) span += n.type === 'ERROR' ? n.endIndex - n.startIndex + 1 : 1;
  }
  return span;
}

const ready = new Map<ParseLang, InstanceType<typeof import('web-tree-sitter').Parser>>();
const loading = new Map<ParseLang, Promise<void>>();
let engine: Promise<void> | undefined;

const PARSERS: Parsers = {
  parse(lang, source) {
    const parser = ready.get(lang);
    if (!parser) throw new Error(`no grammar for ${lang}`);
    const [start, limit] = [cpuMs(), readLimit(source.length)];
    // 읽는 동안만 바꾼 글을 주고 그 뒤에는 원문을 준다: 노드의 글자(해시·시그니처·문서)가 바꾼 글이면 그 자리가 바뀌어도 stale이 되지 않는다
    const read = (changed: string, share: number): Tree | null => {
      if (killers.size && killers.has(sha1(source))) return null;
      let text = changed;
      try {
        const tree = parser.parse(at => text.slice(at), null, { progressCallback: () => cpuMs() > start + limit * share });
        // 멈춘 것을 되돌리다가도 죽는다
        if (!tree) parser.reset();
        return tree && limitTree(tree, start + limit);
      } catch (e) {
        killers.add(sha1(source));
        throw e;
      } finally {
        text = source;
      }
    };
    const change = (rewrite: ((source: string) => string) | undefined, text: string) => {
      const changed = rewrite?.(text) ?? text;
      return changed.length === text.length ? changed : text;
    };
    const repair = REPAIRS.get(lang);
    const masked = change(MASKS.get(lang), source);
    // 고쳐 읽는 언어는 시간의 반을 남긴다: 못 읽는 구문이 많아 느린 파일(Kotlin의 context(…) 천 개)도 고친 글은 금방 읽힌다
    const tree = read(masked, repair ? 0.5 : 1);
    const fixed = !tree || tree.rootNode.hasError ? change(repair, masked) : masked;
    if (fixed !== masked) {
      const again = read(fixed, 1);
      if (again && (!tree || errorSpan(again.rootNode) < errorSpan(tree.rootNode))) {
        tree?.delete();
        return again;
      }
      again?.delete();
    }
    if (tree) return tree;
    const empty = parser.parse('');
    if (!empty) throw new Error(`tree-sitter returned no tree for ${lang}`);
    return limitTree(empty, start + limit, true);
  },
};

/**
 * WASM 로드는 비싸므로 언어마다 프로세스당 한 번만 한다. 이후 파싱은 동기다.
 * @param langs 파싱할 언어 (없으면 모두). 파일 하나를 고친 뒤의 hook이 모든 문법(17MB)을 싣지 않게, 언어를 아는 쪽은 좁혀 부른다
 */
export async function loadParsers(langs: readonly ParseLang[] = Object.keys(GRAMMAR_FILES)): Promise<Parsers> {
  const once = (lang: ParseLang): Promise<void> => {
    let job = loading.get(lang);
    if (!job) {
      // 실패는 기억하지 않는다: 문법 파일을 되살리면 서버를 다시 켜지 않아도 다음 갱신이 다시 시도한다
      job = load(lang).catch((error: unknown) => {
        loading.delete(lang);
        throw error;
      });
      loading.set(lang, job);
    }
    return job;
  };
  await Promise.all(langs.map(once));
  return PARSERS;
}

async function load(lang: ParseLang): Promise<void> {
  for (const file of Object.values(GRAMMAR_FILES)) {
    if (!existsSync(GRAMMAR_DIR + file)) throw new DevWikiError('code.grammarsMissing', { dir: GRAMMAR_DIR });
  }
  const { Language, Parser } = await loadTreeSitter();
  engine ??= Parser.init().catch((error: unknown) => {
    engine = undefined;
    throw error;
  });
  await engine;
  const parser = new Parser();
  parser.setLanguage(await Language.load(GRAMMAR_DIR + GRAMMAR_FILES[lang]));
  ready.set(lang, parser);
}
