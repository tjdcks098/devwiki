// hook 진입점과 core를 파일 몇 개로 묶는다. hook은 도구를 부를 때마다 새 프로세스라, 모듈 백여 개를 찾고 읽는 데만 100ms쯤 들었다.
// tsc가 만든 dist/hooks/main.js만 덮어쓰고 나머지 조각은 bundle/에 둔다. 같은 폴더에 두면 dist/hooks/install.js를 덮어써 CLI가 깨진다.
// 진입점과 core를 한 파일로 합치지 않는 것은 core를 불러오지 못한 실패도 기록하기 위해서다 (DEC-023)
export default {
  publicDir: false,
  build: {
    ssr: 'src/hooks/main.ts',
    outDir: 'dist/hooks',
    emptyOutDir: false,
    minify: false,
    target: 'node24',
    rollupOptions: { output: { entryFileNames: 'main.js', chunkFileNames: 'bundle/[name].js' } },
  },
  // 의존성 가운데 YAML만 묶는다. 나머지는 쓸 때만 불러온다
  ssr: { noExternal: ['yaml'] },
};
