---
id: TOPIC-003
type: topic
status: accepted
title: 의도 문서와 승인
parent: TOPIC-001
created_at: 2026-12-18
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

결정에는 강도(must/should), 결정일·확인일, 구현 상태(`implementation: design | done`)가 붙는다. 주제 페이지는 `parent`로 목차 트리를 만든다.

마일스톤은 `order`(순서), `due`(목표 날짜), `progress`(planned·active·review·done), `done_at`이 붙는다. 다른 종류에 이 필드를 적으면 경고한다. 만들기와 순서·완료 기준 변경은 승인, 진행은 AI가 `wiki_milestone`로 바로 기록, 완료는 AI가 제안(review)하고 사람이 확정한다(`src/core/intent/milestones.ts`, [[DEC-082]] 제안). 진행 기록은 본문 맨 끝 "진행 기록" 절에 한 줄씩 쌓인다.

비전·목표·비목표·결정은 `covers`(적용되는 코드)를 적는다. 키가 아예 없으면 "코드를 걸지 판단하지 않았다"는 뜻으로 보고 경고한다(`src/core/intent/parse.ts`). 원칙·계획처럼 코드와 무관한 문서는 `covers: []`로 적어 경고를 끈다. 대체·거절·폐기된 문서는 효력이 없어 경고하지 않는다(효력이 끝난 상태 목록 `ENDED_STATUSES`, `src/core/intent/model.ts`).

## 흐름

1. AI가 `wiki_propose`로 제안하면 `.devwiki/proposals/`에 `proposed`로 쓴다. 초기 적재 작업에서 나온 제안은 `task`로 작업 ID를 받아 머리말에 `origin: bootstrap`을 단다(검토 탭의 "초기 적재" 태그, [[DEC-087]] 제안).
2. 사람이 GUI(제안이 여럿이면 골라서 한꺼번에도, [[DEC-061]])나 `devwiki accept`로 승인하면 `docs/`로 옮기고 날짜를 적는다. `supersedes`가 있으면 옛 문서를 `superseded`로 바꾼다. 승인이 필요 없는 문서(노트·스펙 등)는 쓰는 순간 효력이 생기므로 대체도 쓸 때 바로 반영한다(`src/core/intent/proposals.ts#markSuperseded`). 다만 승인이 필요한 문서(결정·목표 등)는 승인이 필요 없는 문서로 대체할 수 없다. 사람 승인 없이 결정을 밀어내는 길이 되기 때문이다(`intent.supersedeNeedsApproval`).
3. 거절은 사유가 필수이고 파일은 이력으로 남는다.
4. "나중에 정하자"는 미결(`open`) 결정으로 바로 기록하고, 그 코드를 다루는 AI에게 임의로 정하지 말라고 알린다.
5. 승인된 결정·목표·비목표를 더는 지키지 않기로 하면 사람이 폐기한다(`retired`, `retired_at`·`retired_reason`). 이유가 필수이고, 효력·연결 추적이 끝나며 파일은 이력으로 남는다 → [[#수명 관리]].

어느 프로젝트의 의도 문서든 그 프로젝트를 개발하는 세션이 제안한다. DevWiki 개발 세션이 CivilSim 문서를 대신 쓰지 않는다.

## 수명 관리

결정·목표·비목표가 지금도 맞는지 다시 묻는 시점과 기록이다(`src/core/lifecycle/reconfirm.ts`, [[DEC-084]] 제안, 설계는 PLAN.md §7).

- **쓰인 결정**(최근 30일 안에 파일 문맥으로 붙었거나 연결 코드가 git에서 바뀜)은 주기적으로 묻지 않는다. 확인일이 주기보다 오래됐으면 파일 문맥에 "지금 흐름과 맞는지 보라"를 붙인다.
- **안 쓰인 결정**은 확인일 후 주기(`lifecycle.reconfirmDays`, 기본 30일)가 지나면 AI 선별 후보가 된다. AI가 `wiki_reconfirm_triage`로 후보와 흐름 요약을 받아 어긋나 보이는 것만 재확인함에 올린다. must를 세 번 연속 고르지 않으면 사람에게 올린다.
- **새 영역**: glob으로 걸린 결정 이후 생긴 디렉터리. 첫 색인 때 있던 디렉터리는 옛 영역이다. must는 재확인함, should는 파일 문맥에 참고로만 알린다. 적용 여부는 frontmatter `applicability`(area·applies·reason·at)에 쌓인다.
- **기록**: AI는 `wiki_reconfirm`으로 유지·어긋남·새 영역 적용 여부를 바로 기록하고, 사람이 검토 탭에서 확인하거나 되돌린다. 유지·수정 요청·폐기는 사람도 검토 탭에서 한다. 결과는 본문 끝 "재확인 기록" 절에 한 줄씩 남는다(공용 함수 `src/core/intent/doclog.ts`, 마일스톤 진행 기록과 같이 쓴다).
- **저장**: 후보·쓰임·새 영역은 매번 계산하고, 선별 기록·재확인함·확인 대기 AI 기록·막은 시각만 `.devwiki/reconfirm.yaml`에 둔다.
- **테스트**: `test/core/lifecycle/reconfirm.test.ts`. 폐기·적용 기록 파싱, 기록 절, 선별(후보·고름·must 세 번·응답 끝 막기·brief), AI 기록 확인·되돌림, 쓸 때 확인일 안내, 새 영역(must·should·판단 기록)을 본다. `node --test test/core/lifecycle/reconfirm.test.ts`.

## 인덱스와 동기화

문서는 `src/core/intent/sync.ts`가 `intent_docs` 표로 옮긴다. 파일 지문으로 바뀐 것만 다시 읽고, 문서를 쓰는 동작 뒤에는 전체를 다시 맞춘다. 지문에는 `INTENT_RULES_VERSION`이 섞여 있어, 문서에서 인덱스를 만드는 규칙(링크 추출, 문서 경고 등)을 바꾸면 이 값을 올려 파일이 그대로여도 다시 만들게 한다. 읽지 못한 문서가 하나라도 있으면 검토 기록을 정리하지 않는다(잘못 지우지 않게).

## 정한 것

- [[DEC-004]]
- [[DEC-003]]
- [[DEC-015]]
- [[DEC-024]]
- [[DEC-045]]
- [[DEC-046]]
- [[DEC-012]]
- [[DEC-026]]
- [[DEC-027]]
