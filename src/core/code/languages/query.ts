// 쿼리 기반 추출 엔진 (DEC-089). 언어 모듈은 쿼리 파일과 몇 가지 규칙만 주고, 심볼과 import 자리는 여기서 만든다.
//
// 자체 쿼리(queries/<이름>.scm)의 캡처:
//   @definition.<종류>  선언. 위치·해시·문서 주석의 기준이다 (export 등으로 감싼 바깥 노드)
//   @name               이름
//   @owner              소속(클래스·impl 타입). 이름이 '소속<구분자>이름'이 된다
//   @exported / @private  하나라도 @exported가 있고 @private가 없으면 공개
//   @signature          시그니처를 자를 노드 (없으면 선언). @body가 시그니처가 끝나는 곳 (없으면 그 노드의 body 필드)
//   @import             다른 파일을 가리키는 자리. 대상 글자는 언어 모듈이 푼다
// 속성: (#set! signature "text" | "line" | "…{name}…")  (#set! trim ";")
// 같은 이름 노드를 여러 패턴이 잡으면 앞 패턴이 이긴다. 그래서 좁은 패턴(private 멤버, 함수 값 변수)을 앞에 둔다.
//
// 자체 쿼리가 없는 언어는 문법 패키지의 tags.scm으로 이름과 종류만 뽑는다 (기본 지원, tagsSymbols).
// 기본 지원 언어도 보충 쿼리(queries/<이름>.scm)를 tags.scm 뒤에 이어 붙여 package·namespace 선언과 @import 자리를 더할 수 있다.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Language, Node, Query, QueryMatch } from 'web-tree-sitter';
import { treeSitter } from '../treesitter.ts';
import { clip, sha1, type ExtractedSymbol, type SymbolKind } from '../extract.ts';
import type { DepsSupport, ImportRef, LanguageModule } from './types.ts';

// src/core/code/languages/와 dist/core/code/languages/ 모두 네 단계 위가 패키지 루트다.
const QUERY_DIR = fileURLToPath(new URL('../../../../queries/', import.meta.url));
const GRAMMAR_DIR = fileURLToPath(new URL('../../../../grammars/', import.meta.url));

/** 기본 지원 언어의 tags 쿼리. scripts/copy-grammars.mjs가 문법 패키지의 queries/tags.scm을 이 이름으로 복사한다 */
export const tagsFileOf = (id: string) => `${id}.tags.scm`;

/** 찾은 선언 하나. 쿼리로 못 하는 예외를 언어 모듈이 고칠 때 선언 노드가 필요하다 */
export interface Found {
  symbol: ExtractedSymbol;
  node: Node;
}

export interface SymbolRules {
  /** queries/ 아래 파일 이름(확장자 뺌). 차례대로 이어 붙인다 */
  queries: readonly string[];
  /** 소속과 이름 사이 ('::', '.') */
  separator: string;
  /** @param decl @signature 노드 (없으면 선언) */
  doc: (definition: Node, decl: Node) => string | null;
  /** @owner 노드에서 소속 이름. undefined면 그 선언을 버린다. 없으면 노드 글자를 쓴다 */
  owner?: (node: Node) => string | undefined;
  /** 쿼리로 표현하지 못하는 예외 (Rust #[macro_export], Python __all__) */
  finish?: (found: Found[], root: Node) => void;
}

const KINDS = new Set<string>(['function', 'class', 'method', 'interface', 'type', 'enum', 'variable', 'struct', 'trait', 'module', 'macro']);
/** tags.scm 관례의 종류 이름 가운데 DevWiki 종류와 이름이 다른 것. 어느 쪽에도 없는 종류는 버린다 */
const TAG_KINDS = new Map<string, SymbolKind>([
  ['constant', 'variable'],
  ['constructor', 'method'],
]);
/** 기본 지원에서 안의 선언에 소속 이름을 붙이는 종류. module·type은 건너뛰고 더 바깥을 본다 */
const CONTAINERS = new Set<SymbolKind>(['class', 'interface', 'struct', 'enum', 'trait']);

const compiledQueries = new Map<string, Map<Language, Query>>();
const sources = new Map<string, string>();

function compiled(key: string, path: () => string[], language: Language): Query {
  let byLanguage = compiledQueries.get(key);
  if (!byLanguage) compiledQueries.set(key, (byLanguage = new Map()));
  let query = byLanguage.get(language);
  if (!query) {
    let source = sources.get(key);
    if (source === undefined) sources.set(key, (source = path().map(p => readFileSync(p, 'utf8')).join('\n')));
    query = new (treeSitter().Query)(language, source);
    byLanguage.set(language, query);
  }
  return query;
}

