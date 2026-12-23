import assert from 'node:assert/strict';
import test from 'node:test';
import { nearDocs, type BoundDoc, type Change, type EditedFile } from '../../../src/core/link/near.ts';

const TEXT = `const LIMIT = 40;
function parse(text: string) {
  if (!text) throw new Error('nothing to parse');
  return text.split(LIMIT);
}

function save(path: string) {
  const rows = parse(readFileSync(path));
  return rows.length;
}
function report(items: string[]) {
  return items.join(', ') + ' items were written';
}
`;
const symbol = (name: string, start: number, end: number, id = name) => ({ name, id, start, end });
const SYMBOLS = [symbol('LIMIT', 1, 1), symbol('parse', 2, 5), symbol('save', 7, 10), symbol('report', 11, 13)];
const file = (change: Change, over: Partial<EditedFile> = {}): EditedFile => ({ path: 'src/a.ts', change, text: TEXT, symbols: SYMBOLS, ...over });
const doc = (id: string, target: string, open = false): BoundDoc => ({ id, open, links: [{ kind: target.includes('#') ? 'symbol' : target.startsWith('structure:') ? 'structure' : 'file', target }] });
const DOCS = [doc('PARSE', 'src/a.ts#parse'), doc('SAVE', 'src/a.ts#save'), doc('REPORT', 'src/a.ts#report')];
const near = (change: Change, docs = DOCS, over: Partial<EditedFile> = {}) => Object.fromEntries(nearDocs([file(change, over)], docs));
const edit = (old: string | null, to: string): Change => [{ old, new: to }];

test('고치는 심볼과 그것을 품은 심볼에 건 결정은 here, 파일·구조에 건 것과 미결은 whole이고, 다른 심볼에만 건 것은 답에 없다', () => {
  assert.deepEqual(near(edit(' items were written', ' rows')), { REPORT: 'here' });
  assert.deepEqual(near(edit(' items were written', ' rows'), [doc('FILE', 'src/a.ts'), doc('LAYER', 'structure:src/**'), doc('OPEN', 'src/a.ts#parse', true), doc('PARSE', 'src/a.ts#parse')]), { FILE: 'whole', LAYER: 'whole', OPEN: 'whole' });
  const both = { id: 'BOTH', open: false, links: [...doc('x', 'src/a.ts').links, ...doc('x', 'src/a.ts#report').links] };
  assert.deepEqual(near(edit(' items were written', ''), [both]), { BOTH: 'here' }, '여러 곳에 걸렸으면 가장 가까운 것으로 친다');
  const text = 'impl Store {\n  fn load() { read_rows(); }\n  fn close() { flush_rows(); }\n}\n';
  const symbols = [symbol('Store', 1, 4), symbol('load', 2, 2, 'Store::load'), symbol('close', 3, 3, 'Store::close')];
  assert.deepEqual(near(edit('flush_rows', 'flush'), [doc('TYPE', 'src/a.ts#Store'), doc('CLOSE', 'src/a.ts#Store::close'), doc('LOAD', 'src/a.ts#Store::load')], { text, symbols }), { TYPE: 'here', CLOSE: 'here' });
});

test('편집: 자리를 짚으려고 함께 적은 앞뒤 줄은 고치는 자리가 아니다. 끼워 넣기만 하면 앞뒤에 붙은 심볼도 아니다', () => {
  const anchor = '}\nfunction report(items: string[]) {';
  assert.deepEqual(near(edit(anchor, `}\nconst between = 1;\n${anchor.slice(2)}`)), {});
  assert.deepEqual(near(edit(`${anchor}\n`, `${anchor}\n  check();\n`)), { REPORT: 'here' });
  assert.deepEqual(near(edit('}\n', '}\n\nconst between = 1;\n'), [doc('REPORT', 'src/a.ts#report')], { text: TEXT.slice(TEXT.indexOf('  return rows.length')), symbols: [symbol('report', 3, 5)] }), {}, '빈 줄부터 끼워 넣어도 뒤의 심볼로 넘어가지 않는다');
  assert.deepEqual(near([{ old: 'return rows.length', new: 'return 1' }, { old: ' items were written', new: '' }]), { SAVE: 'here', REPORT: 'here' });
  assert.deepEqual(near(edit('  return', '  yield')), { PARSE: 'here', SAVE: 'here', REPORT: 'here' }, '여러 곳에 맞으면 모두 고친다고 본다');
  assert.deepEqual(near(edit('  const rows = parse(readFileSync(path));\r\n  return rows.length;', '  return 0;')).SAVE, 'here', '도구가 CRLF로 보낸 글');
});

