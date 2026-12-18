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
