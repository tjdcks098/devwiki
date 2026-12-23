---
id: TOPIC-016
type: topic
status: accepted
title: 앱과 허브
parent: TOPIC-008
created_at: 2026-12-19
covers:
  - structure: src/web/remote.ts
  - test/web/remote.test.ts
  - test/web/fake-ssh.ts
aliases:
  - 앱 허브
  - 프로젝트 허브
  - 허브 앱
  - 프로젝트 목록
  - 런처
---

# 앱과 허브

GUI를 보려고 서버를 손으로 켜지 않게 하는 편의 기능이다. 프로젝트 경로에서 실행할 필요도 없다. 결정은 DEC-077(목록·허브·런처·프로젝트 메뉴), DEC-069(창 숨김), DEC-072(dev 감시)다.

## 목록과 허브

- **프로젝트 목록**: 사용자 전체 목록 `~/.devwiki-hub/projects.json`(`src/core/registry.ts`, 테스트는 `DEVWIKI_HOME`으로 돌림). 허브와 프로젝트 메뉴는 최근에 연 순이다(`byRecentUse`): 허브·메뉴로 열 때와 화면 첫 페이지를 받을 때 연 때(`usedAt`)를 적고(`markProjectUsed`, 1분 안에 다시 열면 적지 않음), 열어 본 적 없으면 넣은 때로 센다(REQ-129).
  - 폴더 이름을 프로젝트의 `.devwiki`와 다르게 둔다. 같으면 홈에서 앱을 켤 때 홈이 프로젝트로 등록된다(2026-12-19에 실제로 겪음).
  - 프로젝트인지는 `.devwiki/config.yaml`이 있는지로 가린다(`isWikiRoot`).
  - `init`·`serve`·프로젝트 안의 `app`이 자동으로 넣고, `devwiki projects add|remove`로 바꾼다. hook·MCP는 넣지 않는다(자주 불리는 경로). 쓰지 못해도 경고만 하고 본 동작은 계속한다.
- **포트**: 프로젝트 GUI는 설정 `gui.port`, auto면 경로로 정한 7811~7899 중 하나를 늘 쓴다(`projectGuiPort`). 바로가기·북마크 주소가 바뀌지 않게 하려는 것이다. 허브는 7810 고정이고, 원격은 따로 7900(`REMOTE_PORT_MIN`)~7988(`REMOTE_PORT_MAX`)을 쓴다([[DEC-215]]).
- **허브**(`devwiki hub`, `src/web/hub.ts`, 화면 `src/web/ui/hub.tsx`): 목록과 실행 상태를 보이고, 고르면 그 프로젝트 GUI 서버를 띄운다. 항목마다 "열기"(현재 창에서 넘어감)와 "새 창"(허브 서버가 따로 앱 창을 열고 허브 창은 남음, `POST /api/open`의 `newWindow`) 버튼이 있다. 줄마다 마지막으로 연 때를 적고, 폴더가 없으면 무엇을 하면 되는지 알린다.
- **런처**(`devwiki app`, `src/web/launch.ts`): 허브를 (없으면 띄워) Chrome·Edge의 `--app` 창으로 연다. 그런 브라우저가 없으면 기본 브라우저 탭으로 연다. 화면이 없는 Linux(`DISPLAY`·`WAYLAND_DISPLAY`가 없음, SSH로 붙은 서버)이거나 `xdg-open`이 없으면 창을 열지 않고 허브 주소와 SSH 포트 포워딩 방법을 출력한다(`hasDisplay`). 창을 여는 명령은 `launchDetached`로 띄워, 실행하지 못해도 허브·GUI 서버가 끝나지 않는다. `--install`은 바탕화면·시작 메뉴에 DevWiki 바로가기를 만든다(Windows).
- **서버 확인**: 포트의 서버가 어느 프로젝트인지 `GET /api/hello`로 묻는다. hello가 없는 옛 판(고정본)은 첫 페이지의 `data-root`로 알아본다. 다른 프로젝트가 차지한 auto 포트는 다음 칸으로 넘긴다. 답은 1MB(`MAX_PROBE_BODY`)까지만 읽고 걸린 시간 전체도 잰다. 그 포트의 다른 프로그램이 끝없이 답해도 허브가 멈추지 않게 하려는 것이다([[DEC-215]]).
- **보안**: 허브도 127.0.0.1·Host·Origin·토큰 규칙을 그대로 지킨다. 요청은 `devwiki hub`를 실행한 터미널에 찍고 같은 줄을 `~/.devwiki-hub/access.log`에도 쓴다(`hubAccessLogFile`, [[DEC-138]]). 프로세스를 띄우는 요청은 목록에 있는 경로만 받는다. 목록에 넣는 길은 CLI와 허브의 추가 창(토큰·같은 출처 검사를 받는 쓰기 요청)이다.