test('끝을 닫는 줄이 없는 언어: 마지막 줄 뒤에 더 깊게 들여 쓴 줄을 더하면 그 심볼을 고치는 것이다', () => {
  const py = { text: 'def save(rows):\n    check(rows)\n    write(rows)\n\n\nclass Store:\n    def open(self):\n        self.db = 1\n\n    def close(self):\n        self.db = 0\n', symbols: [symbol('save', 1, 3), symbol('Store', 6, 11), symbol('open', 7, 8, 'Store.open'), symbol('close', 10, 11, 'Store.close')] };
  const docs = [doc('SAVE', 'src/a.ts#save'), doc('STORE', 'src/a.ts#Store'), doc('CLOSE', 'src/a.ts#Store.close')];
  const add = (after: string, line: string) => near(edit(after, after + line), docs, py);
  assert.deepEqual(add('    write(rows)', '\n    audit(rows)'), { SAVE: 'here' });
  assert.deepEqual(add('    write(rows)\n', '\n    audit(rows)\n'), { SAVE: 'here' }, '빈 줄을 두고 더한다');
  assert.deepEqual(near(edit(null, py.text.replace('write(rows)\n', 'write(rows)\n    audit(rows)\n')), docs, py), { SAVE: 'here' }, '파일 전체 쓰기');
  assert.deepEqual(add('    write(rows)\n', '\n\ndef between():\n    pass\n'), {}, '함수 사이의 새 함수');
  assert.deepEqual(add('        self.db = 0\n', '\n    def flush(self):\n        pass\n'), { STORE: 'here' }, '클래스 끝의 새 메서드');
  assert.deepEqual(add('        self.db = 0\n', '        log()\n'), { STORE: 'here', CLOSE: 'here' });
});

test('파일 전체 쓰기: 지금 글과 달라지는 자리와 그 글만 본다', () => {
  assert.deepEqual(near(edit(null, `\uFEFF${TEXT.replace('LIMIT = 40', 'LIMIT = 50').trimEnd()}`)), { PARSE: 'named' }, 'BOM과 끝 줄바꿈만 다른 것은 고친 것이 아니다. parse는 LIMIT을 쓴다');
  assert.deepEqual(near(edit(null, TEXT.replace(' items were written', ''))), { REPORT: 'here' }, '새 글에 이름이 다 있어도 바뀌지 않는 줄은 치지 않는다');
  assert.deepEqual(near(edit(null, '')), { PARSE: 'here', SAVE: 'here', REPORT: 'here' });
  assert.deepEqual(near(edit(null, 'x'), [doc('LAYER', 'structure:src/**')], { text: null, symbols: [] }), { LAYER: 'whole' }, '새 파일');
});

test('이름이 이어지면 named다: 걸린 심볼의 이름이 고치는 글에 나오거나, 걸린 심볼이 고치는 심볼을 쓴다', () => {
  assert.deepEqual(near(edit(' items were written', ' rows, see save()')), { SAVE: 'named', REPORT: 'here' });
  assert.deepEqual(near(edit('nothing to parse', 'empty')), { PARSE: 'here', SAVE: 'named' }, 'save가 parse를 부른다');
  assert.deepEqual(near(edit(' items were written', ' unsaved saves')), { REPORT: 'here' }, '이름의 일부는 이름이 아니다');
  assert.deepEqual(near(edit('rows.length', 'rows'), DOCS, { text: TEXT.replace('items.join', 'unsave(items).join') }), { SAVE: 'here' });
  // 함께 고치는 다른 파일이 적은 이름도 본다
  const other = file(edit('old text', 'save()'), { path: 'src/b.ts', text: 'old text\n', symbols: [] });
  assert.deepEqual(Object.fromEntries(nearDocs([file(edit(' items were written', '')), other], DOCS)), { SAVE: 'named', REPORT: 'here' });
});

test('고치는 파일들에 두루 나오는 이름으로는 이어진 것으로 치지 않는다', () => {
  const uses = (n: number) => ({ text: TEXT + 'parse(x);\n'.repeat(n) });
  const change = edit(' items were written', ' rows from parse()');
  assert.deepEqual(near(change, DOCS, uses(7)), { PARSE: 'named', REPORT: 'here' });
  assert.deepEqual(near(change, DOCS, uses(8)), { REPORT: 'here' });
  assert.deepEqual(near(edit('nothing to parse', 'empty'), DOCS, uses(8)), { PARSE: 'here' }, '두루 쓰는 심볼을 고치면 부르는 쪽도 치지 않는다');
});

