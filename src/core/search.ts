import type { Db } from './db/adapter.ts';
import type { Glossary } from './glossary/glossary.ts';
import { ENDED_STATUSES, type DocStatus } from './intent/model.ts';

/**
 * 검색어를 낱말로 나눈다. 소문자로 맞추고 겹친 낱말은 하나로 둔다.
 * 두 글자 이상 낱말이 있으면 한 글자 낱말은 버린다: 거의 모든 문서에 들어 있어 순위를 흐린다.
 */
export function queryWords(input: string): string[] {
  const words = [...new Set(input.toLowerCase().split(/\s+/).filter(Boolean))];
  const long = words.filter(w => [...w].length >= 2);
  return long.length ? long : words;
}

export interface DocHit {
  id: string;
  type: string;
  status: string;
  title: string;
  snippet: string;
  /** 용어집의 말·다른 말로 맞은 경우 그 말. 다른 말로 맞았으면 `말(다른 말)` (본문에는 그 코드 이름이 있다) */
  via?: string[];
  /** 제목·본문에는 없고 검색 별칭으로만 맞은 낱말의 그 별칭. 엉뚱한 별칭을 알아보고 고치게 보인다 */
  alias?: string[];
}

const isAsciiAlnum = (c: string | undefined) => !!c && /[A-Za-z0-9]/.test(c);
const isUpper = (c: string | undefined) => !!c && c >= 'A' && c <= 'Z';
const isLower = (c: string | undefined) => !!c && c >= 'a' && c <= 'z';
const isDigit = (c: string | undefined) => !!c && c >= '0' && c <= '9';

/**
 * text의 i 자리(i-1과 i 사이)가 영문 낱말 경계인가: 영문·숫자가 아닌 글자 옆, 글 끝, camelCase 조각 사이
 * (`fooBar`의 B 앞, `HTTPServer`의 S 앞), 글자와 숫자 사이. 한글은 영문·숫자가 아니라 그 옆은 늘 경계다.
 */
function boundaryAt(text: string, i: number): boolean {
  const a = text[i - 1];
  const b = text[i];
  if (!isAsciiAlnum(a) || !isAsciiAlnum(b)) return true;
  if (isDigit(a) !== isDigit(b)) return true;
  if (isLower(a) && isUpper(b)) return true;
  return isUpper(a) && isUpper(b) && isLower(text[i + 1]);
}

/** 일치의 질: 3 낱말 통째, 2 낱말 앞부분, 1 낱말 안쪽 (`cap`이 `capture` 안), 0 없음 */
export type MatchStrength = 0 | 1 | 2 | 3;

export interface TextMatch {
  strength: MatchStrength;
  /** 가장 좋은 일치의 자리 (없으면 -1) */
  at: number;
  /** 받아들인 일치 수 (cap까지) */
  count: number;
}

/**
 * needle(소문자)이 text에 맞는지와 그 질. 영문·숫자로 시작하거나 끝나는 쪽만 낱말 경계를 본다:
 * 한글은 붙여 쓴 말 안쪽도 찾아야 해 경계를 보지 않는다(DEC-149). 두 글자 이하 영문·숫자 낱말(`es`)은
 * 안쪽 일치가 거의 모든 글에 있어 낱말 통째로 맞을 때만 받는다.
 */
export function matchText(text: string, needle: string, cap = 20): TextMatch {
  const lower = text.toLowerCase();
  // 소문자로 바꾸며 길이가 달라지는 글자(드묾)가 있으면 자리를 맞출 수 없어 소문자 글로 경계를 본다
  const shape = lower.length === text.length ? text : lower;
  const checkStart = isAsciiAlnum(needle[0]);
  const checkEnd = isAsciiAlnum(needle[needle.length - 1]);
  const short = /^[a-z0-9]{1,2}$/.test(needle);
  let strength: MatchStrength = 0;
  let at = -1;
  let count = 0;
  if (!needle) return { strength, at, count };
  for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, i + 1)) {
    const start = !checkStart || boundaryAt(shape, i);
    const end = !checkEnd || boundaryAt(shape, i + needle.length);
    const s: MatchStrength = start && end ? 3 : start ? 2 : 1;
    if (short && s < 3) continue;
    count++;
    if (s > strength) {
      strength = s;
      at = i;
    }
    if (count >= cap && strength === 3) break;
  }
  return { strength, at, count: Math.min(count, cap) };
}

