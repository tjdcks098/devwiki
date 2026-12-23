# DevWiki

AI와 사람이 함께 보는, 방향을 잃지 않게 하는 프로젝트 위키입니다.

AI 보조 개발에서 프로젝트가 길어지면 AI는 예전에 정한 것을 잊거나 다르게 이해합니다. DevWiki는 프로젝트의 목적·방향·결정과 코드 구조를 저장소 안 `.devwiki/`에 담습니다. AI에게는 작업하는 순간에 hook으로 관련 결정을 보여 주고, 사람에게는 검토할 GUI를 줍니다. 위키 갱신은 프로그램이 해서 AI 토큰을 쓰지 않습니다.

> 아직 알파입니다(`0.1.0-alpha.N`). 기능과 위키 형식이 바뀔 수 있습니다.

## 필요한 것

- Node.js 24 이상 (npm 포함)
- git (git 저장소가 아닌 폴더에서도 `.gitignore`를 읽는 데 씁니다)
- Windows, macOS, Linux

## 설치

[Releases](https://github.com/tjdcks098/devwiki/releases)에서 설치할 버전을 고르고, 아래 명령의 `VERSION`을 그 버전(예: `0.1.0-alpha.2`)으로 바꿔 실행합니다. 이 설치 방법은 `0.1.0-alpha.2`부터 됩니다.

```sh
npx --yes --package https://github.com/tjdcks098/devwiki/releases/download/vVERSION/devwiki-VERSION.tgz -- devwiki install
```

**받은 저장소 안이 아니라 홈 폴더 같은 곳에서 실행하세요.** npm은 지금 폴더의 `.npmrc`를 따르므로, 저장소 안에서 실행하면 그 저장소가 정한 곳에서 의존성을 받아 설치할 수 있습니다.

이 명령은 다음을 합니다.

- 그 버전의 묶음과 체크섬을 Release에서 받아, 체크섬이 맞을 때만 `~/.devwiki-hub/versions/<버전>/`에 설치합니다.
- 버전과 상관없는 실행 파일(런처) `~/.devwiki-hub/bin/devwiki.mjs`를 만들고, 지금 판을 `~/.devwiki-hub/current`에 적습니다.
- 터미널에서 `devwiki`를 쓰도록 `~/.devwiki-hub/bin`을 PATH에 더하는 명령을 알려 줍니다. PATH는 직접 한 번 더하고 새 터미널을 여세요.

GitHub에 닿지 않는 PC에서는 Release의 `.tgz`와 `.tgz.sha256`을 받아 두고 `--from`으로 설치합니다. 의존성은 묶음에 들어 있지 않아 npm 레지스트리(사내 미러 포함)에는 닿아야 합니다.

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
  - 위키가 이미 들어 있는 저장소를 받은 사람도 같은 두 명령을 실행합니다. 문서가 있으면 초기 적재는 다시 담지 않습니다.
  - 위쪽 폴더에 위키가 있으면 멈추고 알립니다. 모노레포에서 이 폴더만 따로 관리하려면 `devwiki init --nested`를 씁니다.
- `hooks install`은 세 가지를 씁니다. 모두 런처를 가리키므로 새 버전으로 바꿔도 대개 그대로 씁니다. 새 버전이 hook을 더 걸면, AI가 세션을 시작할 때 다시 실행하라고 알립니다.
  - Claude Code hook: `.claude/settings.local.json`. 이 PC의 경로가 들어가므로 git이 아직 무시하지 않으면 `.gitignore`에 더합니다.
  - git post-commit hook: 커밋할 때 색인을 갱신합니다.
  - MCP 서버 설정: `.mcp.json`. 이 PC의 경로가 들어가므로 git 저장소면 `.gitignore`에 더합니다.
- 다른 버전으로 이미 설정한 프로젝트는 `devwiki hooks install`을 한 번 더 실행하세요.
- 빼려면 `devwiki hooks uninstall`을 실행합니다. 위키(`.devwiki/`)는 남습니다.

AI 세션을 다시 시작하면 hook과 MCP가 적용됩니다. hook이 없는 AI 도구를 위해 `AGENTS.md`에도 요약을 씁니다.

### 남에게 받은 저장소를 열 때

`.devwiki/`의 문서는 저장소에 커밋된 글입니다. `status: accepted`인 비전·목표·결정은 승인한 사람이 누구든 그대로 AI에게 전해지고, `AGENTS.md` 요약에도 실립니다. 저장소를 만든 사람이 AI에게 지시를 내릴 수 있다는 뜻이고, DevWiki는 그 글이 믿을 만한지 가려내지 못합니다.

- `devwiki hooks install`을 실행하기 전에 `.devwiki/docs/`와 `AGENTS.md`를 읽으세요. `devwiki brief`는 AI가 세션을 시작할 때 받는 방향 요약을 보여 줍니다.
- 이미 붙인 저장소도 `git pull`로 문서가 바뀝니다. GUI의 최근 탭에서 무엇이 바뀌었는지 볼 수 있습니다.
- 믿지 못하는 저장소는 hook을 설치하지 말고 `devwiki serve`로 사람만 보세요.
- DevWiki는 저장소 밖을 가리키는 링크를 따라가 파일을 쓰지 않습니다. `.devwiki/`가 그런 링크면 멈추고 알리고, `.claude/`가 그러면 hook을 설치하지 않습니다. 위키를 다른 곳에 두고 링크로 이어 쓰고 있었다면 링크를 지우고 내용을 저장소 안에 복사하세요. 저장소 안을 가리키는 링크는 그대로 됩니다.

### OpenAI Codex에 붙이기

```sh
devwiki hooks install codex
```

- `.codex/hooks.json`(hook)과 `.codex/config.toml`(MCP 서버)에 DevWiki 항목만 넣습니다. 이 PC의 경로가 들어가므로 두 파일을 `.gitignore`에 더합니다.
- **Codex에서 직접 승인해야 돕니다.** 이 폴더를 믿는 프로젝트로 정하고 DevWiki hook을 승인하세요. 데스크톱 앱은 Settings > Hooks, CLI는 시작할 때 뜨는 확인 화면이나 `/hooks`입니다. 승인하지 않은 hook은 알림 없이 빠집니다.
- 새 대화에서 메시지를 하나 보낸 뒤 `.devwiki/sessions/`에 `codex_`로 시작하는 파일이 생기면 도는 것입니다.
- 하는 일은 Claude Code와 같습니다. 다만 파일을 읽을 때 결정 제목을 붙이지는 않습니다. 본문은 고치기 전에 보입니다.
- git 작업트리(worktree)에서 연 대화에는 붙지 않습니다. `.codex`가 git에 없어서입니다. 그때는 `AGENTS.md`의 요약만 갑니다.
- Windows의 Codex 0.179.0에서 확인했습니다. macOS·Linux와 편집기 확장에서는 확인하지 않았습니다.
- 빼려면 `devwiki hooks uninstall codex`를 실행합니다.

## 첫 결정까지

1. AI에게 "DevWiki 작업 큐를 처리해"라고 부탁합니다. AI가 문서와 커밋에서 찾은 비전·목표·결정이 **제안**으로 쌓입니다. "이건 앞으로 이렇게 하자, DevWiki에 기록해"라고 해도 됩니다.
2. `devwiki app`의 검토 탭에서 읽고 승인합니다. 터미널에서는 `devwiki status`로 목록을 보고 `devwiki accept DEC-001`처럼 승인합니다. 승인하기 전에는 효력이 없어, 파일을 고칠 때 AI에게 보이지 않습니다.
3. 승인한 결정이 다루는 코드를 AI가 고치려 하면, DevWiki가 한 번 멈추고 그 결정을 먼저 보여 줍니다.
4. 결정이 가리키는 코드가 바뀌면 그 결정은 "다시 볼 것"(stale)이 됩니다. AI가 아직 맞는지 확인해 이유를 남기거나, 검토 탭에서 직접 봅니다.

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
