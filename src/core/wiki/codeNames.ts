// 문서 본문 백틱의 코드 이름이 지금 코드에 있는지 본다.
// 색인 심볼만 보면 필드·enum 값·모듈 경로·설정 키처럼 색인이 담지 않는 진짜 이름이 모두 "없음"이 되어,
// 정말 없는 이름(지어낸 이름·옛 이름)이 그 속에 묻힌다. 그래서 색인 → 코드 글자 → 구조(타입 정의 범위·모듈 파일) 순으로 찾는다.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db/adapter.ts';
import { readCodeText } from '../code/source.ts';
import { ENDED_STATUSES, type IntentDoc } from '../intent/model.ts';
import type { DocWarning } from '../intent/parse.ts';
import { editDistance } from './refs.ts';

/** 백틱 안 접두어: old: 이 저장소의 옛 코드(지워졌거나 이름이 바뀜), ext: 이 저장소 밖 이름(외부 API·다른 프로젝트·예시). 검사에서 뺀다 */
export const CODE_MARKS = ['old', 'ext'] as const;
export type CodeMark = (typeof CODE_MARKS)[number];

const CODE_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?:(?:::|\.)[A-Za-z_][A-Za-z0-9_]*)*$/;
/** 이 확장자로 끝나면 코드 이름이 아니라 파일 이름으로 본다 */
const FILE_EXT = /\.(?:rs|ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|java|kt|kts|cs|c|h|cc|cpp|cxx|hpp|hh|hxx|scm|wasm|md|json|jsonc|toml|ya?ml|lock|txt|html|css|sh|ps1|sql|db)$/;
/** 이름 조각이 타입이면 나머지(필드·enum 값·멤버)를 그 정의 범위 안에서 찾는다 */
const TYPE_KINDS = new Set(['struct', 'enum', 'class', 'interface', 'type', 'trait', 'module']);
/** 모듈 경로가 디렉터리면 그 안의 이 이름 파일이 모듈 본체다 */
const MODULE_FILES = new Set(['mod', 'index', '__init__', 'lib']);
const CHAIN = /[A-Za-z_][A-Za-z0-9_]*(?:(?:::|\.)[A-Za-z_][A-Za-z0-9_]*)*/g;
const SIMILAR_NAMES = 3;

export function markOf(token: string): { mark: CodeMark | null; name: string } {
  const m = /^(old|ext):(.+)$/.exec(token);
  return m ? { mark: m[1] as CodeMark, name: m[2]! } : { mark: null, name: token };
}

/**
 * 본문 백틱 중 검사할 코드 이름 (old:·ext: 표시, 값 인용 상수, 코드 블록 안은 뺀다).
 * 값 인용 상수(대문자 이름)는 값 인용 연결이 따로 검사한다(DEC-081)
 */
