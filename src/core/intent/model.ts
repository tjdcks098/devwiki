import { isHeavyGlob } from '../code/glob.ts';

export const DOC_TYPES = ['vision', 'goal', 'non-goal', 'decision', 'spec', 'glossary', 'note', 'topic', 'reference', 'milestone'] as const;
export type DocType = (typeof DOC_TYPES)[number];

/**
 * 서술 문서 (PLAN.md §13). 주제 페이지는 코드 연결과 stale을 갖지만 "지켜야 할 규칙"이 아니라서
 * 편집 전 차단·결정 주입·회고(push)에는 넣지 않는다 (§13.5 "막지는 않는다"). 주제 페이지 알림은 W4에서 따로 만든다.
 */
export const NARRATIVE_TYPES: readonly DocType[] = ['topic', 'reference'];
/** SQL의 NOT IN (...)에 넣을 목록 */
export const NARRATIVE_TYPES_SQL = NARRATIVE_TYPES.map(t => `'${t}'`).join(', ');

/** 결정의 구현 상태 (PLAN.md §13.4). "적용됐어?"에 답한다 */
export const IMPLEMENTATIONS = ['design', 'done'] as const;
export type Implementation = (typeof IMPLEMENTATIONS)[number];

/**
 * 마일스톤의 진행 (장기 계획, DEC-082). 문서 상태(status: 승인)와 따로 간다.
 * review는 AI가 완료를 제안한 상태다. 사람이 확정하면 done, 아니면 active로 돌아간다.
 */
export const MILESTONE_PROGRESS = ['planned', 'active', 'review', 'done'] as const;
export type MilestoneProgress = (typeof MILESTONE_PROGRESS)[number];

export interface MilestoneInfo {
  /** 로드맵 순서 (작을수록 먼저). 없으면 맨 뒤 */
  order: number | null;
  /** 목표 날짜 YYYY-MM-DD */
  due: string | null;
  progress: MilestoneProgress;
  /** 사람이 완료를 확정한 날 */
  doneAt: string | null;
}

/**
 * open은 "나중에 정하자"고 미룬 결정이다 (PLAN.md §12.2). 승인 없이 기록하고, 관련 코드를 다룰 때
 * "임의로 정하지 말라"고 주입한다. 해소는 이 문서를 supersedes하는 결정을 승인하는 것으로 한다.
 */
export const DOC_STATUSES = ['proposed', 'accepted', 'rejected', 'superseded', 'open', 'retired'] as const;
export type DocStatus = (typeof DOC_STATUSES)[number];

/** 코드 연결과 주입 대상이 되는 상태 */
export const ACTIVE_STATUSES: readonly DocStatus[] = ['accepted', 'open'];

/**
 * 효력이 끝난 상태: 거절, 대체, 폐기(retired). 폐기는 수명 관리에서 사람이 "더는 지키지 않는다"고 정한 것이다 (DEC-084).
 * 기록으로 남지만 경고·연결 추적·주입에서 빠진다.
 */
export const ENDED_STATUSES: readonly DocStatus[] = ['rejected', 'superseded', 'retired'];
export const ENDED_STATUSES_SQL = ENDED_STATUSES.map(s => `'${s}'`).join(', ');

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
  topic: { prefix: 'TOPIC', folder: 'topics', needsApproval: false, lifecycle: false, expectsCovers: false },
  reference: { prefix: 'REF', folder: 'references', needsApproval: false, lifecycle: false, expectsCovers: false },
  // 만들기·순서 변경은 방향을 정하는 일이라 승인을 받는다. 진행 기록은 wiki_milestone로 AI가 바로 남긴다 (DEC-082)
  milestone: { prefix: 'MS', folder: 'milestones', needsApproval: true, lifecycle: false, expectsCovers: false },
};

export interface Applicability {
  /** 루트 기준 디렉터리 */
  area: string;
  applies: boolean;
  reason: string;
  at: string | null;
}

/** structure: 구조 연결. 파일 내용이 아니라 파일 목록과 import 관계가 바뀔 때만 stale이 된다 (레이어·경계 결정용) */
export type CoverKind = 'file' | 'glob' | 'symbol' | 'structure';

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
  /** 목차 트리의 상위 주제 ID (주제 페이지만) */
  parent: string | null;
  /** 검색용 별칭 (주제·자료만, ALIAS_TYPES). 제목에 없는 다른 말(영어, 줄임말, 옛 이름)로도 찾게 한다 */
  aliases: string[];
  /** 결정의 구현 상태 (결정만) */
  implementation: Implementation | null;
  /** 마일스톤의 순서·목표 날짜·진행 (마일스톤만) */
  milestone: MilestoneInfo | null;
  /** 결정 이후 생긴 영역(디렉터리)에 적용하는지 판단한 기록 (수명 관리 대상만, DEC-084) */
  applicability: Applicability[];
  /** 사람이 "코드와 무관함"을 확인한 날 (목표·비목표만, CODELESS_TYPES). GUI 버튼만 적는다 */
  codelessConfirmed: string | null;
  /** 루트 기준 '/' 표기 */
  path: string;
  fileHash: string;
}

