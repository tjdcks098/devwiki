---
id: NOTE-002
type: note
status: accepted
title: 배포 패키지의 prepare 스크립트는 설치하는 쪽에서 실행되면 실패한다 (scripts/가 패키지에 없음)
covers:
  - package.json
  - scripts/copy-grammars.mjs
created_at: 2026-12-18
---

# 배포 패키지의 prepare 스크립트는 설치하는 쪽에서 실행되면 실패한다 (scripts/가 패키지에 없음)

2026-12-18 고정본을 만들며 `npm pack`한 tarball을 다른 폴더에 설치하자, npm이 "devwiki@0.0.0의 prepare 스크립트(node scripts/copy-grammars.mjs && vite build)를 실행하지 않았다"고 경고했다. 이번에는 실행되지 않아 문제없었다(grammars/와 web-dist/는 패키지에 이미 들어 있음). 그러나 설치 스크립트를 실행하는 npm 설정·버전이나 git 의존성으로 설치하면 prepare가 돌고, scripts/·vite·문법 패키지가 없어 설치가 실패한다.

공개 배포 전에 고칠 것. 후보: 문법 복사·GUI 빌드를 prepack(pack·publish 직전에만 실행)으로 옮기고, 개발용 설치는 별도 스크립트(예: npm run setup)로 하기.

2026-12-18 확인과 대응(W0): npm 11.21의 경고는 "install-scripts: devwiki@0.0.0 (prepare: …)"로, npm 11이 설치 패키지의 스크립트를 기본으로 실행하지 않았다는 뜻이었다. 스크립트 실행을 허용한 환경에서는 실제로 실패할 수 있었다. prepare를 scripts/prepare.mjs로 바꿔 패키지에 함께 넣고, src/가 없는 설치된 쪽에서는 아무것도 하지 않게 했다(시험: 설치본에서 실행 시 건너뜀, 종료 코드 0). 같이 고친 것: 예전 prepare는 vite build만 해서 npm pack이 dist(tsc 결과)를 다시 만들지 않았다. 이제 개발용 체크아웃의 prepare는 문법 복사 + 전체 빌드(npm run build)를 한다.
