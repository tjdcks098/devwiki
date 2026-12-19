---
id: GOAL-003
type: goal
status: accepted
title: 위키 갱신을 프로그램이 자동으로 해 AI 토큰을 아낀다
covers:
  - structure: src/core/code/**
strength: should
proposed_at: 2026-12-17
accepted_at: 2026-12-17
decided_at: 2026-12-17
last_confirmed: 2026-12-17
---

# 위키 갱신을 프로그램이 자동으로 해 AI 토큰을 아낀다

코드 계층은 tree-sitter 정적 추출과 해시 기반 증분 갱신으로 만든다. LLM은 정적 추출로 할 수 없는 일(쉬운 말 설명 등)에만 쓴다.
