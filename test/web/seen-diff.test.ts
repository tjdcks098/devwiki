import assert from 'node:assert/strict';
import { test } from 'node:test';

type Part = { text: string; changed: boolean };
type Line = { op: ' ' | '+' | '-'; text: string } | null;
interface DiffApi {
  lineDiff(before: string | string[], after: string | string[]): Exclude<Line, null>[];
  cutLines(text: string, ranges: [number, number][]): string[];
  foldDiff(lines: Exclude<Line, null>[], context?: number): Line[];
  pairWords(lines: Line[]): Map<number, Part[]>;
  wordDiff(before: string, after: string): { before: Part[]; after: Part[] } | null;
}

// seen.ts는 브라우저 코드(api.ts)를 불러온다. 비교 함수만 시험하므로 불러올 때 쓰는 값만 흉내 낸다.
// 경로를 변수로 두는 것은 이 시험의 타입 검사(DOM 없음)가 브라우저 코드까지 따라가지 않게 하려는 것이다
Object.assign(globalThis, { document: { querySelector: () => null }, location: { host: 'test' }, addEventListener: () => {} });
const module: string = '../../src/web/ui/seen.ts';
const { cutLines, foldDiff, lineDiff, pairWords, wordDiff } = (await import(module)) as DiffApi;

const marked = (parts: Part[]) => parts.map(p => (p.changed ? `[${p.text}]` : p.text)).join('');

test('고친 줄은 바뀐 낱말만 짚고, 이어진 낱말 사이 빈칸은 함께 칠한다', () => {
  const d = wordDiff('막대는 붙박이다. 두 줄로 보인다.', '막대는 붙박이다. 한 줄로 아주 작게 보인다.')!;
  assert.equal(marked(d.before), '막대는 붙박이다. [두] 줄로 보인다.');
  assert.equal(marked(d.after), '막대는 붙박이다. [한] 줄로 [아주 작게 ]보인다.');
});

const show = (l: Exclude<Line, null>[]) => l.map(x => x.op + x.text);

test('심볼만 잘라 견준다: 한쪽에 심볼이 없으면 빈 줄을 만들지 않고, 많이 바뀐 큰 파일에서도 그 심볼의 차이만 나온다', () => {
  const [before, after] = ['a\nb\nf {\n1\n}\nz', 'a\nnew\nb\nf {\n2\n3\n}\nZ'];
  assert.deepEqual(show(lineDiff(cutLines(before, [[3, 5]]), cutLines(after, [[4, 7]]))), [' f {', '-1', '+2', '+3', ' }']);
  assert.deepEqual(show(lineDiff(cutLines(before, []), cutLines(after, [[2, 2]]))), ['+new'], '새로 생긴 심볼은 바뀐 뒤만');
  const big = (tag: string, body: string) => [...Array.from({ length: 2500 }, (_, i) => `${tag}${i}`), 'f {', body, '}', `${tag}끝`].join('\n');
  assert.deepEqual(show(lineDiff(cutLines(big('가', '1'), [[2501, 2503]]), cutLines(big('나', '2'), [[2501, 2503]]))), [' f {', '-1', '+2', ' }']);
});

test('줄바꿈 방식만 다른 줄은 바뀐 줄이 아니다', () => {
  assert.deepEqual(show(lineDiff('a\r\nb\r\nc', 'a\nB\nc')), [' a', '-b', '+B', ' c']);
  assert.ok(lineDiff('a\r\nb', 'a\nb').every(l => l!.op === ' '));
});

test('거의 다른 줄은 낱말을 짚지 않는다', () => {
  assert.equal(wordDiff('const a = 1;', '완전히 다른 문장으로 바뀌었다'), null);
});

test('조각을 이으면 원래 줄과 같다', () => {
  const [a, b] = ['`a`와 **b**: x_y (1) → 2', '`a`와 **c**: x_y (1, 3) → 2'];
  const d = wordDiff(a, b)!;
  assert.equal(d.before.map(p => p.text).join(''), a);
  assert.equal(d.after.map(p => p.text).join(''), b);
});

test('지운 묶음과 더한 묶음을 차례로 짝짓고, 짝 없는 줄과 접은 자리는 건너뛴다', () => {
  const lines = foldDiff(lineDiff('머리\n가\n나\n다\n라\n값은 10이다\n끝 줄도 있다', '머리\n가\n나\n다\n라\n값은 20이다\n새로 넣은 줄\n끝 줄도 있다'), 1);
  const words = pairWords(lines);
  const at = (op: string) => lines.findIndex(l => l?.op === op);
  assert.equal(lines[0], null);
  assert.equal(marked(words.get(at('-'))!), '값은 [10]이다');
  assert.equal(marked(words.get(at('+'))!), '값은 [20]이다');
  assert.equal(words.has(at('+') + 1), false);
});
