import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getFileContext, pushAfterEdit, pushAfterShell, pushBeforeEdit, pushBeforeShell, pushRead, pushSessionStart, refreshWiki, writeIntentDoc, type PushAction, type PushSession } from '../../../src/core/api.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const FILE = 'src/rows.ts';
/** 서로 부르지 않는 함수 넷 */
const SOURCE = ['parse', 'save', 'report', 'close'].map(name => `export function ${name}Rows(rows: string[]): string {\n  return rows.join('label of ${name}');\n}\n`).join('\n');
const LONG = 'This rule matters because of the storage layout. '.repeat(20);

async function rows() {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, FILE), SOURCE);
  await refreshWiki(wiki);
  const add = (title: string, cover: string, strength: 'must' | 'should' = 'should', body = 'Keep it.') => acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title, strength, body: `## Decision\n\n${body}`, covers: [cover] }).id).id;
  /** 함수 하나의 글을 바꾸는 편집. to에 다른 이름을 적을 수 있다 */
  const edit = (session: PushSession, name: string, to = 'x') => pushBeforeEdit(wiki, session, [{ path: join(root, FILE), change: [{ old: `'label of ${name}'`, new: `'${to}'` }] }]);
  const log = () => readFileSync(wiki.paths.usageLog, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
  return { root, wiki, add, edit, log };
}
/** 글에서 그 결정이 본문·제목·없음 가운데 무엇으로 보였나 */
const shape = (action: PushAction, id: string) => (action.text?.includes(`\n## ${id} [`) ? 'body' : action.text?.includes(`\n- ${id} [`) ? 'title' : '-');

test('고치는 함수와 파일 전체에 건 결정은 본문을, 같은 파일의 다른 함수에 건 결정은 must여도 제목만 보인다. 그 함수를 고칠 때 막고 본문을 보인다', async () => {
  const { add, edit, log } = await rows();
  const parse = add('Parse rule', `${FILE}#parseRows`, 'must');
  const save = add('Save rule', `${FILE}#saveRows`);
  const layer = add('Layer rule', 'structure:src/*.ts');
  const first = edit('s', 'save');
  assert.deepEqual([first.kind, shape(first, save), shape(first, layer), shape(first, parse)], ['deny', 'body', 'body', 'title']);
  assert.match(first.text!, /linked to other parts of these files[^\n]*before editing/);
  assert.doesNotMatch(first.text!, /did not stop|already changed/, '막은 편집은 아직 고치지 않았다');
  assert.equal(edit('s', 'save').kind, 'none', '다시 보내면 통과');
  const second = edit('s', 'parse');
  assert.deepEqual([second.kind, shape(second, parse), shape(second, save)], ['deny', 'body', '-']);
  assert.deepEqual([edit('s', 'parse').kind, edit('s', 'save').kind], ['none', 'none']);
  assert.deepEqual(log().filter(e => e['action'] === 'deny').map(e => e['near']), [{ [save]: 'here', [layer]: 'whole' }, { [parse]: 'here' }], '왜 막았는지 남긴다');
});

test('먼 결정뿐이면 막지 않고 제목만 한 번 알린다. 대화가 압축되면 다시 알리고, 하위 에이전트는 따로 센다', async () => {
  const { root, wiki, add, edit, log } = await rows();
  const save = add('Save rule', `${FILE}#saveRows`, 'must');
  const first = edit('s', 'report');
  assert.deepEqual([first.kind, shape(first, save)], ['notice', 'title']);
  assert.match(first.text!, /did not stop this change[^\n]*already changed/, 'AI는 고친 뒤에 이 글을 본다');
  assert.equal(edit('s', 'close').kind, 'none', '제목을 이미 봤다');
  assert.deepEqual(log().filter(e => e['event'] === 'before_edit').map(e => e['exposed']), ['titles', 'earlier']);
  assert.equal(edit({ id: 's', agent: 'a1' }, 'report').kind, 'notice');
  await pushSessionStart(wiki, 's', new Date(), 'compact');
  assert.equal(edit('s', 'report').kind, 'notice');
  assert.equal(shape(edit('s', 'save'), save), 'body');
  // 읽을 때 본 제목은 치지 않는다
  await pushRead(wiki, 'reader', join(root, FILE));
  assert.equal(edit('reader', 'report').kind, 'notice');
});

