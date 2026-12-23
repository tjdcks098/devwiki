// 한 PC에서 더 새 판이 index.db의 스키마를 올려도, 옛 판은 자기 색인을 따로 두고 결정을 계속 낸다
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { acceptIntentDoc, getBrief, getFileContext, getOverview, getResolutionDiff, openWiki, refreshWiki, resolveStaleByAi, writeIntentDoc, type Wiki } from '../../src/core/api.ts';
import { sha1 } from '../../src/core/code/extract.ts';
import { Db } from '../../src/core/db/adapter.ts';
import { SCHEMA_VERSION } from '../../src/core/db/schema.ts';
import { DevWikiError } from '../../src/core/errors.ts';
import { FORMAT } from '../../src/core/format.ts';
import { denyCreate, runCli, setupFixtureWiki } from '../helpers.ts';

const NOW = new Date(2026, 11, 20, 10, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const OWN = `index.db-v${SCHEMA_VERSION}`;
const HOOK = fileURLToPath(new URL('../../src/hooks/main.ts', import.meta.url));
/** 새 판이 스키마를 올리며 할 만한 일: 이 판이 모르는 칸·표·뷰를 더한다 */
const NEWER = "ALTER TABLE files ADD COLUMN extra TEXT DEFAULT 'x'; CREATE TABLE future (a TEXT PRIMARY KEY); CREATE VIEW future_names AS SELECT path FROM files;";

/** 결정 하나(src/util/helpers.ts)를 승인한 위키. 색인을 바꾸려면 닫혀 있어야 하므로 닫아 돌려준다 */
async function seeded() {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki, { now: NOW });
  const { id } = writeIntentDoc(wiki, { type: 'decision', title: '해시만 저장한다', body: '처음 승인한 글', covers: ['src/util/helpers.ts', 'src/util/helpers.ts#hashPassword'] }, NOW);
  acceptIntentDoc(wiki, id, NOW);
  await refreshWiki(wiki, { now: NOW });
  wiki.close();
  return { root, id, dir: wiki.paths.dir, records: () => [wiki.paths.reviews, wiki.paths.approvals].map(f => readFileSync(f, 'utf8')) };
}

function sql(file: string, text: string): void {
  const db = new DatabaseSync(file);
  db.exec(text);
  db.close();
}
const raise = (dir: string, text = NEWER) => sql(join(dir, 'index.db'), `${text}; PRAGMA user_version = ${SCHEMA_VERSION + 1};`);
const makeNewer = (dir: string) => writeFileSync(join(dir, 'format.yaml'), `intent_rules: ${FORMAT.intent_rules}\nextractor: ${FORMAT.extractor + 1}\nschema: ${FORMAT.schema + 1}\n`);

/** 열린 색인은 Windows에서 지우지 못하므로 시험 폴더를 치우기 전에 닫는다 */
async function withWiki(root: string, use: (wiki: Wiki) => Promise<void>): Promise<void> {
  const wiki = openWiki(root);
  try {
    await use(wiki);
  } finally {
    wiki.close();
  }
}

const decided = async (wiki: Wiki) => (await getFileContext(wiki, ['src/util/helpers.ts'], { source: 'test' })).text?.includes('해시만 저장한다') ?? false;
const stale = async (wiki: Wiki) => (await getOverview(wiki)).stale.length;
const errKey = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof DevWikiError ? e.key : String(e);
  }
  return 'no error';
};

test('더 새 판이 색인만 올렸으면 자기 색인을 따로 두고 그대로 읽고 쓰며, 새 판의 색인은 건드리지 않는다', async () => {
  const { root, dir, id, records } = await seeded();
  raise(dir);
  const [index, before] = [readFileSync(join(dir, 'index.db')), records()];
  await withWiki(root, async wiki => {
    assert.equal(wiki.db.path, join(dir, OWN));
    assert.ok(await decided(wiki), '파일을 확인하기 전에도 결정이 나간다');
    assert.equal(wiki.db.get<{ body: string }>('SELECT value AS body FROM meta WHERE key = ?', `approved_body:${id}`)?.body.includes('처음 승인한 글'), true, '승인한 글은 색인에만 있다');
    assert.ok(wiki.db.get('SELECT 1 FROM review_snapshots'), '검토 때의 글도 색인에만 있다');
    assert.ok((await refreshWiki(wiki, { now: NOW })).code.full);
    assert.deepEqual(records(), before, '기록을 다시 쓰지 않는다');
    assert.equal(await stale(wiki), 0);
    assert.equal((await getOverview(wiki)).health.ownIndex, `.devwiki/${OWN}`);
    assert.match((await getBrief(wiki, { source: 'test' })).text, /해시만 저장한다/);
    // 위키 파일은 이 판의 형식 그대로라 쓰는 것도 된다
    writeIntentDoc(wiki, { type: 'note', title: '메모', body: 'x' }, NOW);
  });
  assert.deepEqual(readFileSync(join(dir, 'index.db')), index);
  assert.match(runCli(['status', '--root', root]).stdout, new RegExp(`its own index in \\.devwiki/${OWN}`));
});

