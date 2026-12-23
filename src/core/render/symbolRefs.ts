// wiki_refs의 글: 심볼 하나를 누가 부르고(쓰인 곳), 그 심볼이 무엇을 부르는지(부르는 것), 그 자리들에 걸린 결정.
// 토큰을 아끼려고 줄 코드는 싣지 않고, 부르는 쪽을 (파일, 품은 심볼)로 묶어 줄 번호만 적는다.
import type { Call } from '../code/calls.ts';
import type { UsageResult } from '../code/usages.ts';
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import type { Translate } from '../i18n/index.ts';
import { NARRATIVE_TYPES_SQL } from '../intent/model.ts';
import { codeForTerm, type Glossary } from '../glossary/glossary.ts';

/** 부르는 쪽을 이만큼만 적고 나머지는 수로 줄인다 */
export const REFS_CALLERS_SHOWN = 40;
/** 이름이 맞는 심볼 후보를 이만큼만 적는다 */
const CALL_TARGETS_SHOWN = 3;
/** 심볼을 읽지 못하는 파일 가운데 이름이 적힌 것을 이만큼만 적는다 */
const UNREAD_SHOWN = 5;
/** 이름만 준 경우 후보 심볼 최대 수 */
const CANDIDATES_SHOWN = 20;

export interface RefTarget {
  path: string;
  symbol: string;
}

/**
 * '경로#심볼' 또는 심볼 이름을 심볼 하나로 푼다. 이름이 여러 심볼에 맞으면 후보를 돌려준다.
 * 경로만 주면 어느 심볼인지 모르므로 오류다. 심볼 이름에 없으면 용어집의 말·다른 말로 찾는다.
 */