test('먼 결정의 제목만 보인 뒤에도, 본문을 처음 보일 때는 주제 요약을 함께 붙인다', async () => {
  const { wiki, add, edit } = await rows();
  add('Save rule', `${FILE}#saveRows`);
  add('Close rule', `${FILE}#closeRows`);
  const { id } = writeIntentDoc(wiki, { type: 'topic', title: 'Row storage', body: 'Where rows are kept.\n\n## Rows\n\n- Kept.', covers: [FILE] });
  await refreshWiki(wiki);
  assert.deepEqual([edit('s', 'report').kind, edit('s', 'save').text?.includes(id), edit('s', 'close').text?.includes(id)], ['notice', true, false]);
});

test('이름으로 이어진 결정은 그것만으로 막지 않고, 다른 까닭으로 막을 때 본문을 함께 보인다', async () => {
  const { add, edit } = await rows();
  const save = add('Save rule', `${FILE}#saveRows`);
  const alone = edit('s', 'report', 'see saveRows');
  assert.deepEqual([alone.kind, shape(alone, save)], ['notice', 'title']);
  const close = add('Close rule', `${FILE}#closeRows`);
  const denied = edit('s', 'close', 'see saveRows');
  assert.deepEqual([denied.kind, shape(denied, close), shape(denied, save)], ['deny', 'body', 'body']);
});

test('어디를 고치는지 모르면 그 파일의 심볼에 건 결정을 모두 본문으로 보인다', async () => {
  const { root, wiki, add, edit } = await rows();
  const ids = [add('Parse rule', `${FILE}#parseRows`), add('Save rule', `${FILE}#saveRows`)];
  const seen = (action: PushAction) => [action.kind, ...ids.map(id => shape(action, id))];
  assert.deepEqual(seen(pushBeforeEdit(wiki, 'unknown', join(root, FILE))), ['deny', 'body', 'body'], '내용을 모르는 도구');
  assert.deepEqual(seen(pushBeforeEdit(wiki, 'missing', [{ path: join(root, FILE), change: [{ old: 'not in this file', new: '' }] }])), ['deny', 'body', 'body']);
  // 색인한 뒤 파일이 바뀌었으면 심볼의 줄 번호를 믿지 않는다
  writeFileSync(join(root, FILE), `// moved\n// down\n// here\n${SOURCE}`);
  assert.deepEqual(seen(edit('stale', 'save')), ['deny', 'body', 'body']);
  await pushAfterEdit(wiki, 'stale', join(root, FILE));
  assert.deepEqual(seen(edit('fresh', 'save')), ['deny', 'title', 'body']);
  writeFileSync(join(root, FILE), SOURCE.replaceAll('\n', '\r\n'));
  await pushAfterEdit(wiki, 'stale', join(root, FILE));
  assert.deepEqual(seen(edit('crlf', 'save')), ['deny', 'title', 'body'], '줄 끝이 CRLF인 파일');
});

test('제목만 보이는 결정은 제목을 자르지 않는다: 규칙이 제목 뒤쪽에 있을 수 있다', async () => {
  const { add, edit } = await rows();
  const title = `${'Keep the row format stable for older readers. '.repeat(4)}Never build HTML strings.`;
  add(title, `${FILE}#parseRows`, 'must');
  assert.ok(edit('s', 'save').text!.includes(title));
});

test('JSON 키에 건 결정은 그 키를 고칠 때만 본문을 보인다', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, 'app.json'), '{\n  "name": "app",\n  "scripts": {\n    "build": "tsc"\n  }\n}\n');
  await refreshWiki(wiki);
  const rule = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: 'Build rule', body: '## Decision\n\nKeep it.', covers: ['app.json#scripts'] }).id).id;
  const edit = (old: string, to: string) => pushBeforeEdit(wiki, 's', [{ path: join(root, 'app.json'), change: [{ old, new: to }] }]);
  const far = edit('"app"', '"web"');
  assert.deepEqual([far.kind, shape(far, rule)], ['notice', 'title']);
  const denied = edit('"tsc"', '"vite build"');
  assert.deepEqual([denied.kind, shape(denied, rule)], ['deny', 'body']);
});

