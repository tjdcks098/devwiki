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
- **대상 결정 (2026-12-17): CivilSim (Rust).**
  - **TS/JS가 아닌 이유:** 작업 폴더를 조사해 보니 최근 활발한 TS/JS 프로젝트가 없었다. 활발한 프로젝트는 CivilSim(Rust, 30일 커밋 125), AssemblySandbox(Unreal C++, 433), EngineSoundsSimulator(Python+C++, 590)였다. 검증용으로 새 TS/JS 프로젝트를 만들면 측정이 인위적이 된다.
  - **그래도 검증이 성립하는 이유:** DevWiki는 파서가 없는 언어의 파일도 해시로 인덱싱한다. 그래서 결정을 **파일·폴더(glob) 단위로 연결**하면 stale, 편집 전 노출, 회고, 요청 목록, 미결 결정이 언어와 무관하게 동작한다.
  - **빠지는 것:** 함수 단위 연결(`path#Name`)과 코드 구조 추출이다. 이것은 GOAL-002 쪽이라 M1a 판정(GOAL-001)에는 영향이 작다.
  - **범위:** 이름이 비슷한 `CivilSim-*` 작업 폴더는 제외하고 본 저장소만 대상이다.
- **설치 (2026-12-17, 관찰 주간 시작):**
  - **설치 순서:** `init --mode code-only`(파일 482개, 1.3초) → `push.mode: observe`로 바꿈 → `hooks install`. 주입이 한순간도 없도록 모드를 먼저 바꿨다.
  - **관찰 모드 확인:** hook 출력이 모두 `{}`인 것을 확인했다. 시험 기록은 지웠다.
  - **MCP 등록:** `.mcp.json`은 그 저장소의 `.git/info/exclude`로만 제외했다. push 없이 MCP만 있는 상태가 "pull 방식" 기준선이다.
  - **기존 파일:** CivilSim의 기존 파일은 바꾸지 않았다(진행 중 변경 34개 그대로). 새로 생긴 것은 `.devwiki/`(커밋 여부는 사용자 판단), gitignore된 `.claude/settings.local.json`, `.git/hooks/post-commit` 블록이다.
  - **의도 문서는 CivilSim 세션이 쓴다 (사용자 지적 2026-12-17):**
    - DevWiki 세션이 문서만 읽고 제안 11개를 만들었다. 그런데 결정이 아직 유효한지는 그 프로젝트를 개발하는 세션의 맥락이 있어야 판단할 수 있다. 그 프로젝트의 AI가 `wiki_propose`로 제안하고 사람이 승인하는 것이 DevWiki의 실제 사용 흐름이기도 하다.
    - 그래서 초안과 생성 기록은 모두 지웠다. 사용자의 CivilSim 세션("프로젝트 의도 이해")이 처음부터 작성한다.
    - DevWiki 세션은 이후 CivilSim 문서에 관여하지 않는다.
  - **측정 시작일:** 문서 작업 중의 기록은 문서 작성 활동이라 기준선에서 뺀다. 관찰 기간은 **문서 작업이 끝난 다음 날부터** 센다(`report --since`).
  - **한계:**
    - 작업 트리(worktree)에서 돌린 세션은 hook이 없어 측정에서 빠진다. 최근 30일 커밋 121개 중 `claude/*` 합침은 4개라 영향은 작다.
    - 같은 저장소의 세션이 동시에 돌면 셸 변경의 세션 귀속이 근사다.
- **push 주간 전환 절차 (1주 뒤):**
  1. 관찰 주간 보고서(`report --since 2026-12-17`)를 저장한다.
  2. CivilSim의 기존 요청 관리 규칙(`docs/checklist.md` 머리말)을 DevWiki 요청 목록으로 통일한다. 사용자 합의 2026-12-17: 관찰 주간에는 기존 방식 그대로 둬서 기준선으로 쓴다.
  3. `push.mode: inject`로 바꾼다.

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

