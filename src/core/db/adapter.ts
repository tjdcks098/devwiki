import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { DevWikiError } from '../errors.ts';
import { sleep } from '../fsx.ts';

/** 다른 프로세스의 쓰기 잠금을 기다리는 최대 시간 */
const BUSY_TIMEOUT_MS = 5000;
const SQLITE_BUSY = 5;
/**
 * 검사점 뒤 WAL 파일을 이 크기로 줄인다. 기본은 줄이지 않아, 큰 갱신 한 번에 커진 WAL(이 저장소에서 7.5MB)이 계속 남는다.
 * 자동 검사점 기준(1000쪽, 약 4MB)과 같게 둔다
 */
const WAL_SIZE_LIMIT_BYTES = 4 * 1024 * 1024;

// 새 DB를 여러 프로세스가 동시에 WAL로 바꾸면 SQLite는 교착을 피하려고 busy_timeout을 기다리지 않고 바로 locked를 낸다.
// 그래서 이 문장만 같은 시간 안에서 다시 시도한다
function enableWal(db: DatabaseSync): void {
  const until = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode = WAL');
      return;
    } catch (e) {
      // 확장 코드(SQLITE_BUSY_RECOVERY 등)도 아래 8비트가 SQLITE_BUSY다
      if (((e as { errcode?: number }).errcode ?? 0) % 256 !== SQLITE_BUSY || Date.now() >= until) throw e;
      sleep(20);
    }
  }
}

export type SqlValue = null | number | bigint | string | Uint8Array;

export interface RunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface OpenOptions {
  readOnly?: boolean;
}

/**
 * SQLite 접근을 이 클래스 하나로 모은다.
 * node:sqlite가 아직 RC 단계라, 문제가 생기면 이 파일만 better-sqlite3로 바꾸면 되도록 하기 위해서다.
 */
export class Db {
  readonly path: string;
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();
  #depth = 0;

  constructor(path: string, options: OpenOptions = {}) {
    this.path = path;
    this.#db = new DatabaseSync(path, { readOnly: options.readOnly ?? false });
    // hook(읽기)과 update(쓰기)가 동시에 돌 수 있어 WAL과 대기 시간을 둔다.
    this.#db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    if (!options.readOnly) {
      enableWal(this.#db);
      this.#db.exec(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
      this.#db.exec('PRAGMA synchronous = NORMAL');
    }
    this.#db.exec('PRAGMA foreign_keys = ON');
  }

  exec(sql: string): void {
    this.#db.exec(sql);
  }

  all<T>(sql: string, ...params: SqlValue[]): T[] {
    return this.#prepare(sql).all(...params) as T[];
  }

  get<T>(sql: string, ...params: SqlValue[]): T | undefined {
    return this.#prepare(sql).get(...params) as T | undefined;
  }

  run(sql: string, ...params: SqlValue[]): RunResult {
    return this.#prepare(sql).run(...params);
  }

  /**
   * 동기 트랜잭션. 중첩되면 SAVEPOINT로 처리해 안쪽 실패가 바깥 트랜잭션을 깨지 않게 한다.
   * node:sqlite에 transaction() 헬퍼가 없어 직접 구현한다.
   */
  transaction<T>(fn: () => T): T {
    const savepoint = `sp_${this.#depth}`;
    this.#db.exec(this.#depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
    this.#depth++;
    let result: T;
    try {
      result = fn();
      if (result instanceof Promise) throw new DevWikiError('db.asyncTransaction');
    } catch (e) {
      this.#depth--;
      // 디스크가 차거나 쓰기가 실패하면 SQLite가 트랜잭션을 스스로 되돌린다. 또 되돌리면 '트랜잭션이 없다'는 오류가 진짜 원인을 가린다
      if (this.#db.isTransaction) this.#db.exec(this.#depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      throw e;
    }
    this.#depth--;
    this.#db.exec(this.#depth === 0 ? 'COMMIT' : `RELEASE ${savepoint}`);
    return result;
  }

  /** 여러 번 불러도 안전하다 (정리 경로가 겹쳐도 오류가 나지 않게). */
  close(): void {
    if (!this.#db.isOpen) return;
    this.#statements.clear();
    this.#db.close();
  }

  #prepare(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }
}
