import { posix } from 'node:path';

/** tree-sitter로 파싱하는 언어 */
export type ParseLang = 'typescript' | 'tsx' | 'javascript' | 'rust';

const PARSE_LANGS: Record<string, ParseLang> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascript',
  '.rs': 'rust',
};

// 파싱하지 않는 파일도 언어 이름은 기록한다 (status 집계와 이후 언어 확장용).
const OTHER_LANGS: Record<string, string> = {
  '.md': 'markdown',
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.css': 'css',
  '.html': 'html',
  '.py': 'python',
  '.go': 'go',
  '.java': 'java',
  '.kt': 'kotlin',
  '.cs': 'csharp',
};

export function parseLangOf(path: string): ParseLang | undefined {
  return PARSE_LANGS[posix.extname(path).toLowerCase()];
}

export function langOf(path: string): string | null {
  const ext = posix.extname(path).toLowerCase();
  return PARSE_LANGS[ext] ?? OTHER_LANGS[ext] ?? null;
}
