// 심볼 쉬운 말 설명: 모르는 언어의 코드를 사람이 읽게 하는 한두 문장 (GOAL-002).
// 문서 주석이 이미 설정 언어로 있으면 그것이 설명이므로, 주석이 없거나 설정 언어가 아닌 심볼만 고른다.
// 설명은 .devwiki/explanations.yaml에 '경로#심볼' → {text, hash}로 커밋한다. hash는 쓸 때의 심볼 내용 해시라,
// 지금 해시와 다르면 코드가 바뀐 뒤라 낡았을 수 있다고 보인다 (지우지 않는다: 대개 여전히 대략 맞다).
import { existsSync, readFileSync } from 'node:fs';
import { parseYaml, writeFileAtomic } from '../fsx.ts';
import { stringify } from 'yaml';
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { bodyHash, sha1 } from '../code/extract.ts';
import { loadSameContent, sameContent, type SameContent } from '../link/links.ts';
import { isExcluded } from '../code/files.ts';
import { realInside } from '../code/source.ts';
import type { Lang, Translate } from '../i18n/index.ts';
import type { Task } from './queue.ts';

export interface Explanation {
  text: string;
  /** 설명을 쓸 때의 심볼 내용 해시 */
  hash: string;
  /** 누가 썼는지. 없으면 사용자의 AI 세션(wiki_task_submit) */
  by?: 'runner' | 'human';
  /** 실행기가 쓴 설명은 사람이 볼 때까지 false (MS-003). 본 뒤나 다른 쓴 이는 없다 */
  reviewed?: boolean;
}

/** '경로#qualified_name' → 설명 */
export type Explanations = Record<string, Explanation>;

/** 심볼 하나에 실어 보내는 본문 줄 수. 넘는 줄은 몇 줄 더 있는지만 적는다 */
export const EXPLAIN_LINES = 40;

export const explanationKey = (path: string, symbol: string) => `${path}#${symbol}`;

export function loadExplanations(file: string): Explanations {
  if (!existsSync(file)) return {};
  const out: Explanations = {};
  for (const [k, v] of Object.entries(parseYaml(file, readFileSync(file, 'utf8')) ?? {})) {
    const e = v as Partial<Explanation> | null;
    if (!(k.includes('#') && e && typeof e.text === 'string' && e.text.trim() && typeof e.hash === 'string')) continue;
    out[k] = {
      text: e.text.trim(),
      hash: e.hash,
      ...((e.by === 'runner' || e.by === 'human') && { by: e.by }),
      ...(e.reviewed === false && { reviewed: false }),
    };
  }
  return out;
}

export function saveExplanations(file: string, explanations: Explanations, header: string): void {
  const sorted = Object.fromEntries(Object.keys(explanations).sort().map(k => [k, explanations[k]!]));
  const comment = header.split('\n').map(line => `# ${line}`).join('\n') + '\n\n';
  writeFileAtomic(file, comment + (Object.keys(sorted).length ? stringify(sorted) : ''));
}

/** 문서 주석이 설정 언어의 설명 노릇을 하는지. 한국어 설정이면 한글이 있어야 한다 */
export function docServesAsExplanation(doc: string | null, lang: Lang): boolean {
  const text = doc?.trim() ?? '';
  if (!text) return false;
  return lang === 'ko' ? /[가-힣]/.test(text) : true;
}

interface SymbolRow {
  file: string;
  qualified_name: string;
  kind: string;
  exported: number;
  signature: string | null;
  doc: string | null;
  start_line: number;
  end_line: number;
  hash: string;
  crlf_hash: string | null;
}

const SYMBOL_COLUMNS = 'file, qualified_name, kind, exported, signature, doc, start_line, end_line, hash, crlf_hash';
type HashRow = { file: string; qualified_name: string; hash: string; crlf_hash: string | null };

/** 설명이 없거나, 쓴 뒤 코드가 바뀐 심볼 */
/**
 * 설명은 이름 하나에 하나라, 같은 이름의 심볼(오버로드)을 모두 합친 해시와 비교한다. 하나뿐이면 그 해시 그대로다.
 * 첫 오버로드 해시로 저장하고 오버로드마다 비교하면 나머지가 늘 낡아 보여 끝없이 다시 담긴다
 */
function nameHashes(rows: readonly HashRow[], column: 'hash' | 'crlf_hash' = 'hash'): Map<string, string> {
  const parts = new Map<string, string[]>();
  for (const r of rows) {
    const key = explanationKey(r.file, r.qualified_name);
    // 설명은 본문에 대한 것이라 꾸밈(속성·데코레이터)만 바뀐 것은 치지 않는다
    parts.set(key, [...(parts.get(key) ?? []), bodyHash(r[column] ?? r.hash)]);
  }
  return new Map([...parts].map(([k, hs]) => [k, hs.length === 1 ? hs[0]! : sha1(hs.join('\n'))]));
}

