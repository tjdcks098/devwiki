// 프로젝트 용어집: 코드 이름 → 사람이 읽는 말과 정의.
// AI는 문서 본문에 코드 이름(`Depot`)을 쓰고, GUI가 등록된 말(창고)로 바꿔 보인다. 원문에는 코드 이름 하나만 있으니
// 같은 것을 다른 말로 부를 여지가 없다. 키가 코드 이름이라 한 코드에 말이 둘일 수도 없다.
// 파일은 .devwiki/glossary.yaml 하나이고 AI는 wiki_term 도구로만 고친다(파일이 커져도 AI가 통째로 읽고 쓰지 않게).
import { existsSync, readFileSync } from 'node:fs';
import { writeFileAtomic } from '../fsx.ts';
import { parse, stringify } from 'yaml';
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { isExcluded } from '../code/files.ts';

export interface TermEntry {
  /** 사람이 읽는 말 (GUI가 코드 이름 대신 보인다) */
  term: string;
  /** 한두 문장 정의 (GUI 호버 카드) */
  def: string;
  /** 같은 뜻으로 쓰이던 다른 말. 말로 찾기(wiki_refs)에 쓴다 */
  aliases?: string[];
}

/** 코드 이름 → 용어. 코드 이름은 본문 백틱 안에 쓰는 그대로다 (Depot, Store::rot, AuthService.login) */
export type Glossary = Record<string, TermEntry>;

export interface TermLocation {
  path: string;
  symbol: string;
  line: number;
}

/** 코드 이름 모양: 이름, 또는 ::·.로 이은 이름. 파일 경로·호출식·문장은 아니다 */
const CODE_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?:(?:::|\.)[A-Za-z_][A-Za-z0-9_]*)*$/;

export function isCodeName(text: string): boolean {
  return CODE_NAME.test(text);
}

/** 값을 인용하는 상수(CAMP_RANGE, food::MAX_KEEP)는 용어 대상이 아니다. 숫자는 그대로 보여야 하기 때문이다 */
function isConstant(name: string): boolean {
  return /^[A-Z][A-Z0-9_]+$/.test(name.split(/::|\./).at(-1) ?? name);
}

function clean(entry: unknown): TermEntry | null {
  if (!entry || typeof entry !== 'object') return null;
  const e = entry as Record<string, unknown>;
  if (typeof e['term'] !== 'string' || !e['term'].trim() || typeof e['def'] !== 'string') return null;
  const aliases = Array.isArray(e['aliases']) ? e['aliases'].filter((a): a is string => typeof a === 'string' && !!a.trim()) : [];
  return { term: e['term'].trim(), def: e['def'].trim(), ...(aliases.length && { aliases }) };
}

/** 틀린 항목(말이 없음 등)은 빼고 읽는다. 사람이 손으로 고치다 틀려도 나머지는 보이게 */
export function loadGlossary(file: string): Glossary {
  if (!existsSync(file)) return {};
  let data: unknown;
  try {
    data = parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new DevWikiError('config.parseError', { file, detail: (e as Error).message });
  }
  if (!data || typeof data !== 'object') return {};
  const out: [string, TermEntry][] = [];
  for (const [code, entry] of Object.entries(data as Record<string, unknown>)) {
    const e = clean(entry);
    if (e && isCodeName(code)) out.push([code, e]);
  }
  // fromEntries는 '__proto__' 같은 이름도 보통 키로 만든다(대입하면 prototype이 바뀐다)
  return Object.fromEntries(out);
}

/**
 * 용어를 LLM에 줄 글로 바꾼다. codes가 없으면 전부다. 순서는 늘 코드 이름 순이라, 용어집이 그대로면 글도 같다(프롬프트 캐시)
 */
export function renderTerms(glossary: Glossary, codes: readonly string[] = Object.keys(glossary)): string {
  return [...codes]
    .sort()
    .flatMap(code => {
      const e = glossary[code];
      return e ? [`- \`${code}\` → ${e.term}${e.def ? `: ${e.def}` : ''}`] : [];
    })
    .join('\n');
}

/** 글에 나온 코드 이름. 이름의 마지막 조각(Store::rot의 rot)이 식별자로 나오면 나온 것으로 본다 */
export function termsIn(glossary: Glossary, text: string): string[] {
  const words = new Set(text.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []);
  return Object.keys(glossary).filter(code => words.has(code.split(/::|\./).at(-1)!));
}

/** 코드 이름 순으로 써서 바뀐 줄만 diff에 나오게 한다 */
export function saveGlossary(file: string, glossary: Glossary, header: string): void {
  const sorted = Object.fromEntries(Object.keys(glossary).sort((a, b) => a.localeCompare(b)).map(k => [k, glossary[k]!]));
  const comment = header.split('\n').map(line => `# ${line}`).join('\n') + '\n\n';
  writeFileAtomic(file, comment + (Object.keys(sorted).length ? stringify(sorted) : ''));
}