test('자리를 못 찾으면 편집 도구는 unsure이고, 읽기만 할 때가 많은 셸 명령은 치지 않는다', () => {
  const unsure = { PARSE: 'unsure', SAVE: 'unsure', REPORT: 'unsure' };
  assert.deepEqual(near(undefined), unsure, '내용을 모르는 도구');
  assert.deepEqual(near(edit('이미 바뀐 글', 'x')), unsure);
  assert.deepEqual(near(edit('', 'x')), unsure);
  assert.deepEqual(near(edit('function save(path:  string) {', 'function save(path: URL) {')), unsure, '못 찾은 글에 이름이 나와도 이름만 이어진 것으로 내리지 않는다');
  assert.deepEqual(near([{ old: ' items were written', new: '' }, { old: '없는 글', new: 'x' }]), { ...unsure, REPORT: 'here' }, '여럿 가운데 하나라도 못 찾으면 그것이 어디인지 모른다');
  assert.deepEqual(near(edit(' items were written', ''), DOCS, { symbols: null }), unsure, '색인과 다른 파일');
  assert.deepEqual(near('cp src/a.ts /tmp/b.ts && echo done > log'), {});
  // 파일마다 따로 본다
  const other = file(edit('없는 글', 'x'), { path: 'src/b.ts' });
  assert.deepEqual(Object.fromEntries(nearDocs([file(edit(' items were written', '')), other], [...DOCS, doc('B', 'src/b.ts#parse')])), { REPORT: 'here', B: 'unsure' });
});

test('자리를 모르면 이름이 적혀 있어도 unsure다: named로 보면 가장 관계있는 결정만 막지 않게 된다', () => {
  assert.deepEqual(near(edit('function parse(text: string)  {', 'function parse() {')), { PARSE: 'unsure', SAVE: 'unsure', REPORT: 'unsure' });
  const two = { id: 'TWO', open: false, links: [...doc('x', 'src/a.ts#save').links, ...doc('x', 'src/b.ts#parse').links] };
  assert.deepEqual(Object.fromEntries(nearDocs([file(edit(' items were written', ' save')), file(undefined, { path: 'src/b.ts' })], [two])), { TWO: 'unsure' });
  assert.deepEqual(near(edit(' items were written', ''), [doc('KEY', 'src/a.ts#not-a-symbol')]), { KEY: 'unsure' }, '심볼 표에 없는 이름에 건 연결');
  // 여러 곳을 고치는데 하나라도 못 찾으면 그 파일의 자리를 모르는 것이다. 앞 편집이 적은 글을 다시 고치는 것은 그 자리다
  const lost = near([{ old: ' items were written', new: '' }, { old: 'return rows.length; ', new: 'return 0;' }]);
  assert.deepEqual(lost, { PARSE: 'unsure', SAVE: 'unsure', REPORT: 'here' });
  assert.deepEqual(near([{ old: ' items were written', new: ' brand new words' }, { old: 'brand new', new: 'old' }]), { REPORT: 'here' });
});

test('심볼 바로 위에 꾸밈이나 주석을 새로 다는 것도 그 심볼을 고치는 것이다', () => {
  const head = 'function save(path: string) {';
  for (const added of ['@cached', '// cached for an hour', '#[inline]', '/** Saves. */', '__attribute__((cold))', 'template <typename Row>']) {
    assert.deepEqual(near(edit(head, `${added}\n${head}`)), { SAVE: 'here' }, added);
    assert.deepEqual(near(edit('LIMIT);\n}\n', `LIMIT);\n}\n\n${added}`)), { SAVE: 'here' }, `앞의 빈 줄에 붙여: ${added}`);
  }
  assert.deepEqual(near(edit(head, `// apart\n\n${head}`)), {}, '빈 줄로 뗀 주석은 아니다');
  assert.deepEqual(near(edit(head, `__all__ = [name]\n${head}`)), {}, '꾸밈이 아닌 코드');
});

test('심볼 바로 위에 붙은 설명 주석과 속성도 그 심볼이다. 빈 줄이나 다른 심볼을 넘지는 않는다', () => {
  const text = 'fn first() {}\n#[derive(Clone)]\n#[serde(default)]\nstruct Save {\n  at: u32,\n}\n\n// apart\n\n/// what close does\nfn close() {}\n';
  const over = { text, symbols: [symbol('first', 1, 1), symbol('Save', 4, 6), symbol('close', 11, 11)] };
  const docs = [doc('FIRST', 'src/a.ts#first'), doc('SAVE', 'src/a.ts#Save'), doc('CLOSE', 'src/a.ts#close')];
  assert.deepEqual(near(edit('#[serde(default)]\n', ''), docs, over), { SAVE: 'here' });
  assert.deepEqual(near(edit('what close does', 'x'), docs, over), { CLOSE: 'here' });
  assert.deepEqual(near(edit('// apart', '// x'), docs, over), {});
});

