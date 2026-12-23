---
id: TOPIC-001
type: topic
status: accepted
title: DevWiki 전체 구조
created_at: 2026-12-18
aliases:
  - DevWiki 구조
  - 전체 구조
  - 아키텍처
  - 개요
  - 세 층
---

# DevWiki 전체 구조

DevWiki는 바이브코딩에서 AI가 프로젝트의 방향을 잃지 않게 하는 위키다. 목적·방향·결정(의도)과 코드의 구조를 한곳에 담고, AI에게는 작업하는 순간에 밀어 넣고(push), 사람에게는 검토할 화면으로 보여준다. 위키 갱신은 프로그램이 해서 AI 토큰을 쓰지 않는다.

## 세 층

- **의도 문서**: `.devwiki/docs/`(승인된 것)와 `.devwiki/proposals/`(제안)의 Markdown이 원본이다. 비전·목표·비목표·결정·마일스톤·스펙·용어·메모, 그리고 이 페이지 같은 주제 페이지와 자료. → [[의도 문서와 승인]]
- **용어집**: 코드 이름 → 사람이 읽는 말·정의를 `.devwiki/glossary.yaml`에 담는다(커밋한다). 문서 본문은 코드 이름을 백틱으로 쓰고 GUI가 말로 바꿔 보인다. AI는 `wiki_term`으로만 고친다([[DEC-086]], `src/core/glossary/glossary.ts`). 색인 갱신은 정리한 용어집을 내용 해시와 함께 색인에 사본으로 적고(`cacheGlossary`), 편집 전·읽기 hook은 해시가 맞을 때만 YAML 대신 그것을 읽는다.
- **AI 작업 큐와 설명**: 초기 적재·심볼 쉬운 말 설명 작업은 `.devwiki/tasks.yaml`(커밋하지 않음)에 쌓이고, AI가 쓴 설명은 `.devwiki/explanations.yaml`에 `경로#심볼 → {text, hash}`로 담는다(커밋한다). 해시가 지금 코드와 다르면 낡은 설명이다([[DEC-108]], `src/core/tasks/`). 설명 작업은 AI 세션이나 실행기가 처리한다. 실행기는 `src/core/llm/`의 제공자(`LlmProvider`, 첫 구현 Claude)로 LLM을 직접 부르고, 설정 `llm.provider`를 사람이 켜야 돈다. API 키는 위키 밖 OS 암호화 보관소에 사용자 전체로 둔다(`src/core/llm/keystore.ts`, [[DEC-112]]).
- **검색 별칭 작업**: 용어의 다른 말과 주제·자료의 검색 별칭을 만드는 작업(`alias`, `src/core/tasks/alias.ts`)도 같은 큐와 실행기를 쓴다. GUI 별칭 칸의 "LLM 제안"은 큐 없이 하나를 만든다. 만든 말은 검토 없이 지금 말에 더하고, 엉뚱한 말은 검색 결과에 드러나 AI 세션이 고친다([[DEC-168]]).
- **설명 프롬프트의 용어집**: 실행기는 용어집 전체를 모든 작업에 같은 참고 자료(`ExplainRequest`의 `reference`)로 붙이고, Claude는 그 블록에 캐시 표시를 달아 둘째 작업부터 캐시에서 읽는다. AI 세션 작업 글에는 그 코드에 나온 용어만 붙인다(`renderTerms`·`termsIn`, [[DEC-115]]).
- **코드 인덱스**: 파일·심볼·import를 `.devwiki/index.db`(SQLite)에 담는다. 언제든 다시 만들 수 있는 캐시다. → [[코드 인덱스]]
- **연결**: 문서가 다루는 코드(covers, 주제 페이지 본문의 코드 링크)와 그 코드를 마지막으로 검토한 시점. 코드가 바뀌면 stale이 된다. 검토 기록 `.devwiki/reviews.yaml`은 커밋한다. → [[연결과 stale]]

## 코드 배치

모든 도메인 로직은 `src/core/`에 있고, 바깥에서는 core의 api 모듈(api.ts)로 부른다([[DEC-021]]). 오류 종류·문구·경로·설정 읽기 같은 작은 도구는 바로 가져온다. CLI와 hook의 진입점은 맨 먼저 exe-path.ts를 불러오고([[DEC-213]]), hook 진입점은 core를 싣기 전에 셸 명령 판별(`looksLikeWrite`, [[DEC-191]])과 사용자 폴더 위치(`devwikiHome`, [[DEC-200]])도 바로 부른다. 인터페이스별 어댑터는 따로 둔다.

