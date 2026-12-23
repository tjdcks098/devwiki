// 소스 강조를 워커에 맡긴다. 워커는 처음 쓸 때 하나 만들어 계속 쓴다.
import { toLines, type HighlightResponse, type Segment } from './highlight-lines.ts';

export type { Segment } from './highlight-lines.ts';

/**
 * 이 안에 끝나지 않으면 색 없이 보인다. 강조 문법의 정규식은 긴 글에서 제곱으로 느려지는데(java에서 8만 자가 이어진 이름은 20초 넘게),
 * 워커가 하나라 그대로 두면 그 뒤에 연 파일도 모두 뜨지 않는다
 */
export const HIGHLIGHT_MS = 10_000;

let worker: Worker | undefined;
let nextId = 1;
const waiting = new Map<number, { text: string; resolve: (lines: Segment[][]) => void; reject: (e: Error) => void }>();

function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('./highlight.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (e: MessageEvent<HighlightResponse>) => {
    const w = waiting.get(e.data.id);
    if (!w) return;
    waiting.delete(e.data.id);
    if ('error' in e.data) w.reject(new Error(e.data.error));
    else w.resolve(e.data.lines);
  };
  // 워커가 아예 뜨지 못하면(스크립트 로드 실패) 기다리는 요청을 모두 실패로 돌려 화면이 로딩에 멈추지 않게 한다
  worker.onerror = e => {
    for (const w of waiting.values()) w.reject(new Error(e.message || 'highlight worker failed'));
    waiting.clear();
    worker = undefined;
  };
  return worker;
}

export function highlightLines(text: string, lang: string | null): Promise<Segment[][]> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { text, resolve, reject });
    getWorker().postMessage({ id, text, lang });
    setTimeout(() => {
      if (!waiting.has(id)) return;
      worker?.terminate();
      worker = undefined;
      for (const w of waiting.values()) w.resolve(toLines(null, w.text));
      waiting.clear();
    }, HIGHLIGHT_MS);
  });
}
