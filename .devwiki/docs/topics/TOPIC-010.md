---
id: TOPIC-010
type: topic
status: accepted
title: 효과 검증
parent: TOPIC-001
created_at: 2026-12-18
aliases:
  - 효과 측정
  - 효과 검증 기록
  - 사용 로그
  - M1b
  - usage.log
---

# 효과 검증

DevWiki가 실제로 AI의 방향 이탈을 줄이는지 재고, 그 결과로 다음 기능(M1b)을 정하려 했다. 대상은 사용자가 실제로 개발 중인 CivilSim(Rust)이었다. 계획은 저장소 루트의 M1-PLAN.md에 있다(자주 바뀌어 코드 링크로 걸지 않음).

**2026-12-19 중단(DEC-075).** 사용자는 DevWiki가 이미 쓸모 있다고 보고, 관찰·push 기간 비교와 판정을 하지 않기로 했다. M1b 기능 제한도 풀었다. 아래 기록 장치는 그대로 남아, push가 실제로 닿는지 보는 참고 자료로 쓴다.

## 무엇을 기록하나

hook과 도구가 `.devwiki/usage.log`(JSONL)에 사건을 남기고(`src/core/usage/log.ts`), `devwiki report`가 지표로 묶는다(`src/core/usage/report.ts`).

- **도달률**: 결정이 걸린 파일의 편집 중, 편집 전에 결정이 노출된 비율(기준 95%). 셸 명령이 바꾼 파일은 사각지대로 따로 센다.
- **마찰**: 세션당 주입 토큰, 차단 수.
- **준수**: 사람이 `devwiki log`로 남긴 사건(결정 위반, 재질문 등)과, 매주 대화 기록 대조(`scripts/review-transcripts.ts`)로 보충한 후보 장면. 판정 숫자는 끝의 블라인드 재검토로 낸다.
- push 모드는 `observe`(기록만)와 `inject`(실제로 주입)가 있다. 검증 때는 둘을 기간으로 나눠 비교하려 했다.

측정은 결정만 센다. 주제 페이지 알림은 `topicStale`로 따로 남는다.

## 고정본

CivilSim처럼 DevWiki를 개발하지 않는 프로젝트에는 특정 커밋을 pack한 고정본을 연결한다. 진입점은 hook, MCP, post-commit, GUI 서버 모두다. DevWiki를 고치는 중의 깨진 상태가 그쪽 세션에 번지지 않게 하기 위해서다.

- **교체:** 필요할 때 언제든 `scripts/freeze.ts`로 바꾼다(DEC-076). 이 도구가 고정본을 만들고 진입점을 바꾼다. 허브 목록 `~/.devwiki-hub`의 CivilSim 항목에도 고정본 CLI를 적어, 허브가 열 때 고정본 서버를 띄운다(→ [[GUI#앱과 허브]]).
- **옛 판으로 되돌릴 때:** 새 고정본이 한 번 돌면 index.db 스키마가 올라간다(v6). 옛 판은 새 스키마를 열지 못해 hook이 조용히 빈 출력이 되므로 index.db를 지운다.
- **지금 상태:** 고정본은 **5296084**(2026-12-20 01:46 KST 교체, 그 전은 dc4b90e·7841ca5·b3d7392·c852043·1936747·e14f976·20e6d4c·ca49a33·12ee7cb·fb899a7·f4f3631·820cb7c·9fe0b99)이고, push 모드는 2026-12-19부터 `inject`다.

## 정한 것

- [[DEC-075]]
- [[DEC-076]]
- [[DEC-025]]
- [[DEC-029]]
- [[DEC-031]]
- [[NOGO-004]]
- [[DEC-026]]