/** 이름 앞뒤가 식별자 글자가 아닌 자리. `run`이 `runTask` 안에서 맞지 않게 한다 */
function identAt(text: string, name: string): number {
  const isIdent = (c: string | undefined) => !!c && /[A-Za-z0-9_$]/.test(c);
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    if (!isIdent(text[at - 1]) && !isIdent(text[at + name.length])) return at;
  }
  return -1;
}

/**
 * 검색 낱말이 가리키는 용어: 말이나 다른 말에 낱말이 맞거나, 낱말에 말이 들어 있는 것.
 * 붙여 쓴 검색어("데이터전처리기")도 용어("전처리기")를 찾게 양쪽을 본다. 두 글자 미만은 넓게 맞아 보지 않는다.
 * 영문은 matchText의 경계 규칙을 따른다(두 글자 이하는 낱말 통째로만).
 */
function termsForWord(glossary: Glossary, word: string): { code: string; term: string }[] {
  if ([...word].length < 2) return [];
  const out: { code: string; term: string }[] = [];
  const hits = (n: string) => [...n].length >= 2 && (matchText(n, word).strength > 0 || matchText(word, n.toLowerCase()).strength > 0);
  for (const [code, e] of Object.entries(glossary)) {
    if (hits(e.term)) out.push({ code, term: e.term });
    else {
      // 다른 말로만 맞았으면 그 말을 붙여, 엉뚱한 다른 말 때문에 넓어진 결과를 알아보게 한다
      const alias = e.aliases?.find(hits);
      if (alias) out.push({ code, term: `${e.term}(${alias})` });
    }
  }
  return out;
}

/**
 * 본문의 맞은 자리 앞뒤를 한 줄로 잘라 [일치]를 표시한다. 맞은 자리가 없으면(제목·별칭만 맞음) 본문 앞부분.
 * 본문의 대괄호([[링크]] 등)는 빼서 화면이 일치 표시로 읽지 않게 한다
 */
function snippetOf(body: string, hit: { at: number; len: number } | null): string {
  const flat = (s: string) => s.replace(/[[\]]/g, '').replace(/\s+/g, ' ');
  if (!hit) return flat(body.slice(0, 80)) + (body.length > 80 ? '…' : '');
  const start = Math.max(0, hit.at - 24);
  const end = Math.min(body.length, hit.at + hit.len + 56);
  return `${start > 0 ? '…' : ''}${flat(body.slice(start, hit.at))}[${flat(body.slice(hit.at, hit.at + hit.len))}]${flat(body.slice(hit.at + hit.len, end))}${end < body.length ? '…' : ''}`;
}

interface DocRow {
  id: string;
  type: string;
  status: string;
  title: string;
  body: string;
  aliases: string | null;
}

/**
 * 낱말 하나의 점수: 일치의 질(경계)이 먼저이고 자리(제목·별칭이 본문보다 앞)가 그다음이다.
 * 통째 제목 7, 통째 본문 6, 앞부분 제목 5, 앞부분 본문 4, 안쪽 제목 3, 안쪽 본문 2. 용어로 넓혀 맞은 것은 2.
 */
const wordScore = (title: MatchStrength, body: MatchStrength) => Math.max(title ? title * 2 + 1 : 0, body * 2);
const VIA_SCORE = 2;

/**
 * 문서 검색. 낱말이 제목·검색 별칭·본문 어디에 들어 있으면(한글은 붙여 쓴 합성어 안쪽도) 맞고, 일부 낱말만 맞아도 보인다.
 * 영문은 낱말 경계로 맞은 것을 앞에 두고, 두 글자 이하 영문은 낱말 통째로만 맞는다(matchText).
 * 낱말이 용어집의 말·다른 말이면 그 코드 이름을 쓴 문서도 맞는다.
 * 순서: 대체·거절된 문서는 뒤로(DEC-051), 그 안에서 검색어 전체가 제목·별칭에 통째로 든 문서 → 맞은 낱말 수
 * → 낱말 점수 합(wordScore) → 본문에 나온 횟수.
 * 뜻으로 찾지는 않는다(NOGO-001). 문서는 많아야 수백 개라 색인 없이 표를 읽어 비교한다.
 */