/** 설명을 쓴 뒤 코드가 그대로인가. 줄 끝을 맞추지 않던 판이 CRLF 파일에서 적은 해시와, 추출 규칙만 다른 해시도 그대로로 본다 */
function freshness(rows: readonly HashRow[], known: SameContent): (key: string, hash: string | undefined) => boolean {
  const now = nameHashes(rows);
  const crlf = nameHashes(rows, 'crlf_hash');
  return (key, hash) => hash !== undefined && (hash === now.get(key) || hash === crlf.get(key) || sameContent(known, sameKey(key), hash, now.get(key) ?? ''));
}

/** 연결 대상(links.ts)과 섞이지 않게 한 열쇠. 설명의 해시는 꾸밈을 빼고 셈해 연결의 해시와 다르다 */
const sameKey = (key: string) => `explain:${key}`;

/** 설명이 있는 이름들의 지금 해시. 추출 규칙만 바뀐 것을 가리는 데 쓴다 (keepSameContent) */
export function explainedHashes(db: Db, explanations: Explanations): Map<string, { path: string; hash: string }> {
  const out = new Map<string, { path: string; hash: string }>();
  for (const path of new Set(Object.keys(explanations).map(k => k.slice(0, k.indexOf('#'))))) {
    const rows = db.all<HashRow>('SELECT file, qualified_name, hash, crlf_hash FROM symbols WHERE file = ? ORDER BY start_line', path);
    for (const [key, hash] of nameHashes(rows)) if (explanations[key]) out.set(sameKey(key), { path, hash });
  }
  return out;
}

export interface ExplainScope {
  /** 경로(파일·디렉터리, ''는 전체) 또는 '파일#심볼' */
  path: string;
  /**
   * 자동 선별(init·명령·AI가 넓게 담을 때): export된 심볼 중 주석이 설명 노릇을 못 하는 것만.
   * 사람이 GUI에서 고른 파일·심볼은 고른 것이 곧 요청이므로 export와 주석을 따지지 않는다(설명이 최신이면 뺀다)
   */
  auto: boolean;
}

/** 설명할 심볼을 파일별로 고른다. 파일 순, 파일 안에서는 줄 순 */
export function selectExplainTargets(db: Db, explanations: Explanations, lang: Lang, exclude: readonly string[], scope: ExplainScope): Map<string, string[]> {
  const [path, symbol] = scope.path.split('#') as [string, string | undefined];
  const clean = path.replace(/^\/+|\/+$/g, '');
  const rows = symbol
    ? db.all<SymbolRow>(`SELECT ${SYMBOL_COLUMNS} FROM symbols WHERE file = ? AND qualified_name = ? ORDER BY start_line`, clean, symbol)
    : db.all<SymbolRow>(`SELECT ${SYMBOL_COLUMNS} FROM symbols ORDER BY file, start_line`).filter(s => !clean || s.file === clean || s.file.startsWith(`${clean}/`));
  const out = new Map<string, string[]>();
  const fresh = freshness(rows, loadSameContent(db));
  if (!rows.length) {
    // 심볼이 없는 곳(문서 파일, 빈 프로젝트)은 담을 것이 없을 뿐이다. 없는 경로·심볼만 오류다
    const exists = !symbol && (!clean || !!db.get('SELECT 1 FROM files WHERE path = ? OR path LIKE ? LIMIT 1', clean, `${clean}/%`));
    if (!exists) throw new DevWikiError('code.notFound', { path: scope.path });
    return out;
  }
  for (const s of rows) {
    const key = explanationKey(s.file, s.qualified_name);
    if (isExcluded(s.file, exclude) || fresh(key, explanations[key]?.hash)) continue;
    if (scope.auto && (!s.exported || docServesAsExplanation(s.doc, lang))) continue;
    const list = out.get(s.file) ?? [];
    if (!list.includes(s.qualified_name)) list.push(s.qualified_name);
    out.set(s.file, list);
  }
  return out;
}

/**
 * AI에게 줄 설명 작업: 시그니처·주석·본문 줄을 함께 실어 파일을 따로 읽지 않게 한다.
 * submit: AI 세션용 제출 안내(wiki_task_submit)를 붙일지. 실행기는 답 모양을 따로 정하므로 붙이지 않는다
 */
