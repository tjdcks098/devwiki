// npm prepare: 개발용 체크아웃에서만 문법 WASM을 복사하고 빌드한다 (npm install, npm pack 직전).
// 배포 패키지에 함께 들어간다. 설치된 쪽에는 src/와 빌드 도구가 없고, 결과물(dist, grammars, web-dist)이 이미 들어 있으므로
// 아무것도 하지 않고 끝낸다. 그러지 않으면 설치 스크립트를 허용한 환경에서 설치가 실패한다 (NOTE-002).
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
if (!existsSync(join(root, 'src')) || !existsSync(join(root, 'scripts', 'copy-grammars.mjs'))) {
  console.log('devwiki: 설치된 패키지라 prepare를 건너뜁니다 (빌드 결과가 이미 들어 있음).');
} else {
  execSync('node scripts/copy-grammars.mjs && npm run build', { cwd: root, stdio: 'inherit' });
}
