# M1 구현 계획 (v0.4, 2026-12-17)

상위 계획은 [PLAN.md](PLAN.md)를 따른다. M1은 TS/JS 전용이다.

**v0.2 재배치 (2026-12-17, P2 전 종합 검진):**
- **문제:** v0.1의 M1에는 기능이 계속 더해져 "얇은 수직 슬라이스"가 아니게 됐다. 핵심 질문인 "push가 AI 행동을 실제로 바꾸는가"의 답을 M1을 다 만든 뒤에야 얻는 구조였다. projmem도 다 만들고 나서야 효과가 없다는 것을 알았다.
- **조치:** M1을 둘로 나눈다.
  - **M1a(효과 검증 루프):** 4가지 실패 모드를 검증하는 데 필요한 최소한만 먼저 만들고, 실제 프로젝트에서 측정한다.
  - **M1b:** 나머지 기능이다. 우선순위는 측정 결과를 보고 다시 정한다.

## 1. 구조 결정 (2026-12-17 합의)

| 항목 | 결정 |
|---|---|
| 패키지 구조 | 단일 npm 패키지 + 내부 모듈 |
| 의존성 원칙 | Node 내장 우선. 외부 의존성은 필수인 것만 쓴다 |
| GUI | Preact SPA + Vite 빌드. 배포물에는 빌드된 정적 파일만 넣는다. M1a는 최소 화면만 만든다 |
| LLM이 필요한 일 | 범용 AI 작업 큐(에이전트 위임)로 처리한다. **M1b로 미룬다** (§6) |

**의존성 목록**

| 용도 | 선택 | 구분 |
|---|---|---|
| 테스트 | `node:test` + Node의 TS 타입 제거 실행 | 내장 |
| CLI 인자 | `node:util` `parseArgs` | 내장 |
| HTTP 서버 | `node:http` | 내장 |
| DB | `node:sqlite` (어댑터 뒤) | 내장 |
| glob 매칭 | `path.posix.matchesGlob` (내부 경로는 `/`로 정규화) | 내장 |
| 파서 | `web-tree-sitter`, `tree-sitter-typescript`, `tree-sitter-javascript` | 외부, 필수 |
| frontmatter·설정 | `yaml` | 외부, 필수 |
| MCP | `@modelcontextprotocol/server` (v2) | 외부, 필수 |
| GUI (개발 의존성) | `preact`, `vite` | 빌드 시에만 |

## 2. 모듈 구조

**원칙:** 모든 인터페이스(CLI·MCP·hook·GUI)는 `core/api`의 같은 함수만 호출한다. 인터페이스 계층에는 로직을 두지 않는다.

```
src/
  core/
    api.ts         # 단일 진입점(facade)
    config/        # config.yaml 로드, 기본값          (P1 완료)
    i18n/          # 메시지 카탈로그 en·ko              (P1 완료)
    db/            # SQLite 어댑터, 스키마              (P1 완료)
    code/          # 파일 스캔, 해시, tree-sitter 추출   (M1a: 심볼까지 / M1b: import·참조)
    intent/        # 의도 문서 파싱·검증·쓰기, 제안·승인·거절
    link/          # covers 해석, stale 판정            (M1b: 파일 이동 추적)
    lifecycle/     # 재확인 트리거, 새 영역 판정          (M1b)
    tasks/         # AI 작업 큐                         (M1b)
    render/        # AI용 압축 렌더링(brief, context), 토큰 예산
    usage/         # usage.log 기록과 지표 집계
  cli/  mcp/  hooks/  git/
  web/server/  web/ui/
```

**hook 경량 진입점:** hook은 tree-sitter를 불러오지 않고 SQLite 조회만 하는 별도 진입점으로 둔다. 실측 지연은 약 51ms다. hook 명령은 npx를 거치지 않고 `node` 절대 경로로 실행한다.

## 3. 효과 검증 설계

### 3.1 지표와 성공 기준

4가지 실패 모드마다 지표를 두고 마찰을 함께 본다. 임계값은 첫 출발점이며 검증 중에 조정할 수 있다.

