import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { DevWikiError } from '../errors.ts';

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
    this.#db.exec('PRAGMA busy_timeout = 5000');
    if (!options.readOnly) {
      this.#db.exec('PRAGMA journal_mode = WAL');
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
      this.#db.exec(this.#depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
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
