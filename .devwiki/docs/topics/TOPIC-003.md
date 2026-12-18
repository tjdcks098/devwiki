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

비전·목표·비목표·결정은 `covers`(적용되는 코드)를 적는다. 키가 아예 없으면 "코드를 걸지 판단하지 않았다"는 뜻으로 보고 경고한다(`src/core/intent/parse.ts`). 원칙·계획처럼 코드와 무관한 문서는 `covers: []`로 적어 경고를 끈다. 대체·거절된 문서는 효력이 없어 경고하지 않는다.

## 흐름

1. AI가 `wiki_propose`로 제안하면 `.devwiki/proposals/`에 `proposed`로 쓴다.
2. 사람이 GUI(제안이 여럿이면 골라서 한꺼번에도, [[DEC-061]])나 `devwiki accept`로 승인하면 `docs/`로 옮기고 날짜를 적는다. `supersedes`가 있으면 옛 문서를 `superseded`로 바꾼다. 승인이 필요 없는 문서(노트·스펙 등)는 쓰는 순간 효력이 생기므로 대체도 쓸 때 바로 반영한다(`src/core/intent/proposals.ts#markSuperseded`). 다만 승인이 필요한 문서(결정·목표 등)는 승인이 필요 없는 문서로 대체할 수 없다. 사람 승인 없이 결정을 밀어내는 길이 되기 때문이다(`intent.supersedeNeedsApproval`).
3. 거절은 사유가 필수이고 파일은 이력으로 남는다.
4. "나중에 정하자"는 미결(`open`) 결정으로 바로 기록하고, 그 코드를 다루는 AI에게 임의로 정하지 말라고 알린다.

어느 프로젝트의 의도 문서든 그 프로젝트를 개발하는 세션이 제안한다. DevWiki 개발 세션이 CivilSim 문서를 대신 쓰지 않는다.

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
