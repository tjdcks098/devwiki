// 별칭 작업 (REQ-126): 용어의 다른 말과 주제·자료 페이지의 검색 별칭을 실행기(LLM)나 AI 세션이 만든다.
// 대상은 열쇠 하나로 적는다: 용어는 `term:코드 이름`, 문서는 `doc:문서 ID`. LLM 응답의 symbol 칸에도 이 열쇠가 온다.
// 만든 말은 바로 저장하고 지금 있는 말에 더한다. 엉뚱한 말은 검색 결과에 그 말이 붙어 보이므로 AI 세션이 고친다.
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import type { Glossary } from '../glossary/glossary.ts';
import type { Translate } from '../i18n/index.ts';
import { ALIAS_TYPES, cleanAliases, ENDED_STATUSES, type DocStatus, type DocType } from '../intent/model.ts';
import type { Task } from './queue.ts';

export const TERM_KEY = 'term:';
export const DOC_KEY = 'doc:';

/** 작업 글에 싣는 문서 본문 앞부분 길이 (글자). 무엇을 다루는 페이지인지 알 만큼만 보낸다 */
export const ALIAS_EXCERPT = 400;

interface AliasDoc {
  id: string;
  type: string;
  status: string;
  title: string;
  body: string;
  aliases: string | null;
}

const docAliases = (d: Pick<AliasDoc, 'aliases'>) => (d.aliases ? (JSON.parse(d.aliases) as string[]) : []);

function aliasDocs(db: Db): AliasDoc[] {
  return db
    .all<AliasDoc>('SELECT id, type, status, title, body, aliases FROM intent_docs ORDER BY id')
    .filter(d => ALIAS_TYPES.includes(d.type as DocType) && !ENDED_STATUSES.includes(d.status as DocStatus));
}

/**
 * 담을 대상 열쇠. 비우면 별칭이 없는 용어와 효력 있는 주제·자료 모두, 아니면 그것 하나(`term:`·`doc:` 열쇠, 코드 이름, 문서 ID).
 * 하나를 집으면 별칭이 있어도 담는다: 그것이 곧 더 만들어 달라는 요청이다
 */
export function selectAliasTargets(db: Db, glossary: Glossary, pin = ''): string[] {
  const docs = aliasDocs(db);
  const key = pin.trim();
  if (!key) {
    const terms = Object.entries(glossary).filter(([, e]) => !e.aliases?.length).map(([code]) => TERM_KEY + code);
    return [...terms, ...docs.filter(d => !docAliases(d).length).map(d => DOC_KEY + d.id)];
  }
  const code = key.startsWith(TERM_KEY) ? key.slice(TERM_KEY.length) : key;
  if (Object.hasOwn(glossary, code) && !key.startsWith(DOC_KEY)) return [TERM_KEY + code];
  const id = key.startsWith(DOC_KEY) ? key.slice(DOC_KEY.length) : key;
  if (docs.some(d => d.id === id)) return [DOC_KEY + id];
  throw new DevWikiError('tasks.aliasTargetNotFound', { target: key });
}

const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

/** 대상 하나를 작업 글의 한 줄로. 지금 있는 말을 보여 겹치지 않게 한다 */
function targetLine(db: Db, glossary: Glossary, t: Translate, key: string): string | null {
  if (key.startsWith(TERM_KEY)) {
    const code = key.slice(TERM_KEY.length);
    const e = Object.hasOwn(glossary, code) ? glossary[code] : undefined;
    if (!e) return null;
    return t('tasks.alias.term', { key, code, term: e.term, def: flat(e.def), aliases: e.aliases?.join(', ') || '-' });
  }
  const id = key.slice(DOC_KEY.length);
  const d = aliasDocs(db).find(x => x.id === id);
  if (!d) return null;
  const body = flat(d.body.replace(/^#\s+(?:\S.*)?(\r?\n)+/, ''));
  return t('tasks.alias.doc', { key, title: d.title, aliases: docAliases(d).join(', ') || '-', excerpt: body.slice(0, ALIAS_EXCERPT) + (body.length > ALIAS_EXCERPT ? '…' : '') });
}

/** 별칭 작업 글. submit이 거짓이면 제출 방법 대신 실행기 응답 형식을 적는다 */
export function renderAliasTask(db: Db, glossary: Glossary, t: Translate, task: Task, submit = true): string {
  const lines = (task.targets ?? []).flatMap(key => targetLine(db, glossary, t, key) ?? []);
  return [t('tasks.alias.head', { id: task.id, n: lines.length }), '', ...lines, '', t(submit ? 'tasks.alias.submit' : 'tasks.alias.reply', { id: task.id })].join('\n');
}

/** 실행기 응답의 text 칸(쉼표·줄바꿈으로 나눈 말)이나 AI 세션이 낸 목록을 말 목록으로 */
export const aliasList = (value: string | readonly string[]): string[] => cleanAliases(typeof value === 'string' ? value.split(/[,，\n]/) : value);

/**
 * 제출된 별칭을 작업 대상과 맞춘다. 빈 목록도 답으로 친다: 떠오르지 않은 대상을 계속 다시 보내지 않게.
 * 작업에 없는 열쇠는 unknown, 답이 없는 대상은 missing(작업에 남는다)
 */
export function acceptAliases(task: Task, submitted: Record<string, string | readonly string[]>): { entries: Map<string, string[]>; missing: string[]; unknown: string[] } {
  const targets = new Set(task.targets ?? []);
  const entries = new Map<string, string[]>();
  const unknown: string[] = [];
  for (const [key, value] of Object.entries(submitted)) {
    if (targets.has(key.trim())) entries.set(key.trim(), aliasList(value));
    else unknown.push(key);
  }
  return { entries, missing: [...targets].filter(k => !entries.has(k)), unknown };
}

/** 지금 말에 새 말을 더한다. 이름·제목과 같은 말은 검색에 보탬이 없어 뺀다 */
export function mergeAliases(current: readonly string[], added: readonly string[], same: readonly string[]): string[] {
  const skip = new Set(same.map(s => s.trim().toLowerCase()));
  return cleanAliases([...current, ...added.filter(a => !skip.has(a.trim().toLowerCase()))]);
}
