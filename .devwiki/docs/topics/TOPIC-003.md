---
id: TOPIC-003
type: topic
status: accepted
title: 의도 문서와 승인
parent: TOPIC-001
created_at: 2026-12-18
aliases:
  - 의도 문서
  - 문서 승인
  - 제안 승인
  - 의도 문서 종류
  - 승인 흐름
---

# 의도 문서와 승인

프로젝트의 목적·방향·결정을 Markdown 문서로 남긴다. 종류와 필드는 `src/core/intent/model.ts`, 읽기는 `src/core/intent/parse.ts`, 쓰기·승인은 `src/core/intent/proposals.ts`에 있다.

## 종류

| 종류 | ID | 승인 | 용도 |
|---|---|---|---|
| vision | VISION | 필요 | 하나뿐인 비전 |
| goal / non-goal | GOAL / NOGO | 필요 | 목표, 하지 않을 것 |
| decision | DEC | 필요 | 지켜야 할 결정(배경·결정·이유·기각된 대안) |
| spec / glossary / note | SPEC / TERM / NOTE | 바로 기록 | 명세, 용어, 메모 |
| topic / reference | TOPIC / REF | 바로 기록 | 주제 페이지(서술), 자료 → [[위키 페이지]] |
| milestone | MS | 필요 | 장기 계획(로드맵·마일스톤): 목표·완료 기준, 순서·목표 날짜·진행 |

결정에는 강도(must/should), 결정일·확인일, 구현 상태(`implementation: design | done`)가 붙는다. 주제 페이지는 `parent`로 목차 트리를 만든다. 주제·자료는 머리에 검색용 별칭 `aliases: [..]`를 둘 수 있다(`ALIAS_TYPES`, 다른 종류에 적으면 경고하고 읽지 않음). 사람은 문서 페이지 제목 아래 "검색 별칭"에서 고친다(`setDocAliases`).

마일스톤은 `order`(순서), `due`(목표 날짜), `progress`(planned·active·review·done), `done_at`이 붙는다. 앞의 셋을 다른 종류에 적으면 경고한다. 만들기와 순서·완료 기준 변경은 승인, 진행은 AI가 `wiki_milestone`로 바로 기록, 완료는 AI가 제안(review)하고 사람이 확정한다(`src/core/intent/milestones.ts`, [[DEC-082]]). 진행 기록은 본문 맨 끝 "진행 기록" 절에 한 줄씩 쌓인다.

목표·비목표·결정·스펙은 `covers`(적용되는 코드)를 적는다. 키가 아예 없으면 "코드를 걸지 판단하지 않았다"는 뜻으로 보고 경고한다(`src/core/intent/parse.ts`). 원칙·계획처럼 코드와 무관한 문서는 `covers: []`로 적어 경고를 끈다. 대체·거절·폐기된 문서는 효력이 없어 경고하지 않는다(효력이 끝난 상태 목록 `ENDED_STATUSES`, `src/core/intent/model.ts`).

## 흐름

