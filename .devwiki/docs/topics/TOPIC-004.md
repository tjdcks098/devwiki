---
id: TOPIC-004
type: topic
status: accepted
title: 연결과 stale
parent: TOPIC-001
created_at: 2026-12-18
covers:
  - test/core/wiki/feedback.test.ts
aliases:
  - 연결 상태
  - 스테일
  - stale 판정
  - 코드 연결
  - covers
---

# 연결과 stale

문서가 다루는 코드와, 그 코드를 마지막으로 검토한 시점을 이어 둔다. 코드가 그 뒤에 바뀌면 stale이 되어 "결정과 코드가 아직 맞는지 확인하라"는 신호가 된다. 계산은 `src/core/link/links.ts#computeLinks`, 기록은 `src/core/link/reviews.ts`.

## 연결 대상

- 결정 등은 frontmatter `covers`에 적은 것만 연결이다: 파일 경로, glob(`src/auth/**`), 심볼(`src/a.ts#Class.method`), 구조 연결(`structure:src/web/**`, 파일에는 `{structure: ...}`).
- **구조 연결**은 레이어·배치 같은 경계 규칙용이다. 해시를 파일 내용 대신 구조 글(`structureText`: 맞는 파일 경로와 파일마다 import 대상 줄)로 계산해, 파일이 생기거나 없어지거나 import가 바뀔 때만 stale이 된다. 키는 `structure:` 접두어를 붙인 그대로라 같은 범위의 glob에서 바꾸면 새 기준점으로 시작한다. 경로 판정은 접두어를 뗀 경로·glob으로 한다(`coverScope`, [[DEC-106]] 제안).
- **넓은 연결 경고**: 심볼 40개(`BROAD_COVER_SYMBOLS`) 이상인 파일, 또는 규칙 문서에서 그만큼을 덮는 glob을 통째로 걸면 `wiki_propose`·`wiki_propose_link` 응답이 심볼로 좁히거나 구조 연결로 바꾸라고 알린다(`broadCover`). 저장은 적은 대로 한다. 작은 수정마다 stale이 되어 내용 없는 해소를 낳기 때문이다.
- 주제 페이지는 `covers`에 더해 본문의 코드 링크도 연결로 읽는다(`src/core/wiki/refs.ts#bodyCovers`). 인라인 코드의 경로는 루트 기준, Markdown 링크는 문서 위치 기준이다. 처음 연결은 인덱스에 있는 파일만 하고, 한 번 연결된 대상은 지워져도 broken으로 남는다. 단 색인 제외 경로(설정 `exclude`, 파일 폴백의 지시 파일)는 지워진 것이 아니라 추적하지 않는 것이라, 연결된 적이 있어도 연결에서 빼고 기준점도 지운다(`isIndexExcluded`, [[DEC-111]] 제안). 본문에 심볼 40개 이상인 파일 경로를 쓰면 문서 경고로 심볼(`경로#이름`)로 고치게 한다(`broadBodyLinkWarnings`, [[DEC-106]] 제안).
- 본문이 적은 문서·데이터·설정 파일(`isNonCodeFile`: markdown·json 등, .csv·.toml 같은 흔한 확장자)은 있고 없음만 본다. 출처로 적은 CLAUDE.md 같은 파일이 바뀔 때마다 주제가 stale이 되지 않게 한 것이다. 지워지거나 옮겨지면 끊김이다. 모르는 확장자는 코드로 보고 내용을 본다(`computeLinks`, [[DEC-151]] 제안).
- 이미 있는 문서의 covers는 `wiki_propose_link`로 더하거나 뺀다. 사람이 승인한 문서는 연결 제안으로 담겨 검토 탭에서 승인할 때 반영되고, 주제 페이지 등은 바로 반영된다. 끊긴 연결은 옛 대상을 빼고 이동 후보를 더하는 제안 하나로 옮긴다(`src/core/intent/linkProposals.ts`, [[DEC-102]] 제안).
- 문서를 쓸 때 covers 중 지금 없는 대상은 적은 대로 저장하되 이유와 후보를 알린다([[DEC-054]] 제안). 이유는 파일 없음·glob에 맞는 파일 없음·심볼을 읽지 못하는 언어·심볼 없음·색인 제외 경로 다섯이다(`src/core/link/links.ts#missingReason`). 색인 제외 경로는 후보 없이 covers에서 빼라고 알린다. `wiki_propose` 응답, 편집 뒤 알림([[DEC-055]] 제안), 할 일 탭의 끊긴 연결이 같은 판정(`src/core/link/links.ts#coverIssue`)을 쓴다.
- 모든 문서는 본문이 값을 인용한 상수 이름도 연결로 읽는다(값 인용, 출처 `value`, `src/core/wiki/refs.ts#bodyConstRefs`, [[DEC-081]] 제안). 인라인 코드의 밑줄 있는 대문자 이름(`CAMP_RANGE`, `life::CAMP_RANGE`)을 색인 심볼로 푼다. 같은 이름이 여럿이면 `mod::` 단서, covers 안, 전에 연결한 것 순으로 고르고, 그래도 여럿이면 문서 경고를 낸다. 색인에 없는 이름은 비슷한 이름과 함께 문서 경고로 알리되, 코드 파일 본문에 나오는 이름(환경 변수 등)은 빼고 본다(`src/core/wiki/refs.ts#constRefWarnings`).
- **코드에 없는 이름 경고**: 대체·거절·폐기되지 않은 모든 문서는 본문 백틱의 코드 이름이 지금 코드에 있는지 본다(`src/core/wiki/codeNames.ts#unknownCodeNameWarnings`, [[DEC-119]] 제안). 색인 심볼, 코드 글자의 이름 사슬, 타입 정의 범위(필드·enum 값), 모듈 파일 순으로 찾아(`src/core/wiki/codeNames.ts#codeNameChecker`) 못 찾으면 비슷한 이름과 함께 문서 경고로 알린다. 일부러 쓰는 없는 이름은 백틱 안에 `old:`(옛 코드)·`ext:`(저장소 밖 이름)를 붙여 검사에서 뺀다. 같은 확인기가 `wiki_term`의 경고와 brief의 못 찾은 용어(`src/core/api.ts#termsNotInCode`)도 거른다.