export function renderExplainTask(db: Db, root: string, t: Translate, task: Task, submit = true): string {
  const path = task.path ?? '';
  let lines: string[] = [];
  try {
    // 큐와 색인은 받은 저장소에 들어 있던 것일 수 있어, 거기 적힌 경로가 저장소 안인지 본다
    const file = realInside(root, path);
    if (file !== null) lines = readFileSync(file, 'utf8').split(/\r?\n/);
  } catch {
    // 파일이 사라졌으면 시그니처만 보인다
  }
  const out = [t('tasks.explain.head', { id: task.id, path, n: task.symbols?.length ?? 0 }), ...(submit ? [t('tasks.explain.submit', { id: task.id })] : []), ''];
  for (const name of task.symbols ?? []) {
    const s = db.get<SymbolRow>(`SELECT ${SYMBOL_COLUMNS} FROM symbols WHERE file = ? AND qualified_name = ? ORDER BY start_line`, path, name);
    if (!s) {
      out.push(`### ${name}`, t('tasks.explain.gone'), '');
      continue;
    }
    const end = Math.min(s.end_line, s.start_line + EXPLAIN_LINES - 1);
    const body = lines.slice(s.start_line - 1, end).join('\n');
    out.push(`### ${name} (${s.kind}, L${s.start_line}-${s.end_line})`);
    if (s.doc?.trim()) out.push(t('tasks.explain.doc', { doc: s.doc.trim() }));
    if (body) out.push('```', body, '```');
    if (s.end_line > end) out.push(t('tasks.explain.more', { n: s.end_line - end }));
    out.push('');
  }
  return out.join('\n').trimEnd();
}

/**
 * 제출한 설명을 저장할 형태로 바꾼다. 작업에 없는 심볼과 빈 설명은 받지 않고, 빠진 심볼은 missing으로 돌려준다
 * (작업은 빠진 것만 남겨 다음에 다시 꺼낸다).
 */
export function acceptExplanations(db: Db, task: Task, submitted: Record<string, string>): { entries: Explanations; missing: string[]; unknown: string[] } {
  const path = task.path ?? '';
  const wanted = new Set(task.symbols ?? []);
  const entries: Explanations = {};
  const unknown: string[] = [];
  for (const [name, raw] of Object.entries(submitted)) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!wanted.has(name)) {
      unknown.push(name);
      continue;
    }
    const rows = db.all<HashRow>('SELECT file, qualified_name, hash, crlf_hash FROM symbols WHERE file = ? AND qualified_name = ? ORDER BY start_line', path, name);
    // 그 사이 사라진 심볼은 설명할 대상이 없으니 처리한 것으로 본다
    if (!rows.length) {
      wanted.delete(name);
      continue;
    }
    if (!text) continue;
    const key = explanationKey(path, name);
    entries[key] = { text, hash: nameHashes(rows).get(key)! };
    wanted.delete(name);
  }
  // 작업에 있었지만 이제 색인에 없는 심볼도 처리한 것으로 본다
  for (const name of [...wanted]) {
    if (!db.get('SELECT 1 FROM symbols WHERE file = ? AND qualified_name = ?', path, name)) wanted.delete(name);
  }
  return { entries, missing: [...wanted], unknown };
}

/** 쓴 뒤 코드가 바뀐 설명의 심볼을 파일별로 (실행기가 다시 쓰려고 담는다) */
export function staleExplainTargets(db: Db, explanations: Explanations, exclude: readonly string[]): Map<string, string[]> {
  const files = [...new Set(Object.keys(explanations).map(k => k.slice(0, k.indexOf('#'))))].filter(f => !isExcluded(f, exclude));
  const out = new Map<string, string[]>();
  const known = loadSameContent(db);
  for (const file of files) {
    const rows = db.all<HashRow>('SELECT file, qualified_name, hash, crlf_hash FROM symbols WHERE file = ? ORDER BY start_line', file);
    const fresh = freshness(rows, known);
    for (const key of nameHashes(rows).keys()) {
      const e = explanations[key];
      if (e && !fresh(key, e.hash)) out.set(file, [...(out.get(file) ?? []), key.slice(file.length + 1)]);
    }
  }
  return out;
}

/** 지금 코드의 심볼 해시 (사람이 고친 설명을 지금 코드 기준으로 저장할 때). 심볼이 없으면 undefined */
export function currentExplanationHash(db: Db, path: string, name: string): string | undefined {
  return nameHashes(db.all<HashRow>('SELECT file, qualified_name, hash, crlf_hash FROM symbols WHERE file = ? AND qualified_name = ? ORDER BY start_line', path, name)).get(explanationKey(path, name));
}

export const isUnreviewed = (e: Explanation) => e.by === 'runner' && e.reviewed === false;

/** 코드 화면용: 그 파일 심볼의 설명과 낡았는지, 사람이 아직 안 봤는지 */
export function explanationsOfFile(db: Db, explanations: Explanations, path: string): Map<string, { text: string; stale: boolean; unreviewed: boolean }> {
  const out = new Map<string, { text: string; stale: boolean; unreviewed: boolean }>();
  const prefix = `${path}#`;
  const keys = Object.keys(explanations).filter(k => k.startsWith(prefix));
  if (!keys.length) return out;
  const rows = db.all<HashRow>('SELECT file, qualified_name, hash, crlf_hash FROM symbols WHERE file = ? ORDER BY start_line', path);
  const hashes = nameHashes(rows);
  const fresh = freshness(rows, loadSameContent(db));
  for (const k of keys) {
    const name = k.slice(prefix.length);
    const e = explanations[k]!;
    out.set(name, { text: e.text, stale: hashes.has(k) && !fresh(k, e.hash), unreviewed: isUnreviewed(e) });
  }
  return out;
}