test('위키 파일까지 새 판이 고쳤으면 읽기만 하되, 따로 둔 색인은 계속 새로 고친다', async () => {
  const { root, dir, records } = await seeded();
  raise(dir);
  makeNewer(dir);
  const before = records();
  await withWiki(root, async wiki => {
    writeFileSync(join(root, 'src/util/later.ts'), 'export const later = 1;\n');
    await refreshWiki(wiki, { now: NOW });
    assert.ok(wiki.db.get("SELECT 1 FROM symbols WHERE file = 'src/util/later.ts'"), '새 판이 더 돌지 않아도 색인이 낡지 않는다');
    assert.ok(await decided(wiki));
    assert.deepEqual(records(), before);
    assert.equal(errKey(() => writeIntentDoc(wiki, { type: 'note', title: '메모', body: 'x' }, NOW)), 'wiki.olderVersion');
  });
});

test('추출 규칙까지 새 판의 것이면 옮긴 색인을 이 판의 규칙으로 다시 읽고, 바뀌지 않은 코드는 검토할 것으로 올리지 않는다', async () => {
  const { root, dir, records } = await seeded();
  const db = new DatabaseSync(join(dir, 'index.db'));
  const { hash } = db.prepare("SELECT hash FROM symbols WHERE qualified_name = 'hashPassword'").get() as { hash: string };
  db.close();
  raise(dir, `${NEWER} UPDATE symbols SET hash = 'new-' || hash; UPDATE meta SET value = '${FORMAT.extractor + 1}' WHERE key = 'extractor_version';`);
  // 새 판은 검토 기록도 자기 규칙의 해시로 옮겨 적는다
  const reviews = join(dir, 'reviews.yaml');
  assert.ok(records()[0]!.includes(sha1(hash)));
  writeFileSync(reviews, records()[0]!.replaceAll(sha1(hash), sha1(`new-${hash}`)));
  makeNewer(dir);
  await withWiki(root, async wiki => {
    await refreshWiki(wiki, { now: NOW });
    assert.equal(wiki.db.get<{ n: number }>("SELECT count(*) AS n FROM symbols WHERE hash LIKE 'new-%'")?.n, 0);
    assert.equal(await stale(wiki), 0);
    assert.ok(await decided(wiki));
  });
});

test('이 판이 아는 표나 칸이 없으면(뷰나 계산 열로 바꿔치기한 것도) 옮기지 않고 파일에서 다시 만든다', async () => {
  const endless = 'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT';
  for (const text of [
    'DROP VIEW link_names; ALTER TABLE files RENAME TO old_files',
    'DROP VIEW link_names; ALTER TABLE files RENAME COLUMN hash TO digest',
    `DROP TABLE review_snapshots; CREATE VIEW review_snapshots AS ${endless} n AS doc_id, n AS cover_key, n AS snapshot, n AS at FROM r`,
    'DROP TABLE meta; CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT AS (key || key))',
    // 가상 표는 sqlite_master에 'table'로 적힌다. 읽으면 그 뒤의 뷰를 돌린다
    `DROP TABLE review_snapshots; CREATE VIEW endless AS ${endless} n AS id, n AS target, n AS target_hash, n AS path, n AS file_hash FROM r;
      CREATE VIRTUAL TABLE review_snapshots USING fts5(target, target_hash, path, file_hash, content='endless', content_rowid='id')`,
    // 칸 이름을 묻는 것만으로 2의 18제곱 번 펼친다
    `DROP TABLE dirs; CREATE VIEW v0 AS SELECT 'a' AS path, 'b' AS first_seen; ${Array.from({ length: 18 }, (_, i) => `CREATE VIEW v${i + 1} AS SELECT x.path, y.first_seen FROM v${i} x, v${i} y;`).join(' ')} CREATE VIEW dirs AS SELECT * FROM v18`,
  ]) {
    const { root, dir, records } = await seeded();
    raise(dir, text);
    const before = records();
    const start = performance.now();
    openWiki(root).close();
    assert.ok(performance.now() - start < 5000, text);
    await withWiki(root, async wiki => {
      assert.equal(wiki.db.get<{ n: number }>('SELECT count(*) AS n FROM intent_docs')?.n, 0, text);
      await refreshWiki(wiki, { now: NOW });
      assert.ok(await decided(wiki), text);
      assert.equal(await stale(wiki), 0, text);
    });
    assert.deepEqual(records(), before, text);
  }
});