**결과 (2026-12-17 완료, A4 다음에 구현):**
- **미결 3개 합의:**
  - Stop 차단은 한 번에 합친다(열린 요청 + 회고).
  - 완료에는 한 줄 근거를 쓰고, 바뀐 파일은 자동으로 기록한다.
  - 기록 기준을 좁히고, 닫힌 항목은 7일 뒤 보관 파일로 옮긴다.
- **설계 중 발견한 제약:** MCP 서버는 어느 세션인지 모른다. 그래서 "이번 세션의 요청"을 **SessionStart가 기록한 시작 시각 이후의 요청**으로 판정한다. 같은 저장소에서 세션을 동시에 돌리면 서로의 요청에 막히는 한계가 있다.
- **미결 결정:**
  - 문서 상태에 `open`을 추가했다. 승인 없이 `docs/decisions/`에 기록한다.
  - 연결·컨텍스트·brief·편집 전 차단에서 가장 먼저 보이고, "임의로 정하지 말고 물어라"가 함께 나온다.
  - 해소는 `supersedes` 결정을 승인하는 기존 흐름을 재사용한다. 새 도구는 없다.
- **요청 목록:**
  - `core/requests/`: `requests.md` 체크리스트, 메타데이터는 줄 끝 HTML 주석, 사람이 직접 적은 줄과 체크박스를 받아들인다.
  - 같은 내용의 열린 요청은 중복으로 만들지 않는다.
  - AI는 근거 없이 닫을 수 없고, 다시 여는 것은 사람만 한다.
  - 7일 지난 닫힌 항목은 `requests-archive.md`로 옮긴다.
- **push:**
  - UserPromptSubmit에서 기록 지시를 주입한다.
  - Stop은 이번 세션의 열린 요청과 회고를 메시지 하나로 합쳐 1회만 막는다.
  - 세션 상태에 시작 시각과 편집 기록을 추가했다.
- **MCP:** `wiki_request_add`, `wiki_request_update`(note 필수)를 추가하고, `wiki_propose`에 `open`을 추가했다. 도구는 7개다.
- **brief:** 미결 결정과 열린 요청 상위 5개를 넣는다.
- **dogfooding으로 고친 마찰 2개 (DEC-018 제안):**
  - ① "이미 보여줬는가"를 화면 문구 해시로 판단해, 편집으로 stale 경고가 붙으면 같은 결정을 다시 막았다.
  - ② 파일 단위로 세서, 같은 결정이 걸린 파일마다 또 막았다.
  - → **결정 단위·문서 내용 해시 기준**으로 바꿨다. 고친 직후부터 같은 파일·같은 결정의 재차단이 사라진 것을 이 세션에서 확인했다.
- **결정 반영:** DEC-014의 "세션 ID로 기록"이 구현과 달라졌으므로 DEC-019(DEC-014 대체)를 제안했다.
- **실제 동작 확인 (확인용 서브세션 + `usage.log`):** 메시지 기록 지시 주입 → `REQ-001` 기록 → 응답 끝 차단 → AI가 사유와 함께 보류 → 이어진 응답은 통과. 확인용 `requests.md`는 지웠다.
- **검증:** 테스트 111개가 Node 24·26에서 통과했다. 타입 검사와 빌드도 통과했다. hook을 다시 설치해 이벤트가 5종이 됐다.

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
- **Claude Code 등록:** 프로젝트 루트 `.mcp.json`에 fnm 기본 node의 절대 경로로 등록했다. 이 PC 전용이라 gitignore한다. 여러 PC용 등록은 A4의 `devwiki hooks install`에서 다룬다.
- **실제 연결 확인 (2026-12-17):** 새 Claude Code 세션에서 `wiki_brief`, `wiki_context_for`, `wiki_search`가 모두 성공했다. `usage.log`의 `mcp.call` 기록으로 교차 확인했다. brief는 결정 15개를 생략 없이 담았고 약 1,625토큰이다. **A3 완료.**
- **⚠ 정정: MCP 서버 사용 승인 창은 뜨지 않았다.** 사용자가 다른 세션에서 확인한 결과, 전역 권한 모드가 `auto`이고 데스크톱 앱이라 `.mcp.json` 서버가 승인 질문 없이 로드·호출됐다. 앞서 대화에서 "Claude Code가 승인을 묻는다"고 한 것은 확인하지 않은 가정이었다.
- **AI의 stale 해소 규칙 (2026-12-17 합의, DEC-016 제안):**
  - **배경:** 이 환경에서는 MCP 도구 호출에 사람 확인이 끼지 않는다. 그래서 `wiki_resolve_stale`의 note(무엇을 확인했는지)를 필수로 했다.
  - **기록:** `reviews.yaml`에 `reviewed_by`(ai·human)와 `note`를 남기고, `usage.log`에 `resolve` 이벤트를 남긴다.
  - **도구 표시:** MCP 도구에 성격 표시를 붙였다. 읽기 3개는 `readOnlyHint: true`, 쓰기 2개는 `false`다.
  - **한계:** 이 규칙 전에 해소한 A3 stale 7개는 기록에 사유가 없다. 검토 내용은 대화에만 있다.
