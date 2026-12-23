// glob 대조는 모두 여기를 거친다. 설정·문서·package.json의 glob은 저장소를 만든 사람이 적은 글이고,
// node의 matchesGlob은 중괄호를 모두 펼친 뒤 정규식으로 되짚으므로 짧은 패턴 하나로도 끝나지 않을 수 있다.
import { posix } from 'node:path';

/** 중괄호를 펼친 수의 상한 */
const EXPANSIONS_MAX = 1000;
/**
 * 경로 한 마디에 둘 수 있는, 길이가 정해지지 않은 자리(`*`, `@(…)` 등)의 상한. 이름 길이를 이만큼 제곱한 만큼 되짚는다:
 * 250자 이름 하나에 처음 댈 때 2개면 0.5ms, 3개면 20ms, 4개면 1초다
 */
const WILDS_MAX = 3;
/** 되짚는 값은 펼친 것마다 든다. 상한까지 쓴 마디는 펼침 하나를 이만큼으로 세어, 대조 한 번이 1초를 넘지 않게 한다 */
const FULL_WILDS_COST = 20;
/** 닫히지 않은 `[`마다 패턴 끝까지 훑는다. 1,000개면 처음 한 번에 0.7초다 */
const BRACKETS_MAX = 100;
/** matchesGlob은 65,536자를 넘으면 예외를 던진다 */
const LENGTH_MAX = 10_000;

/** `{1..9}`·`{a..f}`가 펼쳐지는 수. 범위가 아니면 undefined */
function rangeSize(body: string): number | undefined {
  if (/^[a-z]\.\.[a-z](?:\.\.-?\d+)?$/i.test(body)) return 60;
  const m = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(body);
  return m ? Math.abs(Number(m[2]) - Number(m[1])) / Math.max(1, Math.abs(Number(m[3] ?? 1))) + 1 : undefined;
}

/** 이 낱말들을 되풀이해 이은 글이 두 가지로 읽힐 수 있는가 (a|aa, a|ab|ba). 그러면 글자마다 갈래가 두 배로 는다 */
function readsTwoWays(words: readonly string[]): boolean {
  // 한 낱말이 다른 낱말로 시작할 때 남는 꼬리를 모아 간다. 꼬리가 낱말과 같아지면 두 가지로 읽힌다 (Sardinas–Patterson)
  const tails = new Set(words.flatMap((w, i) => words.filter((o, j) => i !== j && o.startsWith(w)).map(o => o.slice(w.length))));
  for (const t of tails) {
    if (!t || words.includes(t)) return true;
    for (const w of words) {
      if (w.startsWith(t)) tails.add(w.slice(t.length));
      if (t.startsWith(w)) tails.add(t.slice(w.length));
    }
  }
  return false;
}

/** 되풀이 묶음 `+(…)`·`*(…)`이 되짚기로 터질 수 있는가. 안이 글자 갈래이거나 한 글자 묶음 하나일 때만 받는다 */
function repeatsBadly(pattern: string): boolean {
  for (const [, body, end] of pattern.matchAll(/[+*]\(([^()]*)([()]?)/g)) {
    if (end === '') continue;
    if (end === '(' || /[*{]/.test(body!)) return true;
    if (body!.includes('|') && (/[?[]/.test(body!) || readsTwoWays(body!.split('|')))) return true;
  }
  return false;
}

function measure(pattern: string): boolean {
  if (pattern.length > LENGTH_MAX || pattern.split('[').length - 1 > BRACKETS_MAX) return true;
  // 묶음마다: 지금 갈래를 펼친 수와 끝난 갈래들의 합, 지금 갈래의 와일드카드 수와 끝난 갈래 가운데 가장 많은 수
  const group = (start: number) => ({ start, product: 1, sum: 0, wilds: 0, most: 0 });
  const open = [group(0)];
  let most = 0;
  const close = (end: number) => {
    const g = open.pop()!;
    const up = open.at(-1)!;
    up.product *= rangeSize(pattern.slice(g.start, end)) ?? g.sum + g.product;
    up.wilds += Math.max(g.most, g.wilds);
  };
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    const g = open.at(-1)!;
    if (c === '{') open.push(group(i + 1));
    else if (c === '}' && open.length > 1) close(i);
    else if (c === ',' && open.length > 1) {
      g.sum += g.product;
      g.most = Math.max(g.most, g.wilds);
      g.product = 1;
      g.wilds = 0;
    } else if (c === '/' && open.length === 1) {
      most = Math.max(most, g.wilds);
      g.wilds = 0;
    } else if (c === '*' && /^\*\*(?:[/},]|$)/.test(pattern.slice(i, i + 3)) && (i === 0 || /[/{,]/.test(pattern[i - 1]!))) i++;
    else if (c === '*' || (pattern[i + 1] === '(' && /[?+@!]/.test(c))) g.wilds++;
  }
  // 닫히지 않은 묶음은 글자다. 안의 것까지 넉넉하게 센다
  while (open.length > 1) close(pattern.length);
  const wilds = Math.max(most, open[0]!.wilds);
  return wilds > WILDS_MAX || open[0]!.product * (wilds === WILDS_MAX ? FULL_WILDS_COST : 1) > EXPANSIONS_MAX || repeatsBadly(pattern);
}

const heavy = new Map<string, boolean>();

/** 대조가 끝나지 않을 수 있는 glob인가. 설정과 문서는 이런 glob을 받지 않고 알린다 */
export function isHeavyGlob(pattern: string): boolean {
  let hit = heavy.get(pattern);
  if (hit === undefined) heavy.set(pattern, (hit = measure(pattern)));
  return hit;
}

/** 경로가 glob과 맞는가. 무거운 glob은 어떤 경로와도 맞지 않는 것으로 본다 */
export function globMatches(path: string, pattern: string): boolean {
  return !isHeavyGlob(pattern) && posix.matchesGlob(path, pattern);
}
