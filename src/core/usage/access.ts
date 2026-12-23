// GUI 서버·허브의 접근 기록 (access.log). 효과 측정용 usage.log와 따로 둔다.
// serve·hub 터미널에 찍는 줄과 같은 줄을 그대로 쓴다. SSH 터널로 붙으면 상대 주소는 늘 127.0.0.1이라,
// 누가가 아니라 어느 주소(Host)로 무엇을 했고 무엇이 거절됐는지를 남긴다.
import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { guardWikiLinks } from '../fsx.ts';

/** 이 크기를 넘으면 지금 파일을 `.1`로 옮기고 새로 쓴다. 직전 파일 하나만 남는다 */
export const ACCESS_LOG_MAX_BYTES = 1024 * 1024;

/** reject: 거절된 요청(401·403), write: 쓰기 요청(GET 외), page: 화면 열기(첫 페이지 HTML) */
export type AccessKind = 'reject' | 'write' | 'page';

export interface AccessEntry {
  ts: string;
  method: string;
  /** 쿼리를 뺀 경로 */
  path: string;
  status: number;
  host: string;
  /** 요청을 받아 응답을 끝낼 때까지 걸린 시간 */
  ms: number;
  origin?: string;
  /** Sec-Fetch-Site (브라우저가 알린 요청 출처: same-origin, same-site, cross-site, none) */
  site?: string;
  /** 거절 이유 (forbidden host 등) */
  reason?: string;
}

/** 이 PC 시간대의 `YYYY-MM-DD HH:mm:ss` */
function localStamp(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 요청 한 줄. serve·hub 터미널과 access.log가 같은 줄을 쓴다. 머리글의 제어 문자는 터미널 명령이나 줄바꿈으로 읽히지 않게 '?'로 바꾼다 */
export function formatAccessLine(e: AccessEntry): string {
  const extra = [e.origin !== undefined && `origin=${e.origin}`, e.site !== undefined && `site=${e.site}`, e.reason !== undefined && `(${e.reason})`].filter(Boolean).join(' ');
  return `${localStamp(e.ts)}  ${e.status} ${e.method} ${e.path} ${e.ms}ms  host=${e.host}${extra ? ' ' + extra : ''}`.replace(/[\x00-\x1f\x7f-\x9f]/g, '?');
}

/** 기록 실패가 GUI 응답을 막지 않게 오류를 삼킨다 */
export function appendAccessLog(file: string, line: string): void {
  try {
    guardWikiLinks(file);
    if (existsSync(file) && statSync(file).size >= ACCESS_LOG_MAX_BYTES) renameSync(file, `${file}.1`);
    appendFileSync(file, line + '\n', 'utf8');
  } catch {
    // 의도적으로 무시
  }
}

/** 넘긴 파일(.1)과 지금 파일을 이어 최근 limit줄 */
export function readAccessLog(file: string, limit: number): string[] {
  const lines: string[] = [];
  for (const f of [`${file}.1`, file]) {
    if (!existsSync(f)) continue;
    lines.push(...readFileSync(f, 'utf8').split('\n').filter(l => l.trim()));
  }
  return lines.slice(-limit);
}