test('위에 붙은 줄을 거슬러 가다 다른 코드의 줄에서 그친다: 블록을 여는 줄과 끝난 문장은 아래 심볼의 것이 아니다', () => {
  const text = '@Service\nclass Store {\n  // reads rows\n  @Cached\n  load() { return 1; }\n}\n\nrun(() => {\n  prepare();\n});\nfunction close() {}\n\n@dataclass\nclass Depot:\n    def open(self): pass\n';
  const over = { text, symbols: [symbol('Store', 1, 6), symbol('load', 5, 5, 'Store.load'), symbol('close', 11, 11), symbol('Depot', 13, 15), symbol('open', 15, 15, 'Depot.open')] };
  const docs = [doc('STORE', 'src/a.ts#Store'), doc('LOAD', 'src/a.ts#Store.load'), doc('CLOSE', 'src/a.ts#close'), doc('DEPOT', 'src/a.ts#Depot'), doc('OPEN', 'src/a.ts#Depot.open')];
  assert.deepEqual(near(edit('class Store {', 'class Store extends Base {'), docs, over), { STORE: 'here' });
  assert.deepEqual(near(edit('// reads rows', '// x'), docs, over), { STORE: 'here', LOAD: 'here' });
  assert.deepEqual(near(edit('prepare();', 'start();'), docs, over), {});
  assert.deepEqual(near(edit('class Depot:', 'class Depot(Base):'), docs, over), { DEPOT: 'here' });
});

test('셸이 바로 고치는 파일은 sed 식의 줄과 옛 글로 자리를 찾고, 못 찾으면 편집 도구처럼 unsure다', () => {
  const direct = { direct: true };
  assert.deepEqual(near("sed -i '9s/length/size/' src/a.ts", DOCS, direct), { SAVE: 'here' });
  assert.deepEqual(near("sed -i -e '3,4d' src/a.ts", DOCS, direct), { PARSE: 'here' , SAVE: 'named' });
  assert.deepEqual(near(String.raw`sed -i 's|items\.join(.*) + |x|' src/a.ts`, DOCS, direct), { REPORT: 'here' });
  assert.deepEqual(near("sed -i 's/return/yield/g' src/a.ts", DOCS, direct), { PARSE: 'here', SAVE: 'here', REPORT: 'here' }, '나오는 곳을 모두 고친다');
  // 무늬로 적은 줄, 줄 앞뒤에 넣기. 끼워 넣는 자리는 두 줄 사이라 양쪽 심볼을 모두 본다
  assert.deepEqual(near("sed -i '/nothing to/d' src/a.ts", DOCS, direct), { PARSE: 'here', SAVE: 'named' });
  assert.deepEqual(near("sed -i -e '9s/length/size/' -e '/items were/d' src/a.ts", DOCS, direct), { SAVE: 'here', REPORT: 'here' });
  assert.deepEqual(near('sed -i "0,/rows.length/s//0/" src/a.ts', DOCS, direct), { SAVE: 'here' });
  for (const script of ['6a // cached', '7i\\// cached', '7i // cached']) assert.deepEqual(near(`sed -i '${script}' src/a.ts && grep -n 'items were written' src/b.ts`, DOCS, direct), { SAVE: 'here', REPORT: 'here' }, script);
  const unsure = { PARSE: 'unsure', SAVE: 'unsure', REPORT: 'unsure' };
  for (const command of ['git checkout HEAD~3 -- src/a.ts', 'rm src/a.ts', "sed -i '/no such line/d' src/a.ts", "sed -i '/nothing to/,/^}/d' src/a.ts", "sed -i '9,$d' src/a.ts"]) assert.deepEqual(near(command, DOCS, direct), unsure, command);
  assert.deepEqual(near("git checkout -- src/a.ts && grep -n 'items were written' src/a.ts", DOCS, { direct: 'whole' }), unsure, '통째로 바꾸면 함께 적은 글은 고치는 자리가 아니다');
  assert.deepEqual(near("sed -n '9s/length/size/p' src/a.ts"), {}, '바로 고치는 것이 아니면 치지 않는다');
  // 색인과 다른 파일이라 심볼을 몰라도, 고치는 글이 그 파일에 있으면 고치는 파일이다
  assert.deepEqual(near("rep(f, ' items were written', '')", DOCS, { symbols: null }), { PARSE: 'unsure', SAVE: 'unsure', REPORT: 'unsure' });
  assert.deepEqual(near('grep items src/a.ts > /tmp/x', DOCS, { symbols: null }), {});
});

