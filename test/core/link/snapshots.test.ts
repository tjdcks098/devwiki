import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, confirmAiResolutions, getResolutionDiff, getReviewDiff, reopenAiResolutions, refreshWiki, resolveStaleLinks, writeIntentDoc } from '../../../src/core/api.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const NOW = new Date(2026, 11, 18, 10, 0, 0);
const hasGit = spawnSync('git', ['--version']).status === 0;

async function seeded(covers: string[]) {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki, { now: NOW });
  const doc = writeIntentDoc(wiki, { type: 'decision', title: '결정', body: '본문', covers }, NOW);
  acceptIntentDoc(wiki, doc.id, NOW);
  await refreshWiki(wiki, { now: NOW });
  return { root, wiki, id: doc.id };
}

const append = (root: string, path: string, text: string) => writeFileSync(join(root, path), readFileSync(join(root, path), 'utf8') + text);

test('심볼 연결의 비교는 그 심볼의 줄 범위를 두 판에서 따로 알린다', async () => {
  const { root, wiki, id } = await seeded(['src/types.ts#User']);
  const file = join(root, 'src/types.ts');
  writeFileSync(file, `export type First = 1;\n${readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace('  name: string;\n', '  name: string;\n  email: string;\n')}`);
  await refreshWiki(wiki, { now: NOW });
  const f = (await getReviewDiff(wiki, id, 'src/types.ts#User')).files[0]!;
  const cut = (text: string | null, ranges: [number, number][]) => ranges.map(r => text!.replace(/\r\n/g, '\n').split('\n').slice(r[0] - 1, r[1]).join('\n')).join('\n');
  assert.equal(f.focus?.symbol, 'User');
  assert.match(cut(f.before, f.focus!.before), /^export interface User \{[^]*\}$/);
  assert.match(cut(f.after, f.focus!.after), /^export interface User \{[^]*email: string;[^]*\}$/, '앞에 줄이 늘어도 바뀐 뒤의 자리를 맞춘다');
});

test('이름이 같은 정의가 떨어져 있으면 정의마다의 범위만 준다 (사이에 낀 다른 함수는 들지 않는다)', async () => {
  const { root, wiki } = setupFixtureWiki();
  const file = join(root, 'src/size.ts');
  writeFileSync(file, 'function size(a: string): number;\nfunction size(a: number): number;\nfunction size(a: unknown) {\n  return 1;\n}\nconst between = 1;\n');
  await refreshWiki(wiki, { now: NOW });
  const doc = writeIntentDoc(wiki, { type: 'decision', title: '크기', body: '본문', covers: ['src/size.ts#size'] }, NOW);
  acceptIntentDoc(wiki, doc.id, NOW);
  await refreshWiki(wiki, { now: NOW });
  writeFileSync(file, 'function size(a: string): number;\nconst between = 2;\nfunction size(a: number): number;\nfunction size(a: unknown) {\n  return 2;\n}\n');
  await refreshWiki(wiki, { now: NOW });
  const f = (await getReviewDiff(wiki, doc.id, 'src/size.ts#size')).files[0]!;
  assert.ok(f.focus!.after.every(([from, to]) => from > 2 || to < 2), '둘째 줄(between)은 범위에 없다');
  assert.ok(f.focus!.after.some(([from, to]) => from <= 5 && to >= 5));
});

test('검토 뒤 바뀐 내용: ok일 때 담아 둔 내용과 지금 파일을 비교하고, 다시 검토하면 새 기준이 된다', async () => {
  const { root, wiki, id } = await seeded(['src/types.ts', 'src/util/**']);
  append(root, 'src/types.ts', 'export type Added = 1;\n');
  writeFileSync(join(root, 'src/util/new.ts'), 'export const n = 1;\n');
  await refreshWiki(wiki, { now: NOW });

  const file = await getReviewDiff(wiki, id, 'src/types.ts');
  assert.equal(file.base, 'snapshot');
  assert.equal(file.files.length, 1);
  assert.equal(file.files[0]!.change, 'changed');
  assert.ok(!file.files[0]!.before!.includes('Added') && file.files[0]!.after!.includes('Added'));

  const glob = await getReviewDiff(wiki, id, 'src/util/**');
  assert.deepEqual(glob.files.map(f => [f.path, f.change]), [['src/util/new.ts', 'added']], '그대로인 파일은 빼고 새 파일만');

  resolveStaleLinks(wiki, id, { reviewer: 'human' }, NOW);
  await refreshWiki(wiki, { now: NOW });
  append(root, 'src/types.ts', 'export type Again = 2;\n');
  await refreshWiki(wiki, { now: NOW });
  const again = await getReviewDiff(wiki, id, 'src/types.ts');
  assert.ok(again.files[0]!.before!.includes('Added') && !again.files[0]!.before!.includes('Again'), '해소한 시점 내용이 새 기준');
  assert.equal(again.reviewedBy, 'human');

  await assert.rejects(getReviewDiff(wiki, id, 'nope.ts'), /nope\.ts/);
});

