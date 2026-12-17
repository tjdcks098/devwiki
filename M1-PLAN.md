# M1 구현 계획 (v0.1, 2026-12-17)

상위 계획은 [PLAN.md](PLAN.md)를 따른다. M1은 TS/JS 전용의 **얇은 수직 슬라이스**다. 모든 계층을 최소 기능으로 끝까지 관통하고, DevWiki 자신에게 적용해 개발한다.

## 1. M1 구조 결정 (2026-12-17 합의)

| 항목 | 결정 |
|---|---|
| `init --mode full`과 LLM | M1에 범용 **AI 작업 큐**를 도입한다. 에이전트 위임 방식이라 API 키가 필요 없다(§3) |
| 패키지 구조 | 단일 npm 패키지 + 내부 모듈 |
| 의존성 원칙 | Node 내장 우선. 외부 의존성은 필수인 것만 쓴다 |
| GUI | Preact SPA + Vite 빌드. 배포물에는 빌드된 정적 파일만 넣는다 |

**의존성 목록 (M1)**

| 용도 | 선택 | 구분 |
|---|---|---|
| 테스트 | `node:test` + Node의 TS 타입 제거 실행 | 내장 |
| CLI 인자 | `node:util` `parseArgs` | 내장 |
| HTTP 서버 | `node:http` | 내장 |
| DB | `node:sqlite` (어댑터 뒤) | 내장 |
| 파서 | `web-tree-sitter`, `tree-sitter-typescript`, `tree-sitter-javascript` | 외부, 필수 |
| frontmatter·설정 | `yaml` | 외부, 필수 |
| MCP | `@modelcontextprotocol/server` (v2) | 외부, 필수 |
| glob 매칭 | 내장 `path.posix.matchesGlob` (P0 확인. 내부 경로는 `/`로 정규화) | 내장 |
| GUI (개발 의존성) | `preact`, `vite`, `typescript` | 빌드 시에만 |

## 2. 모듈 구조

**원칙:** 모든 인터페이스(CLI·MCP·hook·GUI)는 `core/api`의 같은 함수만 호출한다. 인터페이스 계층에는 로직을 두지 않는다.

```
src/
  core/
    api.ts         # 모든 인터페이스가 쓰는 단일 진입점(facade)
    config/        # config.yaml 로드, 기본값
    db/            # SQLite 어댑터, 스키마, 마이그레이션
    code/          # 파일 스캔, 해시, tree-sitter 추출, import 해석, 참조
    intent/        # 의도 문서 파싱·검증·쓰기, ID 발급, 제안·승인·거절
    link/          # covers 해석, stale 판정, 파일 이동 추적, 연결 끊김
    lifecycle/     # 재확인 트리거(시간·변화량), 새 영역 판정
    tasks/         # AI 작업 큐
    render/        # AI용 압축 렌더링(brief, page), 토큰 예산
    usage/         # usage.log 기록
  cli/             # parseArgs 명령 → core/api
  mcp/             # MCP 서버 (stdio) → core/api
  hooks/           # Claude Code hook 처리, 세션 상태 파일, hook 설치(병합)
  git/             # post-commit hook 설치와 처리
  web/
    server/        # node:http, JSON API, 정적 파일 제공
    ui/            # Preact + Vite (별도 tsconfig)
test/
  fixtures/        # 샘플 TS 레포 (별칭 import, 클래스, JSDoc 포함)
```

**hook 경량 진입점:** hook은 파일을 읽을 때마다 실행되므로 시작 지연이 곧 체감 지연이다. 그래서 `hooks/`는 tree-sitter를 불러오지 않고 SQLite 조회만 하는 별도 진입점으로 둔다. hook 명령은 `npx`를 거치지 않고, 설치된 패키지의 절대 경로로 `node`를 직접 실행한다. 허용 지연의 목표치는 P0 실측 뒤에 정한다.

## 3. AI 작업 큐

LLM이 필요한 일을 DevWiki가 직접 하지 않고, 연결된 AI 에이전트에게 위임하는 범용 큐다.

- **작업 종류 (M1):**
  - `bootstrap`: README·문서·커밋 로그 묶음을 받아 비전·목표·결정 제안을 만든다.
  - `explain`: 심볼의 쉬운 말 설명을 만든다.
  - `link_suggest`: 연결이 없는 문서나 끊긴 연결에 `covers`를 제안한다.
