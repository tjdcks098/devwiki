// TypeScript·TSX·JavaScript: 같은 추출기를 쓰고 문법(wasm)만 다르다.
import type { Node } from 'web-tree-sitter';
import { clip, clipDoc, sha1, signatureBefore, type ExtractedSymbol, type SymbolKind } from '../extract.ts';
import { dirOf, joinRepo, stemOf } from './paths.ts';
import type { DepsSupport, ImportRef, LanguageModule } from './types.ts';

/** TS·JS 문법에서 이름이 나오는 노드. 변수·함수(identifier), 멤버(property_identifier), 타입(type_identifier), 단축 속성({ a }) */
const ECMA_USAGE = {
  group: 'ecmascript',
  identifierTypes: ['identifier', 'property_identifier', 'type_identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern', 'private_property_identifier'],
};

/** 상대 경로(./, ../)만 저장소 안 파일로 푼다. 패키지 이름과 tsconfig paths 별칭은 외부로 둔다 */
const ECMA_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts', '.js', '.jsx', '.mjs', '.cjs'];
const ECMA_DEPS: DepsSupport = {
  imports(root: Node): ImportRef[] {
    const out: ImportRef[] = [];
    const add = (str: Node | null | undefined, at: Node) => {
      if (str?.type === 'string') out.push({ spec: str.text.slice(1, -1), line: at.startPosition.row + 1 });
    };
    for (const n of root.descendantsOfType(['import_statement', 'export_statement'])) add(n?.childForFieldName('source'), n!);
    for (const n of root.descendantsOfType('call_expression')) {
      const fn = n?.childForFieldName('function')?.text;
      if (fn === 'import' || fn === 'require') add(n!.childForFieldName('arguments')?.namedChildren[0], n!);
    }
    return out.sort((a, b) => a.line - b.line);
  },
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

export const typescript: LanguageModule = {
  id: 'typescript',
  extensions: ['.ts', '.mts', '.cts'],
  parse: { package: 'tree-sitter-typescript', wasm: 'tree-sitter-typescript.wasm', extract: root => extractEcmaSymbols(root), usage: ECMA_USAGE, deps: ECMA_DEPS },
};

export const tsx: LanguageModule = {
  id: 'tsx',
  extensions: ['.tsx'],
  parse: { package: 'tree-sitter-typescript', wasm: 'tree-sitter-tsx.wasm', extract: root => extractEcmaSymbols(root), usage: ECMA_USAGE, deps: ECMA_DEPS },
};

export const javascript: LanguageModule = {
  id: 'javascript',
  extensions: ['.js', '.mjs', '.cjs', '.jsx'],
  parse: { package: 'tree-sitter-javascript', wasm: 'tree-sitter-javascript.wasm', extract: root => extractEcmaSymbols(root), usage: ECMA_USAGE, deps: ECMA_DEPS },
};

/**
 * 파일 최상위 선언과 클래스 멤버를 뽑는다. 함수 안의 지역 선언과 namespace 내부는 뽑지 않는다.
 * 목적이 "결정이 걸리는 단위"와 "사람이 구조를 훑는 단위"이기 때문이다. 다른 언어 모듈도 같은 기준으로 뽑는다.
 */
function extractEcmaSymbols(root: Node): ExtractedSymbol[] {
  const out: ExtractedSymbol[] = [];
  for (const child of root.namedChildren) visitTopLevel(child, out);
  return out;
}

function visitTopLevel(node: Node, out: ExtractedSymbol[]): void {
  if (node.type === 'export_statement') {
    const decl = node.namedChildren.find(c => DECLARATION_TYPES.has(c.type));
    if (decl) visitDeclaration(decl, node, true, out);
    return;
  }
  // .d.ts 등의 'declare function x(): void;'
  if (node.type === 'ambient_declaration') {
    for (const c of node.namedChildren) if (DECLARATION_TYPES.has(c.type)) visitDeclaration(c, node, false, out);
    return;
  }
  if (DECLARATION_TYPES.has(node.type)) visitDeclaration(node, node, false, out);
}

const DECLARATION_TYPES = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_signature',
  'class_declaration',
  'abstract_class_declaration',
  'interface_declaration',
  'type_alias_declaration',
  'enum_declaration',
  'lexical_declaration',
  'variable_declaration',
]);

/**
 * @param decl 선언 노드
 * @param outer export 등으로 감싼 바깥 노드. 위치·해시·문서 주석은 바깥 기준으로 잡는다.
 */