export function resolveRefTarget(db: Db, input: string, glossary: Glossary = {}): { target: RefTarget } | { candidates: RefTarget[] } {
  const raw = input.trim();
  const hash = raw.indexOf('#');
  if (hash >= 0) {
    const path = raw.slice(0, hash).replace(/\\/g, '/').replace(/^\.\//, '');
    const symbol = raw.slice(hash + 1);
    if (!db.get('SELECT 1 AS x FROM symbols WHERE file = ? AND qualified_name = ?', path, symbol)) throw new DevWikiError('code.notFound', { path: raw });
    return { target: { path, symbol } };
  }
  if (db.get('SELECT 1 AS x FROM files WHERE path = ?', raw)) throw new DevWikiError('refs.needSymbol', { path: raw });
  const rows = db.all<{ file: string; qualified_name: string }>(
    'SELECT DISTINCT file, qualified_name FROM symbols WHERE qualified_name = ? OR name = ? ORDER BY file, qualified_name LIMIT ?',
    raw,
    raw,
    CANDIDATES_SHOWN + 1,
  );
  if (!rows.length) {
    // 용어집의 말이나 다른 말로 찾았으면 그 코드 이름으로 다시 푼다 (창고 → Depot)
    const code = codeForTerm(glossary, raw);
    if (code && code !== raw) return resolveRefTarget(db, code);
    throw new DevWikiError('code.notFound', { path: raw });
  }
  const list = rows.map(r => ({ path: r.file, symbol: r.qualified_name }));
  return list.length === 1 ? { target: list[0]! } : { candidates: list };
}

/**
 * 그 자리(파일, 품은 심볼)에 걸린 결정. 파일 연결과, 그 심볼이나 그것을 품은 심볼의 심볼 연결만 센다.
 * glob 연결은 넓어서(디렉터리 전체) 부르는 쪽마다 붙이면 같은 ID가 반복되기만 하므로 뺀다.
 */
export function docsAt(db: Db): (path: string, symbol: string | null) => string[] {
  const rows = db.all<{ doc_id: string; target_kind: string; target: string }>(
    `SELECT l.doc_id, l.target_kind, l.target FROM links l JOIN intent_docs d ON d.id = l.doc_id
     WHERE l.target_kind IN ('file', 'symbol') AND d.type NOT IN (${NARRATIVE_TYPES_SQL}) ORDER BY l.doc_id`,
  );
  return (path, symbol) => {
    const ids = rows.filter(r => {
      if (r.target_kind === 'file') return r.target === path;
      const [file, sym = ''] = r.target.split('#');
      if (file !== path || symbol === null) return false;
      return symbol === sym || symbol.startsWith(`${sym}.`) || symbol.startsWith(`${sym}::`);
    });
    return [...new Set(ids.map(r => r.doc_id))];
  };
}

export function renderCandidates(t: Translate, input: string, candidates: readonly RefTarget[]): string {
  const shown = candidates.slice(0, CANDIDATES_SHOWN);
  return [
    t('refs.candidates', { name: input }),
    ...shown.map(c => `- ${c.path}#${c.symbol}`),
    ...(candidates.length > CANDIDATES_SHOWN ? [t('refs.candidatesMore')] : []),
  ].join('\n');
}

export function renderSymbolRefs(
  db: Db,
  t: Translate,
  target: RefTarget,
  usages: UsageResult,
  calls: { supported: boolean; calls: Call[] },
): string {
  const docs = docsAt(db);
  const docTag = (ids: string[]) => (ids.length ? t('refs.docs', { ids: ids.join(', ') }) : '');
  const out: string[] = [];
  out.push(t('refs.head', { target: `${target.path}#${target.symbol}`, total: usages.total, confirmed: usages.confirmed }));
  const own = docs(target.path, target.symbol);
  if (own.length) out.push(t('refs.selfDocs', { ids: own.join(', ') }));

  // 부르는 쪽: (파일, 품은 심볼, 확인 여부)로 묶는다. usages는 확인된 것이 앞에 온다
  const callers = new Map<string, { path: string; inside: string | null; lines: number[]; confirmed: boolean }>();
  for (const u of usages.usages) {
    const key = `${u.path}#${u.inside ?? ''}#${u.confirmed}`;
    const c = callers.get(key) ?? { path: u.path, inside: u.inside, lines: [], confirmed: u.confirmed };
    c.lines.push(u.line);
    c.confirmed ||= u.confirmed;
    callers.set(key, c);
  }
  // 확인된 파일 안에도 이름만 같은 자리가 있다. 한도에 걸려도 확실한 쪽이 남게 앞에 둔다
  const list = [...callers.values()].sort((a, b) => Number(b.confirmed) - Number(a.confirmed));
  const shown = list.slice(0, REFS_CALLERS_SHOWN);
  const line = (c: (typeof list)[number]) =>
    t('refs.caller', { where: c.inside ? `${c.path}#${c.inside}` : t('refs.top', { path: c.path }), lines: c.lines.join(', '), docs: docTag(docs(c.path, c.inside)) });
  if (!list.length) out.push(t('refs.none'));
  const sure = shown.filter(c => c.confirmed);
  const loose = shown.filter(c => !c.confirmed);
  if (sure.length) out.push('', t('refs.confirmed'), ...sure.map(line));
  if (loose.length) out.push('', t('refs.nameOnly'), ...loose.map(line));
  const hidden = list.length - shown.length;
  if (hidden > 0) out.push(t('refs.moreCallers', { n: hidden }));
  if (usages.total > usages.usages.length) out.push(t('refs.truncated', { total: usages.total, shown: usages.usages.length }));
  if (usages.unread.length) {
    const more = usages.unread.length > UNREAD_SHOWN ? t('refs.callMore', { n: usages.unread.length - UNREAD_SHOWN }) : '';
    out.push('', t('refs.unread', { n: usages.unread.length, paths: usages.unread.slice(0, UNREAD_SHOWN).join(', ') + more }));
  }

  out.push('');
  if (!calls.supported) out.push(t('refs.callsUnsupported'));
  else if (!calls.calls.length) out.push(t('refs.noCalls'));
  else {
    out.push(t('refs.calls'));
    for (const c of calls.calls) {
      const names = c.targets.slice(0, CALL_TARGETS_SHOWN).map(x => `${x.path}#${x.symbol}`).join(', ');
      const more = c.targets.length > CALL_TARGETS_SHOWN ? t('refs.callMore', { n: c.targets.length - CALL_TARGETS_SHOWN }) : '';
      const ids = c.targets.length === 1 ? docTag(docs(c.targets[0]!.path, c.targets[0]!.symbol)) : '';
      out.push(t('refs.call', { name: c.name, targets: names + more, lines: c.lines.join(', '), docs: ids }));
    }
  }
  return out.join('\n');
}