- **MCP 도구:** `wiki_tasks_next(kind?, limit)`, `wiki_task_submit(id, result)`. PLAN.md의 `wiki_explain_queue`·`wiki_explain_submit`은 이 둘로 대체한다.
- **처리 시점:** 사용자가 요청할 때만 처리한다. brief에는 대기 개수만 보여준다. AI가 본 작업 대신 큐 처리에 빠지는 것을 막기 위해서다.
- **결과:** `bootstrap` 결과는 `proposals/bootstrap/`에 출처·신뢰도와 함께 쌓인다. `explain` 결과는 `explanations/`에 `(심볼, 내용 해시)` 키로 저장한다.
- **저장:** 큐는 `index.db`에 둔다(gitignore). 잃어버려도 `init`이나 GUI 요청으로 다시 만들 수 있다.
- **M3로 남는 것:** API 키로 직접 호출하는 실행기, 설명 stale 처리.

## 4. 단계별 계획

각 단계는 끝날 때 실행 가능한 결과물과 테스트를 남긴다.

### P0. 실측 (설계 가정 검증)

| 항목 | 방법 | 결론에 따라 바뀌는 것 |
|---|---|---|
| tree-sitter | web-tree-sitter 0.27 + TS·TSX·JS 문법 WASM 로드, 중형 레포 전체 스캔 시간 | 실패하면 문법 버전 고정이나 네이티브 바인딩 검토 |
| MCP v2 | `@modelcontextprotocol/server`로 stdio 서버를 만들어 Claude Code에 연결 | 도구 정의 방식 |
| hook | `.claude/settings.local.json`에 시험 hook 등록(사전 동의 필요). Read 선행 여부, `MultiEdit` 존재, 주입 형식, Stop 차단 동작 확인 | §5.3 push 방식 |
| hook 지연 | Node 시작 + SQLite 조회만 하는 진입점의 실행 시간 | 경량 진입점으로 충분한지, 상주 프로세스가 필요한지 |
| glob | `path.matchesGlob`의 안정성 등급과 동작 | `picomatch` 도입 여부 |
| npx | 로컬 패키지를 `npm pack`한 뒤 `npx`로 설치·실행(`fnm env` 셸에서) | 배포 방식 |

**완료 기준:** 위 6개 각각 "가정 유지" 또는 "변경안"으로 결론을 낸다. 변경이 필요하면 PLAN.md에 반영한 뒤 진행한다.

**결과 (2026-12-17 완료, 상세는 PLAN.md §11.5):**
- **그대로 유지:** tree-sitter, MCP v2, hook 지연(약 51ms, 상주 프로세스 불필요), `node:sqlite`.
- **바뀐 것 ① glob:** `picomatch` 없이 내장 `path.posix.matchesGlob`을 쓴다.
- **바뀐 것 ② FTS:** 한국어 조사 때문에 검색어를 자동으로 접두 질의로 바꾼다.
- **바뀐 것 ③ 편집 전 차단:** Read 선행 전제가 틀려서, 차단 대상을 "이번 세션에 아직 첨부하지 않은 파일 전체"로 넓힌다.
- **바뀐 것 ④ hook 명령:** npx(1.4초)를 쓰지 않고 `node` 절대 경로로 실행한다.
- **새 위험:** TS 문법 공백(`export type *`, `in`/`out` 변성 표기). 해당 파일을 "부분 추출"로 표시한다.

### P1. 골격

- `package.json`(`engines: >=24`, `bin: devwiki`), `tsconfig`, 빌드 스크립트, `node:test` 설정.
- CLI 뼈대: `devwiki --help`, 하위 명령 등록 구조.
- `config.yaml` 로드와 기본값, `.devwiki/` 디렉터리 생성.
- DB 어댑터와 스키마(아래 §5), 마이그레이션 버전 관리.
- **git init이 필요하다.** 이 단계에서 사전 동의를 받는다.

**완료 기준:** `devwiki --help`가 실행되고, 빈 `.devwiki/`를 만들고, 테스트가 통과한다.