test('셸 명령: 스크립트에 따옴표로 적은 옛 글을 파일에서 찾는다. 언어와 셸을 가리지 않고, 짧거나 여러 곳에 있는 글은 자리로 보지 않는다', () => {
  assert.deepEqual(near(`node -e "edit('src/a.ts', ' items were written', '')"`), { REPORT: 'here' }, '셸 따옴표 안의 따옴표');
  assert.deepEqual(near(String.raw`node -e "const s=t.replace(\"return items.join(', ')\", \"x\");w(s)"`), { REPORT: 'here' }, '셸이 벗기는 따옴표');
  assert.deepEqual(near("cat > e.mjs <<'E'\nrep(f, `  return rows.length;\n}\nfunction report`, `x`);\nE\nnode e.mjs"), { SAVE: 'here', REPORT: 'here' });
  assert.deepEqual(near(String.raw`python - <<'E'
s = s.replace("rows.length;\n}", "x")
t = t.replace('''  if (!text) throw new Error('nothing to parse');
''', '')
E`), { PARSE: 'here', SAVE: 'here' });
  assert.deepEqual(near(String.raw`$s.Replace('  return items.join(', '') # it's`), { REPORT: 'here' }, 'PowerShell');
  assert.deepEqual(near("$old = @'\r\n  const rows = parse(readFileSync(path));\r\n  return rows.length;\r\n'@\r\n$s.Replace($old, 'x')"), { PARSE: 'named', SAVE: 'here' }, 'PowerShell의 여러 줄 글');
  assert.deepEqual(near("sed -i '12s/items/rows/' src/save.ts", [doc('SAVE', 'src/save.ts#save'), doc('REPORT', 'src/save.ts#report')], { path: 'src/save.ts', direct: true }), { REPORT: 'here' }, '명령에 적힌 파일 이름은 심볼을 말한 것이 아니다');
  assert.deepEqual(near("rep(f, 'rows.length', 'x')"), {}, '짧은 글');
  assert.deepEqual(near("rep(f, '(path: string)', 'x')", DOCS, { text: `${TEXT}// (path: string)\n` }), {}, '여러 곳에 있는 글');
  assert.deepEqual(near("echo it's fine\nrep(f, 'items were written', 'y')"), { REPORT: 'here' }, '글 속의 홑따옴표가 뒤를 삼키지 않는다');
});

test('큰 파일을 통째로 쓰거나 글자 하나를 모두 바꿔도 오래 걸리지 않는다', () => {
  const count = 4000;
  const text = Array.from({ length: count }, (_, i) => `function handler${i}(input) {\n${'\treturn input;\n'.repeat(20)}}\n`).join('');
  const over = { text, symbols: Array.from({ length: count }, (_, i) => symbol(`handler${i}`, i * 22 + 1, i * 22 + 22)) };
  const started = performance.now();
  assert.deepEqual(near(edit(null, ''), [doc('A', 'src/a.ts#handler9')], over), { A: 'here' });
  assert.deepEqual(near(edit('n', 'm'), [doc('A', 'src/a.ts#handler9')], over), { A: 'here' });
  assert.ok(performance.now() - started < 1000, String(performance.now() - started));
});

test('글 덩이가 아주 큰 명령에도 오래 걸리지 않는다', () => {
  const text = Array.from({ length: 30_000 }, (_, i) => `const value_${i} = compute(${i}, 'a long literal ${i}');`).join('\n');
  const started = performance.now();
  near(Array.from({ length: 20_000 }, (_, i) => `'a missing piece number ${i}'`).join(', '), DOCS, { text });
  near(`sed -i ${Array.from({ length: 20_000 }, (_, i) => `-e 's/missing ${i}/x/'`).join(' ')} src/a.ts`, DOCS, { text, direct: true });
  near(`curl -d {${'\\"key\\":'.repeat(40_000)}} > src/a.ts`, DOCS, { text });
  near("@'\nnever closed\n".repeat(10_000), DOCS, { text });
  // 명령 하나가 파일을 많이 적어도 파일마다 명령을 다시 훑지 않는다
  const command = Array.from({ length: 6000 }, (_, i) => `rep(f, 'a missing piece number ${i}', x);`).join('\n');
  nearDocs(Array.from({ length: 400 }, (_, i) => file(command, { path: i ? `src/${i}.ts` : 'src/a.ts' })), DOCS);
  assert.ok(performance.now() - started < 2000, String(performance.now() - started));
});
