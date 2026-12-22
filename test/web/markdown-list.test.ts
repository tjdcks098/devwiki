import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeCut, parseList, type ListNode } from '../../src/web/ui/markdown-list.ts';

/** 비교하기 쉽게 [글, 자식…]으로 줄인다. 번호 목록은 앞에 시작 번호를 붙인다 */
const brief = (l: ListNode): unknown[] => [l.ordered ? `ol${l.start}` : 'ul', ...l.items.map(x => (x.children.length ? [x.text, ...x.children.map(brief)] : x.text))];
const read = (src: string) => {
  const { list, next } = parseList(src.split('\n'), 0);
  return { list: brief(list), next };
};

test('들여쓴 항목은 앞 항목 아래 목록이 되고, 들여쓰기가 줄면 위 목록으로 돌아온다', () => {
  assert.deepEqual(read('- a\n  - a1\n    - a1x\n  - a2\n- b').list, ['ul', ['a', ['ul', ['a1', ['ul', 'a1x']], 'a2']], 'b']);
});

test('글머리표 아래 번호 목록과 그 반대도 종류를 지킨다', () => {
  assert.deepEqual(read('- a\n  1. one\n  2. two\n- b').list, ['ul', ['a', ['ol1', 'one', 'two']], 'b']);
  assert.deepEqual(read('3. a\n   - x\n4. b').list, ['ol3', ['a', ['ul', 'x']], 'b']);
});

test('들여쓴 이어지는 줄은 앞 항목에 붙고, 빈 줄로 띄운 항목도 한 목록이다', () => {
  assert.deepEqual(read('1. a\n   more\n\n2. b').list, ['ol1', 'a more', 'b']);
});

test('목록이 아닌 줄, 같은 깊이에서 바뀐 기호에서 멈춘다', () => {
  assert.deepEqual(read('- a\n\n글'), { list: ['ul', 'a'], next: 1 });
  assert.deepEqual(read('- a\n1. b'), { list: ['ul', 'a'], next: 1 });
  assert.deepEqual(read('- a\n글'), { list: ['ul', 'a'], next: 1 });
});

test('처음부터 들여쓴 목록과 어긋난 들여쓰기도 항목을 잃지 않는다', () => {
  assert.deepEqual(read('  - a\n  - b').list, ['ul', 'a', 'b']);
  assert.deepEqual(read('- a\n    - deep\n  - mid\n- b').list, ['ul', ['a', ['ul', 'deep', 'mid']], 'b']);
});

test('잘린 요약에 반만 남은 백틱과 굵은 글씨를 닫는다. 온전한 글은 그대로다', () => {
  assert.equal(closeCut('셸 hook의 status(`gitS…'), '셸 hook의 status(`gitS…`');
  assert.equal(closeCut('- **규칙…'), '- **규칙…**');
  assert.equal(closeCut('- **링크:*…'), '- **링크:…**');
  assert.equal(closeCut('`a`와 **b**…'), '`a`와 **b**…');
  assert.equal(closeCut('**b** `폴더/**`를 뺀…'), '**b** `폴더/**`를 뺀…', '코드 안의 별표는 세지 않는다');
  assert.equal(closeCut('`폴더/**`와 **굵…'), '`폴더/**`와 **굵…**');
  assert.equal(closeCut('닫히지 않은 `글'), '닫히지 않은 `글');
});
