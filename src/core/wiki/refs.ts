// 본문에서 링크를 읽는다: 문서 사이 링크([[ID]], [[제목]])와 주제 페이지의 코드 링크 (PLAN.md §13.3, DEC-033).
import { posix } from 'node:path';
import type { Db } from '../db/adapter.ts';
import { ACTIVE_STATUSES, type CoverTarget, type IntentDoc } from '../intent/model.ts';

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
    if (symbolKey && (symbolExists || known.has(symbolKey))) add({ kind: 'symbol', key: symbolKey });
    else if (fileExists || known.has(m.path)) add({ kind: 'file', key: m.path });
  }
  return [...out.values()];
}
