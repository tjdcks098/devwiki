import assert from 'node:assert/strict';
import test from 'node:test';
import hljs from 'highlight.js/lib/core';
import rust from 'highlight.js/lib/languages/rust';
import { toLines } from '../../src/web/ui/highlight-lines.ts';

hljs.registerLanguage('rust', rust);

const plain = (lines: { text: string }[][]) => lines.map(l => l.map(s => s.text).join(''));

test('강조 결과를 줄마다 나누고, 여러 줄 주석의 색은 줄마다 이어 붙인다', () => {
  const text = 'fn a() {}\n/* one\ntwo */\nlet s = "<b>&";\n';
  const lines = toLines(hljs.highlight(text, { language: 'rust' }).value, text);
  assert.deepEqual(plain(lines), ['fn a() {}', '/* one', 'two */', 'let s = "<b>&";'], '글자는 원문 그대로, 끝 줄바꿈은 줄로 치지 않는다');
  assert.ok(lines[1]!.every(s => s.cls.includes('hljs-comment')));
  assert.ok(lines[2]!.every(s => s.cls.includes('hljs-comment')));
  assert.ok(lines[0]!.some(s => s.cls === 'hljs-keyword' && s.text === 'fn'));
});

test('모르는 언어는 색 없이 줄만 나누고, span 밖의 태그 꼴 글자는 글자로 남는다', () => {
  assert.deepEqual(toLines(null, 'a\n\nb'), [[{ text: 'a', cls: '' }], [], [{ text: 'b', cls: '' }]]);
  const lines = toLines('<span class="hljs-string x" onclick="y">&lt;img&gt;</span><script>', '');
  assert.deepEqual(plain(lines), ['<span class="hljs-string x" onclick="y"><img><script>']);
  assert.ok(lines[0]!.every(s => s.cls === ''), '꼴이 다른 태그는 색으로 읽지 않는다');
});

test('강조가 끝나지 않으면 그 워커를 버리고 기다리던 파일을 모두 색 없이 보이며, 다음 파일은 새 워커가 맡는다', async t => {
  const workers: { asked: number[]; ended: boolean; onmessage?: (e: { data: unknown }) => void }[] = [];
  class FakeWorker {
    asked: number[] = [];
    ended = false;
    onmessage?: (e: { data: unknown }) => void;
    constructor() {
      workers.push(this);
    }
    postMessage(m: { id: number }) {
      this.asked.push(m.id);
    }
    terminate() {
      this.ended = true;
    }
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const had = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'Worker', { value: FakeWorker, configurable: true, writable: true });
  t.after(() => (had ? Object.defineProperty(globalThis, 'Worker', had) : Reflect.deleteProperty(globalThis, 'Worker')));
  const { HIGHLIGHT_MS, highlightLines } = await import('../../src/web/ui/highlight.ts');
  const stuck = highlightLines('a\nb', 'java');
  const behind = highlightLines('c', 'typescript');
  t.mock.timers.tick(HIGHLIGHT_MS);
  assert.deepEqual(await stuck, [[{ text: 'a', cls: '' }], [{ text: 'b', cls: '' }]]);
  assert.deepEqual(await behind, [[{ text: 'c', cls: '' }]]);
  assert.equal(workers[0]!.ended, true);

  const next = highlightLines('d', 'typescript');
  assert.equal(workers.length, 2);
  workers[1]!.onmessage!({ data: { id: workers[1]!.asked[0], lines: [[{ text: 'd', cls: 'hljs-keyword' }]] } });
  assert.deepEqual(await next, [[{ text: 'd', cls: 'hljs-keyword' }]]);
  t.mock.timers.tick(HIGHLIGHT_MS);
  assert.equal(workers[1]!.ended, false, '끝난 요청의 시계는 워커를 끄지 않는다');
});