export function searchDocs(db: Db, query: string, limit = 10, glossary: Glossary = {}): DocHit[] {
  const words = queryWords(query);
  if (!words.length) return [];
  const phrase = query.trim().toLowerCase().replace(/\s+/g, ' ');
  const expansions = new Map(words.map(w => [w, termsForWord(glossary, w)]));
  const rows = db.all<DocRow>('SELECT id, type, status, title, body, aliases FROM intent_docs');
  const scored = [];
  for (const row of rows) {
    const aliases = row.aliases ? (JSON.parse(row.aliases) as string[]) : [];
    const heads = [row.title, ...aliases];
    const headStrength = (needle: string) => Math.max(0, ...heads.map(h => matchText(h, needle).strength)) as MatchStrength;
    let matched = 0, score = 0, times = 0;
    let first: { at: number; len: number } | null = null;
    const via = new Set<string>();
    const byAlias = new Set<string>();
    for (const w of words) {
      const head = headStrength(w);
      const body = matchText(row.body, w);
      if (head && !body.strength && !matchText(row.title, w).strength) {
        const alias = aliases.find(a => matchText(a, w).strength > 0);
        if (alias) byAlias.add(alias);
      }
      if (head || body.strength) {
        matched++;
        score += wordScore(head, body.strength);
        times += body.count;
        if (body.at >= 0) first ??= { at: body.at, len: w.length };
        continue;
      }
      for (const { code, term } of expansions.get(w)!) {
        const at = identAt(row.body, code);
        if (at < 0 && identAt(row.title, code) < 0) continue;
        via.add(term);
        if (at >= 0) first ??= { at, len: code.length };
      }
      if (via.size) {
        matched++;
        score += VIA_SCORE;
      }
    }
    if (!matched) continue;
    const ended = ENDED_STATUSES.includes(row.status as DocStatus) ? 1 : 0;
    const whole = headStrength(phrase) === 3 ? 1 : 0;
    scored.push({ row, key: [ended, -whole, -matched, -score, -times], first, via, byAlias });
  }
  scored.sort((a, b) => {
    for (let i = 0; i < a.key.length; i++) if (a.key[i] !== b.key[i]) return a.key[i]! - b.key[i]!;
    return a.row.title.length - b.row.title.length || a.row.id.localeCompare(b.row.id);
  });
  return scored.slice(0, limit).map(({ row, first, via, byAlias }) => ({
    id: row.id,
    type: row.type,
    status: row.status,
    title: row.title,
    snippet: snippetOf(row.body, first),
    ...(via.size && { via: [...via] }),
    ...(byAlias.size && { alias: [...byAlias] }),
  }));
}

export interface TermHit {
  code: string;
  term: string;
  def: string;
  aliases?: string[];
  /** 말·코드 이름·정의에는 없고 다른 말로만 맞은 낱말의 그 다른 말 */
  byAlias?: string[];
  /** 그 코드의 첫 자리 (API가 채운다). 화면이 누르면 그 코드로 간다 */
  location?: { path: string; symbol: string };
}

/**
 * 용어집 검색: 말·다른 말·코드 이름에 낱말이 맞으면 앞에, 정의에만 맞으면 뒤에 둔다.
 * 일부 낱말만 맞아도 보이고, 맞은 낱말이 많은 것 → 이름에 맞은 수 → 일치의 질 순이다. 맞춤 규칙은 matchText다
 * (`es`가 `BootstrapIngress` 안에서 맞지 않는다).
 */
export function searchGlossary(glossary: Glossary, query: string, limit = 6): TermHit[] {
  const words = queryWords(query);
  if (!words.length) return [];
  const scored = [];
  for (const [code, e] of Object.entries(glossary)) {
    const names = [e.term, code, ...(e.aliases ?? [])];
    let matched = 0, strong = 0, quality = 0;
    const byAlias = new Set<string>();
    const nameHit = (n: string, w: string) => Math.max(matchText(n, w).strength, [...n].length >= 2 ? matchText(w, n.toLowerCase()).strength : 0);
    for (const w of words) {
      if (!nameHit(e.term, w) && !nameHit(code, w) && !matchText(e.def, w).strength) {
        const alias = e.aliases?.find(a => nameHit(a, w) > 0);
        if (alias) byAlias.add(alias);
      }
      const named = Math.max(
        0,
        ...names.map(n => Math.max(matchText(n, w).strength, [...n].length >= 2 ? matchText(w, n.toLowerCase()).strength : 0)),
      );
      const inDef = matchText(e.def, w).strength;
      if (named) strong++;
      if (named || inDef) {
        matched++;
        quality += Math.max(named, inDef);
      }
    }
    if (matched) scored.push({ hit: { code, term: e.term, def: e.def, ...(e.aliases?.length && { aliases: e.aliases }), ...(byAlias.size && { byAlias: [...byAlias] }) }, matched, strong, quality });
  }
  scored.sort((a, b) => b.matched - a.matched || b.strong - a.strong || b.quality - a.quality || a.hit.term.localeCompare(b.hit.term));
  return scored.slice(0, limit).map(s => s.hit);
}

