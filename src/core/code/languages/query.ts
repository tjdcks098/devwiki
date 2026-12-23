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
// 기본 지원 언어도 보충 쿼리(queries/<이름>.scm)를 tags.scm 뒤에 이어 붙여 tags.scm이 놓치는 선언(package·namespace, 상수, 매크로)과 @import 자리를 더할 수 있다.
import { readFileSync } from 'node:fs';
import type { Language, Node, Query, QueryMatch, Tree } from 'web-tree-sitter';
import { PACKAGE_DIR } from '../../paths.ts';
import { outOfTime, queryWatch, treeSitter } from '../treesitter.ts';
import { clip, decoratedHash, sha1, type ExtractedSymbol, type SymbolKind } from '../extract.ts';
import type { DepsSupport, ImportRef, LanguageModule } from './types.ts';

const QUERY_DIR = `${PACKAGE_DIR}queries/`;
const GRAMMAR_DIR = `${PACKAGE_DIR}grammars/`;

/** 기본 지원 언어의 tags 쿼리. scripts/copy-grammars.mjs가 문법 패키지의 queries/tags.scm을 이 이름으로 복사한다 */
export const tagsFileOf = (id: string) => `${id}.tags.scm`;

/** 찾은 선언 하나. 쿼리로 못 하는 예외를 언어 모듈이 고칠 때 선언 노드가 필요하다 */
export interface Found {
  symbol: ExtractedSymbol;
  node: Node;
}

/** 기본 지원에서 tags.scm이 잡은 노드를 선언 전체로 넓힌 것 */
export interface Declared {
  /** 선언 전체. 위치·해시·시그니처의 기준이다 */
  node: Node;
  /** 시그니처가 끝나는 곳 (없으면 node의 body 필드) */
  body?: Node;
  /** 클래스 밖에서 정의한 멤버의 소속 ('Store::add'의 'Store'). 없으면 감싼 클래스를 찾는다 */
  owner?: string;
  /** tags.scm이 준 종류가 틀릴 때 */
  kind?: SymbolKind;
  /** 함수 안에 놓였어도 지역 선언이 아니다: 함수 안에 함수를 두지 못하는 언어(C)에서 그런 정의는 문법이 앞의 함수를 끝까지 잘못 읽은 것이다 */
  topLevel?: true;
}

/** 선언 노드 밖, 앞쪽 형제로 놓이는 꾸밈 (Rust '#[...]', TS 메서드의 '@...'). 위치와 줄 범위는 그대로 두고 해시에 넣는다 */
export interface DecorationRule {
  /** 꾸밈의 노드 종류 */
  type: string;
  /** 꾸밈이 밖에 놓이는 선언인가. 없으면 모든 선언이다 */
  on?: (definition: Node) => boolean;
  /** 선언의 뜻을 바꾸지 않아 해시에서 뺄 꾸밈 */
  ignore?: (decoration: Node) => boolean;
}

export interface SymbolRules {
  /** queries/ 아래 파일 이름(확장자 뺌). 차례대로 이어 붙인다 */
  queries: readonly string[];
  /** 소속과 이름 사이 ('::', '.') */
  separator: string;
  /** @param decl @signature 노드 (없으면 선언) */
  doc: (definition: Node, decl: Node) => string | null;
  decoration?: DecorationRule;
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

/** 한 트리에 마지막으로 댄 쿼리의 결과. 심볼과 import를 같은 쿼리로 뽑는 언어가 큰 파일을 두 번 훑지 않게 한다 */
const lastMatches = new WeakMap<Tree, { query: Query; matches: QueryMatch[] }>();
function matchesIn(query: Query, root: Node): QueryMatch[] {
  const last = lastMatches.get(root.tree);
  if (last?.query === query) return last.matches;
  if (outOfTime(root.tree)) return [];
  const matches = query.matches(root, { progressCallback: queryWatch(root.tree) });
  lastMatches.set(root.tree, { query, matches });
  return matches;
}

interface Hit {
  patternIndex: number;
  kind: SymbolKind;
  definition: Node;
  name: Node;
  captures: Map<string, Node[]>;
  props: Record<string, string | null>;
}

/** 문서 순서: 클래스 다음에 그 멤버, 한 선언의 여러 변수는 이름 순서 */
const byPosition = (a: Hit, b: Hit) => a.definition.startIndex - b.definition.startIndex || a.name.startIndex - b.name.startIndex;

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
  return [...byName.values()].sort(byPosition);
}