## 상태

| 상태 | 뜻 |
|---|---|
| ok | 마지막 검토 이후 그대로 |
| stale | 검토 이후 바뀜. 확인이 필요하다 |
| broken | 대상이 사라짐(파일 삭제, 심볼 이름 변경) |
| drift | 값 인용 연결의 상수가 검토 이후 바뀜. 본문에 적은 값을 확인한다. stale로 세지 않고 편집 전 주입에도 넣지 않는다 |

대상의 해시(파일은 내용, 심볼은 그 심볼, glob은 맞는 파일들)를 검토 때 해시와 비교한다. 처음 연결할 때는 지금 해시를 기준점으로 잡는다.

- 판정 방식이 바뀐 연결은 stale로 올리지 않고 기준점을 새 방식으로 조용히 옮긴다. 내용 해시와 고정 해시(있고 없음 `present:`, 추적 해제 `untracked:`) 사이가 바뀐 경우로, 폴더를 추적 해제·다시 추적하거나 본문에 적던 파일을 covers로 옮길 때다. 견줄 옛 내용이 없어 확인할 것이 없는 해소 작업만 생기기 때문이다(`computeLinks`, [[DEC-157]] 제안).

## 검토 기록과 해소

`.devwiki/reviews.yaml`에 문서·대상별 해시, 날짜, 검토자(human/ai), 메모를 남기고 커밋한다. 그래서 index.db를 다시 만들거나 다른 PC에서도 검토 상태가 유지된다. 키를 정렬해 diff를 작게 둔다. GUI 서버·MCP·hook이 함께 쓰므로 잠금(`src/core/fsx.ts#updateFile`) 안에서 다시 읽고 고치고, 임시 파일을 바꿔 끼워 쓴다([[DEC-093]] 제안). 파일이 비었는데 인덱스에 기준점이 잡힌 연결이 있으면 기준점을 다시 잡지 않고 멈춘다(`reviews.emptyFile`). 그대로 두면 모든 stale과 검토 기록이 조용히 사라지기 때문이다. 기준점을 정말 다시 잡으려면 파일을 지운다.

AI가 해소할 때는 `wiki_resolve_stale`에 무엇을 확인했는지 메모를 꼭 남긴다. 사람은 GUI의 "검토 완료"나 `devwiki resolve`로 한다. 코드가 결정과 어긋나면 해소하지 말고 사람에게 알린다.

AI가 해소한 기록은 사람이 GUI 할 일 탭에서 확인한다. 확인하면 `confirmed_at`이 덧붙고 AI 메모는 남는다. 맞지 않으면 "다시 stale로"를 누른다. 기준 해시가 비워져(`hash: ''`) 다시 stale이 된다.

사람이 확인할 범위는 사용자가 고른 주요 코드(`.devwiki/config.yaml`의 `review.watch`, glob 목록)로 좁힐 수 있다. 고른 것이 있으면 연결 대상이 주요 코드와 겹치는 AI 해소만 확인을 기다리고, 나머지는 메모와 함께 기록만 남는다. 고른 것이 없으면 모두 확인받는다. 겹침은 파일·심볼이면 그 파일 경로로, glob 대상이면 고정 앞부분 디렉터리가 위아래로 겹치는지로 본다(`src/core/link/links.ts#inWatch`). 확인 여부를 따로 쓰지 않고 목록을 보일 때만 거르므로, 나중에 주요 코드로 고르면 아직 확인하지 않은 해소가 다시 대기에 오른다. AI의 작업량이 많아 사람이 모든 해소를 읽지 못하고 도장만 찍게 됐기 때문이다([[DEC-091]]).

