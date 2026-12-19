// TypeScript·TSX·JavaScript: 규칙은 queries/typescript.scm(TS 전용)과 queries/ecmascript.scm(공통)에 있고, 문법(wasm)만 다르다.
import type { Node } from 'web-tree-sitter';
import { jsdocBefore } from './docs.ts';
import { dirOf, joinRepo, stemOf } from './paths.ts';
import { queryImports, querySymbols } from './query.ts';
import type { DepsSupport, LanguageModule } from './types.ts';

/** TS·JS 문법에서 이름이 나오는 노드. 변수·함수(identifier), 멤버(property_identifier), 타입(type_identifier), 단축 속성({ a }) */
const ECMA_USAGE = {
  group: 'ecmascript',
  identifierTypes: ['identifier', 'property_identifier', 'type_identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern', 'private_property_identifier'],
};

/** JavaScript 문법에는 TS 전용 노드가 없어 TS 쿼리가 컴파일되지 않는다. 그래서 공통 쿼리를 따로 둔다 */
const TS_QUERIES = ['typescript', 'ecmascript'];
const JS_QUERIES = ['ecmascript'];

const symbolsOf = (queries: string[]) => querySymbols({ queries, separator: '.', doc: jsdocBefore });

/** import 자리의 문자열 (import·export … from, import()·require()의 첫 인자) */
function ecmaSpecs(n: Node): string[] {
  const str = n.type === 'call_expression' ? n.childForFieldName('arguments')?.namedChildren[0] : n.childForFieldName('source');
  return str ? [str.text.slice(1, -1)] : [];
}

/** 상대 경로(./, ../)만 저장소 안 파일로 푼다. 패키지 이름과 tsconfig paths 별칭은 외부로 둔다 */
const ECMA_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.js', '.jsx', '.mjs', '.cjs'];
const ECMA_DEPS: Omit<DepsSupport, 'imports'> = {
  resolve(from, spec, has) {
    if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
    const base = joinRepo(dirOf(from), spec);
    // ESM TypeScript는 './x.js'로 적고 x.ts를 가리킨다
    const swapped = base.replace(/\.js$/, '.ts').replace(/\.jsx$/, '.tsx').replace(/\.mjs$/, '.mts').replace(/\.cjs$/, '.cts');
    const candidates = [base, swapped, swapped.replace(/\.ts$/, '.tsx'), ...ECMA_EXTS.map(e => base + e), ...ECMA_EXTS.map(e => joinRepo(base, 'index' + e))];
    return candidates.find(c => c && has(c)) ?? null;
  },
  needles(target) {
    const stem = stemOf(target).replace(/\.d$/, '');
    return [stem === 'index' ? stemOf(dirOf(target)) || stem : stem];
  },
};

const depsOf = (queries: string[]): DepsSupport => ({ imports: queryImports(queries, ecmaSpecs), ...ECMA_DEPS });

export const typescript: LanguageModule = {
  id: 'typescript',
  extensions: ['.ts', '.mts', '.cts'],
  parse: { package: 'tree-sitter-typescript', wasm: 'tree-sitter-typescript.wasm', extract: symbolsOf(TS_QUERIES), usage: ECMA_USAGE, deps: depsOf(TS_QUERIES) },
};

export const tsx: LanguageModule = {
  id: 'tsx',
  extensions: ['.tsx'],
  parse: { package: 'tree-sitter-typescript', wasm: 'tree-sitter-tsx.wasm', extract: symbolsOf(TS_QUERIES), usage: ECMA_USAGE, deps: depsOf(TS_QUERIES) },
};

export const javascript: LanguageModule = {
  id: 'javascript',
  extensions: ['.js', '.mjs', '.cjs', '.jsx'],
  parse: { package: 'tree-sitter-javascript', wasm: 'tree-sitter-javascript.wasm', extract: symbolsOf(JS_QUERIES), usage: ECMA_USAGE, deps: depsOf(JS_QUERIES) },
};