function signatureOf(node: Node, body: Node | undefined, name: string, props: Hit['props']): string {
  const mode = props.signature;
  let text: string;
  if (mode === 'text') text = node.text;
  else if (mode === 'line') text = node.text.split('\n')[0] ?? '';
  else if (mode?.includes('{name}')) text = mode.replaceAll('{name}', name);
  else {
    const end = body ?? node.childForFieldName('body');
    // 앞뒤 공백까지 정규식 하나로 떼면, 인자 사이에 공백 4,000자가 든 함수 하나에 십몇 초를 되짚는다
    text = node.text.slice(0, end ? end.startIndex - node.startIndex : undefined).trimEnd().replace(/(?:=>|\{|;)$/, '').trimEnd();
  }
  const trim = props.trim;
  if (trim) {
    const t = text.trimEnd();
    if (t.endsWith(trim)) text = t.slice(0, -trim.length);
  }
  return clip(text);
}

/**
 * 바깥 것과 이름이 같지만 감싼 구역(함수, 블록)에서 다시 지은 이름인가를 가리는 함수: function f(document: Pdf) { document.addPage(); }
 * 파일 하나에 하나씩 만든다. 구역마다 한 번만 읽고 기억한다: 큰 함수 안의 같은 이름 수천 개가 저마다 읽으면 몇 초가 걸린다
 * @param declared 이 구역이 스스로 짓는 이름들. 구역이 아니면 undefined
 */
export function localNames(declared: (scope: Node) => readonly string[] | undefined): (name: string, at: Node) => boolean {
  const memo = new Map<number, readonly string[] | undefined>();
  return (name, at) => {
    for (let p = at.parent; p && !outOfTime(at.tree); p = p.parent) {
      if (!memo.has(p.id)) memo.set(p.id, declared(p));
      if (memo.get(p.id)?.includes(name)) return true;
    }
    return false;
  };
}

/** 선언 바로 앞에 이어진 꾸밈 노드 (위에서 아래로). 사이의 주석은 건너뛴다 */
export function decorationsBefore(node: Node, type: string): Node[] {
  const out: Node[] = [];
  for (let prev = node.previousNamedSibling; prev && (prev.type === type || prev.type.includes('comment')) && !outOfTime(node.tree); prev = prev.previousNamedSibling) {
    if (prev.type === type) out.unshift(prev);
  }
  return out;
}

/** 꾸밈의 글에서 formatter가 바꾸는 것(줄 나눔, 들여쓰기, 여러 줄로 나눌 때 붙는 끝 쉼표)을 지운 것 */
const decorationText = (d: Node) => d.text.replace(/\s+/g, ' ').replace(/ ?([()[\]{},]) ?/g, '$1').replace(/,(?=[)\]}])/g, '');

function symbolOf(hit: Hit, qualifiedName: string, signature: string, doc: string | null, exported: boolean, rule?: DecorationRule): ExtractedSymbol {
  const def = hit.definition;
  const decorations = rule && (rule.on?.(def) ?? true) ? decorationsBefore(def, rule.type) : undefined;
  const counted = decorations?.filter(d => !rule!.ignore?.(d)).map(decorationText).join('\n');
  return {
    name: hit.name.text,
    qualifiedName,
    kind: hit.kind,
    exported,
    signature,
    doc,
    startLine: def.startPosition.row + 1,
    // C의 전처리 줄은 줄바꿈까지 차지해 다음 줄 0열에서 끝난다
    endLine: def.endPosition.column === 0 && def.endPosition.row > def.startPosition.row ? def.endPosition.row : def.endPosition.row + 1,
    hash: counted === undefined ? sha1(def.text) : decoratedHash(def.text, counted),
    crlfHash: sha1(def.text.replaceAll('\n', '\r\n')),
    ...(decorations?.length && { decoratedLine: decorations[0]!.startPosition.row + 1 }),
  };
}

