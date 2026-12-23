// 본문에서 링크를 읽는다: 문서 사이 링크([[ID]], [[제목]])와 주제 페이지의 코드 링크 (PLAN.md §13.3, DEC-033).
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Db } from '../db/adapter.ts';
import { BROAD_COVER_SYMBOLS, coversPath } from '../link/links.ts';
import { ACTIVE_STATUSES, ENDED_STATUSES, NARRATIVE_TYPES_SQL, type CoverTarget, type IntentDoc } from '../intent/model.ts';
import type { DocWarning } from '../intent/parse.ts';
import { dirOf, stemOf } from '../code/languages/paths.ts';
import { isIndexExcluded } from '../code/indexer.ts';
import { enclosingSymbol, lastSegment } from '../code/usages.ts';
import { isCodeName } from '../glossary/glossary.ts';

/** 펜스 코드 블록을 빈 줄로 바꾼 본문. 예시 코드 안의 [[..]]나 경로는 링크가 아니다. */
export function stripFences(body: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of body.split(/\r?\n/)) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length) fence = null;
      out.push('');
    } else if (m) {
      fence = m[1]!;
      out.push('');
    } else {
      out.push(line);
    }
  }
  return out.join('\n');
}

const INLINE_CODE = /`([^`\n]+)`/g;
/** [[대상]], [[대상|보이는 글자]], [[대상#절]] */
const WIKI_LINK = /\[\[([^[\]\n|]+)(?:\|[^[\]\n]*)?\]\]/g;
/**
 * 앞의 '!'까지 잡아 이미지(![..](..))를 가려낸다. 글자 칸의 '['와 주소 길이를 막지 않으면 여는 괄호마다 뒤를 끝까지 훑어,
 * '['만 늘어놓은 300KB 문서 하나에 동기화가 끝나지 않는다
 */
const MD_LINK = /(!?)\[[^[\]\n]*\]\(([^)\s]{1,2000})(?:\s+"[^"]*")?\)/g;
const PATH_LIKE = /^[\p{L}\p{N}_.\-/]+(?:#[^\s#]+)?$/u;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** [[대상#절]]에서 문서 부분. 절은 화면에서 그 제목으로 옮겨 갈 때만 쓴다 */
export function refDocPart(target: string): string {
  const hash = target.indexOf('#');
  return (hash < 0 ? target : target.slice(0, hash)).trim();
}

/** 본문의 [[..]] 대상들 (문서 부분만, 처음 나온 순서, 중복 없이). 코드 블록과 인라인 코드 안은 건너뛴다. */
export function extractDocRefs(body: string): string[] {
  // 맨 앞 '# 제목' 줄은 문서 제목이라 링크로 보지 않는다 (제목에 [[ID#절|글자]] 같은 표기가 들어가도 깨진 링크가 되지 않게).
  const text = stripFences(body).replace(/^\s*#[ \t][^\n]*/, '').replace(INLINE_CODE, '');
  const seen = new Set<string>();
  for (const m of text.matchAll(WIKI_LINK)) {
    const target = refDocPart(m[1]!);
    if (target) seen.add(target);
  }
  return [...seen];
}

/** 글에 적힌 문서 번호. 앞글자를 줄여 이어 적은 번호(DEC-173~175, REQ-130·131)도 받는다 (ui/markdown.tsx의 MENTION과 같게 둔다) */
const MENTION = /(?<![\w/-])([A-Z]{2,6}-)(\d{3,})((?:[·~]\d{3,})*)(?![\w-])/g;

/** 본문에 [[ ]] 없이 그냥 적힌 문서 번호들 (DEC-020). 화면에서 눌러 가게 하는 데만 쓰고, 문서 사이 링크로 세지는 않는다 */
export function extractMentions(body: string): string[] {
  const text = stripFences(body).replace(INLINE_CODE, '').replace(WIKI_LINK, '');
  // 자릿수가 다르면 이어 적은 번호가 아니다 (DEC-020·2026년)
  const ids = [...text.matchAll(MENTION)].flatMap(([, prefix, first, rest]) => [first!, ...rest!.split(/[·~]/).filter(n => n.length === first!.length)].map(n => prefix! + n));
  return [...new Set(ids)];
}

const normalizeTitle = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * [[..]] 대상을 문서 ID로 바꾼다. ID가 먼저이고(대소문자 무시), 아니면 제목이 같은 문서다.
 * 제목이 여러 문서와 맞으면 승인·미결 문서 하나로 좁혀 보고, 그래도 하나가 아니면 찾지 못한 것으로 둔다(엉뚱한 문서로 잇지 않는다).
 */
export function resolveRef(target: string, docs: readonly IntentDoc[]): string | null {
  const key = normalizeTitle(target);
  const byId = docs.find(d => d.id.toLowerCase() === key);
  if (byId) return byId.id;
  const titled = docs.filter(d => normalizeTitle(d.title) === key);
  if (titled.length === 1) return titled[0]!.id;
  const active = titled.filter(d => ACTIVE_STATUSES.includes(d.status));
  return active.length === 1 ? active[0]!.id : null;
}

export interface CodeMention {
  /** 저장소 루트 기준 '/' 표기 */
  path: string;
  /** '#' 뒤 (심볼 이름이나 줄 번호 등) */
  fragment: string | null;
}

/**
 * 본문의 코드 경로 후보. 인덱스에 있는지는 보지 않는다 (bodyCovers가 거른다).
 * - 인라인 코드 안의 경로: 저장소 루트 기준 (`src/a.ts`, `src/a.ts#Name`)
 * - Markdown 링크: 문서 위치 기준 상대 경로 ([a](../../src/a.ts)). '/'로 시작하면 루트 기준. URL과 문서 안 앵커는 뺀다.
 * - 이미지(![a](shot.png))는 뺀다. 스크린샷이 바뀌었다고 서술을 다시 확인하라고 알릴 일은 아니다.
 */
