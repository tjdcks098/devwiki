import { appendFileSync } from 'node:fs';

/**
 * usage.log(JSONL) 한 줄. 효과 지표(M1-PLAN.md §3.1)의 원천이다.
 * type 예: brief, context, mcp.call
 */
export interface UsageEvent {
  type: string;
  [key: string]: unknown;
}

/** 기록 실패가 도구 동작을 막지 않게 오류를 삼킨다 (측정용 부가 기능이기 때문). */
export function logUsage(file: string, event: UsageEvent, now: Date = new Date()): void {
  try {
    appendFileSync(file, JSON.stringify({ ts: now.toISOString(), ...event }) + '\n', 'utf8');
  } catch {
    // 의도적으로 무시
  }
}
