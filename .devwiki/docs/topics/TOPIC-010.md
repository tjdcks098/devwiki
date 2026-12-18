---
id: TOPIC-010
type: topic
status: accepted
title: 효과 검증
parent: TOPIC-001
created_at: 2026-12-18
---

# 효과 검증

DevWiki가 실제로 AI의 방향 이탈을 줄이는지 먼저 재고, 그 결과로 다음 기능(M1b)을 정한다. 첫 대상은 사용자가 실제로 개발 중인 CivilSim(Rust)이다. 계획은 저장소 루트의 M1-PLAN.md(자주 바뀌어 코드 링크로 걸지 않음).

## 무엇을 재나

hook과 도구가 `.devwiki/usage.log`(JSONL)에 사건을 남기고(`src/core/usage/log.ts`), `devwiki report`가 지표로 묶는다(`src/core/usage/report.ts`).

- **도달률**: 결정이 걸린 파일의 편집 중, 편집 전에 결정이 노출된 비율(기준 95%). 셸 명령이 바꾼 파일은 사각지대로 따로 센다.
- **마찰**: 세션당 주입 토큰, 차단 수.
- **준수**: 사람이 `devwiki log`로 남긴 사건(결정 위반, 재질문 등)과, 매주 대화 기록 대조(`scripts/review-transcripts.ts`)로 보충한 후보 장면. 판정 숫자는 끝의 블라인드 재검토로 낸다.
- push 모드 `observe`(기록만)와 `inject`(실제로 주입)를 기간으로 나눠 비교한다.

측정은 결정만 센다. 주제 페이지 알림은 `topicStale`로 따로 남는다.

## 고정본

검증 중 DevWiki를 계속 고치면 측정 조건이 바뀐다. 그래서 CivilSim에는 특정 커밋을 pack한 고정본만 연결한다(hook, MCP, post-commit, GUI 서버 모두). 교체는 관찰·push 기간 경계에서만 하고, `scripts/freeze.ts`가 만들고 진입점을 바꾼다(허브 목록 `~/.devwiki-hub`의 CivilSim 항목에도 고정본 CLI를 적어, 허브가 열 때 고정본 서버를 띄운다 → [[GUI#앱과 허브]]). 개발 소스를 고쳐도 CivilSim에는 영향이 없다. 새 고정본이 한 번 돌면 index.db 스키마가 올라가므로(v6), 옛 고정본으로 되돌릴 때는 index.db를 지운다(옛 판은 새 스키마를 열지 못해 hook이 조용히 빈 출력이 된다).

지금 고정본은 **9fe0b99**이다(2026-12-18 23:29 KST 교체). 관찰 기간은 2026-12-19 00:00(KST)부터이고, 기준선은 hook 주입 없이 MCP 연결 안내([[DEC-065]], covers 심볼 작성·주제 목록 작성 포함)와 도구 설명만 받는 상태다. 사람 쪽에는 주제 크기 경고와 기능이 몰린 심볼 경고([[DEC-066]])가 보인다. 이 판은 Rust 심볼(`경로#이름`) covers를 연결하고, 편집 뒤 끊김을 그 편집이 끊은 것(`broken`)과 원래 끊겨 있던 것(`brokenEarlier`)으로 나눠 센다([[DEC-064]]). 교체 이력과 이유는 M1-PLAN §3.3 "측정 재시작"에 있다.

## 정한 것

- [[DEC-025]]
- [[DEC-029]]
- [[DEC-031]]
- [[NOGO-004]]
- [[DEC-026]]