test('담아 둔 내용이 없으면 파일 연결은 git 기록에서 검토 당시 판을 찾는다', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki, id } = await seeded(['src/types.ts', 'src/util/**']);
  const g = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root });
  g('init', '-q');
  g('add', '-A');
  g('commit', '-qm', 'base');
  append(root, 'src/types.ts', 'export type Later = 3;\n');
  append(root, 'src/util/helpers.ts', '// later\n');
  // 인덱스를 새로 만든 것처럼 담아 둔 내용을 지운다
  wiki.db.run('DELETE FROM review_snapshots');
  wiki.db.run('DELETE FROM snapshot_texts');
  await refreshWiki(wiki, { now: NOW });

  const file = await getReviewDiff(wiki, id, 'src/types.ts');
  assert.equal(file.base, 'git');
  assert.ok(file.files[0]!.after!.includes('Later') && !file.files[0]!.before!.includes('Later'));
  const glob = await getReviewDiff(wiki, id, 'src/util/**');
  assert.equal(glob.base, null, 'glob은 git에서 되짚지 않는다');
  rmSync(join(root, '.git'), { recursive: true, force: true });
});

test('해소 근거: AI가 해소한 판과 해소 직전 검토한 판을 비교하고, 해소 뒤 코드가 또 바뀌어도 근거는 그대로다', async () => {
  const { root, wiki, id } = await seeded(['src/types.ts', 'src/util/**']);
  const none = (await getResolutionDiff(wiki, id, 'src/types.ts'));
  assert.equal(none.base, null, '해소한 적 없으면 근거 없음');

  append(root, 'src/types.ts', 'export type Fixed = 1;\n');
  writeFileSync(join(root, 'src/util/new.ts'), 'export const n = 1;\n');
  await refreshWiki(wiki, { now: NOW });
  resolveStaleLinks(wiki, id, { reviewer: 'ai', note: '확인함' }, NOW);
  append(root, 'src/types.ts', 'export type After = 2;\n');
  await refreshWiki(wiki, { now: NOW });

  const file = (await getResolutionDiff(wiki, id, 'src/types.ts'));
  assert.equal(file.base, 'snapshot');
  assert.equal(file.note, '확인함');
  const f = file.files[0]!;
  assert.ok(!f.before!.includes('Fixed') && f.after!.includes('Fixed'), '해소 전 → 해소한 판');
  assert.ok(!f.after!.includes('After'), '해소 뒤 바뀐 것은 근거에 넣지 않는다');
  assert.deepEqual(f.symbols?.added.map(x => x.name), ['Fixed'], '근거에도 바뀐 심볼 요약');
  const glob = (await getResolutionDiff(wiki, id, 'src/util/**'));
  assert.deepEqual(glob.files.map(x => [x.path, x.change]), [['src/util/new.ts', 'added']]);

  // 되돌리면 그 해소의 근거 기록과 해소 전 판도 정리된다
  reopenAiResolutions(wiki, [{ docId: id, target: 'src/types.ts' }], NOW);
  await refreshWiki(wiki, { now: NOW });
  assert.equal((await getResolutionDiff(wiki, id, 'src/types.ts')).base, null);
  assert.equal((await getReviewDiff(wiki, id, 'src/types.ts')).reopened, true, '비교할 판이 없는 까닭을 화면이 바로 적을 수 있다');
});