- **⚠ 관찰: MCP 도구가 처음에는 "지연 로드" 상태였다.** AI가 ToolSearch로 찾아야만 도구를 쓸 수 있었다. 즉 AI가 DevWiki를 떠올리지 않으면 **도구가 있는 줄도 모른다**. pull 방식이 생각보다 더 약하다는 근거이고, A4(push)가 필수라는 판단을 강화한다.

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

**결과 (2026-12-17 완료):**
- **구조 (DEC-017):**
  - 판단 로직은 `core/push/`(push, session)에 있다. 어떤 AI 도구인지는 모른다.
  - Claude Code 형식 변환과 설치는 `src/hooks/`(main, claude, install)에, git hook은 `src/git/`에 있다.
  - API: `pushSessionStart`·`pushRead`·`pushBeforeEdit`·`pushAfterEdit`·`pushStop`
- **동작:**
  - 세션 시작에 brief를 주입한다.
  - 읽으면 결정을 첨부한다. 같은 내용은 세션당 1회이고, 결정이 바뀌면 다시 붙인다.
  - 보여주지 않은 결정이 걸린 파일의 첫 편집·생성은 1회 막는다(새 파일 포함).
  - 편집 후 새로 stale이 된 연결을 1회 알린다.
  - 이번 턴에 바꾼 파일이 있으면 응답 끝에서 1회 막고 회고를 요청한다. `stop_hook_active`이면 통과한다.
- **관찰 모드:** `push.mode: observe | inject`를 설정에 추가했다. observe는 판단을 기록만 하고 출력하지 않는다.
- **도달률 기록:** `usage.log`의 `push` 이벤트에 `linked`와 `exposed: now | earlier`를 남긴다.
- **실패 안전:** hook 진입점은 어떤 오류에도 `{}`를 출력하고 `hook.error`만 기록한다.
- **설치:** `devwiki hooks install | uninstall`
  - `.claude/settings.local.json`에 병합한다. `--devwiki` 표식으로 DevWiki 항목만 넣고 뺀다. 타임아웃은 15초다.
  - git `post-commit`은 표식 블록으로 넣고 뺀다. 백그라운드 `update`라 커밋을 막지 않는다.
  - node 경로는 설치를 실행한 Node(`process.execPath`)다. Node를 업그레이드하면 다시 설치해야 한다고 안내한다.
- **지연(실측):** 소스 실행 137~211ms, 빌드본 101~160ms. 모듈 로드 때문에 P0의 51ms보다 느리지만 감당할 만하다고 판단했다. 체감되면 지연 로드로 줄인다.
- **dogfooding 결정:**
  - A4 stale 검토에서 **DEC-006("모든 인터페이스는 core/api만 호출")과 실제 구조가 어긋난 것**을 찾았다. CLI가 mcp·hooks·git 어댑터를 직접 부른다. A3 때는 이를 놓치고 해소했다.
  - DEC-003 규칙대로 조용히 해소하지 않고 사용자에게 재확인을 요청했다. 그 결과 DEC-017(도메인 로직은 core, 도구별 어댑터는 어댑터 모듈)이 DEC-006을 대체했다.
