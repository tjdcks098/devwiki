# DevWiki 계획서 (v1.0, 2026-12-17)

## 1. 목적

바이브코딩(모든 종류의 AI 보조 개발)에서 쓰는 범용 프로젝트 위키.

1. 프로젝트가 길어질수록 AI가 망각·착각·오해·편향·집착으로 방향을 잃는 것을 막는다.
2. 사용자가 모르는 언어로 된 코드라도 구조와 구현을 검토할 수 있게 돕는다.
3. 사람이 보는 화면과 AI가 읽는 형태를 함께 설계한다.
4. 프로젝트의 목적·방향성과 구현 코드의 명세·참조를 모두 담는다.
5. 위키 갱신은 프로그램이 자동으로 해서 AI 토큰을 아낀다.
6. AI의 지식 탐색과 사람의 위키 탐색이 모두 효율적이어야 한다.
7. API형(AI용)과 GUI형(사람용) 인터페이스를 모두 제공한다.

**대상 사용자:** 개발 경험이 있는 바이브코더. 특정 도메인(AI 서비스 등)에 한정하지 않는다.

## 2. 출발점: 선행 도구(projmem)가 실패한 이유

DevWiki는 아래 4가지 실패 모드를 설계 단계에서부터 막는 것을 최우선으로 한다.

| 실패 모드 | DevWiki의 대응 |
|---|---|
| AI가 도구를 스스로 부르지 않음 (pull 방식의 한계) | **Push**: hook과 파일로 brief·제약을 강제로 주입한다 |
| 기록이 안 쌓이거나 낡음 | 코드 계층 자동 추출, stale 감지, 작업 종료 회고 강제 |
| 기록이 코드와 이어지지 않음 | 의도↔코드 **연결 계층**과 편집 전 관련 결정 자동 제시 |
| 사람이 볼 수단이 없음 | 로컬 웹 GUI와 제안함(승인 화면) |

추가로 projmem의 경험에서 **임베딩 검색은 효과가 미미했다.** 그래서 DevWiki는 위키 구조 탐색을 주력으로 하고, 키워드 검색(FTS)은 보조로만 둔다.

## 3. 확정된 결정

| 항목 | 결정 |
|---|---|
| 구현 스택 | TypeScript/Node (npx 설치), web-tree-sitter(WASM) |
| AI 연동 | MCP 표준 + 파일 폴백(AGENTS.md / CLAUDE.md 관리 섹션) |
| 코드 해석 | 정적 추출(tree-sitter)이 기본이고, LLM이 보완한다 |
| LLM 호출 주체 | 둘 다 지원. 기본은 에이전트 위임(설명 큐를 MCP로 노출), 선택적으로 API 키로 직접 호출 |
| 의도 문서 승인 | 중요도별 혼합. 목표·비목표·결정은 제안 후 승인, 스펙 세부·용어집·메모는 바로 기록(이력 보존) |
| GUI | 로컬 웹 서버 (`devwiki serve`) |
| 검색 | 위키 구조 탐색 + 키워드(FTS) + 심볼·참조 그래프. 임베딩은 쓰지 않음. FTS는 unicode61 + 자동 접두 질의(한국어 조사 대응, §11.5) |
| 갱신 트리거 | 수동 CLI, git hook, AI 도구 hook |
| 저장 위치 | 레포 안 `.devwiki/` (의도 문서는 git 커밋, 인덱스는 gitignore) |
| 의도↔코드 연결 | frontmatter `covers`에 명시하고, 연결이 빠진 곳은 AI가 연결을 제안해 사람이 승인 |
| 결정 포착 | A+B+C 모두 적용하고 각각 완화책을 둔다 (§6) |
| MVP 언어 | TypeScript/JavaScript |
| MVP 방식 | 얇은 수직 슬라이스: 모든 계층을 최소 기능으로 끝까지 관통한다 |
| projmem과의 관계 | 무관. 독립적으로 설계한다 |
| 이름 변경 추적 | 파일 이동은 내용 해시 일치로 자동 추적, 심볼 이름 변경은 "연결 끊김" 표시 후 AI가 재연결을 제안 |
| 제안 커밋 | `proposals/` 전부 커밋. 거절은 이유와 함께 남긴다. 재제안은 이전 거절 ID와 그 후 바뀐 점을 밝힐 때만 허용한다 |
| 결정 수명 | 결정은 영구 규칙이 아니라 날짜와 근거가 붙은 과거 판단이다. 재확인 트리거 4종, 새 영역 처리, 강도별 기본 동작. 결정·목표·비목표에 적용한다 (§7) |
| SQLite | 얇은 DB 어댑터 모듈 뒤에 둔다. `node:sqlite`를 먼저 시도하고, M1 착수 시 실측해 기본값을 정한다 |
| MCP SDK | v2 `@modelcontextprotocol/server` |
| 지원 Node | `engines: >=24` |
| 개발 환경 | fnm으로 Node 24·26을 설치해 번갈아 실측한다 |
| 메시지 언어 | 영어 기본 + 한국어 지원. 메시지 카탈로그(`core/i18n`)에 모으고, 한국어 카탈로그에 키가 빠지면 타입 검사가 실패한다. 우선순위는 `DEVWIKI_LANG` > config `language` > 시스템 로캘 |
| 코드 주석·커밋 언어 | 한국어 |
| 라이선스 | 공개 시점에 결정. 그전까지 `private: true` |
| brief 기본값 | 약 2,000토큰, stale 상위 5개. 설정으로 바꿀 수 있고 M2에서 조정한다 |
| 문서 템플릿 | frontmatter는 `id`·`type`·`status`·`covers`만 필수, 본문은 종류별 권장 섹션. 빠지면 경고만 한다 |
| 모노레포 | M1은 단일 루트에 tsconfig paths·workspace import 별칭 해석까지. 패키지 페이지는 M4 |
| 초기 적용 | 적극적 초기 적재가 기본. 가벼운 모드를 우회책으로 선택할 수 있다 (§5.1) |

