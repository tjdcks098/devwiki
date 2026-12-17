import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { Db } from '../../src/core/db/adapter.ts';
import { migrate, SCHEMA_VERSION } from '../../src/core/db/schema.ts';
import { DevWikiError } from '../../src/core/errors.ts';
import { tempDir } from '../helpers.ts';

const openFresh = () => {
  const db = new Db(join(tempDir(), 'index.db'));
  migrate(db);
  return db;
};

test('마이그레이션은 스키마를 만들고 버전을 기록한다', () => {
  const db = openFresh();
  const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map(r => r.name);
  for (const name of ['files', 'dirs', 'symbols', 'imports', 'refs', 'intent_docs', 'links', 'reconfirm', 'tasks', 'meta', 'fts_symbols', 'fts_docs']) {
    assert.ok(tables.includes(name), name);
  }
  assert.equal(db.get<{ user_version: number }>('PRAGMA user_version')?.user_version, SCHEMA_VERSION);
  db.close();
});

test('마이그레이션을 다시 실행해도 안전하다', () => {
  const path = join(tempDir(), 'index.db');
  let db = new Db(path);
  migrate(db);
  db.close();
  db = new Db(path);
  assert.doesNotThrow(() => migrate(db));
  db.close();
});

test('더 새로운 스키마의 인덱스는 거부한다', () => {
  const db = openFresh();
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
  assert.throws(() => migrate(db), (e: unknown) => e instanceof DevWikiError && e.key === 'db.tooNew');
  db.close();
});

test('트랜잭션은 실패하면 되돌린다', () => {
  const db = openFresh();
  assert.throws(() => db.transaction(() => {
    db.run("INSERT INTO meta VALUES ('a', '1')");
    throw new Error('boom');
  }), /boom/);
  assert.equal(db.get('SELECT * FROM meta WHERE key = ?', 'a'), undefined);
  db.close();
});

test('중첩 트랜잭션은 안쪽 실패만 되돌린다', () => {
  const db = openFresh();
  db.transaction(() => {
    db.run("INSERT INTO meta VALUES ('outer', '1')");
    assert.throws(() => db.transaction(() => {
      db.run("INSERT INTO meta VALUES ('inner', '1')");
      throw new Error('inner fail');
    }));
  });
  assert.deepEqual(db.all<{ key: string }>('SELECT key FROM meta').map(r => r.key), ['outer']);
  db.close();
});

test('비동기 콜백은 트랜잭션에서 거부한다', () => {
  const db = openFresh();
  assert.throws(() => db.transaction(async () => {}), (e: unknown) => e instanceof DevWikiError && e.key === 'db.asyncTransaction');
  db.close();
});

test('FTS5는 접두 질의로 조사가 붙은 한국어 단어를 찾는다', () => {
  const db = openFresh();
  db.run('INSERT INTO fts_docs (id, title, body) VALUES (?, ?, ?)', 'DEC-001', '인증 정책', '인증은 모든 API 핸들러에서 필수다');
  const find = (q: string) => db.all<{ id: string }>('SELECT id FROM fts_docs WHERE fts_docs MATCH ?', q).map(r => r.id);
  assert.deepEqual(find('핸들러*'), ['DEC-001']);
  assert.deepEqual(find('핸들러'), [], '접두 질의가 없으면 못 찾는다 (자동 접두화가 필요한 이유)');
  db.close();
});

test('읽기 전용으로 열면 쓰기를 거부한다', () => {
  const path = join(tempDir(), 'index.db');
  const w = new Db(path);
  migrate(w);
  w.close();
  const r = new Db(path, { readOnly: true });
  assert.throws(() => r.run("INSERT INTO meta VALUES ('x', '1')"));
  r.close();
});
