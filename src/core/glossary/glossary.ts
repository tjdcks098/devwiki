// 프로젝트 용어집: 코드 이름 → 사람이 읽는 말과 정의.
// AI는 문서 본문에 코드 이름(`Depot`)을 쓰고, GUI가 등록된 말(창고)로 바꿔 보인다. 원문에는 코드 이름 하나만 있으니
// 같은 것을 다른 말로 부를 여지가 없다. 키가 코드 이름이라 한 코드에 말이 둘일 수도 없다.
// 파일은 .devwiki/glossary.yaml 하나이고 AI는 wiki_term 도구로만 고친다(파일이 커져도 AI가 통째로 읽고 쓰지 않게).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { parseYaml, readParsed, writeFileAtomic } from '../fsx.ts';
import { stringify } from 'yaml';
import type { Db } from '../db/adapter.ts';
import { DevWikiError, isUnreadableFile } from '../errors.ts';
import { isExcluded, isModuleFile } from '../code/files.ts';

export interface TermEntry {
  /** 사람이 읽는 말 (GUI가 코드 이름 대신 보인다) */
  term: string;
  /** 한두 문장 정의 (GUI 호버 카드) */
  def: string;
  /** 같은 뜻으로 쓰이던 다른 말. 말로 찾기(wiki_refs)에 쓴다 */
  aliases?: string[];
  /**
   * 같은 이름의 심볼 여러 곳이 모두 같은 뜻이라고 확인했을 때의 곳 수(2 이상). 지금 곳 수가 이 이하이면 흔한 이름으로 경고하지 않고,
   * 늘면 새 자리가 다른 뜻일 수 있어 다시 경고한다
   */
  shared?: number;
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

/** 이보다 긴 글은 코드 이름이 아니다. 모듈로 찾을 때 이름 조각마다 앞부분을 다시 이어 봐, 15만 자를 점으로 이은 백틱 하나에 문서 화면이 24초 걸린다 */
const CODE_NAME_CHARS_MAX = 300;

export function isCodeName(text: string): boolean {
  return text.length <= CODE_NAME_CHARS_MAX && CODE_NAME.test(text);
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
  const shared = typeof e['shared'] === 'number' && Number.isInteger(e['shared']) && e['shared'] >= 2 ? e['shared'] : undefined;
  return { term: e['term'].trim(), def: e['def'].trim(), ...(aliases.length && { aliases }), ...(shared !== undefined && { shared }) };
}

/**
 * 틀린 항목(말이 없음 등)은 빼고 읽는다. 사람이 손으로 고치다 틀려도 나머지는 보이게.
 * db를 주면, 색인 갱신이 적어 둔 사본(cacheGlossary)이 지금 파일 내용과 같을 때 YAML 대신 그 JSON을 읽는다
 */
export function loadGlossary(file: string, db?: Db): Glossary {
  if (!existsSync(file)) return {};
  // 오래 떠 있는 GUI·MCP 서버가 요청마다 용어집(수십 KB)을 다시 파싱하지 않게 파일이 그대로면 기억한 값을 쓴다
  return readParsed(file, 'glossary', text => (db && cachedGlossary(db, text)) || cleanGlossary(file, text));
}

// 색인에 둔 용어집 사본: 값은 "내용 sha1 + 줄바꿈 + 정리한 용어집 JSON"이다.
// hook은 프로세스마다 처음 읽어 기억이 없고, 50KB YAML 파싱이 편집 전·읽기 hook의 절반(20ms쯤)을 차지했다. JSON은 1ms쯤이다.
// 내용 해시로 맞춰 보므로 사본이 낡았으면 YAML을 읽을 뿐 틀린 값을 쓰지 않는다.
// 머리에 사본 형식 판을 붙인다: 정리 규칙(clean)이 바뀌면 판을 올려, 다른 판 DevWiki가 같은 index.db에 둔 사본을 쓰지 않게 한다
const CACHE_KEY = 'glossary_cache';
const CACHE_FORMAT = 2;
const contentHash = (text: string) => `${CACHE_FORMAT}:${createHash('sha1').update(text).digest('hex')}`;

function cachedGlossary(db: Db, text: string): Glossary | undefined {
  const row = db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', CACHE_KEY);
  const head = `${contentHash(text)}\n`;
  return row?.value.startsWith(head) ? (JSON.parse(row.value.slice(head.length)) as Glossary) : undefined;
}

/**
 * 색인 갱신 끝에 용어집 사본을 지금 파일에 맞춘다. 내용이 그대로면 아무것도 쓰지 않는다.
 * 파일이 없거나 YAML이 틀렸으면 사본을 지운다(읽는 쪽이 YAML을 읽어 같은 오류를 낸다)
 * @returns YAML이 틀렸으면 false
 */
export function cacheGlossary(db: Db, file: string): boolean {
  // 사본은 hook을 빠르게 하는 덤이다. 파일을 못 읽는 오류(잠김 등)로 색인 갱신 전체를 실패시키지 않고, 사본만 지운다
  try {
    if (!existsSync(file)) return dropGlossaryCache(db), true;
    // 오래 떠 있는 프로세스는 파일이 그대로면 해시도 다시 구하지 않는다
    const hash = readParsed(file, 'glossaryHash', contentHash);
    if (db.get('SELECT 1 FROM meta WHERE key = ? AND substr(value, 1, ?) = ?', CACHE_KEY, hash.length + 1, `${hash}\n`)) return true;
    const text = readFileSync(file, 'utf8');
    db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', CACHE_KEY, `${contentHash(text)}\n${JSON.stringify(cleanGlossary(file, text))}`);
    return true;
  } catch (e) {
    dropGlossaryCache(db);
    return !isUnreadableFile(e);
  }
}

/** 사본이 있을 때만 지운다. 용어집이 없는 프로젝트에서 갱신마다 쓰기 잠금을 잡지 않게 */
function dropGlossaryCache(db: Db): void {
  if (db.get('SELECT 1 FROM meta WHERE key = ?', CACHE_KEY)) db.run('DELETE FROM meta WHERE key = ?', CACHE_KEY);
}

function cleanGlossary(file: string, text: string): Glossary {
  const out: [string, TermEntry][] = [];
  for (const [code, entry] of Object.entries(parseYaml(file, text) ?? {})) {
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

/** 코드 이름 순으로 써서 바뀐 줄만 diff에 나오게 한다. 읽을 때 뺀 틀린 항목은 사람이 손으로 적던 것이라 그대로 둔다 */
export function saveGlossary(file: string, glossary: Glossary, header: string): void {
  const written = existsSync(file) ? Object.entries(parseYaml(file, readFileSync(file, 'utf8')) ?? {}) : [];
  const all = new Map<string, unknown>([...written.filter(([code, e]) => !isCodeName(code) || !clean(e)), ...Object.entries(glossary)]);
  const sorted = Object.fromEntries([...all].sort(([a], [b]) => a.localeCompare(b)));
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

/** 구분자(::, .)가 있는 코드 이름은 완전한 이름으로 찾는다 */
const QUALIFIED = /::|\./;
const QUALIFIED_SPLIT = /::|\./g;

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

type SymRow = { file: string; name: string; qualified_name: string; start_line: number };

/**
 * 심볼 이름표. files를 주면 그 파일들의 심볼만, codes를 주면 그 코드 이름을 locate로 찾을 때 필요한 심볼만 담는다
 * (마지막 이름이 같거나 완전한 이름이 같은 것). codes로 좁히면 큰 저장소에서 심볼 수만 개를 매번 객체로 만들지 않는다.
 * 순서는 전체를 읽을 때와 같은 id 순이다
 */
function symbolIndex(db: Db, filter: { files: readonly string[] } | { codes: Iterable<string> }): SymbolIndex {
  let rows: SymRow[];
  if ('files' in filter) {
    rows = db.all<SymRow>(`SELECT file, name, qualified_name, start_line FROM symbols WHERE file IN (${filter.files.map(() => '?').join(',')})`, ...filter.files);
  } else {
    const plain: string[] = [];
    const qualified: string[] = [];
    // 모듈로 좁힌 이름(cert_expiry::sync)은 완전한 이름이 다르니 마지막 이름으로도 읽어 둔다 (locate의 moduleMatch)
    for (const code of filter.codes) {
      if (!QUALIFIED.test(code)) plain.push(code);
      else qualified.push(code), plain.push(code.split(QUALIFIED_SPLIT).at(-1)!);
    }
    rows = db.all<SymRow>(
      'SELECT file, name, qualified_name, start_line FROM symbols WHERE name IN (SELECT value FROM json_each(?)) OR qualified_name IN (SELECT value FROM json_each(?)) ORDER BY id',
      JSON.stringify(plain),
      JSON.stringify(qualified),
    );
  }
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
 * 본문의 `login`은 어느 타입의 login이든 가리킬 수 있어(화면도 그렇게 붙인다) 흔한 이름이면 여러 곳이 된다.
 * 완전한 이름이 없으면 앞 조각을 모듈 경로로 본다(`moduleMatch`)
 */
function locate(index: SymbolIndex, code: string): TermLocation[] {
  if (!QUALIFIED.test(code)) return index.byName.get(code) ?? [];
  return index.byQualified.get(code) ?? moduleMatch(index, code.split(QUALIFIED_SPLIT));
}

/**
 * 모듈로 좁힌 이름(`cert_expiry::sync`, `site_http::Client.get`): 앞 조각이 모듈 경로인 파일에서 나머지가 완전한 이름인 심볼.
 * 파이썬·TS처럼 파일이 모듈인 언어는 완전한 이름에 모듈이 없어서다. 본문 이름 검사(codeNames)와 같은 모듈 판정을 쓰되,
 * 용어는 자리를 짚어야 하므로 글자가 아니라 심볼로 찾는다. 가장 긴 모듈 경로부터 본다
 */
function moduleMatch(index: SymbolIndex, segs: readonly string[]): TermLocation[] {
  const last = index.byName.get(segs.at(-1)!) ?? [];
  for (let k = segs.length - 1; k >= 1; k--) {
    const mod = segs.slice(0, k);
    const rest = segs.slice(k).join('\0');
    const hits = last.filter(l => l.symbol.split(QUALIFIED_SPLIT).join('\0') === rest && isModuleFile(l.path, mod));
    if (hits.length) return hits;
  }
  return [];
}

/**
 * 용어마다 그 코드 이름이 맞는 심볼 자리.
 * @param generated 설정 describe.exclude: 그 경로(빌드 출력·사본 같은 생성물)의 자리는 다른 자리가 있으면 뺀다.
 *   생성된 사본 때문에 "여러 곳에 맞음" 경고가 나지 않게 한다. 생성물에만 있으면 그대로 둔다
 */
export function termLocations(db: Db, glossary: Glossary, generated: readonly string[] = []): Map<string, TermLocation[]> {
  const index = symbolIndex(db, { codes: Object.keys(glossary) });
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
  const index = symbolIndex(db, { files });
  // 코드 이름은 글자 순으로 둔다. localeCompare는 프로세스에서 처음 부를 때 ICU 정렬을 띄워 9ms쯤 들고, 이 함수는 편집 전·읽기 hook마다 돈다
  return codes
    .filter(code => locate(index, code).length > 0)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map(code => ({ code, entry: glossary[code]! }));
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
  const index = symbolIndex(db, { codes: names });
  return [...names].filter(n => locate(index, n).length > 0);
}
