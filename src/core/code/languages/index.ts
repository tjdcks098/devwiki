// 지원 언어 목록. 언어별 처리는 각 모듈에 있고, 나머지 코드는 이 목록으로만 언어를 안다.
import type { Node } from 'web-tree-sitter';
import type { ExtractedSymbol } from '../extract.ts';
import { python } from './python.ts';
import { basic } from './query.ts';
import { rust } from './rust.ts';
import { named, type LanguageModule } from './types.ts';
import { javascript, tsx, typescript } from './typescript.ts';

export type { LanguageModule } from './types.ts';

export const LANGUAGES: readonly LanguageModule[] = [
  typescript,
  tsx,
  javascript,
  rust,
  python,
  // 기본 지원 (문법 패키지의 tags.scm): 이름과 종류만, 공개 여부·문서 주석 없음
  basic('java', 'tree-sitter-java', 'tree-sitter-java.wasm', ['identifier', 'type_identifier'], '.java'),
  basic('csharp', 'tree-sitter-c-sharp', 'tree-sitter-c_sharp.wasm', ['identifier'], '.cs'),
  basic('cpp', 'tree-sitter-cpp', 'tree-sitter-cpp.wasm', ['identifier', 'type_identifier', 'field_identifier', 'namespace_identifier'], '.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx', '.h'),
  named('markdown', '.md'),
  named('json', '.json'),
  named('yaml', '.yaml', '.yml'),
  named('css', '.css'),
  named('html', '.html'),
  named('go', '.go'),
  named('kotlin', '.kt'),
];

const BY_EXTENSION = new Map(LANGUAGES.flatMap(l => l.extensions.map(ext => [ext, l] as const)));
const BY_ID = new Map(LANGUAGES.map(l => [l.id, l] as const));

export function languageOfExtension(ext: string): LanguageModule | undefined {
  return BY_EXTENSION.get(ext.toLowerCase());
}

/** tree-sitter로 파싱하는 언어들 */
export function parsedLanguages(): LanguageModule[] {
  return LANGUAGES.filter(l => l.parse);
}

export function languageById(id: string): LanguageModule | undefined {
  return BY_ID.get(id);
}

/** 파싱한 파일의 심볼. 언어 모듈의 추출기로 넘긴다 */
export function extractSymbols(root: Node, lang: string): ExtractedSymbol[] {
  const parse = BY_ID.get(lang)?.parse;
  if (!parse) throw new Error(`no symbol extractor for ${lang}`);
  return parse.extract(root);
}