## 4. 데이터 모델 (3계층)

### 4.1 의도 계층 (사람과 AI가 작성, Markdown + frontmatter)

| 종류 | ID 예 | 승인 필요 | 내용 |
|---|---|---|---|
| vision | VISION | 예 | 프로젝트 존재 이유 (1개) |
| goal / non-goal | GOAL-001 / NOGO-001 | 예 | 목표와 **하지 않을 것** |
| decision | DEC-001 | 예 | 결정, 이유, **기각된 대안**, 대체 관계(supersedes) |
| spec | SPEC-001 | 아니오 | 기능·인터페이스 명세 |
| glossary | TERM-xxx | 아니오 | 용어 정의 |
| note | NOTE-001 | 아니오 | 기타 메모 |

frontmatter 예:

```yaml
id: DEC-004
type: decision
status: accepted        # proposed | accepted | rejected | superseded
covers:                 # 연결 계층의 원본
  - src/auth/**
  - symbol: src/auth/service.ts#AuthService.login
supersedes: DEC-002
decided_at: 2026-12-17
last_confirmed: 2026-12-17
strength: should        # must | should (§7)
applicability:          # 새 영역 확인 결과 누적 (§7)
  - area: src/realtime/
    verdict: exempt     # applies | exempt
    reason: 실시간 통신은 WebSocket 사용
    confirmed_at: 2027-03-02
```

### 4.2 코드 계층 (프로그램이 자동 추출, SQLite)

- 디렉터리 → 파일 → 심볼(함수·클래스·메서드·타입·export) 계층.
- 심볼마다 시그니처, 문서 주석(JSDoc 등), 위치, 내용 해시, import·참조·호출 관계를 담는다.
- **쉬운 말 설명**은 LLM이 생성하고 `(심볼, 내용 해시)`를 키로 캐시한다. 설명 캐시는 재생성 비용이 크므로 git에 커밋한다.
- 파서가 없는 언어는 파일 단위 정보(경로, 크기, 언어)와 LLM 설명만 둔다.

### 4.3 연결 계층

