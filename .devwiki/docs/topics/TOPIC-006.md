---
id: TOPIC-006
type: topic
status: accepted
title: 요청 목록
parent: TOPIC-005
created_at: 2026-12-18
---

# 요청 목록

사용자가 한 번에 여러 가지를 부탁하거나 이번 응답에서 끝내지 못할 일을 말하면, 세션이 바뀌어도 잊히지 않게 `.devwiki/requests.md`에 적는다. 코드는 `src/core/requests/requests.ts`.

## 형태

원본은 사람이 읽는 Markdown 체크리스트다. 받은 시각, 닫은 시각, 완료 근거, 바뀐 파일 같은 메타데이터는 줄 끝 HTML 주석에 숨겨 Markdown으로 볼 때 깔끔하다.

## 흐름

1. 사용자 메시지마다 hook이 "여러 요청이거나 못 끝낼 요청이면 `wiki_request_add`로 적어라"를 알린다. 바로 끝낼 작은 요청은 적지 않는다.
2. 닫을 때는 `wiki_request_update`로 완료(한 일)나 보류(이유)를 남긴다. 완료에는 요청 이후 바뀐 파일이 자동으로 붙는다.
3. 응답 끝에 이번 세션(시작 시각 이후)에 받은 열린 요청이 있으면 회고와 함께 한 번 막는다.

brief와 GUI 홈에도 열린 요청이 보인다. 사람은 GUI에서 완료·보류·다시 열기를 할 수 있다.

## 정한 것

- [[DEC-019]]
