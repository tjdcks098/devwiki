# DevWiki

AI와 사람이 함께 보는, 방향을 잃지 않게 하는 프로젝트 위키입니다.

AI 보조 개발에서 프로젝트가 길어지면 AI는 예전에 정한 것을 잊거나 다르게 이해합니다. DevWiki는 프로젝트의 목적·방향·결정과 코드 구조를 저장소 안 `.devwiki/`에 담습니다. AI에게는 작업하는 순간에 hook으로 관련 결정을 보여 주고, 사람에게는 검토할 GUI를 줍니다. 위키 갱신은 프로그램이 해서 AI 토큰을 쓰지 않습니다.

> 아직 알파입니다(`0.1.0-alpha.N`). 기능과 위키 형식이 바뀔 수 있습니다.

## 필요한 것

- Node.js 24 이상 (npm 포함)
- git
- Windows, macOS, Linux

## 설치

[Releases](https://github.com/tjdcks098/devwiki/releases)에서 설치할 버전을 고르고, 아래 명령의 `VERSION`을 그 버전(예: `0.1.0-alpha.2`)으로 바꿔 실행합니다. 이 설치 방법은 `0.1.0-alpha.2`부터 됩니다.

```sh
npx --yes --package https://github.com/tjdcks098/devwiki/releases/download/vVERSION/devwiki-VERSION.tgz -- devwiki install
```

이 명령은 다음을 합니다.

- 그 버전의 묶음과 체크섬을 Release에서 받아, 체크섬이 맞을 때만 `~/.devwiki-hub/versions/<버전>/`에 설치합니다.
- 버전과 상관없는 실행 파일(런처) `~/.devwiki-hub/bin/devwiki.mjs`를 만들고, 지금 판을 `~/.devwiki-hub/current`에 적습니다.
- 터미널에서 `devwiki`를 쓰도록 `~/.devwiki-hub/bin`을 PATH에 더하는 명령을 알려 줍니다. PATH는 직접 한 번 더하고 새 터미널을 여세요.

인터넷이 막힌 PC에서는 Release의 `.tgz`와 `.tgz.sha256`을 받아 두고 `--from`으로 설치합니다.

```sh
npx --yes --package ./devwiki-VERSION.tgz -- devwiki install --from ./devwiki-VERSION.tgz
```

## 프로젝트에 붙이기

프로젝트 폴더에서 실행합니다.

```sh
devwiki init
devwiki hooks install
```

- `init`은 `.devwiki/`를 만들고 코드를 색인합니다. 위키 초기 적재와 코드 설명을 작업 큐에 담습니다(`--mode code-only`면 담지 않음).
- `hooks install`은 세 가지를 씁니다. 모두 런처를 가리키므로 새 버전으로 바꿔도 다시 실행하지 않아도 됩니다.
  - Claude Code hook: `.claude/settings.local.json`
  - git post-commit hook: 커밋할 때 색인을 갱신합니다.
  - MCP 서버 설정: `.mcp.json`. 이 PC의 경로가 들어가므로 git 저장소면 `.gitignore`에 더합니다.
- 다른 버전으로 이미 설정한 프로젝트는 `devwiki hooks install`을 한 번 더 실행하세요.
- 빼려면 `devwiki hooks uninstall`을 실행합니다. 위키(`.devwiki/`)는 남습니다.

AI 세션을 다시 시작하면 hook과 MCP가 적용됩니다. hook이 없는 AI 도구를 위해 `AGENTS.md`에도 요약을 씁니다.

## GUI

```sh
devwiki app
```

등록된 프로젝트 목록(허브)을 앱 창으로 엽니다. 프로젝트를 고르면 그 프로젝트의 GUI 서버를 띄웁니다. 서버는 `127.0.0.1`에서만 받고, 보는 화면이 없으면 5분 뒤 스스로 끝납니다.

- Windows 바탕화면·시작 메뉴 바로가기: `devwiki app --install`
- 한 프로젝트만 열기: 그 폴더에서 `devwiki serve`

## 판 관리

- 지금 판: `devwiki --version`
- 새 판으로 바꾸기: 새 버전으로 위 설치 명령을 다시 실행합니다. 전 판은 `~/.devwiki-hub/versions/`에 남습니다.
- 지우기: 프로젝트마다 `devwiki hooks uninstall`을 실행한 뒤 `~/.devwiki-hub/`를 지웁니다. 이 폴더에는 프로젝트 목록과 설정도 있습니다.

## 자주 쓰는 명령

| 명령 | 하는 일 |
| --- | --- |
| `devwiki status` | 색인·연결 상태와 stale(코드가 바뀌어 다시 볼 결정) |
| `devwiki update` | 코드 색인과 위키를 갱신 |
| `devwiki brief` | AI에게 주는 프로젝트 방향 요약 |
| `devwiki context <파일>` | 그 파일에 걸린 결정 |
| `devwiki --help` | 모든 명령 |

## 라이선스

[MIT](LICENSE)
