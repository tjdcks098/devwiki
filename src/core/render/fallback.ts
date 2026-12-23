import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Db } from '../db/adapter.ts';
import { existsLocal, realpathLocal, writeFileAtomic } from '../fsx.ts';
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

/** 있으면 Claude Code가 AGENTS.md 대신 읽는 파일. 그때 AGENTS.md는 이 파일이 `@AGENTS.md`로 불러올 때만 읽힌다 */
const CLAUDE_FILES = ['CLAUDE.md', '.claude/CLAUDE.md'];

export interface GuideDecisions {
  file: string;
  /** 관리 구역에 적힌 "ID 제목". 제목이 바뀐 뒤 파일을 아직 맞추지 않았으면 지금 결정과 같지 않다 */
  titles: ReadonlySet<string>;
}

/** AI가 읽는 지시 파일의 관리 구역이 제목을 싣고 있는 결정. 못 읽는 파일은 없는 것으로 본다 (세션 시작 hook이 이 파일 때문에 실패하지 않게) */
export function guideDecisions(root: string, files: readonly string[]): GuideDecisions | undefined {
  const read = (file: string) => {
    try {
      return readFileSync(realpathLocal(join(root, file)), 'utf8');
    } catch {
      return null;
    }
  };
  const claude = CLAUDE_FILES.filter(f => read(f) !== null);
  const imported = (file: string) => claude.some(c => read(c)!.split(/\s+/).some(w => w.startsWith('@') && w.endsWith(file)));
  for (const file of claude.length ? [...claude, ...files.filter(imported)] : files) {
    const text = read(file) ?? '';
    const begin = text.indexOf(FALLBACK_BEGIN);
    const end = begin < 0 ? -1 : text.indexOf(FALLBACK_END, begin);
    const titles = end < 0 ? [] : [...text.slice(begin, end).matchAll(/^- (DEC-\d+ .+?)\r?$/gm)].map(m => m[1]!);
    if (titles.length) return { file, titles: new Set(titles) };
  }
  return undefined;
}

/**
 * 다른 파일로 가는 링크인가(AGENTS.md → CLAUDE.md). 쓰면 링크가 사본으로 바뀌어 두 파일이 갈라진다.
 * 링크를 만들지 않는 git(core.symlinks=false, 흔한 Windows 설치)은 가리키는 이름만 든 글자 파일로 푼다. 거기에 덧붙여 커밋하면 git은
 * 그 글 전체를 링크가 가리키는 이름으로 저장해, 다른 PC에서 링크가 깨진다
 */
export function isLinkedFile(file: string): boolean {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return stat?.isSymbolicLink() === true;
  const text = readFileSync(file, 'utf8');
  return text !== '' && !/[\r\n]/.test(text) && existsLocal(join(dirname(file), text));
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
    : text.trim() ? `${text.replace(/(?<!\n)\n+$/, '')}\n\n${section}\n` : `${section}\n`;
  if (next === text) return false;
  writeFileAtomic(file, crlf ? next.replace(/\n/g, '\r\n') : next);
  return true;
}
