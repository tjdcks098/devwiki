import type { Db } from './db/adapter.ts';
import type { Glossary } from './glossary/glossary.ts';
import { ENDED_STATUSES, type DocStatus } from './intent/model.ts';
import { section } from './render/text.ts';

/** 낱말을 가르는 글자. 이름 안에 쓰는 글자(`.` `:` `/` `#` `-` `+`)로는 가르지 않고, 끝에 붙은 마침표·쌍점만 뗀다 (`C++`, `.devwiki`) */
const MARKS = '\\s()[\\]{}<>"\'`“”‘’«»「」『』,;!?…·';
/** 폴더 이름을 감싼 괄호(`app/(auth)/page.tsx`, `app/[slug]/page.tsx`). 경로가 조각나지 않게 여기서는 가르지 않는다 */
const FOLDER_BRACKET = '(?<=/)[([](?=[\\w.-]+[)\\]]/)|(?<=/[([][\\w.-]+)[)\\]](?=/)';
const SEPARATORS = new RegExp(`(?:(?!${FOLDER_BRACKET})[${MARKS}])+`);
const EDGES = new RegExp(`^[${MARKS}:]+|[${MARKS}.:]+$`, 'g');

/**
 * 검색어를 낱말로 나눈다. 소문자로 맞추고 겹친 낱말은 하나로 둔다. 괄호·따옴표는 낱말이 아니다(`pushRead()` → pushread).
 * 두 글자 이상 낱말이 있으면 한 글자 낱말은 버린다: 거의 모든 문서에 들어 있어 순위를 흐린다.
 */