const ownQuery = (files: readonly string[], language: Language) => compiled(files.join('+'), () => files.map(f => `${QUERY_DIR}${f}.scm`), language);

interface Hit {
  patternIndex: number;
  kind: SymbolKind;
  definition: Node;
  name: Node;
  captures: Map<string, Node[]>;
  props: Record<string, string | null>;
}

function hitsOf(matches: QueryMatch[], kindOf: (kind: string) => SymbolKind | undefined): Hit[] {
  const byName = new Map<number, Hit>();
  for (const m of matches) {
    const captures = new Map<string, Node[]>();
    let definition: Node | undefined;
    let kind: SymbolKind | undefined;
    for (const c of m.captures) {
      if (c.name.startsWith('definition.')) {
        definition = c.node;
        kind = kindOf(c.name.slice('definition.'.length));
      }
      captures.set(c.name, [...(captures.get(c.name) ?? []), c.node]);
    }
    const name = captures.get('name')?.[0];
    if (!definition || !kind || !name) continue;
    const prev = byName.get(name.id);
    if (prev && prev.patternIndex <= m.patternIndex) continue;
    byName.set(name.id, { patternIndex: m.patternIndex, kind, definition, name, captures, props: m.setProperties ?? {} });
  }
  // 문서 순서: 클래스 다음에 그 멤버, 한 선언의 여러 변수는 이름 순서
  return [...byName.values()].sort((a, b) => a.definition.startIndex - b.definition.startIndex || a.name.startIndex - b.name.startIndex);
}

