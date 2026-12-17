export const DOC_TYPES = ['vision', 'goal', 'non-goal', 'decision', 'spec', 'glossary', 'note'] as const;
export type DocType = (typeof DOC_TYPES)[number];

/**
 * open은 "나중에 정하자"고 미룬 결정이다 (PLAN.md §12.2). 승인 없이 기록하고, 관련 코드를 다룰 때
 * "임의로 정하지 말라"고 주입한다. 해소는 이 문서를 supersedes하는 결정을 승인하는 것으로 한다.
 */
export const DOC_STATUSES = ['proposed', 'accepted', 'rejected', 'superseded', 'open'] as const;
export type DocStatus = (typeof DOC_STATUSES)[number];

/** 코드 연결과 주입 대상이 되는 상태 */
export const ACTIVE_STATUSES: readonly DocStatus[] = ['accepted', 'open'];

export type Strength = 'must' | 'should';

export interface TypeInfo {
  /** ID 접두어. vision은 프로젝트에 하나뿐이라 ID가 'VISION' 고정이다 */
  prefix: string;
  /** docs/ 아래 폴더. 빈 문자열은 docs/ 바로 아래 */
  folder: string;
  /** 사람 승인이 필요한지 (PLAN.md §3 "의도 문서 승인") */
  needsApproval: boolean;
  /** 수명 관리 대상인지 (PLAN.md §7) */
  lifecycle: boolean;
  /** covers가 없으면 경고할지 */
  expectsCovers: boolean;
}

export const TYPE_INFO: Record<DocType, TypeInfo> = {
  vision: { prefix: 'VISION', folder: '', needsApproval: true, lifecycle: false, expectsCovers: false },
  goal: { prefix: 'GOAL', folder: 'goals', needsApproval: true, lifecycle: true, expectsCovers: true },
  'non-goal': { prefix: 'NOGO', folder: 'goals', needsApproval: true, lifecycle: true, expectsCovers: true },
  decision: { prefix: 'DEC', folder: 'decisions', needsApproval: true, lifecycle: true, expectsCovers: true },
  spec: { prefix: 'SPEC', folder: 'specs', needsApproval: false, lifecycle: false, expectsCovers: true },
  glossary: { prefix: 'TERM', folder: 'glossary', needsApproval: false, lifecycle: false, expectsCovers: false },
  note: { prefix: 'NOTE', folder: 'notes', needsApproval: false, lifecycle: false, expectsCovers: false },
};

export type CoverKind = 'file' | 'glob' | 'symbol';

export interface CoverTarget {
  kind: CoverKind;
  /** 검토 기록의 키로도 쓰는 정규형. 심볼은 'path#Qualified.Name' */
  key: string;
}

export interface IntentDoc {
  id: string;
  type: DocType;
  status: DocStatus;
  title: string;
  body: string;
  covers: CoverTarget[];
  supersedes: string | null;
  decidedAt: string | null;
  lastConfirmed: string | null;
  strength: Strength | null;
  rejectedReason: string | null;
  /** 루트 기준 '/' 표기 */
  path: string;
  fileHash: string;
}

const GLOB_CHARS = /[*?[\]{}]/;

/**
 * covers 항목 하나를 해석한다. 문자열이면 경로나 glob, '#'가 있으면 심볼이다.
 * { symbol: 'path#Name' } 형태도 받는다 (PLAN.md §4.1 예시 형식).
 */
export function parseCover(raw: unknown): CoverTarget | undefined {
  let text: string | undefined;
  let forceSymbol = false;
  if (typeof raw === 'string') text = raw;
  else if (raw && typeof raw === 'object' && typeof (raw as { symbol?: unknown }).symbol === 'string') {
    text = (raw as { symbol: string }).symbol;
    forceSymbol = true;
  }
  if (text === undefined) return undefined;
  const key = text.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!key) return undefined;
  if (forceSymbol || key.includes('#')) {
    const [file, name] = key.split('#');
    return file && name ? { kind: 'symbol', key } : undefined;
  }
  return { kind: GLOB_CHARS.test(key) ? 'glob' : 'file', key };
}

/** 파일에 쓸 때의 covers 항목 형태. 심볼은 객체로 써서 사람이 읽을 때 구분되게 한다. */
export function coverToYaml(cover: CoverTarget): string | { symbol: string } {
  return cover.kind === 'symbol' ? { symbol: cover.key } : cover.key;
}