| 실패 모드 | 지표 | 측정 | 성공 기준 (초기값) |
|---|---|---|---|
| 1. AI가 안 부름 | **도달률:** 결정에 연결된 파일을 편집할 때, 편집 전에 제약이 노출된 비율 | 자동 | 95% 이상 |
| 1. AI가 안 부름 | **준수:** 노출된 제약을 어긴 편집, 이미 정한 결정을 다시 묻거나 뒤집은 사례 | 사람 기록 | 관찰 주간보다 뚜렷이 감소 |
| 2. 기록이 안 쌓임 | **축적:** 주당 확정된 의도 문서 수, 제안 처리 지연, stale 해소 시간 | 자동 | 제안을 1주 넘게 방치하지 않음 |
| 3. 코드와 안 이어짐 | **연결률:** `covers`가 있는 결정의 비율 | 자동 | 80% 이상 |
| 4. 사람이 안 봄 | **사람 사용:** GUI 열람·승인, CLI 승인 횟수 | 자동 | 매주 사용이 있음 |
| 1. AI가 안 부름 (요청) | **요청 처리율:** 세션에서 받은 요청 중 완료·보류(사유 있음)로 닫힌 비율. Stop 차단 횟수 | 자동 | 관찰 주간보다 뚜렷이 높음 |
| 1. AI가 안 부름 (미결) | **미결 결정의 임의 확정:** 미결인 부분을 AI가 묻지 않고 정한 사례 | 사람 기록 | 관찰 주간보다 뚜렷이 감소 |
| (마찰) | 세션당 주입 토큰, 차단 횟수, 쓸모없던 차단 | 자동 + 사람 기록 | 사람이 "방해된다"고 느끼지 않음 |

### 3.2 측정 방식

- **자동 지표:** `usage.log`(JSONL) 이벤트로 집계한다. 이벤트는 주입, 차단, 노출해야 했던 제약, 조회, 제안, 승인·거절, stale 발생·해소, GUI 열람이다.
- **준수 지표:** 위반이나 재질문을 보면 사람이 바로 한 줄로 기록한다. 기록은 `usage.log`에 들어간다.
  - `devwiki log violation "메모"`: 노출된 제약을 어긴 편집
  - `devwiki log requery "메모"`: 정한 결정을 다시 묻거나 뒤집은 사례
  - `devwiki log useless-block "메모"`: 쓸모없던 차단
  - `devwiki log decided-open "메모"`: 미결 결정을 AI가 묻지 않고 정한 사례
- **주간 회고:** `devwiki report --since <날짜>`로 자동 지표와 기록을 한 화면에 모아 주 1회 판정한다.

### 3.3 기간과 대상

| 대상 | 기간 | 방식 |
|---|---|---|
| DevWiki 자신 | A4 완료 시점부터 계속 | 바로 push를 켠다. 만든 사람이 설계를 다 알아 편향되므로 판정에는 보조로만 쓴다 |
| 다른 실제 TS/JS 프로젝트 1개 | 3주 | **1주차는 관찰 주간**(`push.mode: observe`)이다. hook은 돌지만 주입·차단을 하지 않고 "했어야 할 노출"만 기록한다. **2~3주차는 push를 켠다**(`push.mode: inject`) |

- **검증 시작 시:** 대상 프로젝트의 비전·목표·주요 결정을 한 번 작성한다(사람 + AI 제안). 결정이 없으면 노출할 제약도 없기 때문이다.
- **대상 프로젝트는 A6 완료 시점에 정한다.**

### 3.4 판정과 중단 기준

| 상황 | 판단 |
|---|---|
| 도달률 80% 미만 | 기술 문제다. 고친 뒤 재측정한다 |
| 준수에 변화가 없고 비용만 든다 | push 방식 자체를 다시 검토한다. M1b를 진행하지 않는다 |
| 제안이 계속 방치된다 | 승인 설계를 다시 검토한다 (projmem 실패 모드 2의 재현) |
| 기준을 충족한다 | M1b로 간다. 우선순위는 회고 기록으로 정한다 |

## 4. 완료된 단계

### P0. 실측 (2026-12-17 완료)

상세는 PLAN.md §11.5.
- **그대로 유지:** tree-sitter, MCP v2, hook 지연(약 51ms), `node:sqlite`.
- **바뀐 것:**
  - glob은 내장 함수로 처리한다.
  - FTS 검색어를 자동으로 접두 질의로 바꾼다.
  - 편집 전 차단 대상을 "미첨부 파일 전체"로 넓힌다.
  - hook은 npx 없이 실행한다.
- **새 위험:** TS 문법 공백(`export type *`, `in`/`out` 변성 표기).

### P1. 골격 (2026-12-17 완료)

