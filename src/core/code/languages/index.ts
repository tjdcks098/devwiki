// 지원 언어 목록. 언어별 처리는 각 모듈에 있고, 나머지 코드는 이 목록으로만 언어를 안다.
import type { Node } from 'web-tree-sitter';
import type { ExtractedSymbol } from '../extract.ts';
import { gaveUpOn } from '../treesitter.ts';
import { c, cpp } from './cfamily.ts';
import { csharp } from './csharp.ts';
import { go } from './go.ts';
import { java } from './java.ts';
import { kotlin } from './kotlin.ts';
import { python } from './python.ts';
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
  go,
  kotlin,
  java,
  // 기본 지원 (문법 패키지의 tags.scm): 이름과 종류, 문서 주석. 공개 여부는 C#만. 빠진 선언과 의존 관계는 보충 쿼리로 더한다
  csharp,
  cpp,
  c,
  named('markdown', '.md'),
  named('json', '.json'),
  named('yaml', '.yaml', '.yml'),
  named('css', '.css'),
  named('html', '.html'),
];

const BY_EXTENSION = new Map(LANGUAGES.flatMap(l => l.extensions.map(ext => [ext, l] as const)));
const BY_ID = new Map(LANGUAGES.map(l => [l.id, l] as const));

export function languageOfExtension(ext: string): LanguageModule | undefined {
  return BY_EXTENSION.get(ext.toLowerCase());
}

/** 언어 모듈이 없는 흔한 문서·데이터·설정 파일 확장자 (코드가 아님) */
const NON_CODE_EXTENSIONS = new Set(['.txt', '.csv', '.tsv', '.toml', '.xml', '.ini', '.cfg', '.conf', '.env', '.lock', '.log', '.rst', '.adoc', '.svg']);

/**
 * 심볼을 뽑지 않는 문서·데이터·설정 파일인가: 심볼 추출기가 없는 언어 모듈(markdown·json 등)이거나 흔한 비코드 확장자.
 * 모르는 확장자(지원하지 않는 언어의 코드일 수 있다)는 코드로 본다.
 */
export function isNonCodeFile(path: string, lang: string | null): boolean {
  if (lang !== null) return !BY_ID.get(lang)?.parse;
  const dot = path.lastIndexOf('.');
  return dot > path.lastIndexOf('/') && NON_CODE_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

/** tree-sitter로 파싱하는 언어들 */
export function parsedLanguages(): LanguageModule[] {
  return LANGUAGES.filter(l => l.parse);
}

export function languageById(id: string): LanguageModule | undefined {
  return BY_ID.get(id);
}

/** 파싱한 파일의 심볼. 언어 모듈의 추출기로 넘긴다. 시간 한도를 넘긴 파일은 없다 */
export function extractSymbols(root: Node, lang: string): ExtractedSymbol[] {
  const parse = BY_ID.get(lang)?.parse;
  if (!parse) throw new Error(`no symbol extractor for ${lang}`);
  const symbols = parse.extract(root);
  return gaveUpOn(root.tree) ? [] : symbols;
}