export interface CodeHit {
  path: string;
  /** 심볼이면 이름(Class.method), 파일이면 null */
  symbol: string | null;
  kind: string;
  line: number | null;
  doc: string | null;
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, c => `\\${c}`);

/**
 * 코드 이름 검색: 사람이 함수·파일 이름으로 코드 화면을 찾아가게 한다. 이름에 낱말이 모두 들어간 것만 찾는다
 * (뜻으로 찾지 않는다, NOGO-001). 심볼은 이름이 첫 낱말로 시작하는 것, export된 것, 짧은 이름 순이고 파일은 짧은 경로 순이다.
 * 한 글자 낱말은 거의 모든 이름과 맞아 잡음이라 버린다. 심볼이 많이 맞아도 파일이 밀려나지 않게 파일 자리를 남긴다.
 */
export function searchCode(db: Db, query: string, limit = 8): CodeHit[] {
  const terms = query.split(/\s+/).filter(t => t.length >= 2);
  if (!terms.length) return [];
  const likes = terms.map(t => `%${likeEscape(t)}%`);
  const all = (col: string) => terms.map(() => `${col} LIKE ? ESCAPE '\\'`).join(' AND ');
  const symbols = db.all<CodeHit>(
    `SELECT file AS path, qualified_name AS symbol, kind, start_line AS line, doc FROM symbols
     WHERE ${all('qualified_name')}
     ORDER BY name LIKE ? ESCAPE '\\' DESC, exported DESC, length(qualified_name), file, start_line LIMIT ?`,
    ...likes, `${likeEscape(terms[0]!)}%`, limit,
  );
  const files = db.all<CodeHit>(
    `SELECT path, NULL AS symbol, 'file' AS kind, NULL AS line, NULL AS doc FROM files WHERE ${all('path')} ORDER BY length(path), path LIMIT ?`,
    ...likes, limit,
  );
  const fileRoom = Math.min(files.length, Math.ceil(limit / 3));
  return [...symbols.slice(0, limit - fileRoom), ...files].slice(0, limit);
}

/**
 * 끊긴 연결이 지금 가리켜야 할 곳의 후보 (covers 표기 그대로). 끊김은 대개 이름을 바꾸거나 파일을 옮긴 탓이라
 * 심볼은 같은 파일에서 이름이 비슷한 것과 다른 파일로 옮겨 간 같은 이름을, 파일은 이름이 같은 다른 경로를 찾는다.
 * glob은 대상이 하나로 정해지지 않아 찾지 않는다. 사람이 고를 단서일 뿐이고 자동으로 고치지는 않는다.
 */
export function similarTargets(db: Db, target: string, limit = 3): string[] {
  if (/[*?[\]{}]/.test(target)) return [];
  const at = target.indexOf('#');
  if (at < 0) {
    const base = target.slice(target.lastIndexOf('/') + 1);
    if (base.length < 2) return [];
    return db.all<{ path: string }>(
      `SELECT path FROM files WHERE (path = ? OR path LIKE ? ESCAPE '\\') AND path <> ? ORDER BY length(path), path LIMIT ?`,
      base, `%/${likeEscape(base)}`, target, limit,
    ).map(r => r.path);
  }
  const file = target.slice(0, at);
  const name = target.slice(at + 1);
  // 'Class.method'(TS)와 'Type::method'(Rust) 모두 마지막 조각으로 찾는다
  const last = name.split(/\.|::/).pop() ?? name;
  if (last.length < 3) return [];
  return db.all<{ file: string; qualified_name: string }>(
    `SELECT file, qualified_name FROM symbols
     WHERE (file = ? AND (name LIKE ? ESCAPE '\\' OR (length(name) >= 3 AND instr(lower(?), lower(name)) > 0)))
        OR (qualified_name = ? AND file <> ?)
     GROUP BY file, qualified_name
     ORDER BY qualified_name = ? DESC, file = ? DESC, abs(length(qualified_name) - ?), qualified_name LIMIT ?`,
    file, `%${likeEscape(last)}%`, last, name, file, name, file, name.length, limit,
  ).map(r => `${r.file}#${r.qualified_name}`);
}
