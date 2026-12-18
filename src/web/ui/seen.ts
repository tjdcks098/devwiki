// "마지막으로 본 뒤 바뀜" (DEC-033): 사람이 마지막으로 확인한 페이지 내용을 이 브라우저에 기억한다.
// 서버에 두지 않는 이유: 보는 사람마다 기준이 다르고, 위키 파일(커밋 대상)에 열람 상태를 섞지 않기 위해서다.

export interface Seen {
  hash: string;
  body: string;
}

const KEY = `devwiki.seen:${location.host}`;

function load(): Record<string, Seen> {
  try {
    return (JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, Seen>) ?? {};
  } catch {
    return {};
  }
}

const SINCE_KEY = `devwiki.since:${location.host}`;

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
  all[id] = { hash, body };
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // 저장 공간이 차면 기억하지 못할 뿐 화면은 그대로 쓴다
  }
}

export type DiffLine = { op: ' ' | '+' | '-'; text: string };

/** 줄 단위 차이 (LCS). 페이지 한 개 크기라 O(n·m)로 충분하다 */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split('\n');
  const b = after.split('\n');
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