test('Python 함수의 끝에 줄을 더하면 그 함수의 결정을 본문으로 보인다', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, 'rows.py'), 'def save(rows):\n    check(rows)\n    write(rows)\n\n\ndef load(path):\n    return read(path)\n');
  await refreshWiki(wiki);
  const [save, load] = ['save', 'load'].map(name => acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: `${name} rule`, body: '## Decision\n\nKeep it.', covers: [`rows.py#${name}`] }).id).id);
  const denied = pushBeforeEdit(wiki, 's', [{ path: join(root, 'rows.py'), change: [{ old: '    write(rows)', new: '    write(rows)\n    audit(rows)' }] }]);
  assert.deepEqual([denied.kind, shape(denied, save!), shape(denied, load!)], ['deny', 'body', 'title']);
});

test('셸 명령도 스크립트에 적은 옛 글로 자리를 찾는다. 자리가 없는 명령은 심볼에 건 결정으로 막지 않는다. 제목만 보인 결정도 도달률에서 보인 것이다', async () => {
  const { root, wiki, add, log } = await rows();
  spawnSync('git', ['init', '-q'], { cwd: root });
  const parse = add('Parse rule', `${FILE}#parseRows`, 'must');
  const save = add('Save rule', `${FILE}#saveRows`);
  const script = `cat > fix.mjs <<'E'\nfs.writeFileSync('${FILE}', fs.readFileSync('${FILE}', 'utf8').replace("'label of save'", "'x'"));\nE\nnode fix.mjs`;
  const denied = pushBeforeShell(wiki, 's', script);
  assert.deepEqual([denied.kind, shape(denied, save), shape(denied, parse)], ['deny', 'body', 'title']);
  assert.equal(pushBeforeShell(wiki, 's', script).kind, 'none');
  const vague = pushBeforeShell(wiki, 'vague', `python - <<'E'\nt = re.sub(r'label of \\w+', 'x', open('${FILE}').read())\nopen('${FILE}', 'w').write(t)\nE`);
  assert.deepEqual([vague.kind, shape(vague, save), shape(vague, parse)], ['notice', 'title', 'title']);
  // 파일을 통째로 바꾸거나 지우는 명령은 어디를 고치는지 물을 것 없이 고치는 것이다
  for (const command of [`cp /tmp/new.ts ${FILE}`, `rm ${FILE}`, `git checkout HEAD -- ${FILE}`, `cat > ${FILE} <<'E'\nx\nE`]) {
    const whole = pushBeforeShell(wiki, command, command);
    assert.deepEqual([whole.kind, shape(whole, save), shape(whole, parse)], ['deny', 'body', 'body'], command);
  }
  // 새로 쓰는 글이나 뒤이은 확인 명령에 지금 파일의 글이 있어도, 통째로 바뀐다
  for (const command of [`cat > ${FILE} <<'E'\n${SOURCE.replace('label of report', 'x')}E`, `git checkout HEAD -- ${FILE} && grep -n 'label of report' ${FILE}`]) {
    const whole = pushBeforeShell(wiki, command.slice(0, 12), command);
    assert.deepEqual([whole.kind, shape(whole, save), shape(whole, parse)], ['deny', 'body', 'body'], command);
  }
  const inPlace = pushBeforeShell(wiki, 'sed', `sed -i "s/label of parse/x/" ${FILE}`);
  assert.deepEqual([inPlace.kind, shape(inPlace, save), shape(inPlace, parse)], ['deny', 'title', 'body']);
  await pushAfterShell(wiki, 's');
  writeFileSync(join(root, FILE), SOURCE.replace("'label of save'", "'x'"));
  await pushAfterShell(wiki, 's');
  const after = log().filter(e => e['event'] === 'after_edit').at(-1)!;
  assert.deepEqual([after['blind'], after['seen'], after['unread']], [[], [FILE], undefined]);
  // 자리를 못 찾은 채 고친 함수의 결정은 본문을 먼저 못 보인 것으로 남는다
  writeFileSync(join(root, FILE), SOURCE.replace("'label of save'", "'x'").replace("'label of parse'", "'x'"));
  await pushAfterShell(wiki, 'vague');
  assert.deepEqual(log().at(-1)!['unread'], [parse, save]);
});

