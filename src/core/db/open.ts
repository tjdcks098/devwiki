// 위키의 색인을 연다. 한 PC에서 두 판을 쓰면(설치한 판의 hook과 개발 중인 판의 GUI 등) 새 판이 index.db의 스키마를 올려 옛 판은 읽지 못한다.
// 색인은 파일에서 다시 만드는 사본이라 그 때문에 멈추지 않는다: 옛 판은 자기 색인을 곁에 따로 두고 계속한다.
// 위키 파일을 고쳐도 되는지는 여기서 정하지 않는다. 그것은 format.yaml이 정한다 (core/format.ts)
import { readdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DevWikiError } from '../errors.ts';
import { guardWikiLinks } from '../fsx.ts';
import { Db } from './adapter.ts';
import { indexVersion, migrate, plantedSchema, SCHEMA_VERSION } from './schema.ts';

/** SQLite가 색인 이름 뒤에 붙이는 곁 파일 */
const SIDES = ['-wal', '-shm', '-journal'] as const;

/** 이 판이 따로 두는 색인. 처음부터 .gitignore에 있던 `index.db-*`에 걸리고, SQLite의 곁 파일 이름과 겹치지 않는다 */
export const ownIndexFile = (file: string): string => `${file}-v${SCHEMA_VERSION}`;

export function openIndex(file: string): Db {
  try {
    return open(file);
  } catch (e) {
    if (!(e instanceof DevWikiError) || e.key !== 'db.tooNew') throw e;
    try {
      return open(ownIndexFile(file), file);
    } catch (own) {
      // SQLite의 오류("unable to open database file")만으로는 어느 파일이고 왜 만들려 했는지 알 수 없다
      throw own instanceof DevWikiError ? own : new DevWikiError('db.ownBlocked', { ...e.params, own: ownIndexFile(file), reason: (own as Error).message });
    }
  }
}