/** 자체 쿼리로 심볼을 뽑는 추출기를 만든다 */
export function querySymbols(rules: SymbolRules): (root: Node) => ExtractedSymbol[] {
  return root => {
    const query = ownQuery(rules.queries, root.tree.language);
    const found: Found[] = [];
    for (const hit of hitsOf(matchesIn(query, root), k => (KINDS.has(k) ? (k as SymbolKind) : undefined))) {
      if (outOfTime(root.tree)) break;
      const one = (capture: string) => hit.captures.get(capture)?.[0];
      const ownerNode = one('owner');
      const owner = ownerNode ? (rules.owner ? rules.owner(ownerNode) : ownerNode.text) : undefined;
      if (ownerNode && owner === undefined) continue;
      const name = hit.name.text;
      const decl = one('signature') ?? hit.definition;
      const exported = hit.captures.has('exported') && !hit.captures.has('private');
      const symbol = symbolOf(hit, owner ? owner + rules.separator + name : name, signatureOf(decl, one('body'), name, hit.props), rules.doc(hit.definition, decl), exported, rules.decoration);
      found.push({ symbol, node: hit.definition });
    }
    rules.finish?.(found, root);
    return found.map(f => f.symbol);
  };
}

/**
 * 문법 패키지의 tags.scm으로 이름과 종류만 뽑는다 (기본 지원). 함수 안의 선언은 버리고, 클래스 안의 선언은 'Class.name'으로 둔다.
 * 공개 여부와 문서 주석은 언어 모듈이 규칙을 줄 때만 채운다. 공개 여부를 모르면 비공개로 두어 설명 작업의 자동 선별이 고르지 않게 한다.
 * 모듈(namespace·package) 안의 모듈은 'Outer.Inner'로 둔다. import가 그 전체 이름을 쓰기 때문이다
 * @param extra tags.scm 뒤에 이어 붙일 보충 쿼리 (queries/ 아래 이름)
 * @param rules 언어 모듈이 정하는 선언 전체의 범위·문서 주석·공개 여부 (BasicOptions)
 */
export function tagsSymbols(id: string, extra: readonly string[] = [], rules: Pick<BasicOptions, 'declaration' | 'doc' | 'exported'> = {}): (root: Node) => ExtractedSymbol[] {
  const { declaration } = rules;
  return root => {
    const query = compiled(['tags', id, ...extra].join(':'), () => [GRAMMAR_DIR + tagsFileOf(id), ...extra.map(f => `${QUERY_DIR}${f}.scm`)], root.tree.language);
    const declared = new Map<Hit, Declared>();
    /** tags.scm이 잡은 노드 */
    const tagged = new Map<Hit, Node>();
    const hits = hitsOf(matchesIn(query, root), k => (KINDS.has(k) ? (k as SymbolKind) : TAG_KINDS.get(k)))
      .flatMap(hit => {
        if (outOfTime(root.tree)) return [];
        if (!declaration) return [hit];
        const d = declaration(hit.definition, hit.name);
        if (!d) return [];
        const wide = { ...hit, definition: d.node, kind: d.kind ?? hit.kind };
        declared.set(wide, d);
        tagged.set(wide, hit.definition);
        return [wide];
      })
      .sort(byPosition);
    const byDefinition = new Map(hits.map(h => [h.definition.id, h]));
    const moduleNames = new Map<number, string>();
    const out: ExtractedSymbol[] = [];
    for (const hit of hits) {
      if (outOfTime(root.tree)) break;
      if (hit.kind === 'module') {
        let outer: string | undefined;
        for (let p = hit.definition.parent; p && outer === undefined && !outOfTime(root.tree); p = p.parent) outer = moduleNames.get(p.id);
        moduleNames.set(hit.definition.id, outer ? `${outer}.${hit.name.text}` : hit.name.text);
      }
      let owner = declared.get(hit)?.owner;
      let local = false;
      // 소속은 가장 가까운 클래스, 바깥 어디에든 함수가 있으면 지역 선언이다 (메서드 안의 지역 클래스 멤버 포함)
      for (let p = hit.definition.parent; p && !local && !outOfTime(root.tree); p = p.parent) {
        const outer = byDefinition.get(p.id);
        if (!outer) continue;
        if (outer.kind === 'function' || outer.kind === 'method') local = !declared.get(hit)?.topLevel;
        else if (owner === undefined && CONTAINERS.has(outer.kind)) owner = outer.name.text;
      }
      if (local) continue;
      const name = hit.name.text;
      const qualified = moduleNames.get(hit.definition.id) ?? (owner ? `${owner}.${name}` : name);
      // 본문 없는 모듈 선언('package a.b;', C# 'namespace A;')은 뒤의 파일 전체를 품으므로 첫 줄만 쓴다
      const props = hit.kind === 'module' && !hit.definition.childForFieldName('body') ? { signature: 'line', trim: ';' } : hit.props;
      const symbol = symbolOf(hit, qualified, signatureOf(hit.definition, declared.get(hit)?.body ?? hit.captures.get('body')?.[0], name, props), rules.doc?.(hit.definition) ?? null, hit.kind !== 'module' && (rules.exported?.(hit.definition) ?? false));
      // 선언 전체로 넓히기 전의 글로 적힌 검토 기록을 알아본다. 그러지 않으면 판을 올린 날 고치지 않은 C·C++ 함수의 연결이 모두 stale이 된다
      const older = tagged.get(hit);
      if (older && older.id !== hit.definition.id) Object.assign(symbol, { olderHash: sha1(older.text), crlfHash: sha1(older.text.replaceAll('\n', '\r\n')) });
      out.push(symbol);
    }
    return out;
  };
}

