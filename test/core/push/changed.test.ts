// 검토 필요 알림에 붙는 "어디가 바뀌었나" 한 줄
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, confirmAiResolutions, pushAfterEdit, pushStop, refreshWiki, resolveStaleLinks, writeIntentDoc } from '../../../src/core/api.ts';
import { changedParts } from '../../../src/core/link/snapshots.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const S = 'session-1';
const FILE = 'src/auth/service.ts';
let tick = 0;

async function seeded(...coversOf: string[][]) {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const ids = coversOf.map((covers, i) => {
    const { id } = writeIntentDoc(wiki, { type: 'decision', title: `Rule ${i}`, body: 'Body.', covers });
    acceptIntentDoc(wiki, id);
    return id;
  });
  const edit = async (path: string, from: string, to: string) => {
    const file = join(root, path);
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll('\r\n', '\n').replace(from, to));
    const at = new Date(Date.now() + ++tick * 10_000);
    utimesSync(file, at, at);
    return (await pushAfterEdit(wiki, S, file)).text ?? '';
  };
  return { root, wiki, ids, edit };
}

const lineOf = (text: string) => /^Changed since a person last saw it.*$/m.exec(text)?.[0]?.replace(/^.*?\): /, '');

test('파일 연결이 stale이면 바뀐 심볼 이름을 대고, 여러 문서가 걸어도 파일마다 한 번만 적는다', async () => {
  const { edit } = await seeded([FILE], [FILE, `${FILE}#AuthService.login`]);
  const text = await edit(FILE, 'user.length > 0', 'user.length > 1');
  assert.equal(lineOf(text), `${FILE}: AuthService.login`, '바뀐 메서드만. 그것을 품은 클래스는 뺀다');
  assert.equal(text.match(/Changed since/g)!.length, 1);
});

test('심볼 연결만 stale이면 바뀐 곳을 따로 대지 않는다', async () => {
  const { edit } = await seeded([`${FILE}#AuthService.login`]);
  const text = await edit(FILE, 'user.length > 0', 'user.length > 1');
  assert.match(text, /AuthService\.login/);
  assert.equal(lineOf(text), undefined);
});

test('기준은 사람이 마지막으로 본 판이고 최근에 바뀐 것부터 적는다. 사람이 확인하면 그 판부터 다시 센다', async () => {
  const { wiki, ids, edit } = await seeded([FILE]);
  await edit(FILE, 'user.length > 0', 'user.length > 1');
  resolveStaleLinks(wiki, ids[0]!, { reviewer: 'ai', note: '확인함' });
  assert.equal(lineOf(await edit(FILE, 'return new AuthService();', 'return new AuthService()!;')), `${FILE}: createAuth, AuthService.login`, '아직 사람이 안 본 앞의 변경도 남는다');

  resolveStaleLinks(wiki, ids[0]!, { reviewer: 'ai', note: '확인함' });
  confirmAiResolutions(wiki, [{ docId: ids[0]!, target: FILE }]);
  assert.equal(lineOf(await edit(FILE, 'audit(): void {}', 'audit(): void { return; }')), `${FILE}: AuthService.audit`);
});

test('이름은 3개까지 적고 나머지는 수로, 이름 있는 선언 밖만 바뀌었으면 그렇다고 적는다', async () => {
  const { edit } = await seeded([FILE], ['src/util/helpers.ts']);
  const many = await edit(FILE, 'export default', 'export const a = 1;\nexport const b = 1;\nexport const c = 1;\nexport const d = 1;\nexport default');
  assert.match(lineOf(many)!, new RegExp(`^${FILE}: a, b, c … and 1 more$`));
  const outside = await edit('src/util/helpers.ts', '', '// 머리 주석\n');
  assert.equal(lineOf(outside), 'src/util/helpers.ts: outside named declarations, or removed');
});

test('파일을 한꺼번에 많이 바꿔도 max개까지만 견주고 나머지는 수만 센다', async () => {
  const { root, wiki, ids } = await seeded(['src/many/**'], ['src/**']);
  mkdirSync(join(root, 'src/many'));
  const files = [0, 1, 2, 3, 4].map(i => `src/many/f${i}.ts`);
  const put = (n: number) => files.forEach((f, i) => writeFileSync(join(root, f), `export const v${i} = ${n};\n`));
  put(1);
  writeFileSync(join(root, 'src/many/a.css'), 'a {}\n');
  await refreshWiki(wiki);
  for (const id of ids) resolveStaleLinks(wiki, id, { reviewer: 'human' });
  put(22);
  writeFileSync(join(root, 'src/many/a.css'), 'b {}\n');
  await refreshWiki(wiki);
  const links = [{ docId: ids[0]!, target: 'src/many/**' }, { docId: ids[1]!, target: 'src/**' }];
  const { parts, more } = changedParts(wiki.db, root, wiki.paths.reviews, links, [...files, 'src/many/a.css'], 2);
  assert.deepEqual(parts, [{ of: files[0], names: ['v0'] }, { of: files[1], names: ['v1'] }]);
  assert.equal(more, 3, '이름을 댈 수 없는 파일(CSS)은 세지 않는다');
});

test('구조 연결은 생기고 없어진 파일과 import를 대고, 응답 끝 회고에도 바뀐 곳이 실린다', async () => {
  const { root, wiki, edit } = await seeded(['structure:src/util/**']);
  const imported = await edit('src/util/helpers.ts', '', "import { readFileSync } from 'node:fs';\n");
  assert.equal(lineOf(imported), 'structure:src/util/**: +src/util/helpers.ts → node:fs');
  writeFileSync(join(root, 'src/util/new.ts'), "import { join } from 'node:path';\nexport const n = join('a');\n");
  await pushAfterEdit(wiki, S, join(root, 'src/util/new.ts'));
  assert.equal(lineOf(pushStop(wiki, S, false).text!), 'structure:src/util/**: +src/util/helpers.ts → node:fs, +src/util/new.ts', '새 파일의 import는 따로 대지 않는다');
});

test('검토 기록이 깨져 바뀐 곳을 못 구해도 응답 끝 회고는 그대로 나간다', async () => {
  const { wiki, ids, edit } = await seeded([FILE]);
  await edit(FILE, 'user.length > 0', 'user.length > 1');
  resolveStaleLinks(wiki, ids[0]!, { reviewer: 'ai', note: '확인함' });
  await edit(FILE, 'user.length > 1', 'user.length > 2');
  writeFileSync(wiki.paths.reviews, '<<<<<<< HEAD\n: [\n');
  const text = pushStop(wiki, S, false).text!;
  assert.match(text, /Links now stale: DEC-001/);
  assert.equal(lineOf(text), undefined);
});

test('검토 당시 내용이 담겨 있지 않으면 바뀐 곳 없이 지금처럼 알린다', async () => {
  const { wiki, edit } = await seeded([FILE]);
  wiki.db.run('DELETE FROM review_snapshots');
  const text = await edit(FILE, 'user.length > 0', 'user.length > 1');
  assert.match(text, /Rule 0/);
  assert.equal(lineOf(text), undefined);
});
