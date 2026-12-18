import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getResolutionDiff, getReviewDiff, reopenAiResolutions, refreshWiki, resolveStaleLinks, writeIntentDoc } from '../../../src/core/api.ts';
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
