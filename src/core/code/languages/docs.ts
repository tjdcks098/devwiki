// 문서 주석 규칙. 주석 꼴은 여러 언어가 같이 쓰므로(/** */, ///, docstring) 언어 모듈은 여기서 고른다.
import type { Node } from 'web-tree-sitter';
import { clipDoc } from '../extract.ts';

/**
 * 바로 위에 붙은 '/** ... *\/' 주석만 문서로 본다. 한 줄 이상 떨어진 주석은 다른 맥락일 수 있다.
 * TS·JS 문법은 주석을 comment, Kotlin 문법은 block_comment로 낸다 (KDoc)
 */
export function jsdocBefore(node: Node): string | null {
  const prev = node.previousNamedSibling;
  if ((prev?.type !== 'comment' && prev?.type !== 'block_comment') || !prev.text.startsWith('/**')) return null;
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

/**
 * Rust: 바로 위의 '///' 줄들이나 '/** *\/'를 문서로 본다. 사이에 낀 '#[...]' 속성은 건너뛴다.
 * 한 줄 이상 떨어졌거나 보통 주석('//')이면 다른 맥락일 수 있어 멈춘다.
 */
export function rustDocBefore(node: Node): string | null {
  let prev = node.previousNamedSibling;
  let top = node.startPosition.row;
  while (prev?.type === 'attribute_item' && top - lastRow(prev) <= 1) {
    top = prev.startPosition.row;
    prev = prev.previousNamedSibling;
  }
  const lines: string[] = [];
  while (prev && isOuterDoc(prev) && top - lastRow(prev) <= 1) {
    const text = prev.namedChildren.find(c => c.type === 'doc_comment')?.text ?? '';
    if (prev.type === 'block_comment') {
      lines.unshift(...text.split('\n').map(line => line.replace(/^\s*\*\s?/, '')));
      top = prev.startPosition.row;
      break;
    }
    lines.unshift(text.replace(/^ /, '').replace(/\r?\n$/, ''));
    top = prev.startPosition.row;
    prev = prev.previousNamedSibling;
  }
  return clipDoc(lines.join('\n').trim());
}

/** '///' 주석은 줄바꿈까지 포함해 끝 위치가 다음 줄 0열이다. 실제로 글자가 있는 마지막 줄을 준다 */
function lastRow(node: Node): number {
  return node.endPosition.column === 0 && node.endPosition.row > node.startPosition.row ? node.endPosition.row - 1 : node.endPosition.row;
}

function isOuterDoc(node: Node): boolean {
  return (node.type === 'line_comment' || node.type === 'block_comment') && node.namedChildren.some(c => c.type === 'outer_doc_comment_marker');
}

/**
 * Go: 바로 위에 붙은 '//' 줄들이나 '/* *\/' 하나를 문서로 본다 (godoc 관례). type·const·var 선언의 항목은
 * 위에 주석이 없으면 선언('type X …', 'const ( … )') 위의 주석을 쓴다
 */
export function goDocBefore(node: Node): string | null {
  const own = commentLinesBefore(node);
  if (own !== null) return own;
  let group = node.parent;
  if (group?.type === 'var_spec_list') group = group.parent;
  return group && /^(type|const|var)_declaration$/.test(group.type) ? commentLinesBefore(group) : null;
}

function commentLinesBefore(node: Node): string | null {
  const lines: string[] = [];
  let top = node.startPosition.row;
  for (let prev = node.previousNamedSibling; prev?.type === 'comment' && top - prev.endPosition.row === 1; prev = prev.previousNamedSibling) {
    if (prev.text.startsWith('/*')) {
      if (lines.length) break;
      lines.unshift(...prev.text.replace(/^\/\*\s?/, '').replace(/\s*\*\/$/, '').split('\n'));
      break;
    }
    lines.unshift(prev.text.replace(/^\/\/ ?/, ''));
    top = prev.startPosition.row;
  }
  return lines.length ? clipDoc(lines.join('\n').trim()) : null;
}

/**
 * Python: 함수·클래스 본문의 첫 문장이 문자열이면 docstring이다. 들여쓰기는 inspect.cleandoc처럼 지운다
 * @param decl 데코레이터를 뺀 def·class 노드
 */
export function docstringOf(decl: Node): string | null {
  const first = decl.childForFieldName('body')?.namedChildren.find(c => c.type !== 'comment');
  const str = first?.type === 'expression_statement' && first.namedChildCount === 1 ? first.namedChildren[0] : undefined;
  if (str?.type !== 'string') return null;
  const body = str.namedChildren.filter(c => c.type === 'string_content').map(c => c.text).join('');
  return clipDoc(cleandoc(body));
}

function cleandoc(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const rest = lines.slice(1).filter(l => l.trim());
  const indent = rest.length ? Math.min(...rest.map(l => l.length - l.trimStart().length)) : 0;
  return [lines[0]!.trim(), ...lines.slice(1).map(l => l.slice(indent))].join('\n').trim();
}