function visitDeclaration(decl: Node, outer: Node, exported: boolean, out: ExtractedSymbol[]): void {
  const doc = docCommentBefore(outer);
  const base = { exported, doc, startLine: outer.startPosition.row + 1, endLine: outer.endPosition.row + 1, hash: sha1(outer.text) };

  switch (decl.type) {
    case 'function_declaration':
    case 'generator_function_declaration':
    case 'function_signature': {
      const name = nameOf(decl);
      if (name) out.push({ ...base, name, qualifiedName: name, kind: 'function', signature: signatureBefore(decl, 'body') });
      return;
    }
    case 'class_declaration':
    case 'abstract_class_declaration': {
      const name = nameOf(decl);
      if (!name) return;
      out.push({ ...base, name, qualifiedName: name, kind: 'class', signature: signatureBefore(decl, 'body') });
      const body = decl.childForFieldName('body');
      if (body) visitClassBody(body, name, exported, out);
      return;
    }
    case 'interface_declaration':
    case 'type_alias_declaration':
    case 'enum_declaration': {
      const name = nameOf(decl);
      const kind: SymbolKind = decl.type === 'interface_declaration' ? 'interface' : decl.type === 'enum_declaration' ? 'enum' : 'type';
      const signature = decl.type === 'type_alias_declaration' ? clip(decl.text) : signatureBefore(decl, 'body');
      if (name) out.push({ ...base, name, qualifiedName: name, kind, signature });
      return;
    }
    case 'lexical_declaration':
    case 'variable_declaration':
      for (const declarator of decl.namedChildren) {
        if (declarator.type !== 'variable_declarator') continue;
        const nameNode = declarator.childForFieldName('name');
        // 구조 분해 선언({ a, b } = ...)은 이름 하나로 대표할 수 없어 건너뛴다.
        if (nameNode?.type !== 'identifier') continue;
        const value = declarator.childForFieldName('value');
        const isFunction = value !== null && FUNCTION_VALUES.has(value.type);
        // 함수가 아닌 변수는 export된 것과, 내부라도 대문자 상수꼴(`MAX_SIZE`) const만 남긴다. 내부 변수까지 넣으면 구조를 훑기 어렵고,
        // 대문자 상수는 문서가 값을 인용하는 대상이라 연결할 수 있어야 한다.
        if (!isFunction && !exported && !(isConstDeclaration(decl) && CONST_NAME.test(nameNode.text))) continue;
        out.push({
          ...base,
          name: nameNode.text,
          qualifiedName: nameNode.text,
          kind: isFunction ? 'function' : 'variable',
          signature: isFunction && value ? signatureBefore(declarator, 'body', value) : clip(declarator.text.split('\n')[0] ?? ''),
        });
      }
      return;
  }
}

/** 대문자 상수꼴 이름. 본문의 상수 이름 풀기(wiki/refs.ts)와 같은 꼴이다 */
const CONST_NAME = /^[A-Z][A-Z0-9_]*[A-Z0-9]$/;

function isConstDeclaration(decl: Node): boolean {
  return decl.type === 'lexical_declaration' && decl.firstChild?.text === 'const';
}

const FUNCTION_VALUES = new Set(['arrow_function', 'function_expression', 'function', 'generator_function']);

function visitClassBody(body: Node, className: string, exported: boolean, out: ExtractedSymbol[]): void {
  for (const member of body.namedChildren) {
    if (member.type !== 'method_definition' && member.type !== 'abstract_method_signature' && member.type !== 'method_signature') continue;
    const name = nameOf(member);
    if (!name) continue;
    out.push({
      name,
      qualifiedName: `${className}.${name}`,
      kind: 'method',
      exported: exported && !isNonPublic(member, name),
      signature: signatureBefore(member, 'body'),
      doc: docCommentBefore(member),
      startLine: member.startPosition.row + 1,
      endLine: member.endPosition.row + 1,
      hash: sha1(member.text),
    });
  }
}

/** '#name' 또는 private·protected 멤버는 클래스 밖에서 쓸 수 없으므로 export로 보지 않는다. */
function isNonPublic(member: Node, name: string): boolean {
  if (name.startsWith('#')) return true;
  const modifier = member.namedChildren.find(c => c.type === 'accessibility_modifier')?.text;
  return modifier === 'private' || modifier === 'protected';
}

function nameOf(node: Node): string | undefined {
  return node.childForFieldName('name')?.text;
}

/** 바로 위에 붙은 '/** ... *\/' 주석만 문서로 본다. 한 줄 이상 떨어진 주석은 다른 맥락일 수 있다. */
function docCommentBefore(node: Node): string | null {
  const prev = node.previousNamedSibling;
  if (prev?.type !== 'comment' || !prev.text.startsWith('/**')) return null;
  if (node.startPosition.row - prev.endPosition.row > 1) return null;
  const text = prev.text
    .replace(/^\/\*\*\s?/, '')
    .replace(/\s*\*\/$/, '')
    .split('\n')
    .map(line => line.replace(/^\s*\*\s?/, ''))
    .join('\n')
    .trim();
  return clipDoc(text);
}