- **실제 동작 확인 (확인용 서브세션 + `usage.log` 교차 확인):**
  - 새 세션에서 세션 시작 brief 주입(결정 16개, 대체된 DEC-006 제외), 읽기 첨부(`search.ts` → DEC-009·NOGO-001), 편집 첫 시도 차단(`src/cli/` 새 파일 → DEC-017)을 확인했다.
  - 바꾼 파일이 없을 때 Stop은 막지 않았다.
  - 이 세션에서도 설치 직후 `links.ts`를 읽자 결정 3개가 첨부됐다.
- **아직 실전 확인 못 한 것:** 응답 끝 회고 차단과 편집 후 stale 알림. 테스트로는 확인했다.
- **검증:** 테스트 101개가 Node 24·26에서 통과했다. 타입 검사와 빌드도 통과했다.
- **A4 완료. 이 저장소에서 dogfooding을 시작했다(`push.mode: inject`).**

### A5. 최소 GUI + 승인 CLI

- `devwiki serve`: JSON API와 정적 UI를 제공한다. localhost에만 바인딩한다.
- **화면:** 홈(비전·목표, stale 목록, 제안함 개수, **열린 요청, 미결 결정**), 의도 문서 목록·보기, 제안함(승인·거절과 거절 이유).
- **CLI:** `devwiki accept <ID>`, `devwiki reject <ID> --reason "..."`, `devwiki resolve <ID>`(stale 해소).
- GUI 열람과 승인을 `usage.log`에 기록한다.
- **제외(M1b):** 코드 트리, 심볼 페이지, 검색 화면, 묶음 승인, 재확인함.

**완료 기준:** 브라우저와 CLI 양쪽에서 제안 승인·거절과 stale 해소가 끝까지 되고, 결과가 `.devwiki/` 파일에 반영된다.

**결과 (2026-12-17 완료):**
- **빌드:**
  - `preact` 11.3.0, `vite` 8.4.4는 개발 의존성이다.
  - `@preact/preset-vite`는 Babel을 끌어와서 쓰지 않고, Vite 내장 JSX 변환을 쓴다(DEC-007).
  - 결과물은 `web-dist/`(gitignore, `files`에 포함, `prepare`·`build`에서 생성)다. JS 25KB, CSS 4KB다.
  - UI 전용 `tsconfig.ui.json`을 두고, `typecheck`가 Node와 UI를 둘 다 검사한다.
- **서버(`src/web/server.ts`, `devwiki serve --port`, 기본 7811):**
  - JSON API와 정적 파일을 제공한다. 동작은 core/api에 맡긴다.
  - **보안:**
    - `127.0.0.1`에만 연다.
    - Host 검사로 DNS rebinding을 막는다.
    - 쓰기 요청은 Origin 검사와, 시작할 때마다 새로 만드는 토큰(페이지에 심음)을 요구한다(CSRF 방지).
    - CSP를 걸고, 정적 경로가 빌드 폴더 밖으로 나가지 못하게 한다.
  - GUI 문구는 메시지 카탈로그의 `gui.*`를 서버가 현재 언어로 내려준다(DEC-010).
- **화면:** 홈(비전, 승인 대기 제안, 미결 결정, 열린 요청, stale, 끊긴 연결, 목표·비목표), 문서 목록(종류별 필터), 문서 상세(본문, 연결 상태), 제안함(본문 포함), 요청(열림·닫힘, 완료·보류·다시 열기).
- **Markdown 렌더러:** HTML 문자열을 만들지 않고 Preact 요소로 직접 만든다. 그래서 문서 내용이 스크립트로 실행될 길이 없다. 링크는 http(s)만 건다.
- **CLI:**
  - `accept <ids...>`, `reject <id> --reason`, `resolve <id> [--target] [--note]`. 사람이 해소하므로 `reviewed_by: human`이다.
  - A6의 `log`·`report`는 "A6 예정"으로 등록했다.
