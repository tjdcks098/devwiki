import type { Db } from './db/adapter.ts';
import { ENDED_STATUSES_SQL } from './intent/model.ts';

/**
 * 사용자 검색어를 FTS5 질의로 바꾼다. 낱말마다 접두 질의로 만들고 모두 포함(AND)하게 한다.
 * 한국어는 조사가 붙어 '인증'이 '인증은'과 맞지 않기 때문이다 (PLAN.md §11.5).
 * 따옴표로 감싸 FTS5 연산자(AND, OR, NEAR, *, - 등)가 사용자 입력에서 해석되지 않게 한다.
 */
export function toPrefixQuery(input: string): string | null {
  const terms = input.split(/\s+/).map(t => t.replace(/"/g, '')).filter(Boolean);
  return terms.length ? terms.map(t => `"${t}"*`).join(' ') : null;
}

export interface DocHit {
  id: string;
  type: string;
  status: string;
  title: string;
  snippet: string;
}

/**
 * 문서 검색. 대체·거절된 문서는 뒤로 보내고, 그 안에서는 제목에 맞은 문서를 본문에만 맞은 문서보다 앞에 둔다
 * (bm25 열 가중치: id는 색인하지 않음, 제목 5, 본문 1). "연결과 stale"을 찾으면 그 주제가 먼저 나와야 한다.
 */
export function searchDocs(db: Db, query: string, limit = 10): DocHit[] {
  const q = toPrefixQuery(query);
  if (!q) return [];
  return db.all<DocHit>(
    `SELECT d.id, d.type, d.status, d.title, snippet(fts_docs, 2, '[', ']', '…', 12) AS snippet
     FROM fts_docs JOIN intent_docs d ON d.id = fts_docs.id
     WHERE fts_docs MATCH ?
     ORDER BY d.status IN (${ENDED_STATUSES_SQL}), bm25(fts_docs, 0, 5, 1) LIMIT ?`,
    q, limit,
  );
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
