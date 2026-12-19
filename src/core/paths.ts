import { join, relative } from 'node:path';

/**
 * 내부 경로 표기는 OS와 무관하게 '/'로 통일한다.
 * Windows의 '\' 경로는 path.posix.matchesGlob과 맞지 않아 glob 결과가 OS마다 달라지기 때문이다.
 */
export function toPosix(p: string): string {
  return p.replaceAll('\\', '/');
}

/** 프로젝트 루트 기준 상대 경로를 '/' 표기로 돌려준다. */
export function toRepoRelative(root: string, absPath: string): string {
  return toPosix(relative(root, absPath));
}

/** .devwiki/ 아래 파일 시스템 경로들. fs 호출용이므로 OS 표기를 그대로 쓴다. */
export interface WikiPaths {
  root: string;
  dir: string;
  config: string;
  gitignore: string;
  docs: string;
  proposals: string;
  bootstrap: string;
  explanations: string;
  reviews: string;
  /** 용어집: 코드 이름 → 사람이 읽는 말 (glossary/glossary.ts) */
  glossary: string;
  db: string;
  usageLog: string;
  sessions: string;
}

export function wikiPaths(root: string): WikiPaths {
  const dir = join(root, '.devwiki');
  return {
    root,
    dir,
    config: join(dir, 'config.yaml'),
    gitignore: join(dir, '.gitignore'),
    docs: join(dir, 'docs'),
    proposals: join(dir, 'proposals'),
    bootstrap: join(dir, 'proposals', 'bootstrap'),
    explanations: join(dir, 'explanations'),
    reviews: join(dir, 'reviews.yaml'),
    glossary: join(dir, 'glossary.yaml'),
    db: join(dir, 'index.db'),
    usageLog: join(dir, 'usage.log'),
    sessions: join(dir, 'sessions'),
  };
}