**결과 (2026-12-17 완료):**
- **개발 방식:** Node가 `.ts`를 직접 실행한다(`npm run dev`, `npm test`). 배포용으로만 `tsc`(TypeScript 7.0.2)로 `dist/`에 빌드한다.
- **문법 제한:** `erasableSyntaxOnly`가 `enum` 같은 실행 불가 문법을 막는 것을 확인했다. 소스는 `.ts` 확장자로 import하고, 빌드 시 `.js`로 바뀐다.
- **추가된 것:** 메시지 카탈로그(`core/i18n`, en·ko)와, 메시지 키를 들고 다니는 `DevWikiError`(출력 시점에 번역).
- **`init`:** `.devwiki/config.yaml`(현재 언어로 주석을 단 템플릿), `.devwiki/.gitignore`, `index.db`를 만든다. 대상 프로젝트의 .gitignore와 무관하게 산출물이 커밋되지 않게 하려고 `.devwiki/.gitignore`를 둔다. 다른 하위 폴더는 쓸 때 만든다.
- **DB:** WAL, `busy_timeout` 5초, 외래 키를 켠다. 트랜잭션은 SAVEPOINT로 중첩을 지원하고 비동기 콜백을 거부한다. 스키마 v1은 첫 배포 전까지 직접 고친다.
- **검증:** 테스트 31개가 Node 24·26에서 모두 통과했다. 타입 검사와 빌드도 통과했고, 빌드된 CLI가 실행되며, `npm pack` 결과에는 `dist`와 `package.json`만 들어간다.

### P2. 코드 계층

- `.gitignore`와 `config.yaml`의 제외 경로를 반영해 파일을 스캔한다. 해시 기반으로 증분 판정한다.
- tree-sitter로 심볼(함수·클래스·메서드·타입·export), 시그니처, JSDoc, 위치, 심볼별 해시를 추출한다.
- import를 해석한다. 상대 경로, tsconfig `paths`, workspace 패키지 이름을 지원한다.
- 기본 참조: import된 이름의 사용 위치를 수집한다. 동적 호출 등 정적으로 알 수 없는 것은 수집하지 않는다.
- 디렉터리별 첫 등장 시점(`first_seen`)을 기록한다. 새 영역 판정(§7.3)에 쓴다.
- FTS 인덱스: 심볼 이름·시그니처·JSDoc·의도 문서. 토크나이저는 unicode61이고, 검색어를 자동으로 접두 질의(`term*`)로 바꾼다.
- 파싱 오류가 있는 파일은 "부분 추출"로 표시한다.
- CLI: `devwiki update [paths]`, `devwiki status`.

**완료 기준:** DevWiki 자신과 fixture 레포를 인덱싱한다. 파일 하나를 고친 뒤 `update`하면 그 파일만 다시 처리된다.

### P3. 의도 계층 + 연결 + 수명 관리

- 의도 문서의 파싱·검증(필수 필드는 경고만), ID 발급, 쓰기.
- 제안 흐름: 생성 → 승인·거절(거절 이유 기록) → 조건부 재제안(이전 거절 ID와 바뀐 점 필수).
- `covers` 해석(glob·심볼) → 연결 생성, 검토 시점 해시 기록 → stale 판정.
- 파일 이동은 해시 일치로 연결을 옮긴다. 심볼이 사라지면 연결 끊김으로 표시한다.
- 수명 관리: `decided_at`, `last_confirmed`, `strength`, `applicability`. 시간(30일)·변화량(30%) 트리거, 새 영역 판정, 재확인함.

**완료 기준:** fixture에서 코드를 고치면 연결된 결정이 stale이 된다. 새 디렉터리를 만들면 `must` 결정이 재확인함에 올라간다. 30일 경과는 시간을 주입하는 테스트로 확인한다.

### P4. AI 인터페이스

- MCP 서버: `wiki_brief`, `wiki_page`, `wiki_tree`, `wiki_context_for`, `wiki_refs`, `wiki_search`, `wiki_propose`, `wiki_propose_link`, `wiki_resolve_stale`, `wiki_reconfirm`, `wiki_tasks_next`, `wiki_task_submit`.
- brief 렌더러: 우선순위(비전 > 비목표 > 활성 목표 > 최근 결정 > stale 5 > 재확인 1~2 > 대기 작업 수)와 약 2,000토큰 예산. 토큰은 문자 수 기반으로 근사한다.
- 결정 주입 형식에는 `decided_at`, 근거, `last_confirmed`, `strength`를 넣는다(§7.1).
- 파일 폴백: AGENTS.md·CLAUDE.md의 마커 사이 관리 섹션만 갱신하고, 마커 밖은 건드리지 않는다.

**완료 기준:** 이 프로젝트의 Claude Code 세션에서 MCP로 위키를 조회한다. 관리 섹션이 생성·갱신되고 사용자 내용은 보존된다.

### P5. Push