- **개발 방식:** Node가 `.ts`를 직접 실행한다. 배포용으로만 `tsc`(7.0.2)로 빌드한다. `erasableSyntaxOnly`로 실행 불가 문법을 막는다.
- **구현:** CLI(`init` 동작, 나머지는 예정 안내), 설정 로드·검증, 메시지 카탈로그(en·ko), `DevWikiError`, DB 어댑터(WAL, SAVEPOINT 중첩 트랜잭션), 스키마 v1.
- **`init`이 만드는 것:** `config.yaml`, `.devwiki/.gitignore`, `index.db`.
- **검증:** 테스트 31개가 Node 24·26에서 통과했다. 타입 검사와 빌드도 통과했다.

## 5. M1a 단계 (효과 검증 루프)

각 단계는 끝날 때 실행 가능한 결과물과 테스트를 남긴다.

**진행 순서 (2026-12-17 두 번째 종합 검진에서 변경): A3 → A4 → A2b → A5 → A6.**
- **이유:** 핵심 가설("push가 효과가 있나")의 첫 증거를 가장 빨리 얻기 위해서다. A4가 끝나면 DevWiki가 자기 개발에 결정을 주입하기 시작한다(dogfooding).
- **옮긴 항목:** A3·A4에 적힌 요청 목록 관련 항목은 A2b에서 함께 만든다. MCP `wiki_request_add`·`wiki_request_update`, brief의 열린 요청, UserPromptSubmit hook, Stop의 요청 차단이다.
- **A2b를 시작할 때 먼저 정할 미결 3개:**
  1. **Stop 차단 통합.** 회고 요청(A)과 미처리 요청 차단을 한 번의 차단 메시지로 합친다. 사용자 전역 Stop hook까지 겹치면 한 턴에 여러 번 막히기 때문이다.
  2. **완료 근거.** AI가 실제로 하지 않고 "완료"로 표시하는 것을 어떻게 막을지(바꾼 파일, 한 줄 설명 등).
  3. **기록 과잉.** 매 메시지 기록 지시로 사소한 요청까지 쌓여 목록이 불어나는 것을 어떻게 막을지. 불어나면 projmem 실패 모드 2의 재현이다.

### A1. 코드 인덱스 (축소판)

- `.gitignore`와 `config.yaml`의 제외 경로를 반영해 파일을 스캔한다. 해시 기반으로 증분 판정한다.
- tree-sitter로 심볼(함수·클래스·메서드·인터페이스·타입·export), 시그니처, JSDoc, 위치, 심볼별 해시를 추출한다. 파싱 오류가 있는 파일은 "부분 추출"로 표시한다.
- 디렉터리 첫 등장 시점(`first_seen`)을 기록한다. 비용이 거의 없고, 나중에 소급해서 기록할 수 없기 때문이다.
- CLI: `devwiki update [paths]`, `devwiki status`. `init`이 첫 스캔을 실행한다(`--mode`는 `code-only`만 동작하고, 나머지는 M1b 예정으로 안내).
- **제외(M1b):** import 해석, 별칭, 참조, 심볼 FTS.

**완료 기준:** DevWiki 자신과 fixture 레포를 인덱싱한다. 파일 하나를 고친 뒤 `update`하면 그 파일만 다시 처리된다.

**결과 (2026-12-17 완료):**
- **구현 방식 합의:**
  - 문법은 WASM만 `grammars/`로 복사해 동봉한다(`prepare` 단계). 문법 패키지는 개발 의존성으로만 둔다. 네이티브 빌드로 인한 설치 실패를 막기 위해서다.
  - 파일 목록은 `git ls-files`로 받고, git 저장소가 아니면 직접 순회한다.
  - 코드가 아닌 파일도 해시만 넣는다.