- **사용 기록:** GUI 열람(`gui.view`)과 승인·거절(`intent`, `source: gui|cli`)을 남긴다. "사람 사용" 지표의 원천이다.
- **구현 중 찾아 고친 문제:**
  - **서버가 JS 파일 바이트를 JSON으로 감싸 보내 화면이 비었다.** 브라우저 확인에서 발견했고, 정적 파일 내용 테스트를 추가했다.
  - 필수 입력 누락 안내가 입력란 문구를 반복해서, 짧은 문구로 바꿨다.
- **확인:**
  - 시험용 위키에서 내장 브라우저로 거절(이유 없이는 막힘), 요청 완료, stale 검토 완료, 문서 Markdown 표시를 눌러 보고 파일 반영을 확인했다.
  - 실제 DevWiki 위키는 읽기만 했다.
  - 테스트 117개가 Node 24·26에서 통과했다. 타입 검사와 빌드도 통과했다.
- **dogfooding:** A5 작업으로 생긴 stale 5개를 사유와 함께 해소했다. DEC-017의 어댑터 목록에 `src/web`이 없다는 점을 사용자에게 알렸다.

### A6. 측정 도구

- `devwiki log violation | requery | useless-block | decided-open "메모"`
- `devwiki report --since <날짜>`: §3.1 지표를 집계해 보여준다. 관찰 주간과 push 주간을 나눠 비교한다.

**완료 기준:** DevWiki 자신의 `usage.log`로 보고서가 나온다.

**결과 (2026-12-17 완료):**
- **`devwiki log <kind> "메모"`:**
  - 종류는 violation, requery, useless-block, decided-open이다. 지금의 push 모드를 함께 남겨 관찰 기간과 push 기간을 나눠 비교한다.
  - 사람이 남긴 기록은 조용히 사라지면 안 되므로 쓰기 오류를 그대로 알린다.
- **`devwiki report [--since] [--until]`:**
  - **계산 위치:** core(`core/usage/report.ts`, `getReport`)가 계산하고 CLI는 표시만 한다.
  - **모드별 지표:** 도달률, AI가 스스로 조회한 편집, 차단·첨부·알림 수, 응답 끝 차단(요청 때문 포함), 세션당 주입 토큰, 사람이 기록한 사건이다.
  - **공통 지표:** 요청 처리율, 의도 문서 증감, stale 해소 주체, 대기 제안 일수(7일 초과 경고), 연결률(80%), 매주 사람 사용, hook 오류 수다.
- **관찰 기간의 도달률:** hook이 보여주지 않으므로 "AI가 MCP로 그 파일을 스스로 조회한 뒤 한 편집"의 비율로 근사한다. push 없이 AI가 알아서 찾아보는지의 기준선이다. MCP는 세션을 몰라서 세션과 짝을 짓지 않은 근사다.
- **기록 보강:** 제안·미결 기록 시각(`intent propose|open`, 대기 일수용)과 주입 토큰(push 이벤트의 `tokens`)을 남긴다.
- **구현 중 찾아 고친 문제:**
  - **hook 진입점이 core를 정적으로 불러와서, core에 문법 오류나 빠진 import가 있으면 기록도 없이 죽었다.** 이제 core를 실패 처리 안에서 동적으로 불러오고, 실패하면 `usage.log`에 직접 남긴다.
  - 기존 hook 오류 2건은 모두 개발 중 "사용하는 줄을 import보다 먼저 고친" 순간에 난 것이다. hook이 개발 중인 소스를 바로 실행하는 dogfooding의 특성이다. 이후 import를 먼저 넣는 순서로 바꿨다.
  - CLI가 기준값을 `core/usage`에서 직접 가져오던 것을 `core/api` 경유로 고쳤다(DEC-021).
- **DevWiki 자신의 첫 보고서 (2026-12-17):**
  - 도달률 70/70(100%), AI가 스스로 조회한 편집 2/70(3%), 세션당 주입 토큰 약 475다.
  - stale 해소 32건은 모두 AI가 했다. 연결률은 76%로 기준 미달이다(covers 없는 설계 결정 4개).