- hook 처리기:
  - SessionStart: brief를 주입한다.
  - PostToolUse(Read): 컨텍스트를 첨부한다. 세션당 1회다.
  - PreToolUse(Edit/Write): 결정에 걸리는데 이번 세션에 아직 첨부하지 않은 파일이면 1회 deny하고 이유에 제약을 담는다.
  - PostToolUse(Edit/Write): 증분 갱신, stale 알림, 변경 경로 기록.
  - Stop: 변경이 있으면 회고를 요청한다. `stop_hook_active`를 확인한다.
- 세션 상태 파일: `session_id`를 키로 첨부 이력과 변경 경로를 기록한다. hook 입력의 Windows 경로는 `/`로 정규화한다.
- hook 명령은 npx를 거치지 않고 `node` 절대 경로와 패키지 내부 진입점을 직접 가리킨다.
- `devwiki hooks install`: `.claude/settings.json`의 기존 hook과 병합한다(덮어쓰기 금지). git post-commit 설치도 포함한다.
- `usage.log`: 주입, 조회, 제안, 승인, stale 해소 이벤트를 기록한다(M2 지표의 원천).

**완료 기준:** **DevWiki 개발 세션 자체에 hook을 설치해 dogfooding을 시작한다.** 이후 작업에서 brief 주입, Read 첨부, Stop 회고가 실제로 일어나는 것을 `usage.log`로 확인한다.

### P6. GUI

- `devwiki serve`: `node:http`로 JSON API(`core/api` 노출)와 빌드된 정적 UI를 제공한다. 기본은 localhost에만 바인딩한다.
- 화면: 홈, 코드 트리, 심볼 페이지(설명이 없으면 "설명 요청" 버튼 → `explain` 작업 생성), 의도 문서·결정 로그, 제안함(묶음 승인·거절), 재확인함, 검색.

**완료 기준:** 브라우저에서 제안 승인과 재확인 처리가 끝까지 되고, 결과가 `.devwiki/` 파일에 반영된다.

### P7. init

- `--mode code-only | light | full`.
- `full`: README·문서·커밋 로그를 수집해 `bootstrap` 작업을 만든다. 끝나면 "AI에게 초기 적재 처리를 요청하라"고 안내한다.
- 결과는 초기 적재함으로 가고, 출처·신뢰도순으로 정렬해 GUI에서 묶음 처리한다.

**완료 기준:** DevWiki 외의 실제 레포 1개에 `init --mode full`을 실행하고, 적재 제안을 GUI에서 처리한다.

## 5. DB 스키마 초안

| 테이블 | 주요 열 |
|---|---|
| `files` | path, hash, lang, size, first_seen |
| `dirs` | path, first_seen |
| `symbols` | id, file, name, qualified_name, kind, signature, doc, start, end, hash |
| `imports` | from_file, specifier, resolved_file |
| `refs` | from_file, from_symbol, to_symbol, line |
| `intent_docs` | id, type, status, path, decided_at, last_confirmed, strength (Markdown 원본의 캐시) |
| `links` | doc_id, target_kind, target, reviewed_hash, state (ok, stale, broken) |
| `reconfirm` | doc_id, trigger, area, created_at, state |
| `tasks` | id, kind, payload, state, created_at, result |
| `fts_*` | FTS5 가상 테이블 |

의도 문서는 Markdown이 원본이고, DB는 언제든 재생성할 수 있는 캐시다.

## 6. 검증 전략

- **단위 테스트:** core 모듈별로 fixture 레포를 대상으로 테스트한다.
- **통합 테스트:**
  - CLI를 fixture에 실행한다.
  - MCP는 v2 client로 프로세스 안에서 도구를 호출한다.
  - hook은 Claude Code 입력 JSON 샘플을 stdin으로 넣어 출력 JSON을 검증한다.
- **GUI:** JSON API는 테스트로 검증한다. UI는 M1에서 수동 확인하고, E2E 자동화는 M2 이후로 미룬다.
- **dogfooding:** P4부터 이 세션에서 실제로 쓴다. 문제는 의도 문서(NOTE)나 제안으로 기록한다.

## 7. 위험

| 위험 | 대응 |
|---|---|
| hook 지연이 Read마다 체감됨 | P0 실측. 경량 진입점으로 부족하면 상주 프로세스를 검토한다 |
| Claude Code 샌드박스에서 만든 파일이 사용자 환경에 안 보임 | 설치·hook 등록 검증은 사용자 터미널에서 확인한다 |
| `node:sqlite`가 RC 단계 | 어댑터 뒤에 두고, 깨지면 `better-sqlite3`로 교체한다 |
| M1 범위가 큼 | 단계별 완료 기준을 지키고, P5 이후는 dogfooding 피드백으로 우선순위를 조정한다 |