- `covers`를 해석해 의도 문서와 코드(파일·심볼)를 잇는다.
- 승인하거나 검토할 때 연결된 코드의 해시를 기록해 둔다. 나중에 해시가 달라지면 **stale**로 표시한다.
- **파일 이동:** 사라진 파일과 새 파일의 내용 해시가 같으면 같은 파일로 보고 연결을 자동으로 옮긴다.
- **심볼 이름 변경이나 삭제:** **연결 끊김**으로 표시한다. AI가 새 이름으로 재연결을 제안하고 사람이 승인한다. 유사도 기반 자동 추적은 하지 않는다(오탐 방지).

## 5. 인터페이스

### 5.1 CLI

| 명령 | 역할 |
|---|---|
| `devwiki init [--mode]` | `.devwiki/` 생성, 첫 스캔, hook 설치 안내, 초기 적재 (아래 모드) |
| `devwiki update [paths]` | 해시 기반 증분 스캔, stale 판정, 파일 폴백 섹션 갱신 |
| `devwiki serve` | 로컬 웹 GUI |
| `devwiki mcp` | MCP 서버 (stdio) |
| `devwiki hooks install` | git hook과 AI 도구 hook 설치 |
| `devwiki status` | stale, 제안함, 설명 대기 큐 요약 |

**초기 적재 모드 (`init --mode`)**

| 모드 | 내용 |
|---|---|
| `full` (기본) | 코드 계층 전체 자동 추출. README·기존 문서·주석·git log에서 비전·목표·**과거 결정**까지 추출해 제안. 쉬운 말 설명을 일괄 생성 |
| `light` | 코드 계층 자동 추출, 비전·목표 초안만 제안. 설명은 편집되거나 조회된 심볼부터 점진적으로 채움 |
| `code-only` | 코드 계층만 추출. 의도 문서는 사람이 직접 시작 |

`full` 모드의 완화책:
- **출처와 신뢰도:** 제안마다 근거(README, 커밋 해시, 문서 경로, 주석 위치)와 신뢰도를 붙이고 신뢰도순으로 정렬한다.
- **묶음 처리:** GUI에서 출처·종류별로 묶어 한 번에 승인·거절한다.
- **초기 적재함 분리:** 적재 제안은 일반 제안함과 따로 두고, 승인 전에는 brief에 넣지 않는다.

비용 추정 후 실행 확인은 채택하지 않았다. 따라서 대형 레포에서 `full`을 실행하면 LLM 비용이 예고 없이 커질 수 있다.

### 5.2 MCP 도구 (AI용, 요약을 먼저 주고 상세는 ID로 조회)

| 도구 | 역할 |
|---|---|
| `wiki_brief` | 비전, 목표, 최근 결정, stale 상위 N개, 재확인함 상위 1~2개 (토큰 예산 지정 가능) |
| `wiki_page(id 또는 path)` | 위키 페이지 하나. 하위·관련 링크 포함 |
| `wiki_tree(path)` | 구조 탐색 (디렉터리·모듈·심볼) |
| `wiki_context_for(paths)` | 해당 경로에 연결된 결정·스펙·제약 |
| `wiki_refs(symbol)` | 참조와 호출 관계 |
| `wiki_search(query)` | 키워드 검색 (보조) |
| `wiki_propose(doc)` / `wiki_propose_link` | 의도 문서·연결 제안 |
| `wiki_tasks_next` / `wiki_task_submit` | 범용 AI 작업 큐: 초기 적재, 쉬운 말 설명, 연결 제안 (M1-PLAN.md §3) |
| `wiki_resolve_stale(id)` | 검토 완료 처리 (해시 갱신) |
| `wiki_reconfirm(id, ...)` | 결정 재확인 요청 또는 새 영역 적용/예외 판단 제안 (§7) |

### 5.3 Push 장치 (projmem 실패 모드 1 대응의 핵심)