- **구조:** `core/code/`에 `lang`, `files`, `parser`, `extract`, `indexer`를 둔다. core의 `initWiki`(골격 + 첫 스캔)와 `createWikiSkeleton`(골격만)으로 나눠, CLI에는 조합 로직을 두지 않는다.
- **증분 판정:** 크기·수정 시각이 같으면 건너뛰고, 다르면 해시를 본다. 파싱은 트랜잭션 밖에서 하고, 쓰기만 짧은 트랜잭션으로 한다. 스키마 v1에 `mtime_ms`를 추가했다.
- **구현 중 찾아 고친 문제:**
  - `**`가 점 파일과 맞지 않아 `.devwiki/.gitignore`, `node_modules/.bin/*`이 제외 규칙을 빠져나갔다. 상위 디렉터리가 제외되면 그 아래 전부를 제외하도록 고쳤다.
  - export된 클래스의 private·protected·`#` 멤버가 export로 표시됐다.
  - **추출 규칙을 바꿔도 내용이 같은 파일은 다시 파싱되지 않아 옛 결과가 남았다.** `EXTRACTOR_VERSION`을 인덱스에 기록하고, 다르면 코드 파일을 전부 다시 파싱한다. DevWiki를 업데이트한 사용자에게도 같은 문제가 생기므로 필수다.
  - 제외 기본값을 `**/node_modules/**` 등 하위 폴더까지 넓혔다.
- **측정:** DevWiki 자신(54파일, 심볼 128개) 전체 스캔 94~132ms, 변경 없을 때 49ms. fixture 8파일 75ms.
- **검증:** 테스트 55개가 Node 24·26에서 통과했다. 타입 검사와 빌드도 통과했고, 빌드본이 실행되며, `npm pack`에 `grammars/`(3.4MB)가 포함된다.
- **dogfooding:** 이 저장소에 `.devwiki/`를 만들었다(`config.yaml`, `.gitignore`는 커밋 대상, `index.db`는 제외).

### A2. 의도 문서 + 연결 + 제안

- 의도 문서의 파싱·검증(필수 필드는 경고만), ID 발급, 쓰기. 문서 FTS(자동 접두 질의 포함).
- 수명 관리 필드(`decided_at`, `last_confirmed`, `strength`)를 읽고 저장한다. 주입 형식(PLAN.md §7.1)에 쓰기 때문이다. 트리거는 M1b에서 만든다.
- `covers` 해석(glob·심볼) → 연결 생성, 검토 시점 해시 기록 → stale 판정. 대상이 사라지면 연결 끊김으로 표시한다.
- 제안 흐름: 생성 → 승인·거절(거절 이유 기록). 재제안 조건(이전 거절 ID와 바뀐 점)은 M1a에서는 AI 규칙 문구로만 둔다.

**완료 기준:** fixture에서 코드를 고치면 연결된 결정이 stale이 된다. 제안을 승인하면 `docs/`에 반영되고, 거절하면 이유와 함께 남는다.

**결과 (2026-12-17 완료):**
- **합의한 설계:**
  - **검토 기록은 커밋되는 `.devwiki/reviews.yaml`에 둔다.** 문서·연결별 마지막 검토 해시와 날짜를 담는다. `index.db`에만 두면 인덱스를 다시 만들 때 stale이 조용히 초기화되기 때문이다.
  - 파일 이름은 `DEC-004.md`처럼 ID만 쓴다. ID의 기준은 frontmatter의 `id`다.
- **구조:**
  - `core/intent/`: model, parse, store, proposals, sync
  - `core/link/`: links, reviews
  - `core/search.ts`: 접두 질의, 문서 검색
  - `core/time.ts`: 현지 날짜
  - 제외 규칙의 glob 매칭을 `matchesPattern`으로 공통화해 covers 해석에도 쓴다.
- **동작:**
  - `refreshWiki` = 코드 인덱스 갱신 → 의도 문서 동기화. `update`와 `init`이 이것을 부른다.
  - 승인이 필요한 종류(비전·목표·비목표·결정)는 `proposals/`에, 나머지는 `docs/`에 바로 쓴다.
  - 승인하면 `docs/`로 옮기고, `accepted_at`을 기록한다. 수명 관리 대상이면 `decided_at`과 `last_confirmed`도 기록한다. `supersedes` 대상은 `superseded`로 바꾼다.
  - 거절하려면 이유가 필수이고, 거절된 제안은 `proposals/`에 남는다.
  - frontmatter를 고칠 때 사람이 단 주석과 키 순서를 보존한다(yaml Document API).
- **연결 판정:**
  - **대상별 해시:** 파일은 파일 해시, glob은 맞는 파일들의 (경로, 해시) 묶음 해시라 파일이 추가·삭제돼도 바뀐다. 심볼은 같은 이름의 오버로드까지 합친 해시다.
  - **기준점:** 처음 보는 연결은 지금을 기준점으로 삼는다. 대상이 없으면 끊김(broken)이다.
  - 승인된 문서만 연결을 만든다.