function signatureOf(node: Node, body: Node | undefined, name: string, props: Hit['props']): string {
  const mode = props.signature;
  let text: string;
  if (mode === 'text') text = node.text;
  else if (mode === 'line') text = node.text.split('\n')[0] ?? '';
  else if (mode?.includes('{name}')) text = mode.replaceAll('{name}', name);
  else {
    const end = body ?? node.childForFieldName('body');
    text = node.text.slice(0, end ? end.startIndex - node.startIndex : undefined).replace(/\s*(=>|\{|;)?\s*$/, '');
  }
  const trim = props.trim;
  if (trim) {
    const t = text.trimEnd();
    if (t.endsWith(trim)) text = t.slice(0, -trim.length);
  }
  return clip(text);
}

function symbolOf(hit: Hit, qualifiedName: string, signature: string, doc: string | null, exported: boolean): ExtractedSymbol {
  const def = hit.definition;
  return {
    name: hit.name.text,
    qualifiedName,
    kind: hit.kind,
    exported,
    signature,
    doc,
    startLine: def.startPosition.row + 1,
    endLine: def.endPosition.row + 1,
    hash: sha1(def.text),
  };
}

/** 자체 쿼리로 심볼을 뽑는 추출기를 만든다 */
export function querySymbols(rules: SymbolRules): (root: Node) => ExtractedSymbol[] {
  return root => {
    const query = ownQuery(rules.queries, root.tree.language);
    const found: Found[] = [];
    for (const hit of hitsOf(query.matches(root), k => (KINDS.has(k) ? (k as SymbolKind) : undefined))) {
      const one = (capture: string) => hit.captures.get(capture)?.[0];
      const ownerNode = one('owner');
      const owner = ownerNode ? (rules.owner ? rules.owner(ownerNode) : ownerNode.text) : undefined;
      if (ownerNode && owner === undefined) continue;
      const name = hit.name.text;
      const decl = one('signature') ?? hit.definition;
      const exported = hit.captures.has('exported') && !hit.captures.has('private');
      const symbol = symbolOf(hit, owner ? owner + rules.separator + name : name, signatureOf(decl, one('body'), name, hit.props), rules.doc(hit.definition, decl), exported);
      found.push({ symbol, node: hit.definition });
    }
    rules.finish?.(found, root);
    return found.map(f => f.symbol);
  };
}

/**
 * 문법 패키지의 tags.scm으로 이름과 종류만 뽑는다 (기본 지원). 함수 안의 선언은 버리고, 클래스 안의 선언은 'Class.name'으로 둔다.
 * 공개 여부를 알 수 없어 모두 비공개로 둔다: 설명 작업의 자동 선별이 고르지 않게 하려는 것이다. 문서 주석도 없다.
 * 모듈(namespace·package) 안의 모듈은 'Outer.Inner'로 둔다. import가 그 전체 이름을 쓰기 때문이다
 * @param extra tags.scm 뒤에 이어 붙일 보충 쿼리 (queries/ 아래 이름)
 */
export function tagsSymbols(id: string, extra: readonly string[] = []): (root: Node) => ExtractedSymbol[] {
  return root => {
    const query = compiled(['tags', id, ...extra].join(':'), () => [GRAMMAR_DIR + tagsFileOf(id), ...extra.map(f => `${QUERY_DIR}${f}.scm`)], root.tree.language);
    const hits = hitsOf(query.matches(root), k => (KINDS.has(k) ? (k as SymbolKind) : TAG_KINDS.get(k)));
    const byDefinition = new Map(hits.map(h => [h.definition.id, h]));
    const moduleNames = new Map<number, string>();
    const out: ExtractedSymbol[] = [];
    for (const hit of hits) {
      if (hit.kind === 'module') {
        let outer: string | undefined;
        for (let p = hit.definition.parent; p && outer === undefined; p = p.parent) outer = moduleNames.get(p.id);
        moduleNames.set(hit.definition.id, outer ? `${outer}.${hit.name.text}` : hit.name.text);
      }
      let owner: string | undefined;
      let local = false;
      // 소속은 가장 가까운 클래스, 바깥 어디에든 함수가 있으면 지역 선언이다 (메서드 안의 지역 클래스 멤버 포함)
      for (let p = hit.definition.parent; p && !local; p = p.parent) {
        const outer = byDefinition.get(p.id);
        if (!outer) continue;
        if (outer.kind === 'function' || outer.kind === 'method') local = true;
        else if (owner === undefined && CONTAINERS.has(outer.kind)) owner = outer.name.text;
      }
      if (local) continue;
      const name = hit.name.text;
      const qualified = moduleNames.get(hit.definition.id) ?? (owner ? `${owner}.${name}` : name);
      // 본문 없는 모듈 선언('package a.b;', C# 'namespace A;')은 뒤의 파일 전체를 품으므로 첫 줄만 쓴다
      const props = hit.kind === 'module' && !hit.definition.childForFieldName('body') ? { signature: 'line', trim: ';' } : {};
      out.push(symbolOf(hit, qualified, signatureOf(hit.definition, undefined, name, props), null, false));
    }
    return out;
  };
}

export interface BasicOptions {
  /** 서로 부를 수 있는 언어 묶음 (usage.group). 없으면 언어 이름 */
  group?: string;
  /** tags.scm 뒤에 이어 붙일 보충 쿼리: tags.scm이 못 잡는 선언(package, 점이 든 namespace)과 @import 자리 */
  queries?: readonly string[];
  /** 의존 관계. 없으면 그 언어 파일은 의존 관계를 보이지 않는다 */
  deps?: DepsSupport;
}

/**
 * 기본 지원 언어 (문법 패키지의 tags.scm)
 * @param identifierTypes 이름이 쓰인 곳 찾기에서 이름으로 볼 노드 종류
 */
export function basic(id: string, pkg: string, wasm: string, identifierTypes: readonly string[], extensions: readonly string[], options: BasicOptions = {}): LanguageModule {
  const usage = { group: options.group ?? id, identifierTypes };
  return { id, extensions, parse: { package: pkg, wasm, extract: tagsSymbols(id, options.queries), usage, basic: true, ...(options.deps && { deps: options.deps }) } };
}

/**
 * 자체 쿼리의 @import 자리로 import 목록을 만든다. 자리 하나가 대상 여럿일 수 있다 (Rust use 트리, Python from … import a, b)
 * @param specs @import 노드에서 소스에 적힌 대상들
 */
export function queryImports(files: readonly string[], specs: (node: Node) => string[]): (root: Node) => ImportRef[] {
  return root => {
    const query = ownQuery(files, root.tree.language);
    const seen = new Set<number>();
    const sites: Node[] = [];
    for (const m of query.matches(root)) {
      const node = m.captures.find(c => c.name === 'import')?.node;
      if (node && !seen.has(node.id)) {
        seen.add(node.id);
        sites.push(node);
      }
    }
    sites.sort((a, b) => a.startIndex - b.startIndex);
    return sites.flatMap(n => specs(n).map(spec => ({ spec, line: n.startPosition.row + 1 })));
  };
}
