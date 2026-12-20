// 초기 적재: 새로 DevWiki를 붙인 프로젝트의 위키 뼈대를 그 프로젝트의 AI가 채우게 하는 작업.
// 프로그램은 무엇을 어디서 읽을지(자료 목록)와 이미 있는 문서만 알려 주고, 읽고 판단하는 일은 AI가 한다.
// 결과는 일반 제안함으로 가고(wiki_propose에 task를 넘겨 origin: bootstrap 표시), 사람이 묶음 승인한다.
import type { Db } from '../db/adapter.ts';
import { globEscape, isExcluded } from '../code/files.ts';
import { indexUntrackedFolders } from '../code/indexer.ts';
import type { Translate } from '../i18n/index.ts';
import { codeGaps } from '../wiki/page.ts';
import { TASK_BATCH, type BootstrapPart, type Task } from './queue.ts';

/** 자료로 보일 문서 파일 수. 넘으면 몇 개 더 있는지만 적는다 */
const SOURCE_FILES_SHOWN = 40;
/** 중복 제안을 막으려 보이는 기존 문서 제목 수 */
const EXISTING_SHOWN = 100;

/**
 * 주제 작업: 설명 없는 파일을 위 두 단계 디렉터리별로 묶어 TASK_BATCH개씩 나눈다.
 * 추적 해제 폴더는 안을 보지 않고 `폴더/**` 한 항목으로 넣어, 폴더 자체를 설명하게 한다 (REQ-112)
 */
export function topicTaskInputs(db: Db, exclude: readonly string[], under = ''): { path: string; files: string[] }[] {
  const view = codeGaps(db, under, exclude, indexUntrackedFolders(db));
  if (!view) return [];
  const groups = new Map<string, string[]>();
  for (const g of view.gaps) {
    const dirs = g.path.split('/').slice(0, -1);
    const key = dirs.slice(0, 2).join('/');
    groups.set(key, [...(groups.get(key) ?? []), g.untracked ? `${globEscape(g.path)}/**` : g.path]);
  }
  const out: { path: string; files: string[] }[] = [];
  for (const [path, files] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    for (let i = 0; i < files.length; i += TASK_BATCH) out.push({ path, files: files.slice(i, i + TASK_BATCH) });
  }
  return out;
}

/** README와 문서(Markdown) 파일: 의도·결정을 찾을 자료 */
function sourceFiles(db: Db, exclude: readonly string[]): string[] {
  return db
    .all<{ path: string }>("SELECT path FROM files WHERE lower(path) LIKE '%.md' OR lower(path) LIKE '%.markdown' OR lower(path) LIKE '%readme%' ORDER BY path")
    .map(r => r.path)
    .filter(p => !isExcluded(p, exclude) && !p.startsWith('.devwiki/'))
    // 루트의 README가 먼저, 그다음 얕은 경로부터
    .sort((a, b) => Number(!/^readme/i.test(a)) - Number(!/^readme/i.test(b)) || a.split('/').length - b.split('/').length || a.localeCompare(b));
}

function listWithMore(t: Translate, items: readonly string[], shown: number): string[] {
  const lines = items.slice(0, shown).map(x => `- ${x}`);
  if (items.length > shown) lines.push(`- ${t('cli.andMore', { count: items.length - shown })}`);
  return lines;
}

function existingDocs(db: Db, types: readonly string[]): string[] {
  return db
    .all<{ id: string; title: string; status: string }>(
      `SELECT id, title, status FROM intent_docs WHERE type IN (${types.map(() => '?').join(',')}) AND status IN ('accepted', 'proposed', 'open') ORDER BY id`,
      ...types,
    )
    .map(d => `${d.id} [${d.status}] ${d.title}`);
}

/** AI에게 줄 초기 적재 작업. 갈래마다 할 일, 읽을 자료, 이미 있는 문서, 제출 방법을 담는다 */
export function renderBootstrapTask(db: Db, t: Translate, exclude: readonly string[], task: Task): string {
  const part = task.part ?? 'intent';
  const out = [t(`tasks.bootstrap.head.${part}`, { id: task.id, path: task.path ?? '' }), ''];
  if (part === 'topics') {
    const counts = new Map(db.all<{ file: string; n: number }>('SELECT file, COUNT(*) AS n FROM symbols GROUP BY file').map(r => [r.file, r.n]));
    out.push(`## ${t('tasks.bootstrap.files')}`, ...(task.files ?? []).map(f => `- ${f}${counts.get(f) ? ` (${t('tasks.bootstrap.symbols', { n: counts.get(f)! })})` : ''}`), '');
    const topics = existingDocs(db, ['topic', 'reference']);
    out.push(`## ${t('tasks.bootstrap.existing')}`, ...(topics.length ? listWithMore(t, topics, EXISTING_SHOWN) : [t('tasks.bootstrap.none')]));
  } else {
    out.push(`## ${t('tasks.bootstrap.sources')}`, ...listWithMore(t, sourceFiles(db, exclude), SOURCE_FILES_SHOWN));
    if (part === 'decisions') out.push(t('tasks.bootstrap.gitHint'));
    out.push('');
    const existing = existingDocs(db, part === 'intent' ? ['vision', 'goal', 'non-goal'] : ['decision']);
    out.push(`## ${t('tasks.bootstrap.existing')}`, ...(existing.length ? listWithMore(t, existing, EXISTING_SHOWN) : [t('tasks.bootstrap.none')]));
  }
  out.push('', t('tasks.bootstrap.submit', { id: task.id }));
  return out.join('\n');
}

/** init 모드·명령이 담을 초기 적재 갈래 */
export function bootstrapParts(mode: 'light' | 'full' | 'all'): BootstrapPart[] {
  return mode === 'light' ? ['intent', 'topics'] : ['intent', 'decisions', 'topics'];
}