## 허브 화면

- **추가 창**: 허브 목록 머리 오른쪽의 "+ 로컬 프로젝트 추가"·"+ 원격 프로젝트 추가"가 추가 창을 연다. 로컬은 이 PC 폴더의 절대 경로를 받고, 위키가 아니면 무엇이 생기는지 알린 뒤 "여기에 DevWiki 만들기"로 `devwiki init`과 같게 만든다(`addLocalProject`, `POST /api/projects/add`, [[DEC-148]]). 위쪽 폴더에 위키가 있으면 만들지 묻지 않고 그 위치를 알린다([[DEC-207]]).
- **설정**: 상단 막대 오른쪽 끝의 ⚙(`#settings`)에는 사용자 전체 언어(`setUserLanguage`, `~/.devwiki-hub/settings.json`, 언어를 auto로 둔 프로젝트도 따름. `init`은 그때 정해진 언어를 프로젝트 설정에 적으므로 새 프로젝트는 auto가 아니다, [[DEC-205]])와 업데이트 칸이 있다.

## 프로젝트 메뉴

- **프로젝트 메뉴**(`src/web/ui/main.tsx#ProjectMenu`): 프로젝트 GUI 상단의 프로젝트 이름이 드롭다운 메뉴다. 위아래 화살표로 항목을 옮겨 가고, Esc로 닫으면 이름 단추로 돌아온다. 휴대폰 폭에서는 막대 폭에 맞춰 펼친다.
  - 등록된 프로젝트를 실행 상태와 함께 보이고, 누르면 현재 창에서, 옆의 "새 창"은 새 앱 창으로 그 프로젝트를 연다.
  - 맨 아래 "프로젝트 허브로 이동"이 허브로 간다(꺼졌으면 띄운다). 예전의 "← DevWiki" 링크는 뒤로 가기와 헷갈려 없앴다.
  - 목록과 이동은 그 프로젝트 서버가 맡는다(`GET /api/projects`, `POST /api/switch`). 허브와 같은 `describeProjects`·`openProject`(`src/web/launch.ts`)를 쓴다. 허브 API는 주소가 달라 브라우저가 막고 허브 토큰이 필요해 쓰지 않는다.
  - 지금 보는 프로젝트와 폴더가 없는 프로젝트는 막는다. 서버가 CLI를 모르면(`selfCli` 없음) 메뉴 없이 이름만 보인다.
  - 허브와 다른 프로젝트 서버는 앱을 띄운 CLI(목록 파일의 `hubCli`, `devwiki app`이 적음)로 띄운다. 고정본 화면에서 띄워도 허브·DevWiki가 고정본 판으로 뜨지 않게 하려는 것이다. 기록이 없거나 파일이 사라졌으면 자기 CLI를 쓴다.
- **판 구별 로고**: 상단 로고 "DevWiki"의 "Dev"를 dev 판(서버가 소스 .ts로 실행 중, `FROM_SOURCE`)은 붉은 계열(`--danger`), 일반 판(빌드한 고정본·설치본)은 푸른 계열(`--accent`)로 칠한다. 서버가 `GET /api/messages`의 `source`로 알린다. 고정본 화면과 dev 화면을 오가므로 지금 보는 것이 어느 판인지 한눈에 알게 한다. 툴팁에 판 설명이 있다.

## 서버 수명

- **유휴 종료**: 런처·허브가 띄운 서버는 보는 화면(SSE 연결)이 없는 채로 5분이 지나면 스스로 끝난다(`--idle-exit`). 손으로 띄운 `serve`는 계속 떠 있다.
- **판 따라가기**: 런처로 띄운 허브·serve(감독 아래 자식)는 지금 쓰는 판(`current`)을 5초(`VERSION_WATCH_MS`)마다 읽어, 시작 때와 달라지면 다시 떠 새 판을 쓴다(`src/web/supervise.ts#watchActiveVersion`). `devwiki upgrade`나 다른 서버의 화면이 판을 바꿔도 따라간다. 원격 serve는 빼고 허브가 판을 맞춘다. 허브가 다시 뜨면 원격 터널도 닫혀 원격 프로젝트는 다시 연다([[DEC-162]]).
- **dev 감시**: CLI를 소스(`.ts`)로 실행하면 런처가 서버·허브를 `src/web/devwatch.ts` 아래에서 띄운다(`isDevCli`). 감시 스크립트는 띄울 CLI 옆(`<cli>/../../web/devwatch.ts`)에서 찾는다. 고정본 서버가 프로젝트 메뉴로 앱 CLI(dev)를 띄울 때도 감시가 붙게 하기 위해서다(전에는 띄우는 쪽 위치로 찾아, 고정본 안에 없는 .ts를 못 찾고 감시 없이 떴다. 그러면 화면은 새로 빌드되고 서버는 옛 코드라 어긋난다).
  - 서버 코드(`src/**/*.ts`, 화면 제외)나 빌드한 화면(`web-dist/assets`의 해시 이름)이 바뀌면 서버를 다시 띄운다.
  - dev 허브는 `vite build --watch`도 함께 돌린다.
  - 페이지는 SSE가 다시 이어질 때 `/api/hello`의 pid가 바뀌었고 `dev`이면 스스로 새로 고친다(`src/web/ui/api.ts#reloadIfServerRestarted`). dev가 아닌 재시작은 새로 고치지 않고 새 쓰기 토큰만 다시 받아 쓰던 입력을 지킨다. 같은 포트에 다른 프로젝트의 서버가 떴으면(`root`가 다름) 새로 고친다([[DEC-101]]).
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