| 시점 | Claude Code hook (참조 구현) | 파일 폴백 / git |
|---|---|---|
| 세션 시작 | SessionStart → `wiki_brief` 주입 (C) | AGENTS.md / CLAUDE.md 관리 섹션에 brief 기록 |
| 파일 읽을 때 (편집 전) | PostToolUse(Read) → 읽은 결과에 `wiki_context_for(path)` 첨부, 세션 상태에 "첨부함" 기록 | — |
| 편집·생성 시도 | PreToolUse(Edit/Write), 결정에 걸리는데 이번 세션에 아직 첨부하지 않은 파일이면 → 첫 시도를 1회 deny하고 이유에 제약을 담음 (새 파일·기존 파일 공통) | — |
| 파일 편집 후 | PostToolUse(Edit/Write) → 해당 파일 증분 갱신, 새 stale 알림, 변경 경로를 세션 파일에 기록 | — |
| 응답 종료 | Stop → 세션 파일에 이번 턴 변경이 있으면 회고 요청 (A) | — |
| 커밋 | — | post-commit → 증분 갱신과 stale 표시 (B) |

**편집 전 주입 방식 (2026-12-17 확정).** PreToolUse는 모델이 편집 내용을 이미 만든 뒤에 실행되므로, 허용하면서 넣은 컨텍스트는 그 편집을 바꾸지 못한다(§11.4).
- **방식:** 편집 전에 먼저 읽는 시점에 제약을 붙인다. 읽지 않고 편집·생성하려는 파일은 첫 시도를 차단해 제약을 보여준다.
- **P0 실측으로 바뀐 점:** "Edit 전에 반드시 Read한다"는 전제가 틀렸다. Read하지 않은 파일의 Edit가 성공했다. 그래서 차단 대상을 새 파일에서 "이번 세션에 아직 첨부하지 않은 모든 파일"로 넓혔다.
- **중복 방지:** 같은 세션에서 같은 파일의 컨텍스트는 1회만 붙인다. 해당 결정이 바뀌면 다시 붙인다.
- **한계 ①** 셸 명령(`sed` 등)으로 파일을 고치면 이 경로를 우회한다. 커밋 시 stale 표시(B)가 사후에 잡는다.
- **한계 ②** hook을 지원하지 않는 도구에서는 MCP `wiki_context_for`를 AI가 직접 불러야 한다(pull). 파일 폴백의 지시문으로 유도한다.

### 5.4 GUI (로컬 웹)

- **홈:** 비전·목표, stale 목록, 제안함, 재확인함, 설명 대기 큐 개수.
- **재확인함:** 오래되거나 상황이 바뀐 결정, 새 영역 적용 판단. 유지·수정·범위 축소·폐기를 처리한다.
- **의도 문서:** 종류별 목록과 결정 로그 타임라인(대체 관계 표시).
- **코드 트리:** 디렉터리 → 파일 → 심볼.
- **심볼 페이지:** 시그니처, 쉬운 말 설명, 원문 코드, 참조와 피참조, 연결된 결정·스펙.
- **제안함:** AI 제안을 승인·거절·수정.
- **검색.**

## 6. 결정 포착 루프 (A+B+C)

| 장치 | 잡는 것 | 완화책 |
|---|---|---|
| A. 작업 종료 회고 (AI 도구 hook) | 결정의 **이유**와 기각된 대안 | 파일 변경이 있던 턴에만 발동, "제안 없음"도 정상 응답, 무한 반복 방지 |
| B. 커밋 시 stale 표시 (git hook) | 도구와 무관하게 **무엇이 바뀌었나** | LLM 없이 표시만 (토큰 0), 커밋을 막지 않음 |
| C. 세션 시작 시 stale 주입 | 밀린 검토 처리 | 우선순위 상위 N개만 넣고 나머지는 개수만 |

## 7. 결정 수명 관리

오래된 결정을 묻지 않고 계속 지키는 것도 방향 이탈(집착)이다. 결정은 **날짜와 근거가 붙은 과거 판단**으로 다룬다.

**적용 대상은 결정, 목표, 비목표다.** 비목표("하지 않을 것")는 낡으면 새 기능을 막는다. 스펙은 코드에 밀착돼 있어 stale 감지로 충분하므로 제외한다. 이 절에서 말하는 "결정"은 세 종류를 모두 가리킨다.

### 7.1 주입 형식과 AI 규칙