test('AI가 확인받지 않은 자기 해소를 다시 해소하면 근거는 사람이 마지막으로 본 판부터다. 사람이 확인하면 그 판부터 새로 잡는다 (DEC-187)', async () => {
  const { root, wiki, id } = await seeded(['src/types.ts']);
  const change = async (line: string, reviewer: 'ai' | 'human' = 'ai') => {
    append(root, 'src/types.ts', line);
    await refreshWiki(wiki, { now: NOW });
    resolveStaleLinks(wiki, id, { reviewer, note: '확인함' }, NOW);
    // 스냅샷 정리가 앞쪽 판을 지우지 않는지도 함께 본다
    await refreshWiki(wiki, { now: NOW });
    return (await getResolutionDiff(wiki, id, 'src/types.ts')).files[0]!;
  };
  await change('export type First = 1;\n');
  await change('export type Second = 1;\n');
  const third = await change('export type Third = 1;\n');
  assert.ok(!third.before!.includes('First'), '첫 해소의 변경도 근거에 남는다');
  assert.ok(['First', 'Second', 'Third'].every(n => third.after!.includes(n)));

  confirmAiResolutions(wiki, [{ docId: id, target: 'src/types.ts' }], NOW);
  const fourth = await change('export type Fourth = 1;\n');
  assert.ok(fourth.before!.includes('Third') && !fourth.before!.includes('Fourth'), '확인한 판이 새 앞쪽 판');

  await change('export type ByHuman = 1;\n', 'human');
  const after = await change('export type Last = 1;\n');
  assert.ok(after.before!.includes('ByHuman') && !after.before!.includes('Last'), '사람이 해소한 판도 새 앞쪽 판');
});

test('이어받을 앞쪽 판의 내용이 없으면 이번 변경이라도 보이고, 앞선 변경이 빠졌다고 알린다', async () => {
  const { root, wiki, id } = await seeded(['src/types.ts#User']);
  const target = 'src/types.ts#User';
  const file = join(root, 'src/types.ts');
  const change = async (from: string, to: string) => {
    const text = readFileSync(file, 'utf8');
    assert.ok(text.includes(from), from);
    writeFileSync(file, text.replace(from, to));
    await refreshWiki(wiki, { now: NOW });
  };
  const resolve = async () => {
    resolveStaleLinks(wiki, id, { reviewer: 'ai', note: '확인함' }, NOW);
    await refreshWiki(wiki, { now: NOW });
    return getResolutionDiff(wiki, id, target);
  };
  const open = /(interface User \{)/.exec(readFileSync(file, 'utf8'))![1]!;
  await change(open, `${open}\n  one: number;`);
  // 다른 PC에서 받은 저장소처럼 앞쪽 판을 담아 둔 것이 없다
  wiki.db.run('DELETE FROM review_snapshots');
  assert.equal((await resolve()).base, null, '첫 해소의 앞쪽 판은 찾을 수 없다');

  await change('  one: number;', '  one: number;\n  two: number;');
  const second = await resolve();
  assert.equal(second.base, 'snapshot');
  assert.equal(second.partial, true, '앞선 변경이 빠졌다고 알린다');
  assert.ok(second.files[0]!.before!.includes('one') && second.files[0]!.after!.includes('two'));

  await change('  two: number;', '  two: number;\n  three: number;');
  const third = await resolve();
  assert.equal(third.partial, true, '빠진 것은 사람이 확인할 때까지 빠져 있다');
  assert.ok(!third.files[0]!.before!.includes('two'), '찾을 수 있는 앞쪽 판부터 견준다');

  confirmAiResolutions(wiki, [{ docId: id, target }], NOW);
  await change('  three: number;', '  three: number;\n  four: number;');
  const fourth = await resolve();
  assert.equal(fourth.partial, undefined);
  assert.ok(fourth.files[0]!.before!.includes('three'));
});

test('autocrlf로 작업 트리가 CRLF여도 git 기록에서 검토 당시 판을 찾는다', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = setupFixtureWiki();
  const file = join(root, 'src/types.ts');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/\r?\n/g, '\r\n'));
  await refreshWiki(wiki, { now: NOW });
  const doc = writeIntentDoc(wiki, { type: 'decision', title: '결정', body: '본문', covers: ['src/types.ts'] }, NOW);
  acceptIntentDoc(wiki, doc.id, NOW);
  await refreshWiki(wiki, { now: NOW });
  const g = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=true', ...args], { cwd: root });
  g('init', '-q');
  g('add', '-A');
  g('commit', '-qm', 'base');
  append(root, 'src/types.ts', 'export type Later = 3;\r\n');
  wiki.db.run('DELETE FROM review_snapshots');
  wiki.db.run('DELETE FROM snapshot_texts');
  await refreshWiki(wiki, { now: NOW });

  const diff = await getReviewDiff(wiki, doc.id, 'src/types.ts');
  assert.equal(diff.base, 'git', 'git에는 LF로 담겼어도 CRLF로 맞춰 찾는다');
  assert.ok(!diff.files[0]!.before!.includes('Later') && diff.files[0]!.after!.includes('Later'));
});
