// 소스 강조를 워커에 맡긴다. 워커는 처음 쓸 때 하나 만들어 계속 쓴다.
import type { HighlightResponse, Segment } from './highlight-lines.ts';

export type { Segment } from './highlight-lines.ts';

let worker: Worker | undefined;
let nextId = 1;
const waiting = new Map<number, { resolve: (lines: Segment[][]) => void; reject: (e: Error) => void }>();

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
    waiting.set(id, { resolve, reject });
    getWorker().postMessage({ id, text, lang });
  });
}
