import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getCodeView, getIntentStatus, getReviewDiff, getTodo, openWiki, pushAfterEdit, pushStop, refreshWiki, writeIntentDoc, type Wiki } from '../../../src/core/api.ts';
import { isNonCodeFile } from '../../../src/core/code/languages/index.ts';
import { jsonKeys } from '../../../src/core/code/jsonKeys.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const PKG = '{\n  "name": "shop",\n  "version": "1.0.0",\n  "scripts": {\n    "test": "node --test",\n    "build": "tsc"\n  },\n  "files": ["dist"]\n}\n';

test('JSON의 최상위 키만 줄 번호와 함께 뽑고, 배열·데이터 파일은 뽑지 않는다', () => {
  assert.deepEqual(jsonKeys(PKG).map(k => [k.name, k.startLine, k.endLine]), [['name', 2, 2], ['version', 3, 3], ['scripts', 4, 7], ['files', 8, 8]]);
  const commented = '{\n  // "ghost": 1,\n  /* { */\n  "extends": "./base.json", // 끝 { \n  "url": "http://a/b?c=\\"{\\"",\n  "list": [{ "a": 1 }, "b",],\n}\n';
  assert.deepEqual(jsonKeys(commented).map(k => k.name), ['extends', 'url', 'list'], '주석과 문자열 안의 기호, 끝 쉼표');
  assert.deepEqual([jsonKeys('[{ "a": 1 }]'), jsonKeys('"글자"'), jsonKeys(''), jsonKeys('{ "열다 만')], [[], [], [], []]);
  assert.deepEqual(jsonKeys(JSON.stringify(Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`k${i}`, i])))), [], '키가 많으면 데이터로 본다');
  assert.equal(jsonKeys(`{"a": "${'x'.repeat(900_000)}", "b": 1}`).length, 2);
  assert.notEqual(jsonKeys('{"a": 1}')[0]!.hash, jsonKeys('{"a": 2}')[0]!.hash);
  assert.equal(jsonKeys('{"a": 1}')[0]!.hash, jsonKeys('{\n"a": 1\n,"b": 2}')[0]!.hash);
});

test('끝이 잘린 파일도 한 번만 훑는다: 글자열 안의 JSON이 닫히지 않은 응답 기록, 닫지 않은 주석', () => {
  const inner = JSON.stringify(Array.from({ length: 4000 }, (_, i) => ({ id: i, name: `이름 ${i}` })));
  const cut = JSON.stringify({ request: 1, body: inner }).slice(0, -10);
  const started = performance.now();
  assert.deepEqual(jsonKeys(cut).map(k => k.name), ['request']);
  assert.deepEqual(jsonKeys(`{"a": 1, ${'/* '.repeat(60_000)}`).map(k => k.name), ['a']);
  assert.ok(performance.now() - started < 2000, '따옴표마다 끝까지 다시 훑으면 수십 초가 걸려 hook이 시간을 넘긴다');
});

async function seeded() {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, 'package.json'), PKG);
  await refreshWiki(wiki);
  const add = (type: 'decision' | 'topic', covers: string[], body = 'Body.') => {
    const { id } = writeIntentDoc(wiki, { type, title: `${type} ${covers.join()}`, body, covers });
    if (type === 'decision') acceptIntentDoc(wiki, id);
    return id;
  };
  const edit = async (from: string, to: string) => {
    const file = join(root, 'package.json');
    writeFileSync(file, readFileSync(file, 'utf8').replace(from, to));
    return (await pushAfterEdit(wiki, 's', file)).text ?? '';
  };
  return { root, wiki, add, edit };
}
const stale = (wiki: Wiki) => getIntentStatus(wiki).stale.map(s => `${s.docId} ${s.target}`);

