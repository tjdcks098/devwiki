// 의도 문서 파일에 frontmatter 변경과 기록 한 줄을 함께 남기는 공용 도구.
// 마일스톤 진행 기록(DEC-082)과 결정 재확인 기록(DEC-084)이 같이 쓴다.
import { readFileSync } from 'node:fs';
import { writeFileAtomic } from '../fsx.ts';
import { basename } from 'node:path';
import { DevWikiError } from '../errors.ts';
import { updateFrontmatter } from './parse.ts';
import { indexedDocFile } from './store.ts';

/** 본문 끝의 기록 절(heading)에 한 줄을 더한다. 절이 없으면 맨 끝에 만든다 */
export function appendLog(text: string, heading: string, line: string): string {
  // CRLF로 풀린 문서(git의 core.autocrlf)에서도 있는 절을 찾고, 줄 끝을 섞지 않는다
  if (text.includes('\r\n')) return appendLog(text.replaceAll('\r\n', '\n'), heading, line).replaceAll('\n', '\r\n');
  const body = text.trimEnd();
  const marker = `\n## ${heading}\n`;
  const at = body.lastIndexOf(marker);
  // 절이 맨 마지막 절이면 그 끝에 붙인다. 뒤에 다른 절이 있으면(사람이 옮긴 경우) 그 절 끝, 다음 절 앞에 넣는다
  if (at >= 0) {
    const next = body.indexOf('\n## ', at + marker.length);
    if (next < 0) return `${body}\n${line}\n`;
    return `${body.slice(0, next).trimEnd()}\n${line}\n${body.slice(next)}\n`;
  }
  return `${body}\n\n## ${heading}\n\n${line}\n`;
}

/** 문서 파일(루트 기준 경로)의 frontmatter를 바꾸고, log가 있으면 기록 절에 한 줄을 더한다 */
export function updateDocFile(root: string, path: string, updates: Record<string, unknown>, log?: { heading: string; line: string }): void {
  const file = indexedDocFile(root, path);
  const before = readFileSync(file, 'utf8');
  let text: string;
  try {
    text = updateFrontmatter(before, updates);
  } catch (e) {
    // 머리가 깨진 문서도 색인에는 지난번 내용이 남아 있어(lastVersions) 여기까지 온다
    throw new DevWikiError('intent.unreadable', { id: basename(path, '.md') }, { key: 'intent.warn.badFrontmatter', params: { path, detail: (e as Error).message } });
  }
  if (log) text = appendLog(text, log.heading, log.line);
  writeFileAtomic(file, text);
}