test('저장소가 심은 따로 둔 색인도 index.db와 같이 가려낸다', async () => {
  const { root, dir } = await seeded();
  raise(dir);
  sql(join(dir, OWN), `CREATE VIEW intent_docs AS SELECT 1 AS id; PRAGMA user_version = ${SCHEMA_VERSION}`);
  assert.equal(errKey(() => openWiki(root)), 'db.planted');
});

test('따로 둔 색인이나 곁 파일이 위키 폴더 밖의 파일을 가리키는 링크면 열지 않아 그 파일이 그대로다', async t => {
  const { root, dir } = await seeded();
  raise(dir);
  const mine = join(root, 'src/util/helpers.ts');
  const before = readFileSync(mine, 'utf8');
  for (const name of [OWN, `${OWN}-wal`, `${OWN}-shm`, `${OWN}-journal`]) {
    try {
      symlinkSync(mine, join(dir, name), 'file');
    } catch {
      return t.skip('이 환경은 링크를 만들 수 없다');
    }
    assert.equal(errKey(() => openWiki(root)), 'wiki.linkOutside', name);
    assert.equal(readFileSync(mine, 'utf8'), before, name);
    rmSync(join(dir, name));
  }
});

test('여러 hook이 함께 처음 열어도 색인 하나를 만들고 모두 결정을 낸다', async () => {
  const { root, dir } = await seeded();
  raise(dir);
  const out = await Promise.all(Array.from({ length: 6 }, (_, i) => new Promise<string>(resolve => {
    const child = spawn(process.execPath, [HOOK, '--root', root], { stdio: ['pipe', 'pipe', 'ignore'] });
    let text = '';
    child.stdout.on('data', (d: Buffer) => (text += d.toString()));
    child.on('close', () => resolve(text));
    child.stdin.end(JSON.stringify({ session_id: `s${i}`, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(root, 'src/util/helpers.ts') } }));
  })));
  for (const text of out) assert.match(text, /처음 승인한 글/);
});

test('이 판이 index.db를 다시 쓰면 따로 둔 색인을 지우고, 다른 판의 것은 30일 동안 안 쓰였을 때만 지운다', async () => {
  const { root, dir } = await seeded();
  const put = (name: string, days: number) => {
    // 1바이트면 POSIX의 SQLite가 빈 파일로 보고 곁의 -wal을 지운다
    writeFileSync(join(dir, name), 'not a database');
    utimesSync(join(dir, name), NOW, new Date(NOW.getTime() - days * DAY));
  };
  put(OWN, 0);
  put(`${OWN}-wal`, 0);
  put('index.db-v3', 31);
  put('index.db-v3-shm', 31);
  put('index.db-v4', 29);
  // 쓰는 동안에는 -wal만 새로워진다
  put('index.db-v5', 31);
  put('index.db-v5-wal', 1);
  put('index.db-vault', 99);
  const own = () => readdirSync(dir).filter(n => n.startsWith('index.db-v') && !n.endsWith('-shm')).sort();
  const left = ['index.db-v4', 'index.db-v5', 'index.db-v5-wal', 'index.db-vault'];
  // 읽으려고 연 자리에 SQLite가 남기는 -shm은 보지 않는다
  await withWiki(root, async wiki => void (await refreshWiki(wiki, { now: NOW })));
  assert.deepEqual(own(), left);

  raise(dir);
  await withWiki(root, async wiki => void (await refreshWiki(wiki, { now: new Date(NOW.getTime() + 400 * DAY) })));
  assert.ok(existsSync(join(dir, OWN)), '지금 쓰는 것은 오래됐어도 둔다');
});

