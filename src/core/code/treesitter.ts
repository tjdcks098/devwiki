// web-tree-sitter 모듈을 처음 파싱할 때 불러와 나눠 쓴다.
// 정적 import를 하지 않는 것은 파싱하지 않는 hook·CLI 프로세스가 매번 싣지 않게 하려는 것이다.
// parser.ts와 languages/query.ts가 함께 쓰며, 둘 사이에 import 순환이 생기지 않게 따로 둔다.

let loaded: typeof import('web-tree-sitter') | undefined;

/** web-tree-sitter를 불러온다. 한 번만 불러온다 */
export async function loadTreeSitter(): Promise<typeof import('web-tree-sitter')> {
  return (loaded ??= await import('web-tree-sitter'));
}

/** 불러온 web-tree-sitter. 파싱은 늘 loadParsers 뒤라 그때는 불러와 있다 */
export function treeSitter(): typeof import('web-tree-sitter') {
  if (!loaded) throw new Error('web-tree-sitter is not loaded: call loadParsers first');
  return loaded;
}
