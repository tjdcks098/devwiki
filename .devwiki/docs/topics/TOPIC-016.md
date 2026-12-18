---
id: TOPIC-016
type: topic
status: accepted
title: 앱과 허브
parent: TOPIC-008
created_at: 2026-12-19
---

# 앱과 허브

GUI를 보려고 서버를 손으로 켜지 않게 하는 편의 기능이다. 프로젝트 경로에서 실행할 필요도 없다. 결정은 DEC-077(목록·허브·런처·프로젝트 메뉴), DEC-069(창 숨김), DEC-072(dev 감시)다.

## 목록과 허브

- **프로젝트 목록**: 사용자 전체 목록 `~/.devwiki-hub/projects.json`(`src/core/registry.ts`, 테스트는 `DEVWIKI_HOME`으로 돌림).
  - 폴더 이름을 프로젝트의 `.devwiki`와 다르게 둔다. 같으면 홈에서 앱을 켤 때 홈이 프로젝트로 등록된다(2026-12-19에 실제로 겪음).
  - 프로젝트인지는 `.devwiki/config.yaml`이 있는지로 가린다(`isWikiRoot`).
  - `init`·`serve`·프로젝트 안의 `app`이 자동으로 넣고, `devwiki projects add|remove`로 바꾼다. hook·MCP는 넣지 않는다(자주 불리는 경로). 쓰지 못해도 경고만 하고 본 동작은 계속한다.
- **포트**: 프로젝트 GUI는 설정 `gui.port`, auto면 경로로 정한 7811~7899 중 하나를 늘 쓴다(`projectGuiPort`). 바로가기·북마크 주소가 바뀌지 않게 하려는 것이다. 허브는 7810 고정.
- **허브**(`devwiki hub`, `src/web/hub.ts`, 화면 `src/web/ui/hub.tsx`): 목록과 실행 상태를 보이고, 고르면 그 프로젝트 GUI 서버를 띄운다. 항목마다 "열기"(현재 창에서 넘어감)와 "새 창"(허브 서버가 따로 앱 창을 열고 허브 창은 남음, `POST /api/open`의 `newWindow`) 버튼이 있다.
- **런처**(`devwiki app`, `src/web/launch.ts`): 허브를 (없으면 띄워) Chrome·Edge의 `--app` 창으로 연다. 그런 브라우저가 없으면 기본 브라우저 탭으로 연다. `--install`은 바탕화면·시작 메뉴에 DevWiki 바로가기를 만든다(Windows).
- **서버 확인**: 포트의 서버가 어느 프로젝트인지 `GET /api/hello`로 묻는다. hello가 없는 옛 판(고정본)은 첫 페이지의 `data-root`로 알아본다. 다른 프로젝트가 차지한 auto 포트는 다음 칸으로 넘긴다.
- **보안**: 허브도 127.0.0.1·Host·Origin·토큰 규칙을 그대로 지킨다. 프로세스를 띄우는 요청은 목록에 있는 경로만 받고, 화면에서 새 경로를 넣는 길은 두지 않는다(등록은 CLI로).

## 프로젝트 메뉴

- **프로젝트 메뉴**(`ProjectMenu`, `src/web/ui/main.tsx`): 프로젝트 GUI 상단의 프로젝트 이름이 드롭다운 메뉴다.
  - 등록된 프로젝트를 실행 상태와 함께 보이고, 누르면 현재 창에서, 옆의 "새 창"은 새 앱 창으로 그 프로젝트를 연다.
  - 맨 아래 "프로젝트 허브로 이동"이 허브로 간다(꺼졌으면 띄운다). 예전의 "← DevWiki" 링크는 뒤로 가기와 헷갈려 없앴다.
  - 목록과 이동은 그 프로젝트 서버가 맡는다(`GET /api/projects`, `POST /api/switch`). 허브와 같은 `describeProjects`·`openProject`(`src/web/launch.ts`)를 쓴다. 허브 API는 주소가 달라 브라우저가 막고 허브 토큰이 필요해 쓰지 않는다.
  - 지금 보는 프로젝트와 폴더가 없는 프로젝트는 막는다. 서버가 CLI를 모르면(`selfCli` 없음) 메뉴 없이 이름만 보인다.
  - 허브와 다른 프로젝트 서버는 앱을 띄운 CLI(목록 파일의 `hubCli`, `devwiki app`이 적음)로 띄운다. 고정본 화면에서 띄워도 허브·DevWiki가 고정본 판으로 뜨지 않게 하려는 것이다. 기록이 없거나 파일이 사라졌으면 자기 CLI를 쓴다.

## 서버 수명

- **유휴 종료**: 런처·허브가 띄운 서버는 보는 화면(SSE 연결)이 없는 채로 5분이 지나면 스스로 끝난다(`--idle-exit`). 손으로 띄운 `serve`는 계속 떠 있다.
- **dev 감시**: CLI를 소스(`.ts`)로 실행하면 런처가 서버·허브를 `src/web/devwatch.ts` 아래에서 띄운다(`isDevCli`).
  - 서버 코드(`src/**/*.ts`, 화면 제외)나 빌드한 화면(`web-dist/assets`의 해시 이름)이 바뀌면 서버를 다시 띄운다.
  - dev 허브는 `vite build --watch`도 함께 돌린다.
  - 페이지는 SSE가 다시 이어질 때 `/api/hello`의 pid가 바뀌었고 `dev`이면 스스로 새로 고친다(`reloadIfServerRestarted`, `src/web/ui/api.ts`).
  - 서버가 정상 종료(유휴 종료)하면 감시도 끝난다. 오류로 끝나면 5분 동안 다음 변경을 기다린다.
  - `node --watch`는 서버가 끝나도 남아 유휴 종료가 무너져 쓰지 않는다. 테스트는 `DEVWIKI_DEVWATCH=0`으로 끈다.
  - dev 허브가 떠 있으면 그 `vite build --watch`가 빌드를 맡는다. 이때 손으로 `vite build`를 돌리면 "Found another Vite build process"로 실패한다. 감시가 만든 결과(`web-dist`)를 쓰면 된다.

## 고정본과 창

- **고정본 프로젝트**: 목록 항목에 자기 CLI(`cli`)가 있으면 그것으로 띄운다(DEC-031). `scripts/freeze.ts`가 교체할 때 적는다.
  - 옛 판은 유휴 종료를 몰라 창을 닫아도 서버가 남는다.
  - 고정본도 "열기"(현재 창)와 "새 창"을 둘 다 쓴다. 고정본 화면에도 프로젝트 메뉴가 있어 돌아올 수 있다(820cb7c 이후 판). 메뉴가 없는 옛 판은 고정본으로 쓰지 않는다.
- **창 숨김**: 런처·허브가 띄운 서버는 콘솔 없이 뜬다. 그래서 git 같은 자식 프로세스를 창 숨김(`windowsHide`) 없이 부르면 부를 때마다 콘솔 창이 깜빡인다.
  - DevWiki가 부르는 자식 프로세스는 모두 창 숨김을 쓴다.
  - 이 처리가 없는 옛 판(예: 고정본 9fe0b99)은 허브가 숨은 콘솔 중계(`HIDDEN_CONSOLE_RELAY`)로 띄운다. 떼어 놓은 중계 node가 서버를 숨은 콘솔로 띄우고, 서버가 끝나면 같이 끝난다. 서버 아래의 git은 그 콘솔을 물려받아 창을 만들지 않는다.
  - 터미널에서 직접 띄운 옛 판 서버는 그 터미널의 콘솔을 쓰므로 깜빡이지 않는다.
