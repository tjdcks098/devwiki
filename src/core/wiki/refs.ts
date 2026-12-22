// 본문에서 링크를 읽는다: 문서 사이 링크([[ID]], [[제목]])와 주제 페이지의 코드 링크 (PLAN.md §13.3, DEC-033).
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Db } from '../db/adapter.ts';
import { BROAD_COVER_SYMBOLS, coversPath } from '../link/links.ts';
import { ACTIVE_STATUSES, ENDED_STATUSES, type CoverTarget, type IntentDoc } from '../intent/model.ts';
import type { DocWarning } from '../intent/parse.ts';
import { dirOf, stemOf } from '../code/languages/paths.ts';
import { isIndexExcluded } from '../code/indexer.ts';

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
/** 앞의 '!'까지 잡아 이미지(![..](..))를 가려낸다 */
const MD_LINK = /(!?)\[[^\]\n]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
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
      db.get<{ x: number }>('SELECT 1 AS x FROM symbols WHERE file = ? AND qualified_name = ? LIMIT 1', m.path, m.fragment) !== undefined;
    // 색인에서 뺀 파일은 지워진 것이 아니다. 예전 연결 기록이 있어도 끊김으로 드러내지 않고 연결에서 뺀다
    if (!fileExists && isIndexExcluded(db, m.path)) continue;
    if (symbolKey && (symbolExists || known.has(symbolKey))) add({ kind: 'symbol', key: symbolKey });
    else if (fileExists || known.has(m.path)) add({ kind: 'file', key: m.path });
  }
  return [...out.values()];
}

/**
 * 본문이 값을 인용한 상수 이름: `CAMP_RANGE`, `life::CAMP_RANGE`, `Camp::CAMP_RANGE`.
 * 밑줄이 하나 이상 있는 대문자 이름만 본다. API·GUI 같은 약어를 상수로 읽지 않기 위해서다.
 * 색인의 대문자 상수꼴(typescript.ts의 CONST_NAME)보다 좁다.
 */
const CONST_REF = /^(?:([A-Za-z_][A-Za-z0-9_]*)::)*([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)$/;

export interface ConstMention {
  name: string;
  /** `mod::NAME`의 바로 앞 조각. 같은 이름이 여럿일 때 고르는 단서다 */
  scope: string | null;
}

export function extractConstMentions(body: string): ConstMention[] {
  const out = new Map<string, ConstMention>();
  for (const m of stripFences(body).matchAll(INLINE_CODE)) {
    const c = CONST_REF.exec(m[1]!.trim());
    if (c) out.set(`${c[1] ?? ''}::${c[2]}`, { name: c[2]!, scope: c[1] ?? null });
  }
  return [...out.values()];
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
 * - 같은 이름이 여럿이면 `mod::` 단서, 문서 covers 안의 것, 전에 연결한 것(known) 순으로 고른다. 그래도 여럿이면 경고만 한다.
 * - 색인에 없으면 전에 연결한 것은 연결을 남겨 끊김으로 드러내고, 한 번도 없던 이름은 경고하며 비슷한 이름을 알린다.
 *   이름을 바꾸면 끊김, 처음부터 틀리게 적으면 경고로 갈린다.
 * - 연결만 필요하면 warn을 false로 준다. 비슷한 이름 찾기(심볼 이름 전체를 훑음)를 건너뛴다.
 */
export function bodyConstRefs(db: Db, doc: IntentDoc, known: ReadonlySet<string> = new Set(), warn = true): ConstRefs {
  const covers = new Map<string, CoverTarget>();
  const warnings: DocWarning[] = [];
  for (const { name, scope } of extractConstMentions(doc.body)) {
    const all = db
      .all<{ file: string; qualified_name: string }>('SELECT DISTINCT file, qualified_name FROM symbols WHERE name = ? ORDER BY file, qualified_name', name)
      .map(r => `${r.file}#${r.qualified_name}`);
    const lastName = (key: string) => key.slice(key.indexOf('#') + 1).split('::').pop();
    let picked = all;
    if (scope !== null) {
      const scoped = picked.filter(k => {
        const [file, qn] = k.split('#') as [string, string];
        return qn.startsWith(`${scope}::`) || stemOf(file) === scope || dirOf(file).split('/').includes(scope);
      });
      if (scoped.length) picked = scoped;
    }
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
    const remembered = [...known].filter(k => k.includes('#') && lastName(k) === name);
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

/** 코드 파일(파서가 읽은 파일) 본문에 나오는 이름. 정의는 아니어도 코드가 쓰는 이름(환경 변수, 오류 코드 문자열 등)을 가린다 */
function namesInCode(db: Db, root: string, names: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  if (!names.size) return found;
  const pattern = new RegExp(`\\b(?:${[...names].join('|')})\\b`, 'g');
  for (const { path } of db.all<{ path: string }>("SELECT path FROM files WHERE parse_status IN ('ok', 'partial') ORDER BY path")) {
    let text: string;
    try {
      text = readFileSync(join(root, path), 'utf8');
    } catch {
      continue;
    }
    for (const m of text.matchAll(pattern)) found.add(m[0]);
    if (found.size === names.size) break;
  }
  return found;
}

const UNKNOWN_CONST_KEYS: ReadonlySet<string> = new Set(['intent.warn.unknownConst', 'intent.warn.unknownConstSimilar']);

/**
 * 쓰지 않는(대체·거절) 문서를 뺀 모든 문서의 값 인용 경고. 제안도 쓰는 시점에 알리기 위해 포함한다.
 * 색인에 없는 이름이라도 코드 본문에 나오면(환경 변수 이름 등) 실제로 있는 이름이라 경고하지 않는다.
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
  return warnings.filter(w => !(UNKNOWN_CONST_KEYS.has(w.key) && inCode.has(String(w.params['name']))));
}