- **⚠ 발견: Bash로 고친 파일은 push가 보지 못했다.** hook은 Edit·Write 도구만 지켜본다. 그래서 셸 명령(sed, perl, 스크립트)으로 고치면 편집 전 노출·편집 후 stale 알림·응답 끝 회고가 모두 빠지고, **도달률 100%는 이 사각지대를 세지 못한 값**이었다. A6 작업 중에도 MCP 서버 한 줄을 perl로 고쳐 실제로 빠졌다.
- **대응 (사용자 합의: 사후 감지 + 사각지대 측정, DEC-022 제안):**
  - **감지:** PostToolUse(Bash·PowerShell)에서 `git status`로 후보를 좁히고 인덱스 해시와 비교해 실제로 바뀐 파일만 편집과 같이 처리한다(`pushAfterShell`, `onFilesChanged`).
  - **측정:** 결정이 걸린 파일은 `blind`로 기록하고, 보고서가 이를 도달률 분모에 넣는다.
  - **실측 지연:** 셸 명령마다 빌드본 217ms, 소스 275ms(중앙값)가 더해진다. 같은 시점 Read hook은 160~215ms로, A4 때(101~160ms)보다 늘었다. 갱신할 때마다 하는 의도 문서 동기화 비용이 커진 탓으로 추정한다. 검증 기간 마찰 지표로 지켜본다.
  - **실제 확인:** 이 세션에서 셸로 만든 시험 파일이 기록됐다. 지연 측정 중에는 앞서 sed로 고친 테스트 파일을 실제로 잡아냈다. 다만 측정용 세션 이름으로 기록돼, 세션 귀속은 근사라는 한계도 확인됐다.
- **검증:** 테스트 125개가 Node 24·26에서 통과했다. 타입 검사와 빌드도 통과했다.
- **hook 비용의 규모 문제와 증분 동기화 (DEC-024 제안):**
  - **규모별 실측:** 결정 60개, 가짜 TS 프로젝트로 쟀다.
    - `git status`는 파일 1만 개에서도 39ms로 거의 늘지 않았다.
    - **모든 hook이 매번 하는 의도 문서 동기화**가 14ms(94파일) → 40ms(1천) → **290ms(1만)**로 늘었다. 원인은 glob 연결마다 전체 파일을 대조한 것이다.
    - 커밋하지 않은 파일이 많으면(1만 개 전부 미커밋) 셸 감지가 약 350ms를 더 썼다.
  - **대응:**
    - ① glob 대조를 고정 앞부분으로 먼저 거른다. 결과가 같음을 테스트로 확인했다.
    - ② 문서·`reviews.yaml` 지문과 읽은 문서(읽지 못한 수 포함)를 `index.db` meta에 캐시한다. 문서도 코드도 그대로면 동기화를 건너뛰고, 코드만 바뀌면 Markdown을 다시 읽지 않는다. 문서를 쓰는 동작은 항상 전체 동기화한다.
    - DEC-012가 캐시 경로에서도 지켜지는지는, 일부러 캐시 버그를 넣어 테스트가 잡는 것까지 확인했다.
  - **효과:**
    - **파일 1만 개 셸 hook의 갱신 비용:** 약 340ms → 변경 없음 50ms, 코드 변경 103ms, 문서 변경 109ms(git status 포함).
    - **실제 DevWiki 저장소(빌드본):** 셸 hook 217 → 148ms, Read hook 160 → 104ms.
  - **남은 고정 비용:** Node 시작과 코드 불러오기(약 100ms)는 상주 프로세스가 아니면 줄지 않는다(M1b 후보).
- **검증(최종):** 테스트 129개가 Node 24·26에서 통과했다. 타입 검사와 빌드도 통과했다.
- **M1a 구현 완료.** 다음은 §3.3의 검증 기간(다른 실제 프로젝트에서 관찰 1주 + push 2주)이다.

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