test('따로 만들 수 없는 폴더면 어느 색인을 왜 못 만들었는지 알린다', async t => {
  const { root, dir } = await seeded();
  raise(dir);
  // 새 판의 GUI가 떠 있어 곁 파일(-wal)이 이미 있다. 없으면 index.db부터 열지 못한다
  const gui = new DatabaseSync(join(dir, 'index.db'));
  try {
    gui.exec('SELECT 1 FROM meta');
    if (!denyCreate(dir)) return t.skip('막을 수 없는 계정');
    assert.equal(errKey(() => openWiki(root)), 'db.ownBlocked');
  } finally {
    gui.close();
  }
});

test('채우다 디스크가 차면 다 만든 색인으로 남기지 않아, 자리가 나면 다음에 여는 쪽이 채운다', async () => {
  const { root, dir } = await seeded();
  raise(dir, "INSERT INTO meta WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r LIMIT 200) SELECT 'pad' || n, hex(randomblob(500)) FROM r");
  const run = Db.prototype.run;
  Db.prototype.run = function (text, ...params) {
    // 지금 크기에서 더 늘리지 못하게 한다. SQLite는 넘치는 쓰기에서 진짜 '디스크가 참' 오류를 내고 트랜잭션을 스스로 되돌린다
    if (text.startsWith('INSERT OR REPLACE INTO main."')) this.exec('PRAGMA max_page_count = 1');
    return run.call(this, text, ...params);
  };
  try {
    assert.throws(() => openWiki(root), { key: 'db.ownBlocked', message: /disk is full/ });
  } finally {
    Db.prototype.run = run;
  }
  await withWiki(root, async wiki => assert.ok(await decided(wiki)));
});

test('새 판의 색인이 깨져 있으면 옮기지 않고 파일에서 다시 만든다', async () => {
  const { root, dir } = await seeded();
  raise(dir);
  const file = join(dir, 'index.db');
  const db = new DatabaseSync(file);
  const { page, size } = db.prepare("SELECT rootpage AS page, page_size AS size FROM sqlite_master, pragma_page_size WHERE name = 'symbols'").get() as { page: number; size: number };
  db.close();
  const fd = openSync(file, 'r+');
  writeSync(fd, Buffer.alloc(size, 0xab), 0, size, (page - 1) * size);
  closeSync(fd);
  await withWiki(root, async wiki => {
    assert.equal(wiki.db.path, join(dir, OWN));
    await refreshWiki(wiki, { now: NOW });
    assert.ok(await decided(wiki));
  });
});

test('새 판이 올리기 전부터 떠 있던 이 판의 프로세스는 다른 프로세스가 따로 쓰는 색인을 지우지 않고, 거기서 한 해소의 근거를 본다', async () => {
  const { root, dir, id } = await seeded();
  const target = 'src/util/helpers.ts#hashPassword';
  const base = async (wiki: Wiki) => (await getResolutionDiff(wiki, id, target)).base;
  await withWiki(root, async gui => {
    raise(dir);
    await withWiki(root, async mcp => {
      assert.equal(mcp.db.path, join(dir, OWN));
      const file = join(root, 'src/util/helpers.ts');
      writeFileSync(file, readFileSync(file, 'utf8').replace(".join('')", ".join('-')"));
      await refreshWiki(mcp);
      const [done] = await resolveStaleByAi(mcp, [{ docId: id, coverKey: target, note: '확인함' }]);
      assert.equal(done?.error, undefined);
      assert.equal(await base(mcp), 'snapshot');
    });
    await refreshWiki(gui);
    assert.ok(existsSync(join(dir, OWN)));
    assert.equal(await base(gui), 'snapshot');
  });
});

/** 옛 판이 따로 쓰던 색인. 그 판은 심볼을 다른 규칙으로 해시했다 */
const OLDER_RULES = `UPDATE symbols SET hash = 'old-' || hash; UPDATE meta SET value = '${FORMAT.extractor - 1}' WHERE key = 'extractor_version'`;
function olderIndex(dir: string, text = '', rules = OLDER_RULES): string {
  const file = join(dir, `index.db-v${SCHEMA_VERSION - 1}`);
  copyFileSync(join(dir, 'index.db'), file);
  sql(file, `${rules}; ${text}; PRAGMA user_version = ${SCHEMA_VERSION - 1};`);
  return file;
}
const symbolHash = (dir: string) => {
  const db = new DatabaseSync(join(dir, 'index.db'), { readOnly: true });
  const { hash } = db.prepare("SELECT hash FROM symbols WHERE qualified_name = 'hashPassword'").get() as { hash: string };
  db.close();
  return hash;
};
const count = (wiki: Wiki, text: string) => wiki.db.get<{ n: number }>(`SELECT count(*) AS n FROM ${text}`)?.n;