- Claude Code hook: `src/hooks/` → [[AI에게 밀어 넣기 (push)]]
- MCP 서버, CLI, 설치: `src/mcp/`, `src/cli/` → [[MCP·CLI·설치]]
- 사람용 GUI: 서버·허브·런처 `src/web/`, 화면 `src/web/ui/` → [[GUI]]
- git post-commit: `src/git/`

AI와 사람은 같은 인덱스를 본다. GUI의 주제 페이지와 AI의 `wiki_page`가 같은 합성 결과를 쓰는 식이다.

사용자에게 보이는 문구는 `src/core/i18n/`의 언어별 카탈로그에 모으고, core는 메시지 키만 다룬다. 언어는 설정 `language`나 `DEVWIKI_LANG`으로 고른다.

git은 `src/core/wiki/page.ts#git`으로 부른다. DevWiki가 부르는 git은 `ext:index.lock`을 쥐지 않아(`openWiki`), 사용자나 AI가 그 순간 부른 git이 실패하지 않는다([[DEC-220]]). 저장소를 찾는 git 호출은 모두 앞에 `gitAt`을 붙여 `.git`으로 찾은 저장소만 쓴다. 받은 저장소가 하위 폴더를 저장소처럼 꾸며 심어 둔 설정의 명령이 실행되지 않게 하려는 것이다([[DEC-213]]). 위키 루트가 저장소의 하위 폴더(모노레포 패키지)일 수 있어, 파일 이름을 받는 log·diff·show에는 `--relative`를 붙이고, 최상위 기준으로만 나오는 status 출력은 `fromTop`으로 루트 기준으로 바꾸며, 커밋 시점 내용은 `revPath`(`<rev>:./<path>`)로 집는다. 루트 밖 파일은 모두 뺀다([[DEC-099]]).

## 위키 파일 쓰기

`.devwiki`의 파일은 `src/core/fsx.ts`로 쓴다. GUI 서버·MCP·hook이 각자 프로세스로 같은 파일을 고치기 때문이다.

- **바꿔 끼우기(`writeFileAtomic`):** 같은 폴더의 임시 파일을 바꿔 끼워, 읽는 쪽이 반쯤 쓴 파일을 보지 않게 한다([[DEC-093]]).
- **잠금(`updateFile`):** 여러 프로세스가 고치는 상태 파일(검토·요청·큐·설명·용어·재확인·세션·승인 기준점)은 잠금 안에서 다시 읽고 고친다. 3초(`LOCK_WAIT_MS`) 기다리고, 10초(`LOCK_STALE_MS`) 넘은 것은 죽은 프로세스의 것으로 보고 하나만 회수한다(`reclaim`).
- **쓸 수 없는 폴더:** 0.5초(`DENIED_WAIT_MS`) 뒤 오류로 멈춘다. 잠금 자리의 링크는 따라가지 않는다(`createLock`, [[DEC-223]]).
- **쓰기 전 확인:** 링크(`guardWikiLinks`), 판(`guardWikiWrite`) 순으로 본다. 저장소 밖을 가리키는 링크를 지나면 쓰지 않고, 위키를 열 때도 멈춘다(`guardWikiReads`, [[DEC-213]]).
- **판 묶음(`src/core/format.ts`의 `FORMAT`):** 더 새 판 DevWiki가 고친 위키면 쓰지 않고 읽기만 한다. 업데이트 전부터 떠 있던 서버나 옛 판 팀원이 새 기록을 지우지 않게 하기 위해서다. 판 기록에 충돌 표시가 남았으면 적힌 판 가운데 가장 큰 것을 따른다([[DEC-222]]).
- **git이 바꾸는 동안:** 검토 기록과 승인 기준점은 바꿔 끼우기 바로 앞에서 문서가 그대로인지 한 번 더 본다([[DEC-220]]).
- **읽기(`parseYaml`):** 상태 파일의 YAML은 이것 하나로 읽는다. 맵이나 목록이 아니면 깨진 것으로 본다([[DEC-221]]).

## 정한 것

- [[DEC-021]]
- [[DEC-004]]
- [[DEC-001]]
- [[DEC-003]]
- [[DEC-007]]
- [[DEC-008]]
- [[DEC-010]]
- [[DEC-025]]
