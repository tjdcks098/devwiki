// P0 실측: FTS5 토크나이저별 한국어 검색 동작.
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(':memory:');
const body = '인증은 모든 API 핸들러에서 필수다. 토큰 검증 후 세션을 만든다.';
const tokenizers = { unicode61: "unicode61", trigram: "trigram" };
const queries = ['인증', '인증*', '인증은', '핸들러', '핸들러에서', '토큰', '세션', 'API', '검증 후'];
for (const [name, tok] of Object.entries(tokenizers)) {
  db.exec(`CREATE VIRTUAL TABLE t_${name} USING fts5(body, tokenize='${tok}')`);
  db.prepare(`INSERT INTO t_${name} VALUES (?)`).run(body);
  const res = {};
  for (const q of queries) {
    try {
      const expr = name === 'trigram' ? `"${q.replace('*', '')}"` : (q.includes(' ') ? `"${q}"` : q);
      res[q] = db.prepare(`SELECT count(*) c FROM t_${name} WHERE t_${name} MATCH ?`).get(expr).c > 0 ? 'hit' : 'miss';
    } catch (e) { res[q] = 'err:' + e.message.slice(0, 40); }
  }
  // trigram은 LIKE 검색에도 인덱스를 쓴다. 2글자 질의는 MATCH로는 안 되므로 LIKE로도 본다.
  if (name === 'trigram') res['LIKE %인증%'] = db.prepare(`SELECT count(*) c FROM t_${name} WHERE body LIKE ?`).get('%인증%').c > 0 ? 'hit' : 'miss';
  console.log(name.padEnd(10), JSON.stringify(res));
}
