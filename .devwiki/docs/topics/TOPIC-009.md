---
id: TOPIC-009
type: topic
status: accepted
title: MCP·CLI·설치
parent: TOPIC-001
created_at: 2026-12-18
aliases:
  - MCP 도구
  - CLI 설치
  - 설치 방법
  - MCP
  - wiki 도구
---

# MCP·CLI·설치

AI 도구와 사람이 DevWiki에 닿는 입구들이다. 모두 core의 api 모듈(api.ts)만 부른다([[DEC-021]]).

## MCP 도구 (`src/mcp/server.ts`)

| 도구 | 하는 일 |
|---|---|
| `wiki_brief` | 프로젝트 방향 요약 |
| `wiki_context_for` | 파일에 걸린 결정과 주제 요약. 저장소에 패키지가 둘 이상이면 끝에 그 파일의 패키지와 쓰는·쓰이는 패키지 한 줄(편집 전 push에는 없음, [[DEC-118]] 제안) |
| `wiki_page` | 위키 페이지 전문(서술 + 자동 부분). 머리줄에 문서 파일 경로를 적어, 주제·자료를 직접 고칠 때 경로를 짐작하지 않게 한다 |
| `wiki_search` | 의도 문서와 용어집 검색. 글자 포함·일부 낱말 일치, 용어로 찾은 문서는 그 말을 붙이고(다른 말로 맞았으면 `말(다른 말)`), 용어는 말 = 코드 이름: 정의로 준다. 검색 별칭·다른 말로만 맞은 결과에는 그 말을 붙여 엉뚱한 별칭을 AI가 고치게 한다([[DEC-168]] 제안) |
| `wiki_refs` | 심볼 하나를 누가 부르고(import로 확인된 곳과 이름만 같은 곳을 나눔) 무엇을 부르는지, 그 자리들에 걸린 결정 ID. 대상은 `경로#심볼` 또는 이름(여럿이면 후보 목록)이고, 심볼 이름에 없으면 용어집의 말·다른 말로 찾는다. 줄 코드는 싣지 않는다(`src/core/render/symbolRefs.ts`, [[DEC-085]]) |
| `wiki_packages` | 저장소의 패키지(npm·pnpm·Cargo 워크스페이스 멤버, 단일 패키지 저장소의 루트)와 진입점·파일 수, import 기준 쓰는·쓰이는 패키지(파일 쌍 수), 읽지 못한 manifest. 인자 없음(`renderPackageList`, CLI `devwiki packages`와 같은 글) |
| `wiki_propose` | 늘 새 문서를 만드는 제안·기록. 이미 있는 주제·자료는 파일을 직접 고치라고 설명에 적는다(주제 페이지는 `parent`로 목차 지정, 마일스톤은 `order`·`due`·`progress`). covers 중 지금 코드에 없는 대상은 이유·후보와 고칠 파일 경로를, 본문 백틱 코드 이름 중 색인에 있고 용어가 없는 것(상수 제외, 10개까지)은 `wiki_term` 등록 권유를 응답에 덧붙인다 |
| `wiki_terms` | 용어 여러 개(200개까지)를 한 번에 넣거나 고친다. 항목은 `wiki_term`과 같은 칸이고, 용어집을 한 번만 쓴다. 틀린 항목은 이유와 함께 건너뛰고 나머지는 저장한다. 대량 정리 때 용어집 파일을 직접 고치지 않게 한다([[DEC-169]] 제안) |
| `wiki_term` | 용어집(`.devwiki/glossary.yaml`)에 코드 이름 하나의 말(term)·정의(def)·다른 말(aliases)을 넣거나 고치고 `remove`로 지운다. 이미 있는 용어는 넘긴 칸만 바뀌고 생략한 칸은 지금 값을 둔다. `aliases`는 넘기면 목록 전체를 바꾸고 빈 배열이면 지운다(사람이 GUI에서 넣은 다른 말을 정의만 고치는 호출이 지우지 않게, [[DEC-166]] 제안). 색인에 그 심볼이 없거나, 구분자 없는 이름이 심볼 여러 곳에 맞으면(흔한 이름) 그 자리들과 `Type::name`·`모듈::name`으로 좁히라는 경고를 붙이되 저장한다(모듈로 좁힌 이름은 그 모듈 파일에서 찾는다, [[DEC-180]] 제안, `src/core/glossary/glossary.ts`, [[DEC-086]]) |
| `wiki_tasks_add` | AI 작업 큐에 담기. `explain`은 경로(디렉터리면 export된 심볼 중 주석이 없거나 사용자 언어가 아닌 것만, 파일·`파일#심볼`이면 그것), `bootstrap`은 초기 적재 갈래 `part`(intent·decisions·topics, 없으면 셋), `alias`는 검색 별칭 만들기(비우면 별칭 없는 용어·주제·자료 전부, 코드 이름·문서 ID면 그것 하나). 사용자가 설명·적재·별칭을 부탁할 때 쓴다([[DEC-087]], [[DEC-168]] 제안) |
| `wiki_tasks_next` | 다음 작업 꺼내기(읽기 전용, 초기 적재 먼저). 할 일, 시그니처·기존 주석·본문 또는 자료 목록·기존 문서, 제출 방법이 함께 온다. 사용자가 처리를 요청할 때만 부른다 |
| `wiki_task_submit` | 결과 제출. 설명은 `explanations`(심볼 → 설명, 빠진 심볼은 작업에 남고 작업에 없는 것은 받지 않음), 별칭은 `aliases`(대상 열쇠 → 말 목록, 지금 말에 더함, 빈 목록도 답), 적재는 제안을 마친 뒤 `note`. 적재 제안은 `wiki_propose`에 `task`로 작업 ID를 주면 머리말 `origin: bootstrap`이 붙는다 |
| `wiki_propose_link` | 이미 있는 문서의 연결 대상(covers)을 더하거나 뺀다(`reason` 필수). 사람이 승인한 비전·목표·비목표·결정·마일스톤은 연결 제안(LINK-NNN, `.devwiki/link-proposals.yaml`)으로 담겨 사람이 승인할 때 반영되고, 나머지는 바로 반영된다. 찾지 못한 대상은 적은 대로 두고 이유를 덧붙인다(`src/core/intent/linkProposals.ts`, [[DEC-102]] 제안) |
| `wiki_resolve_stale` | stale 해소(메모 필수). `target`으로 covers 항목 하나만 해소하고, covers에 없는 값이면 적힌 목록과 함께 거절한다(조용히 0개 해소로 끝나지 않게) |
| `wiki_request_add` / `wiki_request_update` | 요청 목록(추가할 때 마일스톤을 붙일 수 있음) |
| `wiki_milestone` | 승인된 마일스톤의 진행 기록(note 필수). `done: true`면 완료를 제안하고 사람이 확정한다 |
| `wiki_reconfirm` | 결정·목표·비목표의 재확인 기록(note 필수): keep(유지, 확인일 갱신), raise(재확인함에 올림), applies·excepts(새 영역 `area`에 적용하는지). keep·applies·excepts는 사람이 검토 탭에서 확인하거나 되돌린다 |
| `wiki_reconfirm_triage` | 인자 없이 부르면 선별 후보(50개까지)와 최근 흐름 요약, `reviewed`·`picks`를 주면 선별 결과 제출 → [[의도 문서와 승인#수명 관리]] |
| `wiki_report` | 긴 작업의 보고서 쓰기(제목, 본문 HTML, 검증 칸). 사용자가 보고서를 요청한 세션에서만 쓴다. 검증 칸의 모르는 칸 이름(`not_run` 등)도 거부한다 |

연결할 때 서버가 사용 흐름을 `instructions`로 알린다(문구 키 `mcp.instructions`). 시작할 때 brief, 고치기 전 context_for, 함수·타입의 동작이나 시그니처를 바꾸기 전 refs, 다른 패키지의 진입점·공개 API를 바꾸기 전 packages, 본문에서 코드는 코드 이름을 백틱으로 쓰고 말은 `wiki_term`으로 등록하며 사용자와는 등록된 말로 대화하기, 새로 정하면 propose, covers는 심볼로 좁게 적기(기능이 몰린 심볼은 나누기를 사용자에게 제안), 주제 페이지는 목록 항목으로 쓰고 넘치면 하위 주제로 나누기, 결정이 지금 흐름과 맞지 않으면 묻고 답을 `wiki_reconfirm`으로 기록하기·선별 대기가 있으면 `wiki_reconfirm_triage`, 요청 기록과 닫기, 설명·적재는 작업 큐에 담고 요청받을 때만 처리하기, 장기 계획은 마일스톤으로 제안하고 저장소의 계획 문서를 옮기기, stale은 확인한 뒤에만 해소, 요청받은 보고서가 그 흐름이다. hook이 없는 도구(Claude Desktop, Cursor 등)에서 MCP만 연결해도 이 흐름을 알게 하려는 것이다. push 모드가 observe여도 이 안내는 나간다. hook 출력이 아니라 MCP 연결의 일부이기 때문이다. 2026-12-18 22시대에 넣었다. 그 전 고정본에는 없다.

도구 인자는 모르는 칸을 받지 않는다. 없는 칸이 오면 아무것도 기록하지 않고, 받지 않은 칸과 그 도구의 인자 목록을 오류로 돌려준다(`src/mcp/server.ts#createMcpServer` 안의 `args`, [[DEC-107]] 제안). 본문을 없는 칸에 넣어 제목만 기록되는 일을 막기 위해서다.

읽기 전용 도구는 그렇게 표시한다. 실행 중인 MCP 서버는 시작할 때의 코드를 쓰므로, 고친 뒤에는 다시 띄워야 반영된다.

## CLI (`src/cli/commands.ts`)

`init`, `install`(판별 설치, 아래), `upgrade`(판 바꾸기: `-c`·`--check`(기본)는 지금·새·설치된 판, `-l`·`--latest`는 가장 새 판, 판 번호를 주면 그 판으로. 옛 판으로 내리면 위키를 읽기만 한다고 경고한다, [[DEC-162]] 제안), `access`(GUI 접근 기록의 최근 줄, serve·hub 터미널에 찍힌 것과 같은 줄, `--hub`면 허브, [[DEC-138]] 제안), `update`, `status`, `brief`, `context`, `packages`(패키지 목록과 패키지 사이 의존), `mcp`, `hooks`, `serve`, `app`·`hub`·`projects`(GUI 런처와 프로젝트 목록 → [[GUI#앱과 허브]]), `accept`, `reject`(문서 ID 또는 연결 제안 `LINK-NNN`), `resolve`, `log`, `report`, `migrate`(기존 문서 옮기기 → [[위키 페이지#기존 문서 옮기기]]), `tasks`(AI 작업 큐: `list`·`clear`·`add explain [경로]`·`add bootstrap [갈래] [경로]`·`run [--limit N] [--batch]`. `run`은 설명 작업을 실행기로 처리하고, `--batch`는 묶음으로 보내 다음 `run`에서 거둔다, [[DEC-110]] 제안), `llm`(실행기 설정: `status`·`on`·`off`·`check`·`model [ID|default]`(인자 없으면 쓸 수 있는 모델 목록, [[DEC-113]] 제안)·`effort <low|medium|high>`·`key set [--allow-plaintext]`·`key remove`. `key set`은 키를 화면에 보이지 않게 입력받거나 파이프로 받아 OS 암호화 보관소에 둔다, [[DEC-112]] 제안). `devwiki init`이 `.devwiki/`를 만들고(모드 `light`는 의도·주제 적재, `full`(기본)은 과거 결정 적재와 자동 선별 설명까지 큐에 담고 처리 요청 방법을 알린다, `code-only`는 담지 않는다), `devwiki hooks install`이 Claude Code hook과 git post-commit, MCP 설정을 넣는다.

## 설치되는 것

- Claude Code hook: `.claude/settings.local.json`에 DevWiki 항목(명령의 `--devwiki` 표식)만 넣고 뺀다(`src/hooks/install.ts`). `command`가 없는 형식(prompt·agent·http)의 hook과 모르는 모양의 그룹은 사용자 것이라 그대로 둔다([[DEC-100]] 제안). 시작 지연을 줄이려고 CLI와 다른 가벼운 진입점을 쓴다.
- git post-commit: 기존 hook은 그대로 두고 표식 사이 블록만 넣는다. 커밋을 막지 않게 백그라운드로 인덱스를 갱신한다(`src/git/install.ts`).
- MCP 설정: 프로젝트의 `.mcp.json`에 `devwiki` 서버만 넣고 바꾸고 뺀다. 다른 서버와 칸은 그대로 둔다. 이 PC의 절대 경로가 들어가므로 git 저장소면 `.gitignore`에 `.mcp.json`을 더한다(`src/mcp/install.ts`). 전에는 사람이나 AI가 손으로 썼다.
- 판별 설치(`devwiki install`, `src/core/versions.ts`): 판마다 사용자 전체 폴더의 `versions/<버전>/`에 설치하고, 버전과 상관없는 런처 `bin/devwiki.mjs`가 `current`에 적힌 판을 불러온다. 첫 설치는 `npx --yes --package <Release 묶음 URL> -- devwiki install`이다. 묶음과 `.sha256`을 Release에서 받아 체크섬이 맞을 때만 임시 폴더에 npm으로 설치하고, 그 판의 `--version`을 확인한 뒤 이름을 바꿔 끼운다(`installVersion`). 그다음 런처·짧은 실행 파일(`devwiki.cmd`, `devwiki`)을 쓰고 `current`를 바꾼다(`activateVersion`). PATH는 바꾸지 않고 더하는 명령만 알린다. `--from`이면 받아 둔 묶음으로 설치한다(옆에 `.sha256`이 있을 때만 확인).
- 런처로 실행 중이면(`launcherEntry`) hook 명령·post-commit·MCP 설정·바로가기·허브가 띄우는 서버가 판 폴더 대신 런처를 가리킨다. 그래서 판을 바꿔도 프로젝트마다 다시 설치하지 않는다. 런처는 첫 인자가 `--hook`이면 hook 진입점을 부른다.
- 업데이트(`src/core/updates.ts`, `src/web/update-api.ts`, [[DEC-141]] 제안): 설정 화면과 허브 화면의 업데이트 칸(`UpdatePanel`)이 지금 판을 보이고 GitHub Release를 확인한다(하루 한 번 자동, 끌 수 있음, `checkForUpdate`). 새 판이 있으면 ⚙ 옆에 표시(`UpdateBadge`)가 뜬다. 버튼으로 받으면 `installVersion` → `activateVersion` → 옛 판 정리(`pruneVersions`, 새것부터 3개) 뒤 서버가 새 판으로 다시 뜬다. 런처로 띄운 `serve`·`hub`는 감독 부모(`superviseSelf`)가 자식 서버를 띄워 두고, 자식이 75로 끝나면 다시 띄운다. 그래서 터미널 로그와 Ctrl+C가 이어진다. 설치된 다른 판으로 되돌리기도 같은 방식이다.
- 지원하지 않는 Node: `package.json`의 `engines.node`(하한)보다 낮은 Node에서 CLI 명령을 실행하면 막지 않고 stderr에 경고 한 줄만 낸다(`nodeBelowRequired`). stdout을 읽는 쪽(MCP 등)을 깨지 않기 위해서다. hook 진입점은 매 턴 불리니 경고하지 않는다. 낮은 Node는 실제로 문제가 됐다: Node 22의 `ext:path.matchesGlob`은 부를 때마다 패턴을 다시 해석해, 파일 13,510개 프로젝트에서 코드 탭이 3초 걸렸다(24부터는 해석을 기억해 둔다).
- AI 지시 파일(파일 폴백): 설정 `fallback.files`(기본 `AGENTS.md`)의 표식(`<!-- devwiki:begin -->`~`<!-- devwiki:end -->`) 사이에 짧은 지시문과 비전·비목표·목표·must 결정 제목(20개까지, `FALLBACK_DECISIONS_MAX`)을 쓴다. hook을 지원하지 않는 AI 도구도 방향을 보게 하려는 것이다. `init`·`update`와 문서를 쓰는 동작(`syncIntentDocs`) 때 맞추고, 표식 밖은 그대로 두며, 내용이 같으면 쓰지 않는다. 지시 파일은 색인과 hook 대상에서 뺀다(`indexExclude`, `src/core/render/fallback.ts`, [[DEC-103]] 제안).
- 배포 패키지의 `prepare`(`scripts/prepare.mjs`)는 개발용 체크아웃에서만 문법을 복사하고 빌드한다. 설치된 쪽에서는 아무것도 하지 않는다.

## 정한 것

- [[DEC-021]]
- [[DEC-016]]
- [[DEC-023]]
- [[NOTE-002]]