export function bodyCodeNames(body: string): string[] {
  const prose = body.replace(/^```[\s\S]*?^```/gm, '');
  const names = new Set<string>();
  for (const m of prose.matchAll(/`([^`\n]+)`/g)) {
    const name = m[1]!.trim();
    if (!CODE_NAME.test(name)) continue;
    if (/^[A-Z][A-Z0-9_]+$/.test(name.split(/::|\./).at(-1)!)) continue;
    names.add(name);
  }
  return [...names];
}

interface Sym {
  file: string;
  name: string;
  qualified_name: string;
  kind: string;
  start_line: number;
  end_line: number;
}

export interface CodeNameChecker {
  exists(name: string): boolean;
  /** 이름이 비슷한 색인 심볼 (마지막 조각이 같은 것) */
  similar(name: string): string[];
}

/** 처음 물을 때 색인과 코드 파일을 한 번 읽는다. 현황·제안·문서 편집 때만 만든다 (hook마다 도는 동기화에서는 쓰지 않는다) */
export function codeNameChecker(db: Db, root: string): CodeNameChecker {
  let loaded: Loaded | null = null;
  const get = () => (loaded ??= load(db, root));
  return {
    exists: name => existsIn(get(), name),
    similar: name => similarNames(db, name),
  };
}

/** 색인과 코드 글자에서 만든 것. 색인의 코드 파일(경로·해시)이 그대로면 다시 만들지 않는다 */
interface CodeTexts {
  qualified: Set<string>;
  byName: Map<string, Sym[]>;
  codeFiles: string[];
  texts: Map<string, string>;
  chains: Set<string>;
  /** 색인의 코드 파일을 모두 읽었는지 (읽기 실패가 없었는지) */
  complete: boolean;
}

interface Loaded extends CodeTexts {
  baseNames: Set<string>;
}

/**
 * 코드 글자를 기억해 둘 수 있는 크기. 문서 경고는 GUI의 개요·현황·할 일마다 돌아, 매번 코드 파일을 모두 다시 읽으면
 * 파일 250개 저장소에서도 150ms가 들었다. 넘는 저장소는 오래 떠 있는 GUI 서버가 코드를 통째로 들고 있지 않게 매번 읽는다
 */
const CODE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const codeCache = new WeakMap<Db, { key: string; code: CodeTexts }>();
const readFailures = new WeakSet<Db>();

/** 지난번 물은 뒤 코드 파일을 못 읽은 적이 있으면 true를 돌려주고 기록을 지운다. 문서 경고 기억이 그 결과를 기억하지 않게 쓴다 */
export function takeCodeReadFailure(db: Db): boolean {
  return readFailures.delete(db);
}

function load(db: Db, root: string): Loaded {
  const rows = db.all<{ path: string; hash: string }>("SELECT path, hash FROM files WHERE parse_status IN ('ok', 'partial') ORDER BY path");
  // 심볼은 파일 내용(해시)과 추출 규칙 판으로 정해진다
  const version = db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'extractor_version'")?.value ?? '';
  const key = createHash('sha1').update(version).update(rows.map(r => `${r.path}\0${r.hash}`).join('\n')).digest('hex');
  const cached = codeCache.get(db);
  const code = cached?.key === key ? cached.code : loadCode(db, root, rows.map(r => r.path));
  if (!code.complete) {
    // 잠긴 파일처럼 잠깐 못 읽은 파일의 이름이 "코드에 없는 이름"으로 굳지 않게 기억하지 않는다
    readFailures.add(db);
    codeCache.delete(db);
  } else if (cached?.key !== key) {
    let bytes = 0;
    for (const t of code.texts.values()) bytes += t.length;
    if (bytes <= CODE_CACHE_MAX_BYTES) codeCache.set(db, { key, code });
    else codeCache.delete(db);
  }
  // 파일 이름: 색인한 파일과, 색인 밖이지만 위키가 다루는 파일(.devwiki/ 아래, 루트 바로 아래). 문서가 바뀌면 달라져 매번 본다
  const baseNames = new Set(db.all<{ path: string }>('SELECT path FROM files').map(r => r.path.slice(r.path.lastIndexOf('/') + 1)));
  for (const dir of [root, join(root, '.devwiki')]) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { recursive: dir !== root }) as string[]) baseNames.add(entry.replace(/\\/g, '/').split('/').pop()!);
  }
  return { ...code, baseNames };
}

function loadCode(db: Db, root: string, codeFiles: string[]): CodeTexts {
  const syms = db.all<Sym>('SELECT file, name, qualified_name, kind, start_line, end_line FROM symbols');
  const qualified = new Set(syms.map(s => s.qualified_name));
  const byName = new Map<string, Sym[]>();
  for (const s of syms) {
    const list = byName.get(s.name);
    if (list) list.push(s);
    else byName.set(s.name, [s]);
  }
  const texts = new Map<string, string>();
  // 코드에 나오는 이름 사슬(a::b::c, a.b.c)의 모든 이어진 부분. 사슬 단위로 비교해 `Kind::breed`가 `FlockKind::breed`에 맞지 않는다
  const chains = new Set<string>();
  // 파일마다 경로 전체를 따라가지 않게 폴더의 실제 경로를 이 한 번 동안 기억한다 (색인 갱신과 같은 방식, DEC-136)
  const dirs = new Map<string, string>();
  let complete = true;
  for (const path of codeFiles) {
    const text = readCodeText(root, path, dirs, () => (complete = false));
    if (text === null) continue;
    texts.set(path, text);
    for (const m of text.matchAll(CHAIN)) {
      const parts = m[0].split(/(::|\.)/);
      for (let i = 0; i < parts.length; i += 2) for (let j = i; j < parts.length; j += 2) chains.add(parts.slice(i, j + 1).join(''));
    }
  }
  return { qualified, byName, codeFiles, texts, chains, complete };
}

const hasWord = (text: string, word: string) => new RegExp(`(?<![A-Za-z0-9_])${word}(?![A-Za-z0-9_])`).test(text);

function rangeText(l: Loaded, s: Sym): string {
  return (l.texts.get(s.file) ?? '').split('\n').slice(s.start_line - 1, s.end_line).join('\n');
}

/** 모듈 경로(조각들)에 해당하는 파일: a/b.rs, a/b/mod.rs, a/b/index.ts, a/b/__init__.py 등 */
function moduleFiles(l: Loaded, segs: readonly string[]): string[] {
  const want = segs.join('/');
  return l.codeFiles.filter(path => {
    const stem = path.replace(/\.[^./]+$/, '');
    const body = MODULE_FILES.has(stem.slice(stem.lastIndexOf('/') + 1)) ? stem.slice(0, stem.lastIndexOf('/')) : stem;
    return body === want || body.endsWith(`/${want}`);
  });
}

/** 타입 정의 범위 안에 나머지 조각이 모두 있거나, 타입의 멤버로 색인되어 있으면 있다 */
function inType(l: Loaded, type: string, rest: readonly string[], within?: ReadonlySet<string>): boolean {
  const types = (l.byName.get(type) ?? []).filter(s => TYPE_KINDS.has(s.kind) && (!within || within.has(s.file)));
  if (!types.length) return false;
  if (rest.length === 1 && (l.qualified.has(`${type}::${rest[0]}`) || l.qualified.has(`${type}.${rest[0]}`))) return true;
  return types.some(s => {
    const text = rangeText(l, s);
    return rest.every(r => hasWord(text, r));
  });
}

function existsIn(l: Loaded, raw: string): boolean {
  // 파일 이름: 있는 파일이거나, 코드가 그 이름을 쓰면(필요할 때 만드는 상태 파일 등) 있다고 본다
  if (FILE_EXT.test(raw)) return l.baseNames.has(raw) || l.chains.has(raw);
  const segs = raw.split(/::|\./).filter((s, i) => !(i === 0 && ['crate', 'self', 'super'].includes(s)));
  if (!segs.length) return true;
  const name = segs.join(raw.includes('::') ? '::' : '.');
  if (l.qualified.has(name) || (segs.length === 1 && l.byName.has(name))) return true;
  if (l.chains.has(raw) || l.chains.has(name)) return true;
  if (segs.length === 1) return false;
  // 타입으로 시작: 나머지는 그 타입 안
  const typeAnchor = (l.byName.get(segs[0]!) ?? []).some(s => TYPE_KINDS.has(s.kind));
  if (typeAnchor && inType(l, segs[0]!, segs.slice(1))) return true;
  // 모듈 경로로 시작: 가장 긴 모듈 경로를 찾고, 나머지는 그 파일 안의 이름이거나 그 안 타입의 멤버
  for (let k = segs.length - 1; k >= 1; k--) {
    const files = moduleFiles(l, segs.slice(0, k));
    if (!files.length) continue;
    const rest = segs.slice(k);
    if (rest.length > 1 && inType(l, rest[0]!, rest.slice(1), new Set(files))) return true;
    if (files.some(f => rest.every(r => hasWord(l.texts.get(f) ?? '', r)))) return true;
    // 객체 속성(a.b)은 모듈 이름과 우연히 같을 수 있어, 경로(a::b)만 여기서 없다고 끝낸다
    if (raw.includes('::')) return false;
    break;
  }
  if (typeAnchor) return false;
  // 타입·모듈이 아닌 것으로 시작: 객체 속성·설정 키(a.b)는 조각이 모두 코드에 있으면 있다고 본다.
  // 경로(a::b)는 첫 조각이 타입·모듈이어야 한다
  return !raw.includes('::') && segs.every(s => l.chains.has(s));
}

function similarNames(db: Db, name: string): string[] {
  const last = name.split(/::|\./).at(-1)!;
  if (last.length < 3) return [];
  return db
    .all<{ qualified_name: string }>('SELECT DISTINCT qualified_name FROM symbols WHERE name = ?', last)
    .map(r => r.qualified_name)
    .filter(q => q !== name)
    .sort((a, b) => editDistance(a, name) - editDistance(b, name) || a.localeCompare(b))
    .slice(0, SIMILAR_NAMES);
}

/** 쓰지 않는(대체·거절·폐기) 문서를 뺀 모든 문서에서, 지금 코드에서 찾지 못한 백틱 이름. 제안도 쓰는 시점에 알리려고 포함한다 */
export function unknownCodeNameWarnings(db: Db, root: string, docs: readonly IntentDoc[]): DocWarning[] {
  const live = docs.filter(d => !ENDED_STATUSES.includes(d.status));
  if (!live.length) return [];
  const checker = codeNameChecker(db, root);
  const out: DocWarning[] = [];
  for (const doc of live) {
    for (const name of bodyCodeNames(doc.body)) {
      if (checker.exists(name)) continue;
      const similar = checker.similar(name);
      out.push({
        path: doc.path,
        key: similar.length ? 'intent.warn.unknownCodeNameSimilar' : 'intent.warn.unknownCodeName',
        params: { path: doc.path, name, similar: similar.map(s => `\`${s}\``).join(', ') },
      });
    }
  }
  return out;
}