- **구현 중 찾아 고친 문제:**
  - **편집 중 frontmatter가 잠깐 깨진 문서를 "사라짐"으로 보고 검토 기록을 지우면 stale이 조용히 초기화된다.** 읽지 못한 문서가 하나라도 있으면 기록 정리를 건너뛴다.
  - `Db.close()`를 두 번 불러도 안전하게 했다.
- **CLI:** `update`가 문서 동기화 결과를 함께 보여준다. `status`는 문서 상태별 수, 대기 제안, stale·끊긴 연결, 문서 경고를 보여준다.
- **검증:** 테스트 75개가 Node 24·26에서 통과했다. 타입 검사와 빌드도 통과했고, 빌드본이 실행된다.
- **남은 일:** DevWiki 자신의 의도 문서는 아직 0개다. A4(push) 전에 PLAN.md의 핵심 결정을 의도 문서로 옮겨야 dogfooding이 의미가 있다.

### A2b. 요청 목록 + 미결 결정 (2026-12-17 추가, PLAN.md §12)

사용자의 실제 실패 사례(요청 누락, 보류 결정의 임의 확정)에서 나온 기능이다. push 구조를 그대로 쓰고 방향 이탈을 직접 막으므로 M1a에 넣는다. NOGO-003(M1b 기능 금지)의 예외로 명시한다.

- **요청 목록(core):**
  - `.devwiki/requests.md` 체크리스트의 파싱·쓰기, `REQ-001` ID 발급.
  - 상태는 열림·완료·보류(사유 필수) 세 가지다. AI용 API에는 삭제가 없다.
  - 항목마다 받은 날짜와 세션 ID를 기록한다. Stop 차단 범위를 "이번 세션"으로 한정하기 위해서다.
- **미결 결정(core):**
  - 문서 상태에 `open`을 추가한다. 승인 없이 기록한다.
  - 해소는 미결 → 제안 → 승인 순서다.
  - 파일 컨텍스트에서 미결 결정은 "임의로 정하지 말고 물어라" 문구와 함께 나온다.

**완료 기준:** 요청을 추가·완료·보류하면 `requests.md`에 반영되고, 사유 없는 보류는 거부된다. 미결 결정이 연결된 파일의 컨텍스트에 미결 표시가 나온다.

### A3. AI 인터페이스 (축소판)

- 렌더러: brief(우선순위와 약 2,000토큰 예산), 파일별 컨텍스트(연결된 결정·스펙과 수명 관리 필드). 토큰은 문자 수로 근사한다.
- MCP 도구 5개: `wiki_brief`, `wiki_context_for`, `wiki_search`(의도 문서), `wiki_propose`, `wiki_resolve_stale`.
- (A2b에서 추가) `wiki_request_add`, `wiki_request_update`(완료·보류), `wiki_propose`의 미결 결정, brief의 열린 요청·미결 결정 목록.
- **제외(M1b):** 나머지 MCP 도구, AGENTS.md·CLAUDE.md 파일 폴백.

**완료 기준:** 이 프로젝트의 Claude Code 세션에서 MCP로 brief와 파일 컨텍스트를 조회한다.

**결과 (2026-12-17, Claude Code 연결 전까지 완료):**
- **선행 작업:** DevWiki 의도 문서 23개를 사용자 검토 후 모두 승인했다. 코드 연결 18개의 기준점이 `reviews.yaml`에 기록됐다.
- **렌더러(`core/render/`):**
  - **brief:** 우선순위(비전 > 비목표 > 목표 > stale > 결정) 순으로 예산을 채운다. 결정은 must 먼저, 그다음 최근 순이다. 맨 위에 DEC-003 규칙 문구를 넣고, 결정 요약은 70자로 자른다.
  - **파일 컨텍스트:** 연결된 결정의 결정·이유·기각된 대안 절과 stale 경고를 보여준다.
  - **토큰 추정:** 한글 1글자 ≈ 1토큰, 나머지 4글자 ≈ 1토큰.
