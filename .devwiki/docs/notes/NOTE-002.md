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