/** @param newer 처음 만드는 색인이면 이 색인에서 채운다 */
function open(file: string, newer?: string): Db {
  // SQLite는 링크를 따라가 가리킨 파일을 색인이나 곁 파일로 덮어쓴다
  for (const side of ['', ...SIDES]) guardWikiLinks(file + side);
  const db = new Db(file);
  try {
    if (newer !== undefined && indexVersion(db) < SCHEMA_VERSION && attachNewer(db, newer)) {
      try {
        migrate(db, () => fill(db));
      } catch (e) {
        // 넘기면 빈 색인이 다 만든 것으로 남아 다시 채우지 않는다
        if (isPassing(e)) throw e;
      } finally {
        db.exec('DETACH DATABASE newer');
      }
    }
    // 채우지 못했으면 떼어 낸 뒤 빈 색인으로 마치고, 첫 전체 확인이 파일에서 채운다. 붙인 채로는 깨진 색인을 SQLite가 다시 읽다 실패한다
    migrate(db);
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

/** 잠금(5), 메모리(7), 읽고 쓰기(10), 디스크가 참(13): 색인이 아니라 그때의 사정 때문에 난 오류라 다시 하면 될 수 있다. 확장 코드는 아래 8비트가 같다 */
const isPassing = (e: unknown): boolean => [5, 7, 10, 13].includes(((e as { errcode?: number }).errcode ?? 0) % 256);

/** 심은 색인은 표 이름에 SQL을 넣을 수 있다 */
const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** 읽기 전용으로 붙인다. 그냥 붙이면 쓰기 트랜잭션이 새 판의 색인까지 잠근다. 붙이지 못하면 빈 색인으로 시작한다 */
function attachNewer(db: Db, file: string): boolean {
  // pathToFileURL은 네트워크 경로의 서버 이름을 authority에 넣는데 SQLite는 그것을 받지 않는다. 경로에 남도록 직접 만든다
  const path = process.platform === 'win32' ? file.replaceAll('\\', '/') : file;
  try {
    db.run('ATTACH DATABASE ? AS newer', `file://${path.startsWith('/') ? '' : '/'}${encodeURI(path).replace(/[?#]/g, encodeURIComponent)}?mode=ro`);
    return true;
  } catch {
    return false;
  }
}

/**
 * 더 새 판의 색인에서 이 판이 아는 표와 칸을 옮긴다. 비워 두면 전체를 다시 읽을 때까지(큰 저장소는 세션 시작 안에 못 끝낸다) 결정이 나가지 않고,
 * 색인에만 있는 것(승인·검토 때의 글, 같은 내용의 옛 해시와 새 해시)을 잃는다. 추출 규칙까지 새 판의 것이면 다음 전체 확인이 이 판의 규칙으로 다시 읽는다.
 * 색인을 만드는 트랜잭션 안에서 돈다. 표나 칸이 하나라도 없으면 던져 모두 되돌리고 빈 색인으로 시작하게 한다. 뷰와 가상 표와 계산 열은 없는 것으로 본다: 저장소가 심은 끝나지 않는 것일 수 있다 (DEC-225)
 */
function fill(db: Db): void {
  const tables = db.all<{ name: string }>("SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'fts_%' ORDER BY rowid");
  for (const { name } of tables) {
    // 칸을 묻는 것만으로 겹겹이 물린 뷰를 끝없이 펼치므로 먼저 본다. 가상 표도 type은 'table'이라 만든 글로 가른다 (SQLite가 앞머리를 늘 이 꼴로 적는다)
    if (!db.get("SELECT 1 FROM newer.sqlite_master WHERE type = 'table' AND name = ? AND sql GLOB 'CREATE TABLE*'", name)) throw new DevWikiError('db.planted', { file: name });
    const columns = (schema: string) => db.all<{ name: string }>('SELECT name FROM pragma_table_info(?, ?)', name, schema).map(c => c.name);
    const [mine, theirs] = [columns('main'), new Set(columns('newer'))];
    if (mine.some(c => !theirs.has(c))) throw new DevWikiError('db.planted', { file: name });
    const [table, list] = [quoted(name), mine.map(quoted).join(', ')];
    db.run(`INSERT OR REPLACE INTO main.${table} (${list}) SELECT ${list} FROM newer.${table}`);
  }
  // 문서는 이 판의 규칙으로 다시 읽는다. 지난번 내용은 머리가 깨진 문서에 쓰므로 둔다 (intent/sync.ts의 lastVersions)
  db.run("UPDATE main.meta SET value = json_set(value, '$.fingerprint', '') WHERE key = 'intent_cache' AND json_valid(value)");
  // 새 판이 자기 색인에 적은 표시다: 규칙의 판 시각, 확인을 그만둔 때
  db.run("DELETE FROM main.meta WHERE key IN ('rules_stamp', 'gave_up')");
}

/** 따로 둔 색인을 이만큼 아무도 쓰지 않으면 그 판은 이제 안 쓰는 것으로 본다. 쓰는 판은 세션 시작마다 색인에 확인 시각을 적는다 */
const OWN_INDEX_KEEP_DAYS = 30;

/**
 * 따로 둔 색인을 거둔다: 이 판이 읽을 수 있는 것(같은 판과 옛 판)에만 있는 기록을 db로 옮기고, 이제 쓰지 않는 것을 지운다.
 * 옮기지 않으면 옛 판에서 일하다 올린 날 바뀌지 않은 코드가 다시 볼 것이 되고, 거기서 한 승인과 해소의 근거를 잃는다 (DEC-229).
 * 이 판이 index.db를 다시 쓰게 됐으면(올렸거나, 사용자가 index.db를 지웠다) 이 판의 것은 바로 지우고, 다른 판의 것은 OWN_INDEX_KEEP_DAYS를 기다린다
 * @param db 지금 쓰는 색인. 전체 확인을 막 마쳐 이 판의 규칙으로 다 읽은 것이어야 한다
 * @param adopt 따로 둔 색인 하나의 기록을 db로 옮긴다
 */
export function mergeOwnIndexes(db: Db, file: string, now: Date, adopt: (from: Db) => void): void {
  // 이 프로세스가 연 뒤에 더 새 판이 index.db를 올렸다. 이 판의 다른 프로세스들은 따로 둔 색인을 쓰고 있다
  const raised = indexVersion(db) > SCHEMA_VERSION;
  const oldest = now.getTime() - OWN_INDEX_KEEP_DAYS * 24 * 60 * 60 * 1000;
  const prefix = `${basename(file)}-v`;
  for (const name of readdirSync(dirname(file))) {
    const version = name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)) ? Number(name.slice(prefix.length)) : null;
    const path = join(dirname(file), name);
    if (version === null || path === db.path) continue;
    try {
      // 읽으려고 여는 것도 빈 -wal을 만든다. 쓴 것이 든 파일의 시각만 본다
      const lastUsed = Math.max(...[path, `${path}-wal`].map(p => statSync(p, { throwIfNoEntry: false })).map(s => (s?.size ? s.mtimeMs : 0)));
      const done = version > SCHEMA_VERSION || adoptFrom(db, path, version, lastUsed, adopt);
      const replaced = version === SCHEMA_VERSION && !raised && done;
      if (!replaced && lastUsed > oldest) continue;
      // 곁 파일부터 지운다. 남으면 같은 이름으로 다시 만든 색인이 옛 내용을 되살린다
      for (const side of [...SIDES, '']) rmSync(path + side, { force: true });
    } catch {
      // Windows는 다른 프로세스가 열어 둔 파일을 지우지 못한다. 다음 확인이 다시 본다
    }
  }
}

/**
 * 지난번에 옮긴 뒤로 쓰인 색인만 옮긴다
 * @returns 옮길 것이 남지 않았는지. 지금은 못 옮겼지만 다음에는 될 수 있으면 false
 */
function adoptFrom(db: Db, path: string, version: number, lastUsed: number, adopt: (from: Db) => void): boolean {
  let from: Db | undefined;
  try {
    for (const side of ['', ...SIDES]) guardWikiLinks(path + side);
    const source = (from = new Db(path, { readOnly: true }));
    // 저장소가 심은 것일 수 있어 index.db와 같이 가려낸다 (DEC-225)
    if (indexVersion(source) !== version || plantedSchema(source)) return true;
    const valueOf = (d: Db, key: string) => d.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)?.value ?? '';
    // 승인은 last_update를 바꾸지 않고 시계는 뒤로 갈 수 있어, 앞섰는지가 아니라 달라졌는지를 본다
    const [at, seen] = [`${valueOf(source, 'last_update')} ${lastUsed}`, `adopted:${version}`];
    if (at === valueOf(db, seen)) return true;
    db.transaction(() => {
      adopt(source);
      db.run('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', seen, at);
    });
    return true;
  } catch (e) {
    // 색인 자체가 잘못됐을 때만 옮길 것이 없다고 본다. 위키 파일을 못 읽은 것이면(깨짐, 다른 프로그램이 쥠) 지우지 않는다
    return (e as { errcode?: number }).errcode !== undefined ? !isPassing(e) : e instanceof DevWikiError && e.key === 'wiki.linkOutside';
  } finally {
    from?.close();
  }
}
