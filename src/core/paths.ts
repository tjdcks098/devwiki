import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * DevWiki 패키지 폴더(package.json이 있는 곳, 끝에 구분자가 붙음). 소스(src/), 빌드(dist/), 묶은 hook(dist/hooks/bundle/)의 깊이가 달라
 * 단계 수로 적지 않고 위로 올라가며 찾는다
 */
export const PACKAGE_DIR: string = (() => {
  for (let dir = new URL('.', import.meta.url); ; dir = new URL('..', dir)) {
    if (existsSync(new URL('package.json', dir)) || new URL('..', dir).href === dir.href) return fileURLToPath(dir);
  }
})();

/**
 * 내부 경로 표기는 OS와 무관하게 '/'로 통일한다.
 * Windows의 '\' 경로는 path.posix.matchesGlob과 맞지 않아 glob 결과가 OS마다 달라지기 때문이다.
 */
export function toPosix(p: string): string {
  return p.replaceAll('\\', '/');
}

/**
 * git 저장소 폴더의 이름인가. Windows·macOS는 `.GIT`도, Windows는 짧은 이름(`GIT~1`)·끝의 점과 빈칸·스트림(`.git::$INDEX_ALLOCATION`)도
 * 같은 폴더로 연다. git이 자기 폴더를 지키는 규칙(core.protectNTFS)과 같은 꼴이다
 */
export function isGitDirName(name: string): boolean {
  return /^(?:\.git|git~\d+|gi[0-9a-f]{4}~\d+)[. ]*(?::.*)?$/i.test(name);
}

/** 끝의 '/'를 모두 뗀다. 앞이 '/'가 아닌 자리에서만 시작해야 '/'가 길게 이어진 글에서 제곱으로 되짚지 않는다 */
export function withoutEndSlash(path: string): string {
  return path.replace(/(?<!\/)\/+$/, '');
}

/** 셸 명령 글자에 넣을 경로를 큰따옴표로 감싼다. 폴더 이름의 `$( )`가 명령으로 풀리지 않게 한다. PowerShell은 둥근 큰따옴표(“ ” „)도 따옴표로 읽는다 */
export function quotePath(path: string, shell: 'sh' | 'powershell' = 'sh'): string {
  return `"${shell === 'sh' ? path.replace(/["$`\\]/g, '\\$&') : path.replace(/["$`“”„]/g, '`$&')}"`;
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
  reviews: string;
  /** 승인한 문서의 기준점 해시 (intent/approvals.ts) */
  approvals: string;
  /** 사람의 승인을 기다리는 연결 제안 (intent/linkProposals.ts, 커밋) */
  linkProposals: string;
  /** 용어집: 코드 이름 → 사람이 읽는 말 (glossary/glossary.ts) */
  glossary: string;
  /** 심볼 쉬운 말 설명 (tasks/explain.ts, 커밋) */
  explanations: string;
  /** AI 작업 큐 (tasks/queue.ts, 커밋하지 않음) */
  tasks: string;
  /** 실행기가 도는 동안의 잠금 (tasks/run.ts). .gitignore의 *.lock에 걸린다 */
  runLock: string;
  db: string;
  usageLog: string;
  /** GUI 서버 접근 기록 (usage/access.ts, 커밋하지 않음) */
  accessLog: string;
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
    reviews: join(dir, 'reviews.yaml'),
    approvals: join(dir, 'approvals.yaml'),
    linkProposals: join(dir, 'link-proposals.yaml'),
    glossary: join(dir, 'glossary.yaml'),
    explanations: join(dir, 'explanations.yaml'),
    tasks: join(dir, 'tasks.yaml'),
    runLock: join(dir, 'run.lock'),
    db: join(dir, 'index.db'),
    usageLog: join(dir, 'usage.log'),
    accessLog: join(dir, 'access.log'),
    sessions: join(dir, 'sessions'),
  };
}
