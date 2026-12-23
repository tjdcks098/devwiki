import { DevWikiError } from '../errors.ts';
import type { Db } from './adapter.ts';

/**
 * 버전별 마이그레이션. 인덱스는 언제든 재생성할 수 있는 캐시지만, AI 작업 큐가 들어 있어 버리지 않고 이어 쓴다.
 * 첫 배포 전까지는 v1을 직접 고쳐도 된다. 배포 후에는 새 버전을 뒤에 추가만 한다.
 * 표나 칸을 없애거나 이름을 바꾸면, 같은 PC의 옛 판이 자기 색인을 여기서 채우지 못하고 처음부터 다시 읽는다 (open.ts).
 * meta 값의 꼴을 바꿀 때는 새 열쇠를 쓴다: 옛 판이 그 값을 그대로 옮겨 읽는다.
 * 표를 더하면 옛 판이 따로 둔 색인에는 없다. 거기서 옮겨 오는 자리(api.ts의 adoptRecords)가 그 표를 읽지 않게 한다
 */
export const MIGRATIONS: readonly string[] = [
  // v1: M1-PLAN.md §5
  `
  CREATE TABLE meta (
    key   TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE files (
    path         TEXT PRIMARY KEY,            -- 루트 기준, '/' 표기
    hash         TEXT NOT NULL,
    lang         TEXT,
    size         INTEGER NOT NULL,
    mtime_ms     REAL NOT NULL,               -- 크기와 함께 같으면 내용을 읽지 않고 건너뛴다
    first_seen   TEXT NOT NULL,
    parse_status TEXT NOT NULL DEFAULT 'ok'   -- ok | partial | unsupported(파서 없음)
  );

  CREATE TABLE dirs (
    path       TEXT PRIMARY KEY,
    first_seen TEXT NOT NULL                  -- 새 영역 판정에 쓴다 (PLAN.md §7.3)
  );

  CREATE TABLE symbols (
    id             INTEGER PRIMARY KEY,
    file           TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
    name           TEXT NOT NULL,
    qualified_name TEXT NOT NULL,             -- 예: AuthService.login. 오버로드 때문에 유일하지 않다
    kind           TEXT NOT NULL,
    exported       INTEGER NOT NULL DEFAULT 0,
    signature      TEXT,
    doc            TEXT,
    start_line     INTEGER NOT NULL,
    end_line       INTEGER NOT NULL,
    hash           TEXT NOT NULL
  );
  CREATE INDEX symbols_by_file ON symbols(file, qualified_name);
  CREATE INDEX symbols_by_name ON symbols(name);

  CREATE TABLE imports (
    from_file     TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
    specifier     TEXT NOT NULL,
    resolved_file TEXT,                       -- 외부 패키지나 해석 실패는 NULL
    names         TEXT                        -- JSON 배열
  );
  CREATE INDEX imports_by_from ON imports(from_file);
  CREATE INDEX imports_by_resolved ON imports(resolved_file);

  -- 대상은 심볼 id가 아니라 (파일, 이름)으로 둔다. 재인덱싱해도 참조가 깨지지 않게 하기 위해서다.
  CREATE TABLE refs (
    from_file TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
    from_line INTEGER NOT NULL,
    to_file   TEXT,
    to_name   TEXT NOT NULL
  );
  CREATE INDEX refs_by_target ON refs(to_file, to_name);
  CREATE INDEX refs_by_from ON refs(from_file);

  -- 의도 문서의 원본은 Markdown이다. 이 테이블은 조회용 캐시다.
  CREATE TABLE intent_docs (
    id             TEXT PRIMARY KEY,
    type           TEXT NOT NULL,
    status         TEXT NOT NULL,
    path           TEXT NOT NULL,
    title          TEXT,
    decided_at     TEXT,
    last_confirmed TEXT,
    strength       TEXT,
    body           TEXT NOT NULL DEFAULT '',  -- hook이 Markdown을 다시 읽지 않고 DB만으로 컨텍스트를 만들게 하기 위해 둔다
    file_hash      TEXT NOT NULL
  );

  CREATE TABLE links (
    doc_id        TEXT NOT NULL,
    target_kind   TEXT NOT NULL,              -- file | glob | symbol
    target        TEXT NOT NULL,
    reviewed_hash TEXT,
    state         TEXT NOT NULL DEFAULT 'ok', -- ok | stale | broken
    PRIMARY KEY (doc_id, target_kind, target)
  );
  CREATE INDEX links_by_state ON links(state);

  CREATE TABLE reconfirm (
    id         INTEGER PRIMARY KEY,
    doc_id     TEXT NOT NULL,
    trigger    TEXT NOT NULL,                 -- time | change | new_area | conflict
    area       TEXT,
    created_at TEXT NOT NULL,
    state      TEXT NOT NULL DEFAULT 'open'
  );

  CREATE TABLE tasks (
    id         INTEGER PRIMARY KEY,
    kind       TEXT NOT NULL,                 -- bootstrap | explain | link_suggest
    payload    TEXT NOT NULL,
    state      TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL,
    updated_at TEXT,
    result     TEXT
  );
  CREATE INDEX tasks_by_state ON tasks(state, kind);

  -- 한국어 조사 때문에 검색어는 접두 질의로 바꿔 쓴다 (PLAN.md §11.5).
  CREATE VIRTUAL TABLE fts_symbols USING fts5(
    name, qualified_name, signature, doc, file UNINDEXED,
    tokenize = 'unicode61'
  );
  CREATE VIRTUAL TABLE fts_docs USING fts5(
    id UNINDEXED, title, body,
    tokenize = 'unicode61'
  );
  `,
  // v2 (2026-12-18): 문서가 적어 둔 covers를 상태와 상관없이 저장한다.
  // links에는 승인·미결 문서만 들어가서, 제안을 검토할 때 연결이 "없음"으로 보였다 (CivilSim에서 제안 2개가 이 때문에 잘못 거절됨).
  // 이미 있는 문서 캐시를 지워 다음 동기화가 문서를 다시 읽어 이 열을 채우게 한다.
  `
  ALTER TABLE intent_docs ADD COLUMN covers TEXT NOT NULL DEFAULT '[]';
  DELETE FROM meta WHERE key = 'intent_cache';
  `,
  // v3 (2026-12-18): 사람이 보는 위키 구조 (PLAN.md §13, DEC-033).
  // 문서 사이 링크([[ID]], [[이름]])는 doc_refs에, 주제 페이지 본문의 코드 링크는 links에 source = 'body'로 넣는다.
  // 새 필드(parent, implementation)를 채우도록 문서 캐시를 지운다.
  `
  ALTER TABLE intent_docs ADD COLUMN parent TEXT;
  ALTER TABLE intent_docs ADD COLUMN implementation TEXT;
  ALTER TABLE links ADD COLUMN source TEXT NOT NULL DEFAULT 'covers'; -- covers | body

  CREATE TABLE doc_refs (
    from_id     TEXT NOT NULL,
    target      TEXT NOT NULL,                -- 본문에 적힌 그대로 (ID 또는 문서 제목)
    resolved_id TEXT,                         -- 찾지 못했거나 제목이 여럿과 맞으면 NULL
    PRIMARY KEY (from_id, target)
  );
  CREATE INDEX doc_refs_by_resolved ON doc_refs(resolved_id);
  DELETE FROM meta WHERE key = 'intent_cache';
  `,
  // v4 (2026-12-18): 결정 섹션이 대체 관계(이 결정을 무엇이 대체했나)를 보여주도록 supersedes를 저장한다.
  `
  ALTER TABLE intent_docs ADD COLUMN supersedes TEXT;
  DELETE FROM meta WHERE key = 'intent_cache';
  `,
  // v5 (2026-12-18): 검토 당시 코드 내용 (link/snapshots.ts). "마지막 검토 뒤 바뀐 내용"의 비교 기준이다.
  // 연결이 ok인 동안 대상 파일들을 (대상, 검토 해시)별로 담고, 내용은 파일 해시로 한 번만 담는다.
  `
  CREATE TABLE review_snapshots (
    target      TEXT NOT NULL,                -- covers 키
    target_hash TEXT NOT NULL,                -- 검토한 대상 해시 (links.reviewed_hash)
    path        TEXT NOT NULL,
    file_hash   TEXT NOT NULL,
    PRIMARY KEY (target, target_hash, path)
  );
  CREATE TABLE snapshot_texts (
    hash TEXT PRIMARY KEY,                    -- 파일 내용 해시 (files.hash와 같은 방식)
    text TEXT NOT NULL
  );
  `,
  // v6 (2026-12-18): 해소 직전의 검토 해시 (link/snapshots.ts). 사람이 AI의 해소를 확인할 때 "해소 전 → 해소한 판"
  // 근거 diff를 보이는 데 쓴다. 그 해소가 다시 바뀌면(재해소·되돌림) 지운다. 색인을 새로 만들면 사라지는 캐시다.
  `
  CREATE TABLE review_prev (
    doc_id    TEXT NOT NULL,
    target    TEXT NOT NULL,                  -- covers 키
    new_hash  TEXT NOT NULL,                  -- 해소로 기록한 검토 해시
    prev_hash TEXT NOT NULL,                  -- 해소 직전의 검토 해시
    PRIMARY KEY (doc_id, target)
  );
  `,
  // v7 (2026-12-19): 글자 파일인지 (1 글자, 0 이진, NULL 아직 모름). 코드 탭의 주제 설명 비율이 이진 파일(그림 등)을 분모에서 뺀다.
  // 기존 행은 NULL로 남고, 다음 갱신이 내용을 읽어 채운다 (indexer.ts).
  `
  ALTER TABLE files ADD COLUMN text INTEGER;
  `,
  // v8 (2026-12-19): 마일스톤의 순서·목표 날짜·진행 (JSON, MilestoneInfo). 작업 탭과 brief가 Markdown을 다시 읽지 않게 둔다.
  `
  ALTER TABLE intent_docs ADD COLUMN plan TEXT;
  DELETE FROM meta WHERE key = 'intent_cache';
  `,
  // v9 (2026-12-19): 결정의 새 영역 적용 기록(JSON, Applicability[]), 새 영역 판정의 기준 시각 (DEC-084).
  // 기준 시각은 첫 색인 시각이다. 이미 색인한 저장소는 가장 이른 디렉터리 발견 시각으로 채운다.
  `
  ALTER TABLE intent_docs ADD COLUMN applicability TEXT;
  INSERT OR IGNORE INTO meta (key, value) SELECT 'dirs_baseline', MIN(first_seen) FROM dirs HAVING COUNT(*) > 0;
  DELETE FROM meta WHERE key = 'intent_cache';
  `,
  // v10 (2026-12-20): 주제·자료의 검색용 별칭 (JSON, string[]). 문서 검색이 FTS 대신 이 표의 제목·별칭·본문을 읽는다.
  // fts_docs는 그대로 채운다. 더 새 판이 고친 색인도 옛 판은 읽기를 계속하는데(DEC-114), 옛 판 검색이 이 표를 읽기 때문이다.
  `
  ALTER TABLE intent_docs ADD COLUMN aliases TEXT;
  DELETE FROM meta WHERE key = 'intent_cache';
  `,
  // v11 (2026-12-21): 목표·비목표의 "코드와 무관함" 사람 확인일 (codeless_confirmed). 검토 탭과 승인 기준점이 읽는다.
  `
  ALTER TABLE intent_docs ADD COLUMN codeless TEXT;
  DELETE FROM meta WHERE key = 'intent_cache';
  `,
  // v12: 해시를 줄 끝 LF로 맞춘 내용으로 만든다. 옛 해시(CRLF 그대로)로 적힌 검토 기록을 알아보도록 CRLF일 때의 해시도 둔다.
  // 크기를 틀리게 두어 다음 확인에서 모든 파일을 다시 읽게 한다. 해시를 비우면 그 확인 전의 승인이 빈 기준점을 커밋되는 검토 기록에 적는다.
  `
  ALTER TABLE files ADD COLUMN crlf_hash TEXT;
  ALTER TABLE symbols ADD COLUMN crlf_hash TEXT;
  UPDATE files SET size = -1;
  `,
  // v13: JSON 파일의 최상위 키 (jsonKeys.ts)와, 연결할 수 있는 이름을 한 번에 보는 link_names.
  // 크기를 틀리게 두어 다음 확인에서 JSON 파일을 한 번 다시 읽는다 (indexer.ts의 needsKeys)
  `
  CREATE TABLE json_keys (
    file       TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    start_line INTEGER NOT NULL,
    end_line   INTEGER NOT NULL,
    hash       TEXT NOT NULL
  );
  CREATE INDEX json_keys_by_file ON json_keys(file, name);
  CREATE VIEW link_names AS
    SELECT file, qualified_name AS name, start_line, end_line, hash FROM symbols
    UNION ALL SELECT file, name, start_line, end_line, hash FROM json_keys;
  UPDATE files SET size = -1 WHERE lang = 'json';
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/**
 * 우리가 만들지 않은 뷰나 트리거가 있는가. git은 .gitignore에 든 index.db도 커밋하고, 받을 때 묻지 않고 덮는다.
 * 끝나지 않는 뷰로 표를 바꿔치기한 색인이면 그 저장소의 모든 hook이 시간 제한까지 멈춘다.
 * SQLite는 type의 대소문자를 가리지 않고 읽으므로('View'도 뷰다) 여기서도 가리지 않는다
 */
export function plantedSchema(db: Db): boolean {
  return db.all<{ sql: string }>("SELECT sql FROM sqlite_master WHERE lower(type) IN ('view', 'trigger')").some(r => !MIGRATIONS.some(m => m.includes(r.sql)));
}

export const indexVersion = (db: Db): number => db.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? 0;

/** @param fill 마지막 단계와 한 트랜잭션에서 부른다. 그래야 함께 여는 다른 프로세스가 아직 채우지 않은 색인을 보지 않는다 */
export function migrate(db: Db, fill?: () => void): void {
  const check = (found: number) => {
    if (found > SCHEMA_VERSION) throw new DevWikiError('db.tooNew', { file: db.path, found, supported: SCHEMA_VERSION });
  };
  // 최신이면 쓰기 잠금 없이 끝낸다 (hook처럼 자주 여는 쪽)
  check(indexVersion(db));
  if (plantedSchema(db)) throw new DevWikiError('db.planted', { file: db.path });
  if (indexVersion(db) === SCHEMA_VERSION) return;
  for (;;) {
    // 버전은 쓰기 잠금(BEGIN IMMEDIATE)을 잡은 뒤 다시 읽는다. 다른 프로세스가 그사이 같은 단계를 끝냈으면
    // 그 단계를 또 돌리다 "table already exists"로 실패하기 때문이다 (DEC-097)
    const done = db.transaction(() => {
      const version = indexVersion(db);
      check(version);
      if (version >= SCHEMA_VERSION) return true;
      db.exec(MIGRATIONS[version]!);
      if (version + 1 === SCHEMA_VERSION) fill?.();
      db.exec(`PRAGMA user_version = ${version + 1}`);
      return false;
    });
    if (done) return;
  }
}