- 결정을 주입할 때 `decided_at`, 근거, `last_confirmed`, `strength`를 함께 준다.
- **AI 규칙:** 근거가 현재 상황과 맞지 않거나, 지키려면 우회나 어색한 구현이 필요하면(충돌) 지키지 말고 재확인을 요청한다.
- **재확인 결과는 넷 중 하나다:** 유지(`last_confirmed` 갱신), 수정(새 결정으로 supersede), 범위 축소(`covers` 조정이나 예외 추가), 폐기.

### 7.2 재확인 트리거

| 트리거 | 판정 주체 | 처리 |
|---|---|---|
| 충돌 | AI (주입된 규칙에 따름) | **대화 중 즉시 질문** |
| 상황 변화량 | 프로그램 (연결 코드 변경률 **30% 이상**, `last_confirmed` 기준) | 재확인함 |
| 시간 경과 | 프로그램 (`last_confirmed` 후 **30일**) | 재확인함 |
| 새 영역에 적용 | 프로그램 (§7.3) | 강도별 (§7.3) |

피로 관리: 충돌만 즉시 묻고, 나머지는 GUI 재확인함에 쌓는다. brief에는 재확인함 상위 1~2개만 넣는다.

**임계값 (2026-12-17 합의).**
- 초기값은 30일과 30%로 촘촘하게 잡았다. 커밋 수는 사람마다 커밋 습관이 달라 지표에서 뺐다.
- 값은 `config.yaml`로 바꿀 수 있다.
- **⚠ 재확인함이 빨리 쌓일 수 있다.** M2에서 재확인함 누적량과 처리율을 보고 조정한다.

### 7.3 결정 이후 생긴 코드 (새 영역)

- **판정 단위는 모듈(디렉터리)이다.** 결정 이후 처음 생긴 디렉터리가 새 영역이다. 기존 디렉터리의 새 파일이나 파일 분할은 기존 영역의 연장으로 본다.
- 내용 해시로 추적된 파일 이동은 원래 등장 시점을 물려받는다. 디렉터리를 옮기면서 내용까지 고치면 새 영역으로 오판될 수 있다(허용하는 한계).
- **강도(`strength`)는 작성 시점에 알 수 있는 것만 묻는다.** 어기면 얼마나 위험한지이고, 미래 기능에 맞는지는 묻지 않는다. 기본값은 `should`이고, 보안·데이터·법적 사항은 `must`다.

| 상황 | `must` | `should` |
|---|---|---|
| 기존 영역 | 적용 | 적용 |
| 새 영역, 확인 전 | 적용하고 재확인함에 올림 | 참고로만 주입 ("결정 이후 생긴 영역, 맞지 않으면 판단을 기록하라") |
| 충돌 | 즉시 질문 | 즉시 질문 |

- **확정 주체:** AI가 "적용/예외와 이유"를 제안하고 사람이 승인한다. 결과는 결정의 `applicability`에 누적되므로 같은 질문을 반복하지 않는다.

## 8. 저장 구조

```
.devwiki/
  config.yaml          # 언어, 제외 경로, brief 예산, LLM 설정
  docs/                # 의도 문서 (커밋)
    vision.md
    goals/ decisions/ specs/ glossary/ notes/
  proposals/           # 제안함, 거절 이력 포함 (커밋)
    bootstrap/         # 초기 적재함 (승인 전에는 brief에서 제외)
  explanations/        # LLM 설명 캐시 (커밋)
  index.db             # SQLite 코드 인덱스와 FTS (gitignore, 재생성 가능)
  usage.log            # 효과 측정용 사용 로그 (gitignore)
```

## 9. 마일스톤

**M1 재배치 (2026-12-17).** P2 전 종합 검진에서 M1 범위가 너무 커서 효과 검증이 늦어진다는 진단이 나왔다. 그래서 M1을 둘로 나눴다.
- **M1a(효과 검증 루프):** 최소 기능만 만들고, 실제 프로젝트에서 관찰 1주 + push 2주로 측정한다.
- **M1b:** 나머지 기능이다. 우선순위는 측정 결과로 정한다.
- **M2:** M1a의 검증 기간이 앞당겨 수행한다.
- 세부 계획은 [M1-PLAN.md](M1-PLAN.md) v0.2를 따른다. 아래는 M1 전체(M1a + M1b)의 범위다.