- **hook 대비:** 렌더러는 DB만 읽는다. 그래서 스키마의 `intent_docs`에 `body`를 추가했다.
- **API:** `getBrief`·`getFileContext`가 갱신 → 렌더링 → 사용 기록을 묶는다(DEC-006). 사용 기록은 `usage.log`(JSONL)에 brief·context·mcp.call 이벤트로 남는다.
- **MCP:**
  - `devwiki mcp`가 stdio로 도구 5개를 제공한다. 도구 설명도 메시지 카탈로그를 쓴다.
  - 사용자용 오류는 번역해 `isError`로 돌려준다.
  - 의존성: `@modelcontextprotocol/server` 2.5.0, `zod`. 개발용으로 client를 추가했다.
  - 문법 패키지의 네이티브 빌드 스크립트는 `allowScripts`에 거부로 명시했다.
- **CLI:** 확인용으로 `devwiki brief`, `devwiki context <files>`를 추가했다.
- **구현 중 찾아 고친 문제:**
  - **brief가 예산에 꽉 차서 가장 기본인 DEC-001이 빠졌다.** 결정 요약을 140자에서 70자로 줄였다. 이제 결정 15개가 약 1,700토큰에 모두 들어간다.
  - **테스트 결과가 실행 PC의 언어에 따라 달라졌다.** 테스트 helper에서 `DEVWIKI_LANG=en`으로 고정했다.
- **dogfooding 첫 신호:**
  - A3 작업이 결정에 연결된 코드를 고쳐 stale 7개가 생겼다. 의존성을 추가하자 의존성 정책(DEC-007)이 검토 대상이 됐다.
  - 7개 모두 검토해 결정과 맞음을 확인하고 해소했다.
  - **마찰 관찰:** 활발히 개발하는 동안 넓은 연결(`src/cli/**`, `src/core/intent/**`)은 금방 stale이 된다. 검증 기간의 마찰 지표로 본다.
- **검증:** 테스트 85개(MCP 통합 테스트 포함)가 Node 24·26에서 통과했다. 타입 검사와 빌드도 통과했다.
- **Claude Code 등록:** 프로젝트 루트 `.mcp.json`에 fnm 기본 node의 절대 경로로 등록했다. 이 PC 전용이라 gitignore한다. Claude Code는 MCP 서버를 세션 시작 시 불러오므로, **실제 조회 확인은 새 세션에서 해야 한다(미확인)**. 여러 PC용 등록은 A4의 `devwiki hooks install`에서 다룬다.

### A4. Push

- hook 처리기:
  - SessionStart: brief를 주입한다.
  - PostToolUse(Read): 컨텍스트를 첨부한다. 세션당 1회다.
  - PreToolUse(Edit/Write): 결정에 걸리는데 이번 세션에 아직 첨부하지 않은 파일이면 1회 deny하고 이유에 제약을 담는다.
  - PostToolUse(Edit/Write): 증분 갱신, stale 알림, 변경 경로 기록.
  - Stop: 이번 턴에 변경이 있으면 회고를 요청한다. `stop_hook_active`를 확인한다.
  - (A2b에서 추가) Stop의 미처리 요청 1회 차단과 "미룬 결정은 미결로 기록하라" 회고 문구, UserPromptSubmit의 요청 기록 지시.
- **`push.mode: observe | inject`:** observe에서는 hook이 판단만 하고 출력하지 않는다. "했어야 할 노출·차단"을 `usage.log`에 남긴다(관찰 주간용).
- 세션 상태 파일: `session_id`를 키로 첨부 이력과 변경 경로를 기록한다. 경로는 `/`로 정규화한다.
- `devwiki hooks install`: `.claude/settings.json`의 기존 hook과 병합한다(덮어쓰기 금지). git post-commit(stale 표시)도 설치한다.
- `usage.log` 이벤트 기록.

**완료 기준:** **DevWiki 개발 세션 자체에 설치해 dogfooding을 시작한다.** brief 주입, Read 첨부, 1회 차단, Stop 회고가 `usage.log`에 기록된다. observe 모드에서는 출력이 없고 기록만 남는다.

### A5. 최소 GUI + 승인 CLI

- `devwiki serve`: JSON API와 정적 UI를 제공한다. localhost에만 바인딩한다.
- **화면:** 홈(비전·목표, stale 목록, 제안함 개수, **열린 요청, 미결 결정**), 의도 문서 목록·보기, 제안함(승인·거절과 거절 이유).
- **CLI:** `devwiki accept <ID>`, `devwiki reject <ID> --reason "..."`, `devwiki resolve <ID>`(stale 해소).
- GUI 열람과 승인을 `usage.log`에 기록한다.
- **제외(M1b):** 코드 트리, 심볼 페이지, 검색 화면, 묶음 승인, 재확인함.

