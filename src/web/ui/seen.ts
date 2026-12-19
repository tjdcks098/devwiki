// "마지막으로 본 뒤 바뀜" (DEC-033): 사람이 마지막으로 확인한 페이지 내용을 이 브라우저에 기억한다.
// 서버에 두지 않는 이유: 보는 사람마다 기준이 다르고, 위키 파일(커밋 대상)에 열람 상태를 섞지 않기 위해서다.

export interface Seen {
  hash: string;
  body: string;
}

import { pageRoot } from './api.ts';

/**
 * 저장 키는 프로젝트 루트로 가른다. 포트로 가르면 다른 프로젝트가 같은 포트를 받았을 때 본 기록이 섞이고, 포트를 옮기면 잃는다.
 * 전에 포트로 저장한 값은 처음 한 번 옮긴다.
 */
function storageKey(name: string): string {
  const key = `devwiki.${name}:${pageRoot || location.host}`;
  const old = `devwiki.${name}:${location.host}`;
  try {
    if (key !== old && localStorage.getItem(key) === null) {
      const value = localStorage.getItem(old);
      if (value !== null) localStorage.setItem(key, value);
      localStorage.removeItem(old);
    }
  } catch {
    // 저장 공간을 못 쓰면 옮기지 않는다
  }
  return key;
}

const KEY = storageKey('seen');

// 최근 탭은 항목마다 묻는다. 매번 큰 JSON을 다시 읽지 않게 읽은 것을 들고 있고, 다른 탭이 쓰면 버린다
let cache: Record<string, Seen> | undefined;
addEventListener('storage', e => {
  if (e.key === KEY || e.key === null) cache = undefined;
});

function load(): Record<string, Seen> {
  if (cache) return cache;
  try {
    cache = (JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, Seen>) ?? {};
  } catch {
    cache = {};
  }
  return cache;
}

const SINCE_KEY = storageKey('since');

/** 이 브라우저에서 GUI를 처음 연 시각 (ms). 그보다 전에 바뀐 페이지는 "안 본 페이지"로 치지 않는다 */
export function seenSince(): number {
  const saved = Number(localStorage.getItem(SINCE_KEY));
  if (saved > 0) return saved;
  const now = Date.now();
  try {
    localStorage.setItem(SINCE_KEY, String(now));
  } catch {
    // 기억하지 못하면 이번 화면에서만 지금을 기준으로 쓴다
  }
  return now;
}

export function getSeen(id: string): Seen | undefined {
  return load()[id];
}

export function markSeen(id: string, hash: string, body: string): void {
  const all = load();
  if (all[id]?.hash === hash) return;
  // 지우고 다시 넣어 최근에 본 것이 뒤로 가게 한다(공간이 차면 앞에서부터 버린다)
  delete all[id];
  all[id] = { hash, body };
  for (;;) {
    try {
      localStorage.setItem(KEY, JSON.stringify(all));
      return;
    } catch {
      // 저장 공간이 차면 가장 오래 전에 본 것부터 절반을 버리고 다시 쓴다. 이 문서 하나도 못 담으면 기억하지 못할 뿐이다
      const ids = Object.keys(all);
      if (ids.length <= 1) return;
      for (const old of ids.slice(0, Math.ceil(ids.length / 2))) if (old !== id) delete all[old];
    }
  }
}

export type DiffLine = { op: ' ' | '+' | '-'; text: string };

/** 줄 단위 차이 (LCS). 페이지 한 개 크기라 O(n·m)로 충분하다 */
/** LCS 표 칸 수 한도. 넘으면 가운데를 통째로 지우고 더한 것으로 보인다 (화면이 멈추지 않게) */
const LCS_CELLS = 4_000_000;

export function lineDiff(before: string, after: string): DiffLine[] {
  const all = { a: before.split('\n'), b: after.split('\n') };
  // 코드 비교는 대개 앞뒤가 같다. 같은 앞뒤를 떼어 LCS는 바뀐 가운데만 한다
  let head = 0;
  while (head < all.a.length && head < all.b.length && all.a[head] === all.b[head]) head++;
  let tail = 0;
  while (tail < all.a.length - head && tail < all.b.length - head && all.a[all.a.length - 1 - tail] === all.b[all.b.length - 1 - tail]) tail++;
  const same = (lines: string[]): DiffLine[] => lines.map(text => ({ op: ' ', text }));
  const a = all.a.slice(head, all.a.length - tail);
  const b = all.b.slice(head, all.b.length - tail);
  const middle: DiffLine[] =
    a.length * b.length > LCS_CELLS ? [...a.map(text => ({ op: '-' as const, text })), ...b.map(text => ({ op: '+' as const, text }))] : lcsDiff(a, b);
  return [...same(all.a.slice(0, head)), ...middle, ...same(all.a.slice(all.a.length - tail))];
}

function lcsDiff(a: string[], b: string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: ' ', text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ op: '-', text: a[i++]! });
    else out.push({ op: '+', text: b[j++]! });
  }
  while (i < n) out.push({ op: '-', text: a[i++]! });
  while (j < m) out.push({ op: '+', text: b[j++]! });
  return out;
}

/** 바뀐 줄 주변 context줄만 남기고, 나머지 같은 줄은 생략 표시(null)로 접는다 */
export function foldDiff(lines: readonly DiffLine[], context = 2): (DiffLine | null)[] {
  const keep = lines.map(() => false);
  lines.forEach((l, k) => {
    if (l.op === ' ') return;
    for (let d = Math.max(0, k - context); d <= Math.min(lines.length - 1, k + context); d++) keep[d] = true;
  });
  const out: (DiffLine | null)[] = [];
  lines.forEach((l, k) => {
    if (keep[k]) out.push(l);
    else if (out[out.length - 1] !== null) out.push(null);
  });
  return out;
}

// 커밋 전 변경 화면의 "봤음": 파일 경로 → 볼 때의 작업 트리 내용 해시. 그 뒤 파일이 또 바뀌면 해시가 달라 "본 뒤 바뀜"이 된다
const CHANGES_KEY = storageKey('changesSeen');

export function loadChangesSeen(): Record<string, string> {
  try {
    return (JSON.parse(localStorage.getItem(CHANGES_KEY) ?? '{}') as Record<string, string>) ?? {};
  } catch {
    return {};
  }
}

/** 지금 목록에 없는 경로(커밋했거나 되돌린 파일)는 지워 저장 공간이 쌓이지 않게 한다 */
export function saveChangesSeen(all: Record<string, string>, current: readonly string[]): void {
  const keep = new Set(current);
  const kept = Object.fromEntries(Object.entries(all).filter(([path]) => keep.has(path)));
  try {
    localStorage.setItem(CHANGES_KEY, JSON.stringify(kept));
  } catch {
    // 기억하지 못할 뿐 화면은 그대로 쓴다
  }
}
