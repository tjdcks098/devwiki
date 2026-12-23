// 위키 형식 판 (DEC-114). 이 위키를 마지막으로 고친 DevWiki의 규칙 판을 .devwiki/format.yaml에 적고,
// 그보다 옛 판 프로세스(업데이트 전부터 떠 있던 MCP 서버·GUI, 옛 판을 쓰는 팀원 등)는 위키를 고치지 않는다.
// 옛 판은 새 판이 남긴 기록(새 연결 종류의 기준점 등)을 몰라 "사라진 것"으로 보고 지울 수 있기 때문이다.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { parse, stringify } from 'yaml';
import { EXTRACTOR_VERSION } from './code/extract.ts';
import { SCHEMA_VERSION } from './db/schema.ts';
import { DevWikiError } from './errors.ts';

/**
 * 문서에서 인덱스를 만드는 규칙(문서 링크·본문 코드 링크 추출, 연결 종류 등)이 바뀌면 올린다.
 * 문서 지문에 섞여 있어, 파일이 그대로여도 새 규칙으로 다시 만든다 (코드 쪽 EXTRACTOR_VERSION과 같은 역할, DEC-011).
 * 위키 파일에 옛 판이 모르는 칸이 생겨도 올린다: 옛 판이 그 파일을 쓰면서 칸을 지우지 않게 한다(10: 용어집 shared).
 * 11: 본문의 Type.NAME과, 숫자로 정한 상수의 대문자 아닌 이름(kMaxFires, MaxLines)도 값 인용 연결로 읽는다
 * 12: JSON 파일의 최상위 키도 `경로#이름`으로 연결한다
 */
export const INTENT_RULES_VERSION = 12;

/** 이 프로세스의 판 묶음. 하나라도 위키에 적힌 값보다 낮으면 옛 판이다 */
export const FORMAT = { intent_rules: INTENT_RULES_VERSION, extractor: EXTRACTOR_VERSION, schema: SCHEMA_VERSION } as const;
type FormatKey = keyof typeof FORMAT;
export type FormatVersion = Partial<Record<FormatKey, number>>;

const WIKI_DIR = '.devwiki';
export const FORMAT_FILE = 'format.yaml';
/** 커밋하지 않는 그 PC만의 상태. 형식과 상관없어 검사하지 않는다 (hook 세션 상태·보고서 원본) */
const LOCAL_DIRS = new Set(['sessions', 'reports']);
const KEYS = Object.keys(FORMAT) as FormatKey[];

export const formatFile = (dir: string) => join(dir, FORMAT_FILE);

/** 위키 파일에 git 병합 충돌 표시가 남아 있는가 */
export const hasConflictMarkers = (text: string): boolean =>
  (text.includes('<<<<<<<') || text.includes('>>>>>>>')) && /^(?:<{7}|>{7})(?: |\r?$)/m.test(text);

/** 위키 폴더(.devwiki) 안의 커밋되는 파일이면 그 위키 폴더를, 아니면 null */
function guardedWikiDir(file: string): string | null {
  const parts = file.split(/[\\/]/);
  const i = parts.lastIndexOf(WIKI_DIR);
  if (i < 0 || i === parts.length - 1) return null;
  if (LOCAL_DIRS.has(parts[i + 1]!) || parts[i + 1] === FORMAT_FILE) return null;
  return parts.slice(0, i + 1).join(sep);
}

function formatText(dir: string): string {
  try {
    return readFileSync(formatFile(dir), 'utf8');
  } catch {
    return '';
  }
}

/**
 * 적힌 판. YAML로 읽히지 않으면(병합 충돌) 줄마다 찾아 가장 큰 값을 쓴다: 판이 다른 두 쪽을 합치는 때가 옛 판을 막아야 할 때인데,
 * 비어 있는 것으로 보면 옛 판이 새 판의 기록을 지우고 판 기록까지 낮춰 적는다. 숫자를 하나도 찾지 못하면 비어 있다
 */
function versionsIn(text: string): FormatVersion {
  let data: Record<string, unknown> | null = null;
  try {
    data = parse(text) as Record<string, unknown> | null;
  } catch {
    // 아래에서 줄마다 찾는다
  }
  return Object.fromEntries(KEYS.flatMap(k => {
    if (typeof data?.[k] === 'number') return [[k, data[k]]];
    const found = [...text.matchAll(new RegExp(`^${k}:\\s*(\\d+)\\b`, 'gm'))].map(m => Number(m[1]));
    return found.length ? [[k, Math.max(...found)]] : [];
  }));
}

/** 위키에 적힌 판. 파일이 없거나 판을 찾지 못하면 비어 있다(그때는 지금 판으로 다시 적는다) */
export const readFormat = (dir: string): FormatVersion => versionsIn(formatText(dir));

const describe = (v: FormatVersion) => KEYS.map(k => `${k} ${v[k] ?? '-'}`).join(' · ');

/** 위키에 이 프로세스보다 새 판이 적혀 있으면 그 판과 이 프로세스의 판을 글로 돌려준다 */
export function newerFormat(dir: string): { recorded: string; mine: string } | null {
  const recorded = readFormat(dir);
  return KEYS.some(k => (recorded[k] ?? 0) > FORMAT[k]) ? { recorded: describe(recorded), mine: describe(FORMAT) } : null;
}

/**
 * 위키 파일을 쓰기 전에 부른다 (fsx.writeFileAtomic). 옛 판이면 wiki.olderVersion으로 멈추고,
 * 이 프로세스가 더 새 판이면 format.yaml에 이 판을 적는다
 */
export function guardWikiWrite(file: string): void {
  const dir = guardedWikiDir(file);
  if (!dir || !existsSync(dir)) return;
  const text = formatText(dir);
  const recorded = versionsIn(text);
  if (KEYS.some(k => (recorded[k] ?? 0) > FORMAT[k])) throw new DevWikiError('wiki.olderVersion', { recorded: describe(recorded), mine: describe(FORMAT) });
  // 충돌 표시가 남았으면 값이 같아도 다시 적는다: 가장 새 판인 이 프로세스의 값이 두 쪽을 합친 답이다
  if (KEYS.every(k => recorded[k] === FORMAT[k]) && !hasConflictMarkers(text)) return;
  // writeFileAtomic을 거치지 않는다(이 검사로 되돌아오지 않게). 같은 방식으로 임시 파일을 옮겨 끼운다
  const target = formatFile(dir);
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, stringify({ ...FORMAT }), { encoding: 'utf8', flag: 'wx' });
  renameSync(tmp, target);
}
