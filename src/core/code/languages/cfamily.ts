// C·C++: 기본 지원(문법 패키지의 tags.scm, DEC-089)에 #include 자리를 보충한다 (queries/include.scm, 풀이는 include.ts).
// 헤더(.h)는 C++ 문법으로 읽는다: C++ 문법이 C 헤더 대부분을 읽고, 확장자만으로는 어느 쪽인지 알 수 없다.
// 서로 include하므로 같은 묶음(c-family)이다.
import type { Node } from 'web-tree-sitter';
import { resolveInclude } from './include.ts';
import { posix } from 'node:path';
import { basic, queryImports } from './query.ts';
import type { DepsSupport } from './types.ts';

const GROUP = 'c-family';

/** '#include "a/b.h"' → 'a/b.h', '#include <vector>' → '<vector>' (꺾쇠는 남겨 해석 규칙을 가른다) */
function includeSpecs(n: Node): string[] {
  const path = n.childForFieldName('path');
  if (!path) return [];
  if (path.type === 'system_lib_string') return [path.text];
  const content = path.namedChildren.find(c => c?.type === 'string_content');
  return content ? [content.text] : [];
}

const DEPS: DepsSupport = {
  imports: queryImports(['include'], includeSpecs),
  resolve: resolveInclude,
  needles: target => [posix.basename(target)],
};

export const cpp = basic(
  'cpp',
  'tree-sitter-cpp',
  'tree-sitter-cpp.wasm',
  ['identifier', 'type_identifier', 'field_identifier', 'namespace_identifier'],
  ['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx', '.h'],
  { group: GROUP, queries: ['include'], deps: DEPS },
);

export const c = basic('c', 'tree-sitter-c', 'tree-sitter-c.wasm', ['identifier', 'type_identifier', 'field_identifier'], ['.c'], { group: GROUP, queries: ['include'], deps: DEPS });