test('본문을 실을 길이가 모자라면 먼 까닭부터 제목으로 내린다. 막을 까닭인 것은 본 것으로 치고, 이름만 이어진 것은 그 심볼을 고칠 때 본문을 보인다', async () => {
  const { add, edit } = await rows();
  const whole = Array.from({ length: 12 }, (_, i) => add(`File rule ${i}`, FILE, 'should', LONG));
  const save = add('Save rule', `${FILE}#saveRows`, 'should', LONG);
  const close = add('Close rule', `${FILE}#closeRows`, 'should', LONG);
  const denied = edit('s', 'close', 'see saveRows');
  assert.equal(shape(denied, close), 'body', '번호가 가장 뒤여도 먼저 싣는다');
  assert.ok(whole.some(id => shape(denied, id) === 'body') && whole.some(id => shape(denied, id) === 'title'));
  assert.equal(shape(denied, save), 'title');
  assert.equal(edit('s', 'close', 'see saveRows').kind, 'none', '넘친 것으로 다시 막지 않는다');
  assert.deepEqual([edit('s', 'save').kind, edit('s', 'save').kind], ['deny', 'none']);
});

test('미결 결정은 같은 파일의 다른 심볼에 걸려 있어도 막고 본문을 보인다 (DEC-015)', async () => {
  const { wiki, edit } = await rows();
  const { id } = writeIntentDoc(wiki, { type: 'decision', title: 'Row storage', open: true, body: '## Question\n\nWhere do rows live?', covers: [`${FILE}#saveRows`] });
  const denied = edit('s', 'report');
  assert.equal(denied.kind, 'deny');
  assert.match(denied.text!, new RegExp(`## ${id} \\[open\\][\\s\\S]*Where do rows live\\?`));
});

test('아직 파일이 없는 자리(파일·glob·구조)에 건 결정과 비목표는, 거기에 첫 파일을 만들기 전에 막고 본문을 보인다. 조회 답에도 싣는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const add = (type: 'decision' | 'non-goal', title: string, cover: string) => acceptIntentDoc(wiki, writeIntentDoc(wiki, { type, title, body: '## Decision\n\nKeep it.', covers: [cover] }).id).id;
  const ids = { 'src/pay/card.ts': add('non-goal', 'No payments', 'src/pay/**'), 'src/cache.ts': add('decision', 'Memory only', 'src/cache.ts'), 'src/jobs/daily.ts': add('decision', 'One job per file', 'structure:src/jobs/**') };
  const create = (path: string) => pushBeforeEdit(wiki, 'new', [{ path: join(root, path), change: [{ old: null, new: 'export const x = 1;\n' }] }]);
  for (const [path, id] of Object.entries(ids)) {
    assert.equal(shape({ kind: 'notice', text: (await getFileContext(wiki, [path], { source: 'test' })).text! }, id), 'body');
    const first = create(path);
    assert.deepEqual([first.kind, shape(first, id)], ['deny', 'body'], path);
    assert.equal(create(path).kind, 'none', '다시 보내면 통과');
  }
  assert.equal(create('src/other.ts').kind, 'none', '맞지 않는 자리는 그대로다');
  const shell = (path: string) => pushBeforeShell(wiki, 'shell', `mkdir -p src/pay && cat > ${path} <<'E'\nexport const x = 1;\nE`);
  assert.deepEqual(['src/other.ts', 'src/pay/card.ts', 'src/pay/card.ts'].map(p => shell(p).kind), ['none', 'deny', 'none'], '셸로 만들 때도 같다');
});

test('결정이 숫자로 적은 상수를 고치면, 그 결정이 같은 파일의 다른 함수에만 걸렸어도 막고 본문을 보인다. 이름만 말한 결정은 제목이다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const file = join(root, 'src/limit.ts');
  writeFileSync(file, 'export const MAX_ITEMS = 50;\n\nexport function create(items: string[]) {\n  return items.length;\n}\n');
  await refreshWiki(wiki);
  const add = (title: string, body: string) => acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title, body: `## Decision\n\n${body}`, covers: ['src/limit.ts#create'], strength: 'must' }).id).id;
  const limit = add('An order holds 50 items', 'At most 50 items (`MAX_ITEMS`): one box.');
  const named = add('Limits live in one file', 'Every limit such as `MAX_ITEMS` is here.');
  const change = [{ old: 'export const MAX_ITEMS = 50;', new: 'export const MAX_ITEMS = 80;' }];
  const told = pushBeforeEdit(wiki, 'q1', [{ path: file, change }]);
  assert.equal(told.kind, 'deny');
  assert.match(told.text!, new RegExp(`## ${limit} [\\s\\S]*one box[\\s\\S]*- ${named} \\[must\\]`));
});