## 검토 뒤 바뀐 내용

stale을 검토할 때 "마지막 검토 뒤 무엇이 바뀌었나"를 diff로 본다(GUI의 stale 대상 옆 "바뀐 내용", `GET /api/review-diff`, `src/core/link/snapshots.ts`). reviews.yaml에는 해시만 있어서, 연결이 ok인 동안 대상 파일들의 내용을 index.db(`review_snapshots`·`snapshot_texts`, 스키마 v5)에 담아 둔다. ok인 순간의 현재 내용이 곧 검토한 내용이라 동기화 한 곳(`snapshotReviewed`)에서 처리하고, 할 일이 없어 건너뛰는 동기화에서도 돈다. 담긴 것이 없으면 파일 연결만 git 기록에서 내용 해시가 맞는 판을 찾는다(core.autocrlf로 작업 트리가 CRLF이면 CRLF로 맞춰 견준다). 심볼·glob은 되짚지 못해 "찾지 못함"으로 보인다. 구조 연결은 검토 당시 구조 글을 가상 파일 하나(경로는 연결 키)로 담아, 생기고 없어진 파일·import 줄을 diff로 보인다(`structureVersion`). 바뀐 파일만 최대 30개를 보이고, 검토한 날·주체·메모를 함께 보인다([[DEC-062]]).

## 해소 근거

AI가 해소한 것을 사람이 확인할 때 "사람이 마지막으로 본 판 → 해소한 판"을 diff로 본다(GUI 할 일 탭의 "해소 근거", `GET /api/resolution-diff`, `resolutionDiff`). 해소(`resolveStale`)할 때 바뀐 대상마다 이전 검토 해시를 index.db의 `review_prev`(스키마 v6)에 남긴다. 그 판의 담아 둔 내용은 원래 해소로 검토 해시가 바뀌면 정리되지만, `review_prev`가 가리키는 동안은 남긴다. 해소한 판의 내용은 해소 직후 동기화에서 담긴다. 사람이 확인하지 않은 AI 해소를 AI가 다시 해소하면 앞의 이전 검토 해시를 이어받아, 근거는 늘 사람이 마지막으로 본 판부터다([[DEC-187]]). 새로 잡으면 사람이 본 적 없는 변경이 근거에서 빠진다. 사람이 해소했거나 확인한 뒤의 해소는 그 판부터 새로 잡고, 되돌리면 기록을 지운다. 담긴 것이 없으면 "검토 뒤 바뀐 내용"과 같이 파일 연결만 git 기록에서 찾는다. 이 기능 전에 한 해소와 색인을 새로 만든 뒤에는 근거를 찾지 못한다(index.db는 캐시라서).

## 기능이 몰린 코드

연결은 출처가 둘이다. covers는 그 문서가 이 코드를 직접 다룬다는 뜻이고, 주제 본문의 코드 언급은 참조다. 직접 연결이 한 심볼에 몰리면 그 함수·타입에 기능이 몰렸다는 신호다(`src/core/link/links.ts#crowdedSymbols`).

- **기준**: 서로 다른 문서 5개 이상이 covers로 직접 건 심볼(`CROWDED_SYMBOL_DOCS`). 끊긴 연결과 본문 언급은 세지 않는다.
- **심볼 단위인 이유**: 파일 단위로 세면 기능마다 작은 입구 함수가 모인 창구 파일(core의 api.ts, 결정 10개가 각각 다른 함수)이 걸린다. 그런 파일은 정상이고, 문제는 한 함수에 여러 기능이 몰린 것이다(CivilSim `src/sim/mod.rs#think`, 1,527줄에 결정 7개).
- **파일 전체 covers**는 세지 않는다. 그런 결정이 많은 파일은 심볼로 좁히는 게 먼저다.
- **보이는 곳**: 할 일 탭, `status`, 코드 화면의 심볼 행. 사람 쪽에만 보이고 AI에게 push하지 않는다.

## 테스트

- **원격 프로젝트 피드백:** `test/core/wiki/feedback.test.ts`가 픽스처 위키에서 본다. 본문이 적은 비코드 파일(README)은 내용이 바뀌어도 정상이고 지우면 끊김이며 코드 파일은 stale이 되는지, 생성된 사본(describe.exclude)이 용어 자리에서 빠지는지, describe.exclude에 색인 파일이 많으면 추적 해제를 권하는지, 검토 기록 잠금을 쥔 채 문서를 쓰면 성공(동기화 미룸)으로 돌아오고 다음 동기화가 반영하는지. 잠금 시험은 잠금 대기(3초)만큼 걸린다. 실행: `node --test test/core/wiki/feedback.test.ts`.

## 정한 것

- [[DEC-151]]
- [[DEC-153]]
- [[DEC-005]]
- [[DEC-016]]
- [[DEC-037]]
- [[DEC-012]]
