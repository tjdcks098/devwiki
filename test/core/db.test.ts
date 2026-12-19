import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { Db } from '../../src/core/db/adapter.ts';
import { MIGRATIONS, migrate, SCHEMA_VERSION } from '../../src/core/db/schema.ts';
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

test('v1 인덱스는 v2로 올라가며 covers 열이 생기고 문서 캐시가 비워진다', () => {
  const path = join(tempDir(), 'index.db');
  const db = new Db(path);
  db.exec(MIGRATIONS[0]!);
  db.exec('PRAGMA user_version = 1');
  db.run("INSERT INTO meta VALUES ('intent_cache', '{}')");
  db.run("INSERT INTO intent_docs (id, type, status, path, file_hash) VALUES ('DEC-001', 'decision', 'accepted', 'x.md', 'h')");
  migrate(db);
  assert.equal(db.get<{ user_version: number }>('PRAGMA user_version')?.user_version, SCHEMA_VERSION);
  assert.equal(db.get<{ covers: string }>("SELECT covers FROM intent_docs WHERE id = 'DEC-001'")?.covers, '[]');
  assert.equal(db.get('SELECT * FROM meta WHERE key = ?', 'intent_cache'), undefined, '다음 동기화가 문서를 다시 읽게 한다');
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

test('여러 프로세스가 새 인덱스를 동시에 열어도 마이그레이션을 한 번씩만 하고 실패하지 않는다', async () => {
  const src = (rel: string) => pathToFileURL(join(import.meta.dirname, '../../src/core/db', rel)).href;
  const child = `const { Db } = await import(process.argv[1]);
const { migrate } = await import(process.argv[2]);
const db = new Db(process.argv[3]);
migrate(db);
db.close();`;
  for (let round = 0; round < 3; round++) {
    const file = join(tempDir(), 'index.db');
    const results = await Promise.all(Array.from({ length: 5 }, () => new Promise<{ code: number | null; err: string }>(done => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', child, src('adapter.ts'), src('schema.ts'), file]);
      let err = '';
      p.stderr.on('data', d => (err += d));
      p.on('exit', code => done({ code, err }));
    })));
    assert.deepEqual(results.filter(r => r.code !== 0).map(r => r.err.split('\n').find(l => /Error/.test(l))), [], `round ${round}`);
    const db = new Db(file);
    assert.equal(db.get<{ user_version: number }>('PRAGMA user_version')?.user_version, SCHEMA_VERSION);
    db.close();
  }
});