## 원격 프로젝트

ssh로 접속하는 서버의 프로젝트도 허브에서 연다. 결정은 DEC-144와 DEC-146이고, 코드는 `src/web/remote.ts`다.

- **넣기:** 허브 화면의 "+ 원격 프로젝트 추가" 창에 호스트(`host`·`user@host`)와 원격 경로를 넣는다(`addRemote`). `probeRemote`가 원격 로그인 셸(`bash -lic`)로 node·devwiki의 실제 경로와 판을 찾고, `호스트:경로` 열쇠로 목록에 저장한다(`registerRemote`).
- **넣지 않는 경우:** node·devwiki가 없거나 DevWiki 프로젝트가 아니면 넣지 않고 안내한다. Node가 낮거나 판이 다르면 넣고 알린다.
- **열기(ssh 두 번):** `createRemoteConnections`가 처리한다. 첫 ssh가 저장한 절대 경로로 `serve --port 0 --idle-exit 300 --hub-url <허브>`를 띄워 출력에서 원격 포트를 읽는다. 둘째 ssh가 `-N -L 127.0.0.1:내포트:127.0.0.1:원격포트`로 터널을 연다(내 포트는 `portForKey`). 둘 다 `BatchMode=yes`이고, ssh 설정의 에이전트·X11 전달은 끈다. 원격이 찍는 글은 끝 64KB만 둔다. 저장한 경로로 실행하지 못하면 한 번 다시 찾는다.
- **원격 화면:** 프로젝트 메뉴 대신 "← 내 PC 허브" 링크를 보인다(`isHubUrl`로 검사한 루프백 주소만).
- **수명:** 원격 serve는 보는 화면이 없으면 5분 뒤 끝나고, 그러면 터널도 닫힌다. 원격 연결이 있는 동안 허브는 유휴 종료하지 않는다.
- **업데이트:** 원격 화면은 설치·판 바꾸기·다시 시작을 받지 않고, 내 PC 허브를 업데이트한 뒤 다시 열라고 안내한다(`src/web/update-api.ts#createUpdateApi`). 감독이 다시 띄우면 포트가 바뀌어 터널이 끊기고, 원격 판은 허브 판을 따라가야 하기 때문이다([[DEC-161]]).
- **다시 띄우기:** 이어진 원격 줄에는 "다시 띄우기" 버튼이 있다(`POST /api/restart`, `createRemoteConnections`의 `restart`). 원격 serve와 터널을 끝내고, 원격 판을 다시 찾아 목록에 적은 뒤 바로 다시 띄운다. 끝낸 내 PC 포트가 풀리기를 3초(`PORT_RELEASE_MS`)까지 기다려 같은 주소로 열므로, 열려 있던 원격 창은 그 주소로 다시 이어지고 판이 바뀌었으면 스스로 새로 고친다. 원격에서 판을 올려도 떠 있는 원격 serve는 따라가지 않아서다([[DEC-181]]). 로컬 프로젝트는 판을 바꾸면 스스로 다시 뜨므로 버튼이 없다.
- **시험:** `test/web/remote.test.ts`(실행: `node --test test/web/remote.test.ts`)가 넣기, 열기, 다시 띄우기, 다시 찾기, 판 차이, 허브 수명을 본다. 원격 포트가 로컬 포트와 겹치지 않는지, ssh가 에이전트·X11 전달을 끄는지, 원격이 쏟는 글을 끝부분만 두는지도 본다. 가짜 ssh(`test/web/fake-ssh.ts`, `DEVWIKI_SSH`로 바꿔 끼움)가 터널을 TCP 중계로, 원격 serve를 같은 프로세스 안의 GUI 서버로 흉내 낸다. 실제 ssh와 원격 셸은 보지 않는다.
