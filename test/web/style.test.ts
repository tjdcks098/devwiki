import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const UI = new URL('../../src/web/ui/', import.meta.url);
const css = readFileSync(new URL('style.css', UI), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

test('스타일이 쓰는 색·글꼴 변수는 모두 정의돼 있다 (빠지면 조용히 기본 모양으로 떨어진다)', () => {
  // --depth처럼 화면 코드가 요소에 직접 넣는 변수도 정의로 본다
  const tsx = readdirSync(UI).filter(f => /\.tsx?$/.test(f)).map(f => readFileSync(new URL(f, UI), 'utf8')).join('\n');
  const used = new Set([...css.matchAll(/var\((--[\w-]+)/g)].map(m => m[1]!));
  const missing = [...used].filter(v => !new RegExp(`[{;\\s]${v}\\s*:`).test(css) && !tsx.includes(`'${v}'`));
  assert.ok(used.size > 10);
  assert.deepEqual(missing, []);
});

test('좁은 화면 규칙이 뒤에 나오는 같은 선택자의 기본 규칙에 덮이지 않는다', () => {
  const rules: { selector: string; prop: string; narrow: boolean }[] = [];
  const open: string[] = [];
  for (const m of css.matchAll(/([^{}]*)\{|\}/g)) {
    if (m[0] === '}') { open.pop(); continue; }
    const head = m[1]!.trim();
    open.push(head);
    if (head.startsWith('@')) continue;
    const narrow = open.some(h => h.startsWith('@media') && h.includes('width'));
    const start = m.index + m[0].length;
    for (const decl of css.slice(start, css.indexOf('}', start)).split(';')) {
      const prop = decl.split(':')[0]!.trim();
      if (prop) for (const selector of head.split(',')) rules.push({ selector: selector.trim(), prop, narrow });
    }
  }
  const covered = rules.filter((a, i) => a.narrow && rules.slice(i + 1).some(b => !b.narrow && b.selector === a.selector && b.prop === a.prop));
  assert.ok(rules.some(r => r.narrow), '좁은 화면 규칙을 하나도 찾지 못했다');
  assert.deepEqual(covered.map(r => `${r.selector} ${r.prop}`), []);
});