/**
 * covers: []로 둘 때 사람의 확인을 받는 문서 종류. 목표·비목표는 코드를 걸지 않아도 경고가 없어 AI가 쉽게 비워 두는데,
 * 그러면 그 코드를 고칠 때 밀어 넣어지지 않는다. 확인 전까지 검토 탭에 남는다
 */
export const CODELESS_TYPES: readonly DocType[] = ['goal', 'non-goal'];

/** 검색용 별칭을 쓰는 문서 종류. 승인 없이 AI·사람이 고치는 서술 문서라, 별칭을 더해도 승인 기준점이 흔들리지 않는다 */
export const ALIAS_TYPES: readonly DocType[] = ['topic', 'reference'];

/** 별칭 목록을 다듬는다: 앞뒤 공백을 빼고, 빈 것과 대소문자만 다른 겹침을 버린다 */
export function cleanAliases(list: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const a = raw.trim();
    if (!a || seen.has(a.toLowerCase())) continue;
    seen.add(a.toLowerCase());
    out.push(a);
  }
  return out;
}

const GLOB_CHARS = /[*?[\]{}]/;

/** 구조 연결의 문자열 표기와 키 접두어 ('structure:src/web/**') */
export const STRUCTURE_PREFIX = 'structure:';

/** 연결 대상이 다루는 경로: 심볼은 그 파일, 구조 연결은 접두어를 뗀 경로·glob. isGlob이면 path는 glob이다 */
export function coverScope(kind: string, key: string): { path: string; isGlob: boolean } {
  if (kind === 'symbol') return { path: key.slice(0, key.indexOf('#')), isGlob: false };
  const path = kind === 'structure' ? key.slice(STRUCTURE_PREFIX.length) : key;
  return { path, isGlob: kind === 'glob' || (kind === 'structure' && GLOB_CHARS.test(path)) };
}

/**
 * covers 항목 하나를 해석한다. 문자열이면 경로나 glob, '#'가 있으면 심볼, 'structure:'로 시작하면 구조 연결이다.
 * { symbol: 'path#Name' }, { structure: 'src/web/**' } 형태도 받는다 (PLAN.md §4.1 예시 형식).
 * 대조가 끝나지 않을 수 있는 glob은 읽지 못한 항목으로 본다 (isHeavyGlob).
 */
export function parseCover(raw: unknown): CoverTarget | undefined {
  let text: string | undefined;
  let forceSymbol = false;
  let structure = false;
  if (typeof raw === 'string') text = raw;
  else if (raw && typeof raw === 'object' && typeof (raw as { symbol?: unknown }).symbol === 'string') {
    text = (raw as { symbol: string }).symbol;
    forceSymbol = true;
  } else if (raw && typeof raw === 'object' && typeof (raw as { structure?: unknown }).structure === 'string') {
    text = (raw as { structure: string }).structure;
    structure = true;
  }
  if (text === undefined) return undefined;
  if (!structure && text.trim().startsWith(STRUCTURE_PREFIX)) {
    text = text.trim().slice(STRUCTURE_PREFIX.length);
    structure = true;
  }
  const key = text.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (!key) return undefined;
  if (structure) return key.includes('#') || isHeavyGlob(key) ? undefined : { kind: 'structure', key: STRUCTURE_PREFIX + key };
  if (forceSymbol || key.includes('#')) {
    const [file, name] = key.split('#');
    return file && name ? { kind: 'symbol', key } : undefined;
  }
  if (!GLOB_CHARS.test(key)) return { kind: 'file', key };
  return isHeavyGlob(key) ? undefined : { kind: 'glob', key };
}

/** 파일에 쓸 때의 covers 항목 형태. 심볼은 객체로 써서 사람이 읽을 때 구분되게 한다. */
export function coverToYaml(cover: CoverTarget): string | { symbol: string } | { structure: string } {
  if (cover.kind === 'structure') return { structure: cover.key.slice(STRUCTURE_PREFIX.length) };
  return cover.kind === 'symbol' ? { symbol: cover.key } : cover.key;
}
