import { appendFileSync } from 'node:fs';
import { guardWikiLinks } from '../fsx.ts';

/**
 * usage.log(JSONL) 한 줄. 효과 지표(M1-PLAN.md §3.1)의 원천이다.
 * type 예: brief, context, mcp.call
 */
export interface UsageEvent {
  type: string;
  [key: string]: unknown;
}

/**
 * 사람이 기록하는 사건 (M1-PLAN.md §3.2 준수 지표). 자동으로는 잴 수 없어 사람이 보는 즉시 한 줄로 남긴다.
 * - violation: 노출된 제약을 어긴 편집 / requery: 정한 결정을 다시 묻거나 뒤집음
 * - useless-block: 쓸모없던 차단 (마찰) / decided-open: 미결 결정을 AI가 묻지 않고 정함
 */
export const INCIDENT_KINDS = ['violation', 'requery', 'useless-block', 'decided-open'] as const;
export type IncidentKind = (typeof INCIDENT_KINDS)[number];

/** 기록 실패가 도구 동작을 막지 않게 오류를 삼킨다 (측정용 부가 기능이기 때문). */
export function logUsage(file: string, event: UsageEvent, now: Date = new Date()): void {
  try {
    guardWikiLinks(file);
    appendFileSync(file, JSON.stringify({ ts: now.toISOString(), ...event }) + '\n', 'utf8');
  } catch {
    // 의도적으로 무시
  }
}