**M1. 수직 슬라이스 MVP (TS/JS 전용)**
- 코드 추출: 파일, 심볼, 시그니처, JSDoc, import 그래프(tsconfig paths·workspace 별칭 해석 포함), 기본 참조.
- `init` 3가지 모드, 초기 적재함, 출처·신뢰도 표시.
- SQLite 인덱스, FTS, 해시 기반 증분 갱신.
- 의도 문서, `covers`, stale 판정, 제안 후 승인 흐름.
- MCP 핵심 도구, Claude Code hook 4종, AGENTS.md 폴백, git post-commit.
- 최소 GUI: 홈, 코드 트리, 심볼 페이지, 의도 문서, 제안함.
- 범용 AI 작업 큐(에이전트 위임). `init --mode full`과 쉬운 말 설명이 이 큐를 쓴다.
- **DevWiki 자기 자신에게 적용해 개발한다 (dogfooding).**
- 세부 계획은 [M1-PLAN.md](M1-PLAN.md)를 따른다.

**M2. 효과 검증.** M1a의 검증 기간으로 앞당겼다(M1-PLAN.md §3). 지표와 판정 기준은 그쪽을 따른다. projmem과 같은 실패를 일찍 감지하기 위한 단계다. 실제 프로젝트 1~2개에 적용하고 `usage.log`로 4가지 실패 모드 지표를 확인한다.
- **1. AI가 실제로 썼나:** 주입·조회 횟수와, 주입된 제약을 위반한 편집 사례.
- **2. 기록이 쌓이나:** 제안 수, 승인율, stale 해소율.
- **3. 코드와 이어지나:** `covers`가 붙은 의도 문서의 비율.
- **4. 사람이 보나:** GUI 방문.

**M3. LLM 직접 호출.** API 키로 작업 큐를 직접 처리하는 실행기, 설명 stale 처리. 에이전트 위임 큐는 M1에서 구현한다.

**M4. 언어 확장.** Python 등 tree-sitter 문법 추가, 참조 그래프 시각화, 모노레포 패키지 페이지와 패키지 간 의존 그래프.

**M5. 다른 AI 도구 어댑터.** hook을 지원하는 도구별 push 연동.

## 10. 미결 사항

2026-12-17까지 나온 미결은 모두 합의해 §3·§5.3·§7에 반영했다. 현재 남은 미결 설계 사항은 없다.

M1 착수 전 실측 항목은 P0에서 모두 확인했다 (§11.5).

## 11. 기술 검증 결과 (2026-12-17, 문서·레지스트리 기준)

로컬 PC에 Node.js가 없어 실행 검증은 하지 못했다. 아래 "실측 필요" 항목은 M1 착수 시 확인한다.

### 11.1 SQLite

- **`node:sqlite`의 FTS5:** Node 소스(main 브랜치)의 `deps/sqlite/sqlite.gyp`에 `SQLITE_ENABLE_FTS5`가 정의돼 있다(확인).
- **`node:sqlite`의 안정성:** v25.7.0부터 "Stability 1.2 - Release candidate"이고, `--experimental-sqlite` 플래그 없이 쓸 수 있다. 다만 아직 정식 stable은 아니다.
- **`better-sqlite3`:** 최신 13.2.0, `engines: node >=22`. 네이티브 모듈이라 맞는 prebuilt가 없으면 node-gyp 빌드로 넘어가 실패할 수 있다.
  - 다만 Windows 실패 사례는 대부분 2020~2023년 자료다.
  - 12.x부터 Node 24 prebuilt가 추가됐다는 보고가 있다. 그래서 실제 위험은 "새 Node 버전이 나온 직후 prebuilt가 아직 없는 기간"에 집중된다고 보는 게 정확하다.