export function extractCodeMentions(body: string, docPath: string): CodeMention[] {
  const text = stripFences(body);
  const out = new Map<string, CodeMention>();
  const add = (raw: string, base: string | null) => {
    const hash = raw.indexOf('#');
    const pathPart = hash < 0 ? raw : raw.slice(0, hash);
    const fragment = hash < 0 ? null : raw.slice(hash + 1) || null;
    if (!pathPart) return;
    const joined = pathPart.startsWith('/') || base === null ? pathPart.replace(/^\/+/, '') : posix.join(base, pathPart);
    const path = posix.normalize(joined).replace(/^\.\//, '');
    if (!path || path === '.' || path.startsWith('../')) return;
    out.set(`${path}#${fragment ?? ''}`, { path, fragment });
  };
  for (const m of text.matchAll(INLINE_CODE)) {
    const raw = m[1]!.trim();
    if (PATH_LIKE.test(raw)) add(raw, null);
  }
  for (const m of text.replace(INLINE_CODE, '').matchAll(MD_LINK)) {
    if (m[1]) continue;
    let target = m[2]!;
    if (URL_SCHEME.test(target) || target.startsWith('#')) continue;
    try {
      target = decodeURI(target);
    } catch {
      // 잘못된 퍼센트 인코딩은 적힌 그대로 쓴다
    }
    add(target, posix.dirname(docPath));
  }
  return [...out.values()];
}

/**
 * 주제 페이지 본문의 코드 링크 (DEC-033). 처음에는 인덱스에 실제로 있는 파일만 연결로 삼는다.
 * '#' 뒤가 그 파일의 심볼 이름과 정확히 같으면 심볼 연결, 아니면(줄 번호 등) 파일 연결이다. 이름만으로 심볼을 추정하지 않는다.
 * 한 번 연결된 대상은 검토 기록(known: 이 문서의 reviews 키)이 기억한다. 그래서 파일이나 심볼이 지워져도 본문에 남아 있으면
 * 연결을 유지해 broken으로 드러낸다. 한 번도 연결된 적 없는 없는 경로(지난 일을 적은 경로 등)는 연결로 보지 않는다.
 * 색인 제외 경로(설정 exclude, 파일 폴백의 지시 파일)는 연결된 적이 있어도 연결로 보지 않는다.
 */
export function bodyCovers(db: Db, doc: IntentDoc, known: ReadonlySet<string> = new Set()): CoverTarget[] {
  if (doc.type !== 'topic') return [];
  const out = new Map<string, CoverTarget>();
  const add = (cover: CoverTarget) => out.set(cover.key, cover);
  for (const m of extractCodeMentions(doc.body, doc.path)) {
    const symbolKey = m.fragment !== null ? `${m.path}#${m.fragment}` : null;
    const fileExists = db.get<{ x: number }>('SELECT 1 AS x FROM files WHERE path = ?', m.path) !== undefined;
    const symbolExists =
      fileExists &&
      m.fragment !== null &&
      db.get<{ x: number }>('SELECT 1 AS x FROM link_names WHERE file = ? AND name = ? LIMIT 1', m.path, m.fragment) !== undefined;
    // 색인에서 뺀 파일은 지워진 것이 아니다. 예전 연결 기록이 있어도 끊김으로 드러내지 않고 연결에서 뺀다
    if (!fileExists && isIndexExcluded(db, m.path)) continue;
    if (symbolKey && (symbolExists || known.has(symbolKey))) add({ kind: 'symbol', key: symbolKey });
    else if (fileExists || known.has(m.path)) add({ kind: 'file', key: m.path });
  }
  return [...out.values()];
}

/**
 * 본문이 값을 인용한 상수 이름: `CAMP_RANGE`, `life::CAMP_RANGE`, `Camp::CAMP_RANGE`, `Camp.CAMP_RANGE`.
 * 밑줄이 하나 이상 있는 대문자 이름만 본다. API·GUI 같은 약어를 상수로 읽지 않기 위해서다.
 * 색인의 대문자 상수꼴(typescript.ts의 CONST_NAME)보다 좁다.
 */
const CONST_REF = /^(?:([A-Za-z_][A-Za-z0-9_]*)(::|\.))*([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)$/;

/**
 * 대문자 이름이 아닌 상수: C++의 `kMaxFires`, C#·Go의 `MaxLines`·`Order.MaxLines`. 타입·함수·컴포넌트 이름과 꼴이 같으므로
 * 숫자로 정한 상수 하나와만 맞을 때 잇고, 못 이어도 경고하지 않는다 (없는 이름은 codeNames.ts가 알린다)
 */
const PLAIN_CONST_REF = /^(?:([A-Za-z_][A-Za-z0-9_]*)(::|\.))*((?:k[A-Z]|[A-Z][a-z0-9])[A-Za-z0-9_]*)$/;

/** 시그니처가 이 이름의 값을 숫자로 적었는가: 'const int MaxLines = 100, …', 'kArr[2] = {1, 2}', '#define kCap 256' */
const declaresNumber = (signature: string | null, name: string) => new RegExp(`\\b${name}\\b(?:[^=({,;]*=\\s*|\\s*[({]|\\s+)[({\\s]*[-+]?\\.?\\d`).test(signature ?? '');

export interface ConstMention {
  name: string;
  /** `mod::NAME`·`Type.NAME`의 바로 앞 조각. 같은 이름이 여럿일 때 고르는 단서다 */
  scope: string | null;
  /** 점으로 적었다. enum 값(OrderStatus.NOT_FOUND)도 이렇게 적으므로, 앞 조각에 맞는 상수가 없으면 이름만 같은 것으로 잇지 않는다 */
  dotted?: true;
}

function constMentions(body: string, shape: RegExp): ConstMention[] {
  const out = new Map<string, ConstMention>();
  for (const m of stripFences(body).matchAll(INLINE_CODE)) {
    const raw = m[1]!.trim();
    const c = isCodeName(raw) ? shape.exec(raw) : null;
    if (c) out.set(`${c[1] ?? ''}${c[2] ?? ''}${c[3]}`, { name: c[3]!, scope: c[1] ?? null, ...(c[2] === '.' && { dotted: true as const }) });
  }
  return [...out.values()];
}

export const extractConstMentions = (body: string): ConstMention[] => constMentions(body, CONST_REF);

/**
 * 이름이 같은 심볼('파일#이름') 가운데 적힌 앞 조각이 그 타입이나 모듈·폴더인 것. 하나도 없으면 '::'는 색인에 없는 이름 공간일 수 있어 모두 두고,
 * 점으로 적은 것은 비운다: enum 값이나 남의 타입('int.MaxValue')이 이름만 같은 상수로 이어지지 않게
 */
function inScope(keys: readonly string[], { scope, dotted }: ConstMention): string[] {
  const scoped = keys.filter(key => {
    const [file, qn] = key.split('#') as [string, string];
    return scope !== null && (qn.startsWith(`${scope}::`) || qn.split(/::|\./).at(-2) === scope || stemOf(file) === scope || dirOf(file).split('/').includes(scope));
  });
  return scoped.length || dotted ? scoped : [...keys];
}

/** 본문의 대문자 아닌 상수 이름(PLAIN_CONST_REF)이 가리키는 심볼 */
function plainConstCovers(db: Db, doc: IntentDoc, known: ReadonlySet<string>): CoverTarget[] {
  const mentions = constMentions(doc.body, PLAIN_CONST_REF);
  if (!mentions.length) return [];
  const rows = db.all<{ file: string; name: string; qualified_name: string; kind: string; signature: string | null }>(
    'SELECT DISTINCT file, name, qualified_name, kind, signature FROM symbols WHERE name IN (SELECT value FROM json_each(?))',
    JSON.stringify([...new Set(mentions.map(m => m.name))]),
  );
  const keyOf = (r: (typeof rows)[number]) => `${r.file}#${r.qualified_name}`;
  // known에는 covers·본문 링크로 걸던 것도 있다. 사람이 뺀 연결이 값 인용으로 되살아나지 않게 가린다
  const written = new Set(db.all<{ target: string }>("SELECT target FROM links WHERE doc_id = ? AND source <> 'value'", doc.id).map(l => l.target));
  return mentions.flatMap(mention => {
    const keys = new Set(inScope(rows.filter(r => r.name === mention.name).map(keyOf), mention));
    let picked = rows.filter(r => r.name === mention.name && keys.has(keyOf(r)));
    // 같은 이름이 나중에 더 생겨도 전에 이은 연결은 지킨다
    if (picked.length > 1) picked = picked.filter(r => known.has(keyOf(r)));
    const one = picked.length === 1 ? picked[0]! : undefined;
    // 이은 뒤 숫자가 식('kBase * 2')으로 바뀐 것도 값이 바뀐 것이다. 여기서 연결을 놓으면 아무 알림 없이 사라진다
    const kept = one !== undefined && known.has(keyOf(one)) && !written.has(keyOf(one));
    return one?.kind === 'variable' && (kept || declaresNumber(one.signature, mention.name)) ? [{ kind: 'symbol' as const, key: keyOf(one) }] : [];
  });
}

/** 이름 바로 앞의 숫자: '40칸(', '3초 ', '30 몸 해('. 문서 번호(DEC-081)·날짜의 숫자는 아니다 */
const NUMBER_BEFORE = /(?<![\w-])\d[\d.,]*(?:(?:\s?[^\s\d`()|]{1,8})?\s*|(?:\s?[^\s\d`()|]{1,8}){0,2}\s*\()$/u;
/** 이름 바로 뒤의 숫자: '(40 m)', ' = 20', '은 5' */
const NUMBER_AFTER = /^\s*(?:(?:[(=:]|은|는|이|가)\s*)?\d/u;

/**
 * 본문이 상수 이름 바로 옆에 숫자를 적었는가. 그 상수가 바뀌면 본문의 숫자가 틀렸을 수 있다.
 * 이름만 말한 문장("`INTENT_RULES_VERSION`을 올렸다")은 값이 바뀌어도 틀리지 않으므로 여기 들지 않는다
 */
export function quotesNumber(body: string, name: string): boolean {
  return stripFences(body).split('\n').some(line =>
    [...line.matchAll(INLINE_CODE)].some(m => (CONST_REF.exec(m[1]!.trim()) ?? PLAIN_CONST_REF.exec(m[1]!.trim()))?.at(-1) === name && (NUMBER_BEFORE.test(line.slice(0, m.index)) || NUMBER_AFTER.test(line.slice(m.index + m[0].length)))),
  );
}

/**
 * 값 바뀜 가운데 본문에 숫자까지 적은 것. 값이 틀렸을 수 있는 것만 현황·검토 탭·세션 시작 요약에 모아 보인다.
 * rulesOnly: 주제·자료를 뺀다. 세션 시작 요약에는 주제의 목차만 싣는다 (DEC-041)
 */
export function quotedDrift(db: Db, rulesOnly = false): { docId: string; target: string }[] {
  const rules = rulesOnly ? `AND d.type NOT IN (${NARRATIVE_TYPES_SQL})` : '';
  return db
    .all<{ docId: string; target: string; body: string }>(`SELECT l.doc_id AS docId, l.target, d.body FROM links l JOIN intent_docs d ON d.id = l.doc_id WHERE l.state = 'drift' ${rules} ORDER BY l.doc_id, l.target`)
    .filter(r => quotesNumber(r.body, r.target.split(/#|::|\./).at(-1)!))
    .map(({ docId, target }) => ({ docId, target }));
}

/** 이름이 비슷한 색인 상수 수 */
const SIMILAR_CONSTS = 3;

/** 편집 거리. 오기(COOK_BITE_RESTORE ↔ COOKED_BITE_RESTORE)를 잡는 데만 쓰므로 짧은 이름 사이만 잰다 */
export function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

/** 색인에 있는 이름 중 오기로 보이는 것. 편집 거리가 이름 길이의 1/4 이하이거나, 밑줄 조각이 절반 넘게 같으면 비슷하다고 본다 */
export function similarConstNames(db: Db, name: string, limit = SIMILAR_CONSTS): string[] {
  const parts = new Set(name.split('_'));
  const scored: { name: string; score: number }[] = [];
  for (const { name: other } of db.all<{ name: string }>("SELECT DISTINCT name FROM symbols WHERE name GLOB '[A-Z]*_*'")) {
    if (other === name || !CONST_REF.test(other)) continue;
    const dist = editDistance(name, other);
    const otherParts = other.split('_');
    const shared = otherParts.filter(p => parts.has(p)).length;
    const overlap = shared / Math.max(parts.size, otherParts.length);
    if (dist <= Math.max(2, Math.floor(name.length / 4)) || overlap > 0.5) scored.push({ name: other, score: dist - overlap * 10 });
  }
  return scored.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name)).slice(0, limit).map(s => s.name);
}

export interface ConstRefs {
  covers: CoverTarget[];
  warnings: DocWarning[];
}

/**
 * 본문이 인용한 상수 이름을 색인 심볼로 푼다 (값 인용 연결). 결정·주제 등 모든 문서에 쓴다.
 * - `Type.NAME`은 그 타입(이나 그 모듈·폴더)의 상수가 있을 때만 잇는다.
 * - 같은 이름이 여럿이면 `mod::` 단서, 문서 covers 안의 것, 전에 연결한 것(known) 순으로 고른다. 그래도 여럿이면 경고만 한다.
 * - 색인에 없으면 전에 연결한 것은 연결을 남겨 끊김으로 드러내고, 한 번도 없던 이름은 경고하며 비슷한 이름을 알린다.
 *   이름을 바꾸면 끊김, 처음부터 틀리게 적으면 경고로 갈린다.
 * - 대문자가 아닌 상수 이름은 숫자로 정한 상수 하나와만 맞을 때 잇는다 (plainConstCovers).
 * - 연결만 필요하면 warn을 false로 준다. 비슷한 이름 찾기(심볼 이름 전체를 훑음)를 건너뛴다.
 */
export function bodyConstRefs(db: Db, doc: IntentDoc, known: ReadonlySet<string> = new Set(), warn = true): ConstRefs {
  const covers = new Map<string, CoverTarget>();
  const warnings: DocWarning[] = [];
  for (const c of plainConstCovers(db, doc, known)) covers.set(c.key, c);
  for (const mention of extractConstMentions(doc.body)) {
    const { name } = mention;
    const all = db
      .all<{ file: string; qualified_name: string }>('SELECT DISTINCT file, qualified_name FROM symbols WHERE name = ? ORDER BY file, qualified_name', name)
      .map(r => `${r.file}#${r.qualified_name}`);
    const lastName = (key: string) => key.slice(key.indexOf('#') + 1).split(/::|\./).pop();
    let picked = inScope(all, mention);
    if (picked.length > 1) {
      const inCovers = picked.filter(k => doc.covers.some(c => coversPath(c.kind, c.key, k.split('#')[0]!)));
      if (inCovers.length) picked = inCovers;
    }
    if (picked.length > 1) {
      const before = picked.filter(k => known.has(k));
      if (before.length === 1) picked = before;
    }
    if (picked.length === 1) {
      covers.set(picked[0]!, { kind: 'symbol', key: picked[0]! });
      continue;
    }
    if (picked.length > 1) {
      warnings.push({ path: doc.path, key: 'intent.warn.ambiguousConst', params: { path: doc.path, name, list: picked.join(', ') } });
      continue;
    }
    const before = [...known].filter(k => k.includes('#') && lastName(k) === name);
    const remembered = mention.dotted ? inScope(before, mention) : before;
    if (remembered.length) {
      for (const k of remembered) covers.set(k, { kind: 'symbol', key: k });
      continue;
    }
    if (!warn) continue;
    const similar = similarConstNames(db, name);
    warnings.push({
      path: doc.path,
      key: similar.length ? 'intent.warn.unknownConstSimilar' : 'intent.warn.unknownConst',
      params: { path: doc.path, name, similar: similar.join(', ') },
    });
  }
  return { covers: [...covers.values()], warnings };
}

/** 이 줄이 대문자 이름의 값을 정의하는가: 'const X: T = 1', '#define X 1', 'X = 1'(Python·enum), '{ X: 1 }'(숫자만: 환경 변수를 넘기는 글자 값은 뺀다) */
function definesConst(line: string, name: string): boolean {
  // 시험 코드가 문자열로 적은 예시 코드
  const before = line.slice(0, line.indexOf(name));
  if (['"', "'", '`'].some(q => before.split(q).length % 2 === 0)) return false;
  if (new RegExp(`(?:\\b(?:const|static|readonly|final|val|constexpr)\\s|#\\s*define\\s)(?:[^=(){}'"]*[\\s*&])?${name}\\b(?!\\s*[(.])`).test(line)) return true;
  // 여러 줄로 나눈 이름 붙인 인자(NAME="x",)는 쉼표로 끝난다
  return new RegExp(`^\\s*${name}\\s*(?::[^=]+)?=(?!=)(?:\\s*-?[\\d.]|.*[^,\\s]\\s*$)`).test(line) || new RegExp(`[{,\\s]${name}\\s*:\\s*-?\\d`).test(line);
}

/**
 * 코드 파일(파서가 읽은 파일) 본문에 나오는 이름. 정의는 아니어도 코드가 쓰는 이름(환경 변수, 오류 코드 문자열 등)을 가린다.
 * 값은 그 이름을 정의하는 첫 자리다. 정의가 없으면 null
 */
function namesInCode(db: Db, root: string, names: ReadonlySet<string>): Map<string, { file: string; line: number } | null> {
  const found = new Map<string, { file: string; line: number } | null>();
  if (!names.size) return found;
  const pattern = new RegExp(`\\b(?:${[...names].join('|')})\\b`, 'g');
  for (const { path } of db.all<{ path: string }>("SELECT path FROM files WHERE parse_status IN ('ok', 'partial') ORDER BY path")) {
    let text: string;
    try {
      text = readFileSync(join(root, path), 'utf8');
    } catch {
      continue;
    }
    for (const m of text.matchAll(pattern)) {
      if (found.get(m[0])) continue;
      const start = text.lastIndexOf('\n', m.index) + 1;
      const end = text.indexOf('\n', m.index);
      found.set(m[0], definesConst(text.slice(start, end < 0 ? undefined : end), m[0]) ? { file: path, line: text.slice(0, start).split('\n').length } : null);
    }
    if ([...names].every(n => found.get(n))) break;
  }
  return found;
}

const UNKNOWN_CONST_KEYS: ReadonlySet<string> = new Set(['intent.warn.unknownConst', 'intent.warn.unknownConstSimilar']);

/**
 * 쓰지 않는(대체·거절) 문서를 뺀 모든 문서의 값 인용 경고. 제안도 쓰는 시점에 알리기 위해 포함한다.
 * 색인에 없는 이름이라도 코드 본문에 나오면(환경 변수 이름 등) 실제로 있는 이름이라 경고하지 않는다. 정의가 있으면 값 알림이 오지 않는다고만 알린다.
 * 파일을 읽으므로 hook마다 도는 동기화가 아니라 현황·제안·문서 편집 때만 부른다.
 */
/**
 * 주제 본문의 넓은 파일 링크. 본문에 쓴 파일 경로는 그 파일 전체 연결이 되어(DEC-033), 심볼이 많은 파일이면
 * 작은 수정마다 주제가 stale이 된다. 설명하는 심볼로 고치라고 알린다 (DEC-106의 넓은 연결과 같은 기준)
 */
export function broadBodyLinkWarnings(db: Db, docs: readonly IntentDoc[]): DocWarning[] {
  const out: DocWarning[] = [];
  for (const doc of docs) {
    if (doc.type !== 'topic' || ENDED_STATUSES.includes(doc.status)) continue;
    for (const c of bodyCovers(db, doc)) {
      if (c.kind !== 'file') continue;
      const n = db.get<{ n: number }>('SELECT count(*) AS n FROM symbols WHERE file = ?', c.key)?.n ?? 0;
      if (n >= BROAD_COVER_SYMBOLS) out.push({ path: doc.path, key: 'intent.warn.broadBodyLink', params: { path: doc.path, target: c.key, n } });
    }
  }
  return out;
}

export function constRefWarnings(db: Db, root: string, docs: readonly IntentDoc[]): DocWarning[] {
  const warnings = docs.filter(d => !ENDED_STATUSES.includes(d.status)).flatMap(d => bodyConstRefs(db, d).warnings);
  const unknown = new Set(warnings.filter(w => UNKNOWN_CONST_KEYS.has(w.key)).map(w => String(w.params['name'])));
  const inCode = namesInCode(db, root, unknown);
  const byPath = new Map(docs.map(d => [d.path, d]));
  return warnings.flatMap(w => {
    const name = String(w.params['name']);
    if (!UNKNOWN_CONST_KEYS.has(w.key) || !inCode.has(name)) return [w];
    // 클래스·함수·조건 안에서 정의한 상수는 심볼이 아니라 값이 바뀌어도 알림이 오지 않는다. 감싼 심볼이나 파일을 연결했으면 stale로 온다
    const at = inCode.get(name);
    if (!at) return [];
    const inside = enclosingSymbol(db, at.file)(at.line);
    // 심볼로 담긴 상수면 알림이 온다. 문서가 말한 것은 이름만 같은 다른 것이다 (State.NOT_FOUND와 Cart.NOT_FOUND)
    if (inside && lastSegment(inside) === name) return [];
    const doc = byPath.get(w.path)!;
    // 점으로 적은 것은 그 타입의 것일 때만 본다. enum 값(Status.NOT_FOUND)은 값이 아니라 이름을 말하는 것이라 뺀다
    const isEnum = inside !== null && !!db.get("SELECT 1 AS x FROM symbols WHERE file = ? AND qualified_name = ? AND kind = 'enum'", at.file, inside);
    const meant = extractConstMentions(doc.body).some(m => m.name === name && (!m.dotted || (!isEnum && inside !== null && lastSegment(inside) === m.scope)));
    if (!meant) return [];
    const target = inside ? `${at.file}#${inside}` : at.file;
    const linked = doc.covers.some(c => (c.kind === 'symbol' ? c.key === target : c.kind !== 'structure' && coversPath(c.kind, c.key, at.file)));
    return linked ? [] : [{ path: w.path, key: 'intent.warn.untrackedConst', params: { path: w.path, name, at: `${at.file}:${at.line}`, target } }];
  });
}
