---
id: TOPIC-004
type: topic
status: accepted
title: 연결과 stale
parent: TOPIC-001
created_at: 2026-12-18
---

# 연결과 stale

문서가 다루는 코드와, 그 코드를 마지막으로 검토한 시점을 이어 둔다. 코드가 그 뒤에 바뀌면 stale이 되어 "결정과 코드가 아직 맞는지 확인하라"는 신호가 된다. 계산은 `src/core/link/links.ts#computeLinks`, 기록은 `src/core/link/reviews.ts`.

## 연결 대상

- 결정 등은 frontmatter `covers`에 적은 것만 연결이다: 파일 경로, glob(`src/auth/**`), 심볼(`src/a.ts#Class.method`).
- 주제 페이지는 `covers`에 더해 본문의 코드 링크도 연결로 읽는다(`src/core/wiki/refs.ts#bodyCovers`). 인라인 코드의 경로는 루트 기준, Markdown 링크는 문서 위치 기준이다. 처음 연결은 인덱스에 있는 파일만 하고, 한 번 연결된 대상은 지워져도 broken으로 남는다.
- 문서를 쓸 때 covers 중 지금 없는 대상은 적은 대로 저장하되 이유와 후보를 알린다([[DEC-054]] 제안). 이유는 파일 없음·glob에 맞는 파일 없음·심볼을 읽지 못하는 언어·심볼 없음 넷이다(`src/core/link/links.ts#missingReason`). `wiki_propose` 응답과 할 일 탭의 끊긴 연결이 같은 판정(`src/core/api.ts#coverIssue`)을 쓴다.

## 상태

| 상태 | 뜻 |
|---|---|
| ok | 마지막 검토 이후 그대로 |
| stale | 검토 이후 바뀜. 확인이 필요하다 |
| broken | 대상이 사라짐(파일 삭제, 심볼 이름 변경) |

대상의 해시(파일은 내용, 심볼은 그 심볼, glob은 맞는 파일들)를 검토 때 해시와 비교한다. 처음 연결할 때는 지금 해시를 기준점으로 잡는다.

## 검토 기록과 해소

`.devwiki/reviews.yaml`에 문서·대상별 해시, 날짜, 검토자(human/ai), 메모를 남기고 커밋한다. 그래서 index.db를 다시 만들거나 다른 PC에서도 검토 상태가 유지된다. 키를 정렬해 diff를 작게 둔다.

AI가 해소할 때는 `wiki_resolve_stale`에 무엇을 확인했는지 메모를 꼭 남긴다. 사람은 GUI의 "검토 완료"나 `devwiki resolve`로 한다. 코드가 결정과 어긋나면 해소하지 말고 사람에게 알린다.

AI가 해소한 기록은 사람이 GUI 할 일 탭에서 확인한다. 확인하면 `confirmed_at`이 덧붙고 AI 메모는 남는다. 맞지 않으면 "다시 stale로"를 누른다. 기준 해시가 비워져(`hash: ''`) 다시 stale이 된다.

## 정한 것

- [[DEC-005]]
- [[DEC-016]]
- [[DEC-037]]
- [[DEC-012]]
