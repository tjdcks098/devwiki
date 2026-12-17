// GUI 빌드 설정. Preact 프리셋 없이 Vite의 JSX 변환만 쓴다 (프리셋은 개발용 핫 리로드를 위해 Babel까지 요구함, DEC-007).
export default {
  root: 'src/web/ui',
  base: './',
  oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } },
  build: { outDir: '../../../web-dist', emptyOutDir: true },
};
