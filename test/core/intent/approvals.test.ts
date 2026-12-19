import assert from 'node:assert/strict';
import { readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  acceptIntentDoc,
  confirmApprovalEdit,
  getTodo,
  humanReconfirm,
  refreshWiki,
  revertApprovalEdit,
  writeIntentDoc,
} from '../../../src/core/api.ts';
import { DevWikiError } from '../../../src/core/errors.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const NOW = new Date(2026, 11, 19, 10, 0, 0);

function rewrite(path: string, content: string) {
  writeFileSync(path, content);
  const t = new Date(Date.now() + 10_000);
  utimesSync(path, t, t);
}

async function accepted() {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki, { now: NOW });
  const dec = writeIntentDoc(wiki, { type: 'decision', title: '인증은 필수다', body: '토큰을 검증한다.', strength: 'must' }, NOW);
  const { path } = acceptIntentDoc(wiki, dec.id, NOW);
  await refreshWiki(wiki, { now: NOW });
  return { root, wiki, id: dec.id, file: join(root, path) };
}

test('승인한 문서의 본문을 직접 고치면 검토 탭에 승인 때와의 차이로 올라간다', async () => {
  const { wiki, id, file } = await accepted();
  assert.deepEqual((await getTodo(wiki)).edited, []);
  rewrite(file, readFileSync(file, 'utf8').replace('토큰을 검증한다.', '토큰은 선택이다.'));
  await refreshWiki(wiki, { now: NOW });
  const [edited] = (await getTodo(wiki)).edited;
  assert.equal(edited?.docId, id);
  assert.match(edited!.before!.body, /토큰을 검증한다\./);
  assert.match(edited!.after.body, /토큰은 선택이다\./);

  confirmApprovalEdit(wiki, id, NOW);
  assert.deepEqual((await getTodo(wiki)).edited, [], '받아들이면 새 기준점이 된다');
  assert.throws(() => confirmApprovalEdit(wiki, id, NOW), (e: unknown) => e instanceof DevWikiError && e.key === 'approvals.notChanged');
});

test('되돌리면 제목·본문이 승인 때로 돌아가고, frontmatter의 다른 값은 지금 것을 둔다', async () => {
  const { wiki, id, file } = await accepted();
  rewrite(file, readFileSync(file, 'utf8').replace('title: 인증은 필수다', 'title: 인증은 선택이다').replace('토큰을 검증한다.', '검증하지 않는다.'));
  await refreshWiki(wiki, { now: NOW });
  assert.equal((await getTodo(wiki)).edited.length, 1);
  revertApprovalEdit(wiki, id, NOW);
  const text = readFileSync(file, 'utf8');
  assert.match(text, /title: 인증은 필수다/);
  assert.match(text, /토큰을 검증한다\./);
  assert.match(text, /status: accepted/);
  assert.deepEqual((await getTodo(wiki)).edited, []);
});

test('프로그램이 덧붙인 재확인 기록과 승인으로 바뀐 비전은 직접 수정으로 보지 않는다', async () => {
  const { wiki, id } = await accepted();
  humanReconfirm(wiki, id, { action: 'keep', note: '그대로' }, NOW);
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual((await getTodo(wiki)).edited, [], '재확인 기록 절은 비교에서 뺀다');

  acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'vision', title: '첫 비전', body: '옛 본문' }, NOW).id, NOW);
  acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'vision', title: '새 비전', body: '새 본문' }, NOW).id, NOW);
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual((await getTodo(wiki)).edited, [], '개정 승인은 기준점을 새로 잡는다');
});

test('covers를 넣기 전(판 없음)의 기준점은 문서가 그대로면 조용히 새 판으로 다시 잡는다', async () => {
  const { wiki, id } = await accepted();
  const { createHash } = await import('node:crypto');
  const old = createHash('sha256').update('인증은 필수다\n# 인증은 필수다\n\n토큰을 검증한다.').digest('hex').slice(0, 16);
  writeFileSync(wiki.paths.approvals, `${id}:\n  hash: ${old}\n  at: 2026-12-01\n`);
  writeIntentDoc(wiki, { type: 'topic', title: '다른 문서', body: '동기화를 일으킨다' }, NOW);
  assert.deepEqual((await getTodo(wiki)).edited, [], '판이 바뀌었다고 바뀐 문서로 오르지 않는다');
  const text = readFileSync(wiki.paths.approvals, 'utf8');
  assert.match(text, /v: 2/);
  assert.match(text, /at: 2026-12-01/, '기준점을 잡은 날은 그대로 둔다');
});
