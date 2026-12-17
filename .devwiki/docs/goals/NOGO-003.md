---
id: NOGO-003
type: non-goal
status: superseded
title: 효과 검증 전에는 M1b 기능을 만들지 않는다
strength: should
proposed_at: 2026-12-17
accepted_at: 2026-12-17
decided_at: 2026-12-17
last_confirmed: 2026-12-17
superseded_by: NOGO-004
---

# 효과 검증 전에는 M1b 기능을 만들지 않는다

수명 관리 트리거, 재확인함, AI 작업 큐, init full, 코드 트리 GUI, 나머지 MCP 도구는 M1a 효과 검증(관찰 1주 + push 2주) 결과를 본 뒤에 우선순위를 정해 만든다.

근거: projmem은 다 만든 뒤에야 효과가 없다는 것을 알았다. M1-PLAN.md v0.2 재배치.

예외: 요청 목록과 미결 결정(DEC-014, DEC-015)은 M1a에 넣는다. 사용자가 실제로 반복해 겪은 방향 이탈 사례를 push 구조로 직접 막는 기능이라 효과 검증 대상에 포함하는 것이 맞다고 2026-12-17에 합의했다.

새 기능을 M1a에 넣자는 요청이 오면, 이 예외처럼 "실제 방향 이탈 사례를 push로 막는가"를 기준으로 사람에게 확인한다. 임의로 범위를 넓히지 않는다.
