// web-tree-sitter 모듈을 처음 파싱할 때 불러와 나눠 쓴다.
// 정적 import를 하지 않는 것은 파싱하지 않는 hook·CLI 프로세스가 매번 싣지 않게 하려는 것이다.
// parser.ts와 languages/query.ts가 함께 쓰며, 둘 사이에 import 순환이 생기지 않게 따로 둔다.

import type { Tree } from 'web-tree-sitter';

let loaded: typeof import('web-tree-sitter') | undefined;
let deaths = 0;

/** web-tree-sitter를 불러온다. 한 번만 불러온다 */
export async function loadTreeSitter(): Promise<typeof import('web-tree-sitter')> {
  // WASM은 모듈마다 하나라, 죽은 뒤에는 주소를 바꿔 새 모듈로 불러온다
  return (loaded ??= deaths ? ((await import(`${import.meta.resolve('web-tree-sitter')}?${deaths}`)) as typeof import('web-tree-sitter')) : await import('web-tree-sitter'));
}

/** 불러온 것을 버려, 다음 loadTreeSitter가 새 WASM을 띄우게 한다 */
export function dropTreeSitter(): void {
  loaded = undefined;
  deaths++;
}

/** 불러온 web-tree-sitter. 파싱은 늘 loadParsers 뒤라 그때는 불러와 있다 */
export function treeSitter(): typeof import('web-tree-sitter') {
  if (!loaded) throw new Error('web-tree-sitter is not loaded: call loadParsers first');
  return loaded;
}

/**
 * 파일 하나를 읽는 시간 한도: 기본값에 글 1KB마다의 몫을 더하되 READ_MS_MAX를 넘지 않는다. 보통 코드는 1KB에 0.7ms 안팎이다.
 * 파서와 쿼리는 깊은 중첩·닫히지 않은 괄호·못 읽는 구문이 이어지면 제곱으로 느려져, 100KB 파일 하나가 hook 시간(15초)을 넘긴다
 */
const READ_MS = 2000;
const READ_MS_PER_KB = 10;
const READ_MS_MAX = 8000;
/** 쿼리는 100걸음마다 알리고 그 사이에는 멈출 수 없다. 보통 0.1ms인데 이만큼 걸렸으면 못 읽은 노드 하나에 자식이 수십만 개라 끝나지 않는다 */
const SLOW_STEP_MS = 500;

const deadlines = new WeakMap<Tree, number>();
const cut = new WeakSet<Tree>();

/**
 * 이 스레드가 쓴 CPU 시간(ms). 시계로 재면 PC가 바쁘거나 잠들었던 것만으로 멀쩡한 파일의 심볼을 잃고, 그 파일이 바뀔 때까지 돌아오지 않는다.
 * 스레드별 시간은 Node 23.9부터 있다. 그 아래 판도 경고만 하고 돌게 두므로(DEC-140) 없으면 프로세스의 시간으로 잰다
 */
export function cpuMs(): number {
  const { user, system } = process.threadCpuUsage?.() ?? process.cpuUsage();
  return (user + system) / 1000;
}

export const readLimit = (chars: number): number => Math.min(READ_MS + (chars / 1024) * READ_MS_PER_KB, READ_MS_MAX);

/** 이 트리를 읽을 시간의 끝(cpuMs 기준)을 적는다. gaveUp이면 파싱부터 한도를 넘겨 빈 트리로 대신한 것이다 */
export function limitTree(tree: Tree, deadline: number, gaveUp = false): Tree {
  deadlines.set(tree, deadline);
  if (gaveUp) cut.add(tree);
  return tree;
}

/** 이 트리를 읽을 시간이 지났는가. 트리를 오래 훑는 반복문이 묻고, 그렇다면 그만둔다. 부모를 찾는 값도 깊이만큼이라, 위로 오르는 반복문은 한 걸음마다 묻는다 */
export function outOfTime(tree: Tree): boolean {
  if (!cut.has(tree) && cpuMs() > (deadlines.get(tree) ?? Infinity)) cut.add(tree);
  return cut.has(tree);
}

/** 쿼리의 진행 알림이 부를 함수. 시간이 지났거나 한 걸음이 너무 느리면 멈추게 한다 */
export function queryWatch(tree: Tree): () => boolean {
  let last = cpuMs();
  return () => {
    const now = cpuMs();
    if (now - last > SLOW_STEP_MS) cut.add(tree);
    last = now;
    return outOfTime(tree);
  };
}

/** 한도를 넘겨 다 읽지 못한 트리인가. 여기서 뽑은 것은 때마다 달라질 수 있어 쓰지 않는다 */
export const gaveUpOn = (tree: Tree): boolean => cut.has(tree);
