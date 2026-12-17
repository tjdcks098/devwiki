import type { Db } from './db/adapter.ts';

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

export function searchDocs(db: Db, query: string, limit = 10): DocHit[] {
  const q = toPrefixQuery(query);
  if (!q) return [];
  return db.all<DocHit>(
    `SELECT d.id, d.type, d.status, d.title, snippet(fts_docs, 2, '[', ']', '…', 12) AS snippet
     FROM fts_docs JOIN intent_docs d ON d.id = fts_docs.id
     WHERE fts_docs MATCH ? ORDER BY rank LIMIT ?`,
    q, limit,
  );
}