- **`node:sqlite`의 반대 근거:** 커뮤니티 글 1건이 `transaction()` 헬퍼와 `serialize()`/`deserialize()`가 없다고 보고했다(미확인). 커뮤니티 규모도 작다.
- **실측 결과 (2026-12-17, Windows x64):** Node v24.24.0과 v26.15.0 모두 플래그 없이 `node:sqlite`가 동작했다. 내장 SQLite는 3.54.1이다. FTS5 테이블 생성·`MATCH` 검색과 `BEGIN`/`ROLLBACK`도 정상이었다.
- **아직 실측하지 않은 것:** `npx` 설치 흐름, 대량 쓰기 성능, `transaction()` 헬퍼 부재가 어댑터 구현에 주는 영향.
- **fnm 주의:** fnm 이슈 트래커에 PowerShell 스크립트에서 `fnm exec`로 실행하면 `npm`·`npx`가 실행되지 않는다는 보고가 있다. `npx` 설치 실측은 `fnm exec`가 아니라 `fnm env`를 적용한 셸에서 한다.

### 11.2 tree-sitter

- **web-tree-sitter:** 최신 0.27.3.
- **문법 WASM 동봉:** `tree-sitter-typescript` 0.23.2에 `tree-sitter-typescript.wasm`과 `tree-sitter-tsx.wasm`이, `tree-sitter-javascript` 0.25.0에 `tree-sitter-javascript.wasm`이 들어 있다(확인). 직접 빌드할 필요가 없다.
- **성능:** 공식 README가 "Node에서 WASM은 네이티브 바인딩보다 상당히 느리다"고 명시한다. 측정 수치는 찾지 못했다. 증분 스캔이라 영향은 제한적일 것으로 추론한다.
- **실측 필요:** web-tree-sitter 0.27과 0.23·0.25 문법 WASM의 ABI 호환 여부, 중대형 레포 전체 스캔 시간.

### 11.3 MCP SDK

- **v2가 현재 stable 라인이다:** 패키지는 `@modelcontextprotocol/server`와 `@modelcontextprotocol/client`다.
- **v1은 유지보수 라인이다:** `@modelcontextprotocol/sdk` 1.32.2이고, v2 릴리스일(2026-07-27)부터 최소 6개월간 버그·보안 수정만 받는다.
- **실측 필요:** v2 패키지의 현재 버전과 stdio 서버 사용법.

### 11.4 Claude Code hook

출처는 code.claude.com/docs/en/hooks와 hooks-guide다. 일부 수치는 문서 요약본 기준이다.

- **SessionStart:** stdout이나 `hookSpecificOutput.additionalContext`로 주입한다. matcher는 `startup`, `resume`, `clear`, `compact`, `fork`다. compact 뒤 재주입에도 쓸 수 있다.
- **PreToolUse:**
  - `additionalContext`는 지원된다(v2.1.9 이후라는 제3자 보고가 있다). 다만 문서 설명이 "도구 결과와 함께(alongside the tool result) 전달"이고, 제3자 가이드도 "모델의 다음 턴에 주입"이라고 설명한다.
  - **구조적 추론:** PreToolUse가 실행될 때는 모델이 이미 편집 내용을 생성한 뒤다. 따라서 허용(allow)하면서 넣은 컨텍스트는 이번 편집 내용을 바꿀 수 없다. 영향을 줄 수 있는 건 차단(deny)뿐이다.
  - 매처는 `Edit|Write`이고, 경로는 `tool_input.file_path`(절대 경로)다.
  - `permissionDecision: deny` 같은 차단도 가능하다.
- **PostToolUse:** `tool_input`, `tool_response`를 받고 `additionalContext`를 주입할 수 있다.
- **Stop:**
  - `decision: "block"`과 `reason`으로 턴을 계속하게 한다.
  - `stop_hook_active`로 반복을 막고, 연속 8회 차단하면 Claude Code가 강제로 끝낸다.
  - **입력에 변경 파일 목록이 없다.** 그래서 PostToolUse(`Edit|Write`)가 세션별 파일에 경로를 쌓고, Stop이 그 파일을 읽는다.
- **크기 제한:** 주입 1건당 약 10,000자이고, 넘으면 파일로 저장한 뒤 경로와 미리보기만 준다(요약 기준). brief 2,000토큰은 이 범위 안이다.
- **설정 위치:** 프로젝트용은 `.claude/settings.json`(커밋 가능)이다. 여러 레벨이 병합되므로 **`devwiki hooks install`은 기존 hook을 덮어쓰지 않고 병합해야 한다.**
- 주입 형식과 `MultiEdit`는 §11.5에서 실측했다.