1. AI가 `wiki_propose`로 제안하면 `.devwiki/proposals/`에 `proposed`로 쓴다. ID는 읽은 문서와 docs/·proposals/의 파일 이름 가운데 가장 큰 번호의 다음이고, 두 세션이 같은 번호를 받지 않게 잠금 안에서 정하고 쓴다([[DEC-101]]). 문서를 쓰기 전에 검토 기록과 승인 기준점을 읽어 보고, 못 읽으면 아무것도 쓰지 않는다(`assertRecordsReadable`, [[DEC-221]]). 초기 적재 작업에서 나온 제안은 `task`로 작업 ID를 받아 머리말에 `origin: bootstrap`을 단다(검토 탭의 "초기 적재" 태그, [[DEC-108]]).
2. 사람이 GUI(제안이 여럿이면 골라서 한꺼번에도, [[DEC-061]])나 `devwiki accept`로 승인하면 `docs/`로 옮기고 날짜를 적는다. `supersedes`가 있으면 옛 문서를 `superseded`로 바꾼다. 승인이 필요 없는 문서(노트·스펙 등)는 쓰는 순간 효력이 생기므로 대체도 쓸 때 바로 반영한다(`src/core/intent/proposals.ts#markSuperseded`). 다만 승인이 필요한 문서(결정·목표 등)는 승인이 필요 없는 문서로 대체할 수 없다. 사람 승인 없이 결정을 밀어내는 길이 되기 때문이다(`intent.supersedeNeedsApproval`).
3. 거절은 사유가 필수이고 파일은 이력으로 남는다.
4. "나중에 정하자"는 미결(`open`) 결정으로 바로 기록하고, 그 코드를 다루는 AI에게 임의로 정하지 말라고 알린다.
5. 승인된 결정·목표·비목표를 더는 지키지 않기로 하면 사람이 폐기한다(`retired`, `retired_at`·`retired_reason`). 이유가 필수이고, 효력·연결 추적이 끝나며 파일은 이력으로 남는다 → [[#수명 관리]].
6. 비전은 하나라, 승인된 비전이 있을 때 비전을 제안하면 개정 제안(`VISION-001`부터, `supersedes: VISION`)이 된다. 승인하면 `docs/vision.md`의 본문이 바뀌고 ID는 `VISION` 그대로다(`revision`에 제안 ID). 기다리는 비전 제안이 있으면 새 제안은 거부한다(`intent.visionPending`, [[DEC-094]]). 예전에는 "직접 고치라"고 거부해 AI가 승인 없이 비전을 고쳤다.

어느 프로젝트의 의도 문서든 그 프로젝트를 개발하는 세션이 제안한다. DevWiki 개발 세션이 CivilSim 문서를 대신 쓰지 않는다.

## 수명 관리

결정·목표·비목표가 지금도 맞는지 다시 묻는 시점과 기록이다(`src/core/lifecycle/reconfirm.ts#reconfirmStatus`, [[DEC-084]], 설계는 PLAN.md §7).

- **쓰인 결정**(최근 한 주기, 기본 30일 안에 파일 문맥으로 붙었거나 연결 코드가 git에서 바뀜)은 주기적으로 묻지 않는다. 확인일이 주기보다 오래됐으면 파일 문맥에 "지금 흐름과 맞는지 보라"를 붙인다.
- **안 쓰인 결정**은 확인일 후 주기(`lifecycle.reconfirmDays`, 기본 30일)가 지나면 AI 선별 후보가 된다. AI가 `wiki_reconfirm_triage`로 후보와 흐름 요약을 받아 어긋나 보이는 것만 재확인함에 올린다. must를 세 번 연속 고르지 않으면 사람에게 올린다.
- **새 영역**: glob이나 구조 연결(`structure:`)로 걸린 결정 뒤에 생긴 디렉터리. 첫 색인 때 있던 디렉터리는 옛 영역이다. must는 재확인함, should는 파일 문맥에 참고로만 알린다. 적용 여부는 frontmatter `applicability`(area·applies·reason·at)에 쌓인다.
- **기록**: AI는 `wiki_reconfirm`으로 유지·어긋남·새 영역 적용 여부를 바로 기록하고, 사람이 검토 탭에서 확인하거나 되돌린다. 되돌리면 AI 기록 전의 사람 판단(이전 확인일, 그 영역의 적용·예외)으로 돌아가고, AI가 거듭 기록해도 처음 기록 전 값을 이어받는다([[DEC-100]]). 유지·수정 요청·폐기는 사람도 검토 탭에서 한다. 결과는 본문 끝 "재확인 기록" 절에 한 줄씩 남는다(공용 함수 `src/core/intent/doclog.ts`, 마일스톤 진행 기록과 같이 쓴다).
- **저장**: 후보·쓰임·새 영역은 매번 계산하고, 선별 기록·재확인함·확인 대기 AI 기록·막은 시각만 `.devwiki/reconfirm.yaml`에 둔다.
- **테스트**: `test/core/lifecycle/reconfirm.test.ts`. 폐기·적용 기록 파싱, 기록 절, 선별(후보·고름·must 세 번·응답 끝 막기·brief), AI 기록 확인·되돌림, 사람의 수정 요청과 그 뒤에 올라온 대체 제안, 쓸 때 확인일 안내, 새 영역(must·should·판단 기록)을 본다. `node --test test/core/lifecycle/reconfirm.test.ts`.

## 승인 뒤 바뀐 내용

승인은 그때 내용에 대한 판단이라, 승인 뒤 파일이 직접 바뀌면 사람이 다시 본다([[DEC-095]], `src/core/intent/approvals.ts`).

- **기준점:** 승인이 필요한 종류의 accepted 문서마다 제목·본문·covers 해시를 `.devwiki/approvals.yaml`(커밋)에 둔다. 없으면 동기화 때 지금 내용으로 잡고, 제안을 승인하면 그 ID를 새로 잡는다.
- **비교에서 빼는 것:** frontmatter의 다른 값, 프로그램이 덧붙이는 재확인·마일스톤 진행 기록 절. 그래서 DevWiki 자신의 기록은 직접 수정으로 보지 않는다.
- **알림:** 해시가 다르면 검토 탭 "승인 뒤 바뀐 문서"에 승인 때와의 diff로 올라간다. 받아들이면 새 기준점, 되돌리면 승인 때 제목·본문으로 다시 쓴다(→ [[문서 페이지와 할 일#할 일]]). 옛 본문은 index.db `meta`에 있어, 인덱스를 다시 만들었거나 담아 둔 글이 지금 기준점의 것이 아니면(남이 받아들인 기준점을 git으로 받음) diff·되돌리기 없이 알리기만 한다([[DEC-228]]).
- **covers도 승인 대상:** 해시 판 2부터 정렬한 covers가 들어가(지금 판은 3, `HASH_VERSION`), 머리말의 covers를 직접 고쳐도 위 알림에 오르고 되돌리면 covers도 돌아간다. 옛 판의 기준점은 문서가 그대로면 잡은 날을 둔 채 조용히 새 판으로 다시 잡는다. AI는 covers를 `wiki_propose_link`로 바꾸고, 사람이 연결 제안을 승인하면 기준점을 옮긴다(`rebaseApproval`, [[DEC-102]]).
- **"코드와 무관함" 확인:** 코드를 걸지 않은(covers: []) 승인된 목표·비목표(`CODELESS_TYPES`)는 사람이 확인할 때까지 검토 탭에 남는다. 확인은 GUI 버튼(`confirmCodeless`)만 머리 칸 `codeless_confirmed`에 날짜로 적고, 이 칸은 해시 판 3부터 기준점에 들어가 AI가 직접 적으면 "승인 뒤 바뀐 문서"로 잡힌다. 제안 파일에 적힌 확인일은 승인 때 버린다([[DEC-179]]).

## 인덱스와 동기화

문서는 `src/core/intent/sync.ts`가 `intent_docs` 표로 옮긴다. 문서와 검토 기록의 지문(경로·크기·수정 시각)이 그대로면 문서를 다시 읽지 않고, 하나라도 달라졌으면 모두 읽는다(떠 있는 프로세스는 그대로인 파일을 다시 해석하지 않는다). 문서를 쓰는 동작 뒤에는 건너뛰지 않고 연결까지 다시 계산한다. 지문에는 `INTENT_RULES_VERSION`이 섞여 있어, 문서에서 인덱스를 만드는 규칙(링크 추출, 문서 경고 등)을 바꾸면 이 값을 올려 파일이 그대로여도 다시 만들게 한다. 읽지 못한 문서가 하나라도 있으면 검토 기록을 정리하지 않는다(잘못 지우지 않게). `INTENT_RULES_VERSION`은 다른 판 번호와 함께 `src/core/format.ts`에 있다. 현황·개요가 보이는 문서 경고(본문 코드 이름·값 인용·넓은 연결)는 `docWarningsFor`가 프로세스 안에 기억한다. 문서 지문, 색인 파일의 경로·해시, 추출 규칙 판, 색인 제외 목록, 루트와 `.devwiki` 아래 파일 이름, 본문에 넣은 그림이 있는지가 그대로면 다시 계산하지 않는다. 코드를 읽지 못한 때의 결과는 기억하지 않는다([[DEC-174]]).

기록을 잘못 지우지 않게 하는 장치가 여섯이다.

- **옛 판:** 이 위키를 더 새 판 DevWiki가 고쳤으면(`.devwiki/format.yaml`) 검토 기록을 정리하지도, `reviews.yaml`·`approvals.yaml`을 쓰지도 않고 메모리에서만 계산한다([[DEC-222]]).
- **머리가 깨진 문서:** 그 경로의 지난번 내용을 색인에 둔다(`lastVersions`, [[DEC-221]]).
- **빈 기록 파일:** 색인에는 기준점이 있는데 `reviews.yaml`이나 `approvals.yaml`이 비어 있으면, 지금 내용으로 다시 잡지 않고 그 파일을 알린다(`loadReviewsGuarded`, `loadApprovalsGuarded`). 정말 다시 잡으려면 파일을 지운다([[DEC-221]], [[DEC-228]]).
- **규칙이 섞인 색인:** DevWiki의 판이 올라 색인을 다 다시 만들기 전에는 기준점을 옮기거나 정리하지 않는다(`mixedRules`, [[DEC-229]]).
- **git이 바꾸는 동안:** git이 작업 트리를 바꾸는 중이면(`gitWriting`) 읽기 전의 동기화는 미루고 마지막 색인으로 답한다(`deferSync`). 검토 기록과 승인 기준점은 쓰기 직전에 문서가 그대로인지 다시 본다([[DEC-220]]).
- **번호가 겹친 제안:** 병합 뒤 docs의 문서와 번호가 같아 빠진 제안은 할 일 데이터(`SkippedProposal`)와 세션 시작 글에 이름과 함께 오른다([[DEC-224]]).

시험은 `test/core/broken.test.ts`(깨진 파일)와 `test/core/gitBusy.test.ts`(git이 바꾸는 동안)다. 실행은 `node --test test/core/broken.test.ts test/core/gitBusy.test.ts`다.

## 정한 것

- [[DEC-004]]
- [[DEC-003]]
- [[DEC-015]]
- [[DEC-024]]
- [[DEC-045]]
- [[DEC-046]]
- [[DEC-012]]
- [[DEC-026]]
- [[DEC-050]]