export function setTerm(glossary: Glossary, code: string, entry: TermEntry): Glossary {
  const name = code.trim();
  if (!isCodeName(name)) throw new DevWikiError('glossary.badCode', { code });
  const e = clean(entry);
  if (!e || !e.def) throw new DevWikiError('glossary.needsTerm', { code });
  return { ...glossary, [name]: e };
}

/** 등록된 용어인지. `in`은 toString·constructor 같은 상속 이름도 참이라 쓰지 않는다 */
const hasTerm = (glossary: Glossary, code: string) => Object.hasOwn(glossary, code);

export function removeTerm(glossary: Glossary, code: string): Glossary {
  if (!hasTerm(glossary, code)) throw new DevWikiError('glossary.notFound', { code });
  const { [code]: _removed, ...rest } = glossary;
  return rest;
}

/** 심볼 이름표: 완전한 이름과 마지막 이름으로 자리를 찾는다 */
interface SymbolIndex {
  byQualified: Map<string, TermLocation[]>;
  byName: Map<string, TermLocation[]>;
}

function pushTo<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function symbolIndex(db: Db, files?: readonly string[]): SymbolIndex {
  const rows = files
    ? db.all<{ file: string; name: string; qualified_name: string; start_line: number }>(
        `SELECT file, name, qualified_name, start_line FROM symbols WHERE file IN (${files.map(() => '?').join(',')})`,
        ...files,
      )
    : db.all<{ file: string; name: string; qualified_name: string; start_line: number }>('SELECT file, name, qualified_name, start_line FROM symbols');
  const index: SymbolIndex = { byQualified: new Map(), byName: new Map() };
  for (const r of rows) {
    const loc = { path: r.file, symbol: r.qualified_name, line: r.start_line };
    pushTo(index.byQualified, r.qualified_name, loc);
    pushTo(index.byName, r.name, loc);
  }
  return index;
}

/**
 * 코드 이름이 가리키는 심볼 자리. 구분자(::, .)가 있으면 완전한 이름이 같은 것, 없으면 마지막 이름이 같은 것 모두다.
 * 본문의 `login`은 어느 타입의 login이든 가리킬 수 있어(화면도 그렇게 붙인다) 흔한 이름이면 여러 곳이 된다
 */
function locate(index: SymbolIndex, code: string): TermLocation[] {
  return (/::|\./.test(code) ? index.byQualified.get(code) : index.byName.get(code)) ?? [];
}

/**
 * 용어마다 그 코드 이름이 맞는 심볼 자리.
 * @param generated 설정 describe.exclude: 그 경로(빌드 출력·사본 같은 생성물)의 자리는 다른 자리가 있으면 뺀다.
 *   생성된 사본 때문에 "여러 곳에 맞음" 경고가 나지 않게 한다. 생성물에만 있으면 그대로 둔다
 */
export function termLocations(db: Db, glossary: Glossary, generated: readonly string[] = []): Map<string, TermLocation[]> {
  const index = symbolIndex(db);
  return new Map(
    Object.keys(glossary).map(code => {
      const all = locate(index, code);
      const own = generated.length ? all.filter(l => !isExcluded(l.path, generated)) : all;
      return [code, own.length ? own : all];
    }),
  );
}

/** 색인에서 찾지 못한 용어 (코드 이름이 바뀌었거나 없어짐) */
export function missingTerms(db: Db, glossary: Glossary): string[] {
  return [...termLocations(db, glossary)].filter(([, locs]) => locs.length === 0).map(([code]) => code);
}

/** 그 파일들에 정의된 코드의 용어 (파일 문맥에 붙인다) */
export function termsForFiles(db: Db, glossary: Glossary, files: readonly string[]): { code: string; entry: TermEntry }[] {
  const codes = Object.keys(glossary);
  if (!codes.length || !files.length) return [];
  const index = symbolIndex(db, files);
  return codes.filter(code => locate(index, code).length > 0).sort((a, b) => a.localeCompare(b)).map(code => ({ code, entry: glossary[code]! }));
}

/** 말이나 다른 말로 코드 이름을 찾는다 (대소문자·앞뒤 공백 무시) */
export function codeForTerm(glossary: Glossary, text: string): string | null {
  const q = text.trim().toLowerCase();
  if (!q) return null;
  for (const [code, e] of Object.entries(glossary)) {
    if (e.term.toLowerCase() === q || e.aliases?.some(a => a.toLowerCase() === q)) return code;
  }
  return null;
}

/**
 * 본문에서 백틱으로 쓴 코드 이름 가운데, 색인에 심볼이 있는데 용어가 없는 것 (값 인용 상수는 뺀다).
 * 주제 페이지를 쓸 때 AI에게 알려 등록하게 한다
 */
export function untermedNames(db: Db, glossary: Glossary, body: string): string[] {
  const names = new Set<string>();
  for (const m of body.matchAll(/`([^`\n]+)`/g)) {
    const name = m[1]!.trim();
    if (isCodeName(name) && !isConstant(name) && !hasTerm(glossary, name)) names.add(name);
  }
  if (!names.size) return [];
  const index = symbolIndex(db);
  return [...names].filter(n => locate(index, n).length > 0);
}
