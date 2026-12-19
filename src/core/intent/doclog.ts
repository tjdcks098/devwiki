// 의도 문서 파일에 frontmatter 변경과 기록 한 줄을 함께 남기는 공용 도구.
// 마일스톤 진행 기록(DEC-082)과 결정 재확인 기록(DEC-084)이 같이 쓴다.
import { readFileSync } from 'node:fs';
import { writeFileAtomic } from '../fsx.ts';
import { join } from 'node:path';
import { updateFrontmatter } from './parse.ts';

/** 본문 끝의 기록 절(heading)에 한 줄을 더한다. 절이 없으면 맨 끝에 만든다 */
export function appendLog(text: string, heading: string, line: string): string {
  const body = text.replace(/\s+$/, '');
  const marker = `\n## ${heading}\n`;
  const at = body.lastIndexOf(marker);
  // 절이 맨 마지막 절이면 그 끝에 붙인다. 뒤에 다른 절이 있으면(사람이 옮긴 경우) 그 절 끝, 다음 절 앞에 넣는다
  if (at >= 0) {
    const next = body.indexOf('\n## ', at + marker.length);
    if (next < 0) return `${body}\n${line}\n`;
    return `${body.slice(0, next).replace(/\s+$/, '')}\n${line}\n${body.slice(next)}\n`;
  }
  return `${body}\n\n## ${heading}\n\n${line}\n`;
}

/** 문서 파일(루트 기준 경로)의 frontmatter를 바꾸고, log가 있으면 기록 절에 한 줄을 더한다 */
export function updateDocFile(root: string, path: string, updates: Record<string, unknown>, log?: { heading: string; line: string }): void {
  const file = join(root, path);
  let text = updateFrontmatter(readFileSync(file, 'utf8'), updates);
  if (log) text = appendLog(text, log.heading, log.line);
  writeFileAtomic(file, text);
}