export function queryWords(input: string): string[] {
  const words = [...new Set(input.toLowerCase().split(SEPARATORS).map(w => w.replace(EDGES, '')).filter(Boolean))];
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
  /** 제목·본문에는 없고 연결(covers)한 코드 이름으로 맞은 낱말의 그 연결 대상 */
  covers?: string[];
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

/** 글과 그 소문자. 낱말마다 글 전체를 다시 바꾸지 않게 한 번 만들어 돌려 쓴다 */
interface Folded {
  text: string;
  lower: string;
}
const fold = (text: string): Folded => ({ text, lower: text.toLowerCase() });

/**
 * needle(소문자)이 text에 맞는지와 그 질. 영문·숫자로 시작하거나 끝나는 쪽만 낱말 경계를 본다:
 * 한글은 붙여 쓴 말 안쪽도 찾아야 해 경계를 보지 않는다(DEC-149). 두 글자 이하 영문·숫자 낱말(`es`)은
 * 안쪽 일치가 거의 모든 글에 있어 낱말 통째로 맞을 때만 받는다.
 */
export function matchText(source: string | Folded, needle: string, cap = 20): TextMatch {
  const { text, lower } = typeof source === 'string' ? fold(source) : source;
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

/** 한글 낱말 끝에서 떼어 볼 조사와 흔한 어미. 형태소 분석이 아니라 글자만 본다 */
const ENDINGS = (
  '으로부터 에서는 에서도 이라도 으로는 으로도 까지는 부터는 하려면 했더니 에서 에게 한테 으로 까지 부터 처럼 보다 마다 밖에 이나 이랑 하고 라고 이고 ' +
  '하는 하면 하게 하지 해서 한다 하기 하나 되는 되면 된다 되나 되게 려면 으면 더니 는데 은 는 이 가 을 를 에 의 와 과 도 로 만 나 랑 들 면 다'
).split(' ').sort((a, b) => b.length - a.length);

interface QueryWord {
  /** 맞춰 볼 꼴: 친 그대로가 처음이고, 그다음 조사·어미를 뗀 것 (두 글자 이상 남을 때만) */
  forms: string[];
  /** 꼴마다 띄어쓰기만 다른 것(`검토탭` ↔ "검토 탭")을 찾는 식. 세 글자 이상 한글이 아니면 없다 */
  spaced: (RegExp | undefined)[];
}

/** 띄어쓰기만 다른 꼴 뒤에 올 수 있는 것. 다른 말의 앞 글자를 끌어오지 않게 한다 (`결정문`이 "결정 문서"에 맞음) */
const WORD_END = `(?![가-힣])|(?=${ENDINGS.join('|')})`;

function queryWord(word: string, isNoun = false): QueryWord {
  const forms = [word, ...ENDINGS.filter(e => !isNoun && word.endsWith(e) && [...word].length - e.length >= 2).map(e => word.slice(0, -e.length))];
  return { forms, spaced: forms.map(f => (/^[가-힣]{3,}$/.test(f) ? new RegExp(`${[...f].join('\\s?')}(?:${WORD_END})`, 'g') : undefined)) };
}

/**
 * 끝이 조사 같아도 통째로 이름씨인 말인가: 뒤에 조사가 또 붙은 곳("재시도를")이 위키에 있다.
 * 이런 말까지 떼면 "재시"가 제목에 든 문서(재시작)가 재시도를 다룬 문서를 이긴다. `들`·`만` 뒤에는 조사가 늘 붙으므로 뺀다
 */
function usedAsNoun(word: string, docs: readonly (readonly Folded[])[]): boolean {
  if (!/^[가-힣]{3,}$/.test(word) || /[들만]$/.test(word) || !ENDINGS.some(e => word.endsWith(e))) return false;
  const withParticle = new RegExp(`${word}[를을이가](?![가-힣])`);
  return docs.some(texts => texts.some(x => withParticle.test(x.lower)));
}

interface WordMatch extends TextMatch {
  /** 글에서 실제로 맞은 글자 (소문자) */
  needle: string;
  /** 맞은 꼴의 차례 (QueryWord.forms). 0이면 친 그대로, 안 맞았으면 -1 */
  form: number;
}

/** 낱말이 글에 맞는지: 친 그대로 → 조사를 뗀 꼴 → 띄어쓰기만 다른 꼴 순으로 처음 맞은 것 */
function matchWord(source: Folded, { forms, spaced }: QueryWord): WordMatch {
  for (const [form, needle] of forms.entries()) {
    const m = matchText(source, needle);
    if (m.strength) return { ...m, needle, form };
  }
  for (const [form, pattern] of spaced.entries()) {
    const all = pattern && source.lower.match(pattern);
    if (all) return { strength: 3, at: source.lower.indexOf(all[0]), count: all.length, needle: all[0], form };
  }
  return { strength: 0, at: -1, count: 0, needle: '', form: -1 };
}

/** 낱말이 이보다 많은 긴 글에서는 붙여 쓴 말을 가르지 않는다. 하나쯤 놓쳐도 되고, 가를 자리마다 모든 문서를 봐 느리다 */
const SPLIT_WORDS_MAX = 40;
/** 이보다 긴 덩어리는 붙여 쓴 두 낱말이 아니라 붙여 넣은 글이다. 가를 자리와 맞춰 볼 식이 함께 길어져 천 글자면 십 초가 넘는다 */
const SPLIT_CHARS_MAX = 16;

/**
 * 위키 어디에도 없는 붙여 쓴 한글 낱말(`설치방법`)을 둘로 가른다. 두 쪽이 함께 든 문서가 가장 많은 자리를 고른다.
 * 두 쪽이 다 위키에 있는 자리가 없으면 빈 목록.
 * 영문 낱말 안에서는 가르지 않는다: 위키에 없는 `webpack을`이 web과 pack으로 나뉘어 엉뚱한 문서를 찾는다.
 */
function splitJoined(word: string, docs: readonly (readonly Folded[])[]): string[] {
  const chars = [...word];
  if (chars.length < 4 || chars.length > SPLIT_CHARS_MAX || !/^[\w.가-힣-]*$/.test(word)) return [];
  const inDocs = (part: string) => {
    const w = queryWord(part);
    return docs.map(texts => texts.some(x => matchWord(x, w).strength > 0));
  };
  let best: string[] = [];
  let most = -1;
  for (let i = 2; i <= chars.length - 2; i++) {
    if (!/[가-힣][\w가-힣]|\w[가-힣]/.test(chars[i - 1]! + chars[i]!)) continue;
    const pair = [chars.slice(0, i).join(''), chars.slice(i).join('')];
    const left = inDocs(pair[0]!);
    if (!left.includes(true)) continue;
    const right = inDocs(pair[1]!);
    if (!right.includes(true)) continue;
    const both = left.filter((x, n) => x && right[n]).length;
    if (both > most) [best, most] = [pair, both];
  }
  return best;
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
function termsForWord(glossary: Glossary, forms: readonly string[]): { code: string; term: string }[] {
  const word = forms[0]!;
  if ([...word].length < 2) return [];
  const out: { code: string; term: string }[] = [];
  const hits = (n: string) => [...n].length >= 2 && (forms.some(f => matchText(n, f).strength > 0) || matchText(word, n.toLowerCase()).strength > 0);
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

const SNIPPET_BEFORE = 24;
const SNIPPET_AFTER = 56;

/** needle이 text에 맞는 자리들 (matchText와 같은 규칙) */
function spotsOf(text: string, needle: string): { at: number; len: number }[] {
  const out: { at: number; len: number }[] = [];
  const lower = text.toLowerCase();
  for (let i = lower.indexOf(needle); needle && i >= 0; i = lower.indexOf(needle, i + needle.length)) {
    // 앞뒤 한 글자씩 붙여 봐야 낱말 경계를 안다
    const from = Math.max(0, i - 1);
    if (matchText(text.slice(from, i + needle.length + 2), needle).at === i - from) out.push({ at: i, len: needle.length });
  }
  return out;
}

/**
 * 찾은 낱말이 가장 여럿 모인 자리를 한 줄로 잘라 [일치]를 표시한다. 본문에 맞은 자리가 없으면(제목·별칭만 맞음) 본문 앞부분.
 * 기각된 대안 절은 다른 곳에 맞은 자리가 없을 때만 쓴다: 버린 방안이 그 문서의 규칙처럼 읽힌다.
 * 본문 첫머리의 제목 줄은 결과에 제목이 따로 나오므로 뺀다. 본문의 대괄호([[링크]] 등)는 빼서 화면이 일치 표시로 읽지 않게 한다
 */
function snippetOf(source: string, needles: readonly string[]): string {
  const flat = (s: string) => s.replace(/[[\]]/g, '').replace(/\s+/g, ' ');
  const body = source.replace(/^\s*# .*(\r?\n)+/, '');
  const all = needles.flatMap((n, word) => spotsOf(body, n).map(s => ({ ...s, word }))).sort((a, b) => a.at - b.at || b.len - a.len);
  const rejected = section(body, 'rejected');
  const from = rejected ? body.indexOf(rejected) : -1;
  const kept = from < 0 ? all : all.filter(s => s.at < from || s.at >= from + rejected!.length);
  const spots = kept.length ? kept : all;
  if (!spots.length) return flat(body.slice(0, SNIPPET_BEFORE + SNIPPET_AFTER)) + (body.length > SNIPPET_BEFORE + SNIPPET_AFTER ? '…' : '');
  const within = (first: { at: number; len: number }) => spots.filter(s => s.at >= first.at && s.at + s.len <= first.at + first.len + SNIPPET_AFTER);
  let best = spots[0]!;
  let most = 0;
  for (const s of spots) {
    const words = new Set(within(s).map(x => x.word)).size;
    if (words > most) [best, most] = [s, words];
    if (most === needles.length) break;
  }
  const start = Math.max(0, best.at - SNIPPET_BEFORE);
  const end = Math.min(body.length, best.at + best.len + SNIPPET_AFTER);
  let out = start > 0 ? '…' : '';
  let pos = start;
  for (const s of within(best)) {
    if (s.at < pos) continue;
    out += `${flat(body.slice(pos, s.at))}[${flat(body.slice(s.at, s.at + s.len))}]`;
    pos = s.at + s.len;
  }
  return `${out}${flat(body.slice(pos, end))}${end < body.length ? '…' : ''}`;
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
 * 한 낱말로 찾을 때 그 낱말의 점수: 일치의 질(경계)이 먼저이고 자리(제목·별칭이 본문보다 앞)가 그다음이다.
 * 통째 제목 7, 통째 본문 6, 앞부분 제목 5, 앞부분 본문 4, 안쪽 제목 3, 안쪽 본문 2. 용어로 넓혀 맞은 것은 2.
 */
const wordScore = (title: MatchStrength, body: MatchStrength) => Math.max(title ? title * 2 + 1 : 0, body * 2);
const VIA_SCORE = 2;

/**
 * 여러 낱말로 찾을 때 낱말 하나가 문서에 맞은 양: 제목·별칭·연결로 맞은 몫, 본문에 나온 횟수(긴 문서일수록 줄인다), 용어로 맞은 몫의 합.
 * 경계에 덜 맞은 영문(안쪽·앞부분)은 통째보다 훨씬 가볍다(DEC-150).
 */
const QUALITY = [0, 0.05, 0.15, 1] as const;
const HEAD_AMOUNT = 4;
const VIA_AMOUNT = 0.5;
/** 한 낱말을 되풀이한 문서가 여러 낱말이 맞은 문서를 이기지 못하게 1 아래로 누른다 */
const saturate = (amount: number) => amount / (amount + 1.2);
/** 드문 정도: 거의 모든 문서에 있는 말은 0에 가깝고, 몇 문서에만 있는 말이 순위를 정한다 */
const rarity = (docs: number, total: number) => Math.log(1 + (total - docs + 0.5) / (docs + 0.5));

/**
 * 연결 대상이 이 이름이면 결과에 보일 표기. 경로나 심볼의 뒤쪽 조각이 통째로 같을 때만 맞는다(`login` → AuthService.login).
 * 파일 이름으로 맞으면 그 파일의 심볼 연결 여럿을 경로 하나로 모은다.
 */
function coverNamed(target: string, name: string): string | undefined {
  const [path, symbol] = target.split('#') as [string, string?];
  const ends = (whole: string, ...marks: string[]) => {
    const lower = whole.toLowerCase();
    return lower === name || marks.some(m => lower.endsWith(m + name));
  };
  if (ends(path, '/')) return path;
  return symbol && (ends(symbol, '.', '::') || ends(target, '/')) ? target : undefined;
}

/** 끝의 번호. 숫자 앞에서만 시작해 숫자가 길게 이어진 ID에서 되짚지 않는다 */
const END_DIGITS = /(?<!\d)\d+$/;

/**
 * 검색어 전체가 문서 번호 모양이면 그 번호에 맞는 정도: 그 문서면 2, 앞부분이면 1(`DEC-18` → DEC-180…), 아니면 0.
 * 대소문자·줄표·띄어쓰기와 앞의 0은 보지 않는다(`DEC-44` → DEC-044). 숫자만 치면 번호가 꼭 같은 문서만 맞는다(`44` → DEC-044, TOPIC-044)
 */
function idMatch(phrase: string, id: string): 0 | 1 | 2 {
  const asked = /^([a-z]+)?(\d+)$/.exec(phrase.replace(/[\s-]/g, ''));
  if (!asked) return 0;
  const compact = id.toLowerCase().replace(/-/g, '');
  if (!asked[1]) return Number(END_DIGITS.exec(compact)?.[0] ?? NaN) === Number(asked[2]) ? 2 : 0;
  // 0으로 시작해 친 것(`DEC-01`)은 번호를 치는 중이라 앞부분으로만 본다
  const same = compact === asked[0] || (!asked[2]!.startsWith('0') && compact.replace(END_DIGITS, '') === asked[1] && Number(END_DIGITS.exec(compact)?.[0] ?? NaN) === Number(asked[2]));
  return same ? 2 : compact.startsWith(asked[0]) ? 1 : 0;
}

/**
 * 문서 검색. 낱말이 제목·검색 별칭·본문 어디에 들어 있으면(한글은 붙여 쓴 합성어 안쪽도) 맞고, 일부 낱말만 맞아도 보인다.
 * 조사가 붙거나 띄어쓰기만 다른 낱말도 맞고(matchWord), 어디에도 없는 붙여 쓴 낱말은 둘로 갈라 찾는다(splitJoined).
 * 영문은 낱말 경계로 맞은 것을 앞에 두고, 두 글자 이하 영문은 낱말 통째로만 맞는다(matchText).
 * 낱말이 용어집의 말·다른 말이면 그 코드 이름을 쓴 문서도, 코드 이름이면 그 코드에 연결(covers)한 문서도 맞는다(연결은 제목처럼 친다).
 * 검색어 전체가 문서 번호면 그 번호의 문서도 맞는다(idMatch).
 * 순서: 대체·거절된 문서는 뒤로(DEC-051), 그 안에서 검색어 전체가 제목·별칭에 통째로 든 문서 → 번호가 맞은 문서(번호 순). 그다음은
 * 위키에 있는 낱말이 하나면 낱말 점수(wordScore) → 친 그대로 맞은 것 → 본문에 나온 횟수, 둘 이상이면 낱말마다 드문 정도 × 맞은 양의 합이다.
 * 하나일 때는 드문 정도로 가를 것이 없고, 문서 길이로 나누면 긴 주제 페이지만 뒤로 밀린다.
 * 뜻으로 찾지는 않는다(NOGO-001). 문서는 많아야 수백 개라 색인 없이 표를 읽어 비교한다.
 */
export function searchDocs(db: Db, query: string, limit = 10, glossary: Glossary = {}): DocHit[] {
  const asked = queryWords(query);
  if (!asked.length) return [];
  const phrase = query.toLowerCase().replace(EDGES, '').replace(/\s+/g, ' ');
  const docs = db.all<DocRow>('SELECT id, type, status, title, body, aliases FROM intent_docs').map(row => {
    const aliases = row.aliases ? (JSON.parse(row.aliases) as string[]) : [];
    return { row, aliases, heads: [row.title, ...aliases].map(fold), body: fold(row.body), covers: [] as string[] };
  });
  const byDoc = new Map(docs.map(d => [d.row.id, d]));
  const links = db.all<{ doc_id: string; target: string }>("SELECT doc_id, target FROM links WHERE source = 'covers' AND target_kind IN ('symbol', 'file')");
  for (const l of links) byDoc.get(l.doc_id)?.covers.push(l.target);
  const averageLength = docs.reduce((n, d) => n + d.row.body.length, 0) / docs.length || 1;

  const texts = docs.map(d => [...d.heads, d.body]);
  const lookUp = (word: string) => {
    const asWord = queryWord(word, usedAsNoun(word, texts));
    const { forms } = asWord;
    const terms = termsForWord(glossary, forms);
    const found = docs.map(d => {
      const heads = d.heads.map(h => matchWord(h, asWord));
      const head = heads.reduce((a, b) => (b.strength > a.strength ? b : a));
      const body = matchWord(d.body, asWord);
      const inText = head.strength > 0 || body.strength > 0;
      const linked = forms.map(f => d.covers.flatMap(c => coverNamed(c, f.replaceAll('\\', '/')) ?? []));
      const via = inText ? [] : terms.map(x => ({ ...x, at: identAt(d.row.body, x.code) })).filter(x => x.at >= 0 || identAt(d.row.title, x.code) >= 0);
      const alias = head.strength && !body.strength && !heads[0]!.strength ? d.aliases[heads.indexOf(head) - 1] : undefined;
      // 얼마나 친 그대로 맞았나: 맞은 꼴의 차례, 용어로만 맞았으면 그 뒤, 안 맞았으면 -1
      const direct = [head.form, body.form, linked.findIndex(x => x.length > 0)].filter(form => form >= 0);
      return { head, body, inText, covers: linked.flat(), via, alias, form: direct.length ? Math.min(...direct) : via.length ? forms.length : -1 };
    });
    // 그만큼 그대로 맞은 문서만 세어, 조사를 뗀 흔한 꼴이 친 그대로의 드문 낱말을 흔한 말로 만들지 않게 한다
    const weights = Array.from({ length: forms.length + 1 }, (_, form) => rarity(found.filter(f => f.form >= 0 && f.form <= form).length, docs.length));
    return { found, weights, any: found.some(f => f.form >= 0) };
  };
  const words = asked
    .flatMap(w => {
      const whole = lookUp(w);
      return whole.any || asked.length > SPLIT_WORDS_MAX ? [whole] : splitJoined(w, texts).map(lookUp);
    })
    .filter(w => w.any);

  const scored = [];
  for (const [n, { row, heads }] of docs.entries()) {
    const byId = idMatch(phrase, row.id);
    const found = words.map(w => ({ ...w.found[n]!, weight: w.weights[w.found[n]!.form] ?? 0 })).filter(f => f.form >= 0);
    if (!found.length && !byId) continue;
    let rank = [0];
    if (words.length > 1) {
      const length = 0.5 + (0.5 * row.body.length) / averageLength;
      const amount = (f: (typeof found)[number]) => HEAD_AMOUNT * QUALITY[f.covers.length ? 3 : f.head.strength] + (QUALITY[f.body.strength] * f.body.count) / length + (f.via.length ? VIA_AMOUNT : 0);
      rank = [-found.reduce((sum, f) => sum + f.weight * saturate(amount(f)), 0)];
    } else if (found[0]) {
      const [f] = found;
      rank = [-(wordScore(f.covers.length ? 3 : f.head.strength, f.body.strength) || VIA_SCORE), f.form, -f.body.count];
    }
    const ended = ENDED_STATUSES.includes(row.status as DocStatus) ? 1 : 0;
    const whole = heads.some(h => matchText(h, phrase).strength === 3) ? 1 : 0;
    scored.push({
      row,
      key: [ended, -whole, -byId, byId ? Number(END_DIGITS.exec(row.id)?.[0] ?? 0) : 0, ...rank],
      byId,
      needles: found.flatMap(f => [...(f.body.at >= 0 ? [f.body.needle] : []), ...f.via.filter(v => v.at >= 0).map(v => v.code.toLowerCase())]),
      via: new Set(found.flatMap(f => f.via.map(v => v.term))),
      byAlias: new Set(found.flatMap(f => f.alias ?? [])),
      byCovers: new Set(found.flatMap(f => (f.inText ? [] : f.covers))),
    });
  }
  scored.sort((a, b) => {
    for (let i = 0; i < a.key.length; i++) if (a.key[i] !== b.key[i]) return a.key[i]! - b.key[i]!;
    return a.row.title.length - b.row.title.length || a.row.id.localeCompare(b.row.id);
  });
  const shown = scored.slice(0, limit);
  // 번호로 콕 집어 찾은 문서는 대체돼서 뒤로 갔어도 개수 제한에 잘리지 않는다
  const cut = scored.slice(limit).filter(x => x.byId === 2);
  if (cut.length) shown.splice(Math.max(0, limit - cut.length), cut.length, ...cut.slice(0, limit));
  return shown.map(({ row, needles, via, byAlias, byCovers }) => ({
    id: row.id,
    type: row.type,
    status: row.status,
    title: row.title,
    snippet: snippetOf(row.body, needles),
    ...(via.size && { via: [...via] }),
    ...(byAlias.size && { alias: [...byAlias] }),
    ...(byCovers.size && { covers: [...byCovers] }),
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
  const asked = query.replace(EDGES, '');
  // 위키가 쓰는 `경로#심볼` 표기를 그대로 붙여 넣은 경우: 그 파일 안의 그 심볼만 찾는다
  const target = /^([^\s#]+)#([^\s#]+)$/.exec(asked);
  if (target) {
    return db.all<CodeHit>(
      `SELECT file AS path, qualified_name AS symbol, kind, start_line AS line, doc FROM symbols
       WHERE file LIKE ? ESCAPE '\\' AND qualified_name LIKE ? ESCAPE '\\'
       ORDER BY qualified_name = ? DESC, length(qualified_name), file, start_line LIMIT ?`,
      `%${likeEscape(target[1]!)}`, `%${likeEscape(target[2]!)}%`, target[2]!, limit,
    );
  }
  const terms = asked.split(SEPARATORS).filter(t => t.length >= 2);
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

/** 요청·보고서 하나. 문서가 아니라 제목(요청은 받은 글)과 번호로만 찾는다 */
export interface RecordHit {
  kind: 'request' | 'report';
  id: string;
  title: string;
  /** 요청만: 열림·완료·보류 */
  status?: string;
  /** 받은·쓴 시각 (ISO) */
  at: string;
}

/** 요청·보고서 검색: 번호가 맞거나 낱말이 모두 제목에 든 것. 번호가 맞은 것 → 열린 요청 → 최근 것 순이다 */
export function searchRecords(records: readonly RecordHit[], query: string, limit = 5): RecordHit[] {
  const words = queryWords(query);
  if (!words.length) return [];
  return records
    .map(r => ({ r, byId: idMatch(query.toLowerCase().replace(EDGES, ''), r.id), all: words.every(w => matchText(r.title, w).strength > 0) }))
    .filter(x => x.byId || x.all)
    .sort((a, b) => b.byId - a.byId || Number(b.r.status === 'open') - Number(a.r.status === 'open') || b.r.at.localeCompare(a.r.at))
    .slice(0, limit)
    .map(x => x.r);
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
     ORDER BY qualified_name = ? DESC, file = ? AND name = ? DESC, file = ? DESC, abs(length(qualified_name) - ?), qualified_name LIMIT ?`,
    file, `%${likeEscape(last)}%`, last, name, file, name, file, last, file, name.length, limit,
  ).map(r => `${r.file}#${r.qualified_name}`);
}
