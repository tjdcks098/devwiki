import { existsSync, readFileSync } from 'node:fs';
import type { Db } from '../db/adapter.ts';
import { writeFileAtomic } from '../fsx.ts';
import type { Translate } from '../i18n/index.ts';

/**
 * 파일 폴백 (DEC-103). hook을 지원하지 않는 AI 도구도 방향을 보도록, AGENTS.md 같은 지시 파일에
 * 표식 사이의 관리 구역을 둔다. 짧은 지시문과 brief 요약(비전·비목표·목표·must 결정 제목)만 넣는다:
 * 전체 brief는 길고 자주 바뀌어 토큰과 git 변경이 늘기 때문이다. 표식 밖은 사람이 쓴 그대로 둔다.
 */
export const FALLBACK_BEGIN = '<!-- devwiki:begin -->';
export const FALLBACK_END = '<!-- devwiki:end -->';

/** 관리 구역에 싣는 must 결정 수. 나머지는 개수만 알리고 wiki_brief로 보게 한다 */
export const FALLBACK_DECISIONS_MAX = 20;

interface Row {
  id: string;
  title: string;
}

export function renderFallback(db: Db, t: Translate): string {
  const rows = (where: string, order = 'id') => db.all<Row>(`SELECT id, title FROM intent_docs WHERE status = 'accepted' AND ${where} ORDER BY ${order}`);
  const vision = rows("type = 'vision'")[0];
  const nonGoals = rows("type = 'non-goal'");
  const goals = rows("type = 'goal'");
  const musts = rows("type = 'decision' AND strength = 'must'", 'decided_at DESC, id DESC');
  const list = (items: readonly Row[]) => items.map(d => `- ${d.id} ${d.title}`);
  const part = (heading: string, lines: readonly string[]) => (lines.length ? ['', `### ${heading}`, ...lines] : []);
  return [
    FALLBACK_BEGIN,
    `<!-- ${t('fallback.note')} -->`,
    `## ${t('fallback.title')}`,
    '',
    t('fallback.intro'),
    '',
    t('fallback.rules'),
    ...part(t('brief.vision'), vision ? [vision.title] : []),
    ...part(t('brief.nonGoals'), list(nonGoals)),
    ...part(t('brief.goals'), list(goals)),
    ...part(t('fallback.musts'), [
      ...list(musts.slice(0, FALLBACK_DECISIONS_MAX)),
      ...(musts.length > FALLBACK_DECISIONS_MAX ? [t('fallback.moreMusts', { count: musts.length - FALLBACK_DECISIONS_MAX })] : []),
    ]),
    FALLBACK_END,
  ].join('\n');
}

/**
 * 파일의 관리 구역을 section으로 바꾼다. 구역이 없으면 끝에 더하고, 파일이 없으면 만든다.
 * 내용이 같으면 쓰지 않는다 (git 변경이 생기지 않게). 원래 줄바꿈(CRLF)을 지킨다.
 * @returns 파일을 썼는가
 */
export function writeFallbackFile(file: string, section: string): boolean {
  const raw = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const crlf = raw.includes('\r\n');
  const text = raw.replace(/\r\n/g, '\n');
  const begin = text.indexOf(FALLBACK_BEGIN);
  const end = begin < 0 ? -1 : text.indexOf(FALLBACK_END, begin);
  const next = begin >= 0 && end >= 0
    ? text.slice(0, begin) + section + text.slice(end + FALLBACK_END.length)
    : text.trim() ? `${text.replace(/\n*$/, '')}\n\n${section}\n` : `${section}\n`;
  if (next === text) return false;
  writeFileAtomic(file, crlf ? next.replace(/\n/g, '\r\n') : next);
  return true;
}