test('옛 판으로 돌아가 일하다 다시 올리면, 옛 판이 적은 검토 기록은 바뀌지 않은 코드에서 그대로이고 바뀐 코드에서만 다시 볼 것이 된다', async () => {
  const { root, dir } = await seeded();
  const hash = symbolHash(dir);
  olderIndex(dir);
  const reviews = join(dir, 'reviews.yaml');
  writeFileSync(reviews, readFileSync(reviews, 'utf8').replaceAll(sha1(hash), sha1(`old-${hash}`)));
  await withWiki(root, async wiki => {
    // 올린 뒤 첫 일이 세션 시작이 아니면(열려 있던 세션의 편집 hook) 전체 확인보다 먼저 판정한다
    await refreshWiki(wiki, { paths: ['src/util/helpers.ts'], now: NOW });
    assert.equal(count(wiki, "links WHERE state = 'stale'"), 1);
    // 옮긴 것을 적은 뒤, 다시 판정하기 전에 프로세스가 끝났다
    const db = wiki.db as unknown as Record<'transaction' | 'run', (...args: unknown[]) => unknown>;
    const { transaction, run } = db;
    db.transaction = fn => {
      const result = transaction.call(wiki.db, fn);
      if (count(wiki, "meta WHERE key LIKE 'adopted:%'")) db.transaction = db.run = () => assert.fail('끝남');
      return result;
    };
    await assert.rejects(refreshWiki(wiki, { now: NOW }), /끝남/);
    Object.assign(db, { transaction, run });
    assert.equal(count(wiki, "links WHERE state = 'stale'"), 1);
    await refreshWiki(wiki, { now: NOW });
    assert.equal(count(wiki, "links WHERE state = 'stale'"), 0);
    assert.ok(readFileSync(reviews, 'utf8').includes(sha1(hash)), '이 판의 해시로 옮겨 적는다');
    const file = join(root, 'src/util/helpers.ts');
    writeFileSync(file, readFileSync(file, 'utf8').replace(".join('')", ".join('-')"));
    await refreshWiki(wiki, { now: NOW });
    assert.equal(count(wiki, "links WHERE state = 'stale'"), 2, '파일과 심볼');
  });
});

