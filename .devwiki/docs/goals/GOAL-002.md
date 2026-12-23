---
id: GOAL-002
type: goal
status: accepted
title: 모르는 언어의 코드도 사람이 구조와 구현을 검토할 수 있게 한다
strength: should
proposed_at: 2026-12-17
accepted_at: 2026-12-17
decided_at: 2026-12-17
last_confirmed: 2026-12-17
covers:
  - structure: src/core/code/languages/**
  - structure: src/web/ui/source.tsx
  - structure: src/web/ui/callgraph.tsx
---

# 모르는 언어의 코드도 사람이 구조와 구현을 검토할 수 있게 한다

코드 구조(파일·심볼·시그니처·문서 주석)를 자동 추출하고, 쉬운 말 설명을 붙여 사람이 탐색할 수 있게 한다. 처음(M1)에는 TS/JS만 다뤘고, 지금 다루는 언어는 `src/core/code/languages/index.ts`의 `LANGUAGES`에 있다.