export interface BasicOptions {
  /** 서로 부를 수 있는 언어 묶음 (usage.group). 없으면 언어 이름 */
  group?: string;
  /** tags.scm 뒤에 이어 붙일 보충 쿼리: tags.scm이 못 잡는 선언과 @import 자리 */
  queries?: readonly string[];
  /**
   * tags.scm이 잡은 노드(definition)에서 선언 전체를 찾는다. undefined면 그 선언을 버린다.
   * C·C++의 tags.scm은 함수 선언자(이름과 인자)만 잡는다: 그대로 두면 본문이 바뀌어도 해시가 같아 stale이 되지 않고, 함수 안의 줄이 그 함수에 들지 않는다
   */
  declaration?: (definition: Node, name: Node) => Declared | undefined;
  /** 문서 주석. 없으면 문서 없음으로 둔다 */
  doc?: (declaration: Node) => string | null;
  /** 공개 여부. 없으면 모두 비공개이고, 코드 화면이 기본 지원 언어라고 표시한다 */
  exported?: (declaration: Node) => boolean;
  /** 문법이 읽지 못하는 자리를 가린다 (LanguageModule의 parse.mask) */
  mask?: (source: string) => string;
  /** 오류가 난 파일만 바꿔 다시 읽는다 (LanguageModule의 parse.repair) */
  repair?: (source: string) => string;
  /** 생성자의 이름이 클래스와 같은 언어 (LanguageModule의 parse.usage) */
  classNamedConstructors?: true;
  /** 의존 관계. 없으면 그 언어 파일은 의존 관계를 보이지 않는다 */
  deps?: DepsSupport;
  /** 이 언어를 부를 수 있지만 심볼을 읽지 못하는 파일의 확장자 (usage.unread) */
  unread?: readonly string[];
}

/**
 * 기본 지원 언어 (문법 패키지의 tags.scm)
 * @param identifierTypes 이름이 쓰인 곳 찾기에서 이름으로 볼 노드 종류
 */
export function basic(id: string, pkg: string, wasm: string, identifierTypes: readonly string[], extensions: readonly string[], options: BasicOptions = {}): LanguageModule {
  const usage = { group: options.group ?? id, identifierTypes, ...(options.unread && { unread: options.unread }), ...(options.classNamedConstructors && { classNamedConstructors: true as const }) };
  return { id, extensions, parse: { package: pkg, wasm, extract: tagsSymbols(id, options.queries, options), usage, basic: true, ...(options.exported && { ratesExported: true as const }), ...(options.mask && { mask: options.mask }), ...(options.repair && { repair: options.repair }), ...(options.deps && { deps: options.deps }) } };
}

/**
 * 자체 쿼리의 @import 자리로 import 목록을 만든다. 자리 하나가 대상 여럿일 수 있다 (Rust use 트리, Python from … import a, b)
 * @param specs @import 노드에서 소스에 적힌 대상들
 */
export function queryImports(files: readonly string[], specs: (node: Node) => string[], older?: (node: Node) => readonly string[] | undefined): (root: Node) => ImportRef[] {
  return root => {
    const query = ownQuery(files, root.tree.language);
    const seen = new Set<number>();
    const sites: Node[] = [];
    for (const m of matchesIn(query, root)) {
      const node = m.captures.find(c => c.name === 'import')?.node;
      if (node && !seen.has(node.id)) {
        seen.add(node.id);
        sites.push(node);
      }
    }
    sites.sort((a, b) => a.startIndex - b.startIndex);
    return sites.flatMap(n => {
      const was = older?.(n);
      return specs(n).map(spec => ({ spec, line: n.startPosition.row + 1, ...(was && { older: was }) }));
    });
  };
}