test('옛 판의 색인에만 있는 승인 때의 글과 해소의 근거는 옮기고, 이 색인에 맞는 것이 있으면 덮지 않는다', async () => {
  for (const mine of [false, true]) {
    const { root, dir, id } = await seeded();
    const [target, hash] = ['src/util/helpers.ts#hashPassword', symbolHash(dir)];
    const prev = (next: string, before: string) => `INSERT INTO review_prev (doc_id, target, new_hash, prev_hash) VALUES ('${id}', '${target}', '${next}', '${before}')`;
    const body = `approved_body:${id}`;
    // mine: 이 판에서 나중에 승인하고 해소했다. 옛 판의 색인에는 그 전의 것이 남아 있다
    olderIndex(dir, mine ? `UPDATE meta SET value = '{"title":"옛 제목","body":"옛 글"}' WHERE key = '${body}'; ${prev('gone', 'older')}` : prev(sha1(`old-${hash}`), 'older'));
    sql(join(dir, 'index.db'), mine ? prev(sha1(hash), 'mine') : `DELETE FROM meta WHERE key = '${body}'`);
    await withWiki(root, async wiki => {
      await refreshWiki(wiki, { now: NOW });
      assert.match(wiki.db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', body)?.value ?? '', /처음 승인한 글/);
      const kept = wiki.db.get<{ new_hash: string; prev_hash: string }>('SELECT new_hash, prev_hash FROM review_prev');
      assert.deepEqual([kept?.new_hash, kept?.prev_hash], [sha1(hash), mine ? 'mine' : 'older']);
    });
  }
});

test('저장소가 심은 옛 판의 색인은 읽지 않는다', async () => {
  const { root, dir } = await seeded();
  sql(join(dir, 'index.db-v3'), 'CREATE VIEW meta AS WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT n AS key, n AS value FROM r; PRAGMA user_version = 3');
  await withWiki(root, async wiki => {
    await refreshWiki(wiki, { now: NOW });
    assert.equal(count(wiki, "meta WHERE key LIKE 'adopted:%'"), 0);
    assert.ok(await decided(wiki));
  });
});

test('옛 판의 색인을 거둬도 정말 바뀐 것은 다시 볼 것으로 남는다: 가리키던 파일이 없어진 구조, 옛 규칙이 보지 못하는 변경', async () => {
  const states = (wiki: Wiki) => Object.fromEntries(wiki.db.all<{ target: string; state: string }>('SELECT target, state FROM links').map(l => [l.target, l.state]));
  for (const rules of ['', OLDER_RULES]) {
    const { root, dir } = await seeded();
    mkdirSync(join(root, 'app'));
    writeFileSync(join(root, 'app/main.py'), 'from store import save\n');
    writeFileSync(join(root, 'store.py'), 'def save():\n    pass\n');
    await withWiki(root, async wiki => {
      await refreshWiki(wiki, { now: NOW });
      const { id } = writeIntentDoc(wiki, { type: 'decision', title: 'app은 저장소만 부른다', covers: ['structure:app/**'] }, NOW);
      acceptIntentDoc(wiki, id, NOW);
      await refreshWiki(wiki, { now: NOW });
    });
    olderIndex(dir, '', rules);
    rmSync(join(root, 'store.py'));
    await withWiki(root, async wiki => {
      await refreshWiki(wiki, { now: NOW });
      assert.equal(states(wiki)['structure:app/**'], 'stale', rules);
    });
  }

  const { root, dir } = await seeded();
  const [target, reviews, hash] = ['src/util/helpers.ts#hashPassword', join(dir, 'reviews.yaml'), symbolHash(dir)];
  const older = olderIndex(dir, "UPDATE symbols SET hash = 'blind' WHERE qualified_name = 'hashPassword'");
  await withWiki(root, async wiki => {
    await refreshWiki(wiki, { now: NOW });
    const file = join(root, 'src/util/helpers.ts');
    writeFileSync(file, readFileSync(file, 'utf8').replace(".join('')", ".join('-')"));
    await refreshWiki(wiki, { now: NOW });
    assert.equal(states(wiki)[target], 'stale');
    // 옛 판이 바뀐 파일을 읽었는데 그 판의 해시로는 그대로다. 옛 판의 검토 기록이 돌아왔다
    sql(older, `UPDATE files SET hash = '${wiki.db.get<{ hash: string }>("SELECT hash FROM files WHERE path = 'src/util/helpers.ts'")?.hash}' WHERE path = 'src/util/helpers.ts'`);
    writeFileSync(reviews, readFileSync(reviews, 'utf8').replaceAll(sha1(hash), sha1('blind')));
    await refreshWiki(wiki, { now: NOW });
    assert.equal(states(wiki)[target], 'stale');
  });
});

test('거둔 뒤 옛 판에서 승인만 해도 그 글을 다시 옮기고, git이 작업 트리를 바꾸는 동안에는 거두거나 지우지 않는다', async () => {
  const { root, dir, id } = await seeded();
  const approved = (file: string) => {
    const db = new DatabaseSync(file, { readOnly: true });
    const { value } = db.prepare('SELECT value FROM meta WHERE key = ?').get(`approved_body:${id}`) as { value: string };
    db.close();
    return value;
  };
  const text = approved(join(dir, 'index.db'));
  const older = olderIndex(dir, `DELETE FROM meta WHERE key = 'approved_body:${id}'`);
  copyFileSync(join(dir, 'index.db'), join(dir, OWN));
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'index.lock'), '');
  await withWiki(root, async wiki => {
    const adopted = () => count(wiki, "meta WHERE key LIKE 'adopted:%'");
    await refreshWiki(wiki, { now: NOW });
    assert.deepEqual([adopted(), existsSync(join(dir, OWN))], [0, true]);
    rmSync(join(root, '.git', 'index.lock'));
    await refreshWiki(wiki, { now: NOW });
    assert.deepEqual([adopted(), existsSync(join(dir, OWN))], [2, false]);

    // 승인은 색인을 확인한 시각을 바꾸지 않는다
    wiki.db.run('DELETE FROM meta WHERE key = ?', `approved_body:${id}`);
    sql(older, `INSERT INTO meta (key, value) VALUES ('approved_body:${id}', '${text}')`);
    await refreshWiki(wiki, { now: NOW });
    assert.equal(approved(join(dir, 'index.db')), text);

    // 쓰인 것이 없으면 다시 읽지 않는다. 읽느라 생긴 빈 -wal은 쓴 것이 아니다
    wiki.db.run('DELETE FROM meta WHERE key = ?', `approved_body:${id}`);
    await refreshWiki(wiki, { now: NOW });
    assert.equal(count(wiki, `meta WHERE key = 'approved_body:${id}'`), 0);
  });
});