test('JSON 키 연결은 그 키가 바뀔 때만 검토가 필요해지고, 바뀐 자리만 보이며, 키가 없어지면 끊김이다', async () => {
  const { wiki, add, edit } = await seeded();
  const id = add('decision', ['package.json#scripts']);
  await edit('1.0.0', '1.0.1');
  assert.deepEqual(stale(wiki), [], '판 번호만 바뀌면 그대로다');
  assert.match(await edit('"tsc"', '"tsc -b"'), /package\.json#scripts/);
  assert.deepEqual(stale(wiki), [`${id} package.json#scripts`]);
  const f = (await getReviewDiff(wiki, id, 'package.json#scripts')).files[0]!;
  assert.deepEqual([f.focus!.before, f.focus!.after], [[[4, 7]], [[4, 7]]]);
  const view = await getCodeView(wiki, 'package.json');
  assert.ok(view.kind === 'file' && view.symbols.length === 0);
  assert.deepEqual({ ...view.keys!.find(k => k.qualifiedName === 'scripts') }, { qualifiedName: 'scripts', startLine: 4, endLine: 7 }, '코드 화면이 연결한 자리를 짚는다');
  await edit('"scripts"', '"scriptsOld"');
  const broken = (await getTodo(wiki)).broken;
  assert.deepEqual(broken.map(b => [b.target, b.reason, b.candidates]), [['package.json#scripts', 'noSymbol', ['package.json#scriptsOld']]], '"심볼을 읽지 못하는 언어"가 아니라 없는 이름이다');
});

test('키를 뽑지 않은 JSON에 건 키 연결은 언어 탓이 아니라 키가 없다고 알린다. 점이 든 키는 바깥·안쪽으로 보지 않는다', async () => {
  const { root, wiki, add, edit } = await seeded();
  const keys = (n: number) => writeFileSync(join(root, 'many.json'), JSON.stringify(Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]))));
  keys(200);
  await refreshWiki(wiki);
  add('decision', ['many.json#k3']);
  assert.deepEqual(getIntentStatus(wiki).broken, []);
  keys(201);
  await refreshWiki(wiki);
  assert.deepEqual((await getTodo(wiki)).broken.map(b => [b.target, b.reason, b.candidates]), [['many.json#k3', 'noKeys', ['many.json']]]);

  add('decision', ['package.json']);
  await edit('"files": ["dist"]', '"files": ["dist"],\n  "editor": 1,\n  "editor.tab": 2');
  assert.match(pushStop(wiki, 's', false).text!, /: package\.json: editor, editor\.tab$/m);
});

test('JSON은 여전히 비코드 파일이다: 본문의 파일 언급은 있고 없음만 보고, 키를 적은 언급만 그 키의 내용을 본다 (DEC-151)', async () => {
  const { wiki, add, edit } = await seeded();
  assert.equal(isNonCodeFile('package.json', 'json'), true);
  add('topic', [], 'See `package.json`.');
  const keyed = add('topic', [], 'Scripts live in `package.json#scripts`.');
  await edit('"dist"', '"dist", "src"');
  assert.deepEqual(stale(wiki), []);
  await edit('"tsc"', '"tsc -b"');
  assert.deepEqual(stale(wiki), [`${keyed} package.json#scripts`]);
  assert.equal(wiki.db.get<{ n: number }>("SELECT count(*) AS n FROM symbols WHERE file = 'package.json'")!.n, 0, '심볼 표에는 넣지 않는다 (검색·설명 작업·용어가 키를 코드 이름으로 보지 않게)');
});

test('파일째 건 JSON이 바뀌면 바뀐 키를 대고, 끝에 키를 더해 쉼표만 붙은 앞 키는 뺀다', async () => {
  const { add, edit } = await seeded();
  add('decision', ['package.json']);
  assert.match(await edit('["dist"]', '["dist"],\n  "license": "MIT"'), /: package\.json: license$/m);
});

test('키가 생기기 전 색인을 올리면 JSON을 한 번 다시 읽고, 있던 연결은 그대로다', async () => {
  const { root, wiki, add } = await seeded();
  add('decision', ['package.json']);
  await refreshWiki(wiki);
  wiki.db.exec('DROP VIEW link_names; DROP TABLE json_keys; PRAGMA user_version = 12;');
  wiki.close();
  const again = openWiki(root);
  try {
    await refreshWiki(again);
    assert.deepEqual(again.db.all<{ name: string }>('SELECT name FROM json_keys ORDER BY start_line').map(r => r.name), ['name', 'version', 'scripts', 'files']);
    assert.deepEqual(stale(again), []);
    assert.equal((await refreshWiki(again)).code.changed, 0, '다음부터는 다시 읽지 않는다');
  } finally {
    again.close();
  }
});