### 11.5 P0 실측 결과 (2026-12-17, Windows x64, Node 26.15.0·24.24.0)

실측 코드는 `spikes/p0/`에 있다.

| 항목 | 결과 | 결론 |
|---|---|---|
| tree-sitter 호환 | 런타임 ABI 13~15 지원. 문법 ABI는 TS·TSX 14, JS 15 | 유지 |
| 스캔 속도 | 1,842파일·46.7만 줄·18.9MB를 3.0초(파일당 1.6ms). 최대 2.3MB 파일 146ms. RSS 126MB | 유지 |
| TS 문법 공백 | `tree-sitter-typescript` 0.23.2는 `export type *`, 변성 표기 `in`/`out`, `keyof readonly`를 파싱하지 못한다. 오류 부분만 건너뛰고 나머지는 추출된다 | 파일별 "부분 추출" 표시. 문법 직접 빌드는 문제가 커지면 검토 |
| MCP v2 | 2.5.0. `McpServer.registerTool` + zod 4 스키마, `@modelcontextprotocol/server/stdio`. 연결 156ms, 호출 4ms | 유지. TS 6 이상에서는 tsconfig에 `"types": ["node"]` 필요 |
| FTS 한국어 | unicode61은 조사가 붙은 단어를 못 찾는다(`인증` → `인증은` 실패). 접두 질의(`인증*`)는 성공. trigram은 2글자 단어 실패 | unicode61 + 검색어 자동 접두화. 합성어 내부 일치는 못 하는 한계 |
| hook 지연 | Node 기동 + SQLite 조회가 중앙값 51ms(26)·53ms(24), p90 60ms 미만 | 경량 진입점 유지, 상주 프로세스 불필요 |
| glob | `path.matchesGlob` 24·26 모두 동작, 경고 없음. `\` 경로는 posix 버전에서 불일치. `**`는 점 폴더 제외 | `picomatch` 불필요. 내부 경로를 `/`로 정규화하고 `path.posix.matchesGlob` 사용 |
| `node:sqlite` 경고 | 24·26 모두 stderr 경고 없음 | hook 출력 오염 없음 |
| npx | `npm pack` 결과를 npx로 설치·실행 성공(첫 1.7초, 캐시 후 1.4초). 패키지 이름과 bin 이름이 다르면 npx가 아무것도 실행하지 않는다 | 패키지·bin 이름을 `devwiki`로 통일. **hook 명령에는 npx를 쓰지 않는다**(1.4초). npm에 `devwiki`는 현재 미등록 |
| hook 주입 위치 | PreToolUse·PostToolUse의 `additionalContext` 모두 **도구 결과 뒤에** `<Event>:<Tool> hook additional context: ...` 형식으로 보인다 | PreToolUse 허용+주입은 편집 전 제약 수단이 될 수 없음이 확정 |
| Read 선행 전제 | **틀림.** Read하지 않은 파일의 Edit가 성공했다 | 편집 전 차단 대상을 "미첨부 파일 전체"로 확대 (§5.3) |
| deny 동작 | 차단 이유가 도구 오류로 즉시 보이고, 재시도는 통과한다 | 1회 차단 흐름 유지 |
| hook 입력 | `session_id`, `transcript_path`, `cwd`, `tool_use_id` 등이 있다. PostToolUse(Edit)의 `tool_response`에 `originalFile`, `structuredPatch`가 있다. `file_path`는 Windows 역슬래시 절대 경로다 | 세션 상태 키는 `session_id`. 경로는 정규화 |
| `MultiEdit` | 이 세션의 도구 목록에 없다 | 매처에 넣어도 무해하지만 의존하지 않는다 |
| Stop 차단 | `decision: block`의 이유가 `Stop hook feedback: ...` 메시지로 들어와 응답이 이어진다. 입력에 `stop_hook_active`, `last_assistant_message`, `background_tasks`가 있다. 다른 Stop hook(사용자 전역)과 함께 실행된다 | 회고 강제(A) 유지. 변경 여부는 세션 상태 파일로 판단 |