**완료 기준:** 브라우저와 CLI 양쪽에서 제안 승인·거절과 stale 해소가 끝까지 되고, 결과가 `.devwiki/` 파일에 반영된다.

### A6. 측정 도구

- `devwiki log violation | requery | useless-block | decided-open "메모"`
- `devwiki report --since <날짜>`: §3.1 지표를 집계해 보여준다. 관찰 주간과 push 주간을 나눠 비교한다.

**완료 기준:** DevWiki 자신의 `usage.log`로 보고서가 나온다.

### 검증 기간 (§3.3)

A6 완료 후 대상 프로젝트를 정하고 3주간 측정한다. 매주 회고하고, §3.4로 판정한다.

## 6. M1b (검증 결과에 따라 우선순위 재조정)

| 영역 | 내용 |
|---|---|
| 코드 계층 | import 해석(상대 경로, tsconfig `paths`, workspace), 참조, 심볼 FTS |
| 연결 | 파일 이동 추적(해시 일치) |
| 수명 관리 | 시간·변화량 트리거, 새 영역 판정, 재확인함, `applicability` 누적, 조건부 재제안 강제 |
| AI 작업 큐 | `bootstrap`·`explain`·`link_suggest`, `wiki_tasks_next`·`wiki_task_submit`. 처리는 사용자 요청 시에만 |
| init | `light`, `full`(작업 큐 사용), 초기 적재함, 출처·신뢰도 |
| AI 인터페이스 | 나머지 MCP 도구(`wiki_page`, `wiki_tree`, `wiki_refs`, `wiki_propose_link`, `wiki_reconfirm`), 파일 폴백 |
| GUI | 코드 트리, 심볼 페이지("설명 요청"), 검색, 묶음 승인, 재확인함 |

## 7. DB 스키마

스키마 v1(P1)에는 M1b 테이블까지 이미 들어 있다. 첫 배포 전까지는 v1을 직접 고친다.

| 테이블 | 주요 열 |
|---|---|
| `files` | path, hash, lang, size, first_seen, parse_status |
| `dirs` | path, first_seen |
| `symbols` | id, file, name, qualified_name, kind, exported, signature, doc, start_line, end_line, hash |
| `imports` | from_file, specifier, resolved_file, names |
| `refs` | from_file, from_line, to_file, to_name |
| `intent_docs` | id, type, status, path, title, decided_at, last_confirmed, strength, file_hash |
| `links` | doc_id, target_kind, target, reviewed_hash, state (ok, stale, broken) |
| `reconfirm` | doc_id, trigger, area, created_at, state |
| `tasks` | id, kind, payload, state, created_at, updated_at, result |
| `fts_symbols`, `fts_docs` | FTS5 (unicode61) |

의도 문서는 Markdown이 원본이고, DB는 언제든 재생성할 수 있는 캐시다.

## 8. 검증 전략

- **단위 테스트:** core 모듈별로 fixture 레포를 대상으로 테스트한다.
- **통합 테스트:**
  - CLI를 fixture에 실행한다.
  - MCP는 v2 client로 도구를 호출한다.
  - hook은 Claude Code 입력 JSON 샘플을 stdin으로 넣어 출력을 검증한다. observe·inject 모드 모두 확인한다.
- **GUI:** JSON API는 테스트로 검증하고, UI는 수동으로 확인한다.
- **설치 검증:** hook 등록과 설치는 사용자 터미널에서 확인한다(Claude Code 샌드박스 격리 때문).

## 9. 위험

| 위험 | 대응 |
|---|---|
| 관찰 주간에 사람이 위반 기록을 빠뜨림 | 기록 명령을 한 줄로 단순하게 둔다. 주간 회고에서 대화 기록을 훑어 보충한다 |
| 판정이 한 사람의 주관에 의존 | 자동 지표를 우선한다. 사례는 원문 메모와 함께 남겨 다시 볼 수 있게 한다 |
| 다른 프로젝트에서 의도 문서 초기 작성이 부담 | 검증 시작 시 1회 세션으로 한정한다(비전·목표·주요 결정 5~10개) |
| `node:sqlite`가 RC 단계 | 어댑터 뒤에 두고, 깨지면 `better-sqlite3`로 교체한다 |
| TS 문법 공백 | 해당 파일을 "부분 추출"로 표시한다. 문제가 커지면 문법을 직접 빌드한다 |
