import { fileURLToPath } from 'node:url';
// GUI 빌드 설정. Preact 프리셋 없이 Vite의 JSX 변환만 쓴다 (프리셋은 개발용 핫 리로드를 위해 Babel까지 요구함, DEC-007).
export default {
  root: 'src/web/ui',
  base: './',
  oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } },
  // 프로젝트 GUI(index.html)와 허브(hub.html) 두 페이지. 아이콘은 public/에서 그대로 복사된다
  build: {
    outDir: '../../../web-dist',
    emptyOutDir: true,
    rollupOptions: { input: { index: fileURLToPath(new URL('./src/web/ui/index.html', import.meta.url)), hub: fileURLToPath(new URL('./src/web/ui/hub.html', import.meta.url)) } },
  },
  // 소스 강조 워커가 언어 문법을 언어마다 따로 불러오려면(동적 import로 조각 나눔) ES 모듈 워커여야 한다
  worker: { format: 'es' },
};
