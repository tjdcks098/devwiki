import { posix } from 'node:path';
import { languageOfExtension } from './languages/index.ts';

/** tree-sitter로 파싱하는 언어의 이름 (languages/의 parse가 있는 모듈) */
export type ParseLang = string;

export function parseLangOf(path: string): ParseLang | undefined {
  const lang = languageOfExtension(posix.extname(path));
  return lang?.parse ? lang.id : undefined;
}

/** 파싱하지 않는 파일도 언어 이름은 기록한다 (status 집계와 소스 강조용) */
export function langOf(path: string): string | null {
  return languageOfExtension(posix.extname(path))?.id ?? null;
}
