import assert from 'node:assert/strict';
import { readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  acceptIntentDoc,
  acceptLinkProposal,
  getTodo,
  listLinkProposals,
  proposeLinkChange,
  refreshWiki,
  rejectLinkProposal,
  revertApprovalEdit,
  writeIntentDoc,
} from '../../../src/core/api.ts';
import { DevWikiError } from '../../../src/core/errors.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const NOW = new Date(2026, 11, 19, 10, 0, 0);
const isError = (key: string) => (e: unknown) => e instanceof DevWikiError && e.key === key;

function rewrite(path: string, content: string) {
  writeFileSync(path, content);
  const t = new Date(Date.now() + 10_000);
  utimesSync(path, t, t);
}

async function acceptedDecision() {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki, { now: NOW });
  const dec = writeIntentDoc(wiki, { type: 'decision', title: '인증', body: '토큰을 검증한다.', covers: ['src/auth/**'], strength: 'must' }, NOW);
  const { path } = acceptIntentDoc(wiki, dec.id, NOW);
  await refreshWiki(wiki, { now: NOW });
  return { root, wiki, id: dec.id, file: join(root, path) };
}

test('승인된 결정의 연결 변경은 제안으로 담기고, 사람이 승인하면 covers가 바뀌되 승인 뒤 바뀐 문서로 오르지 않는다', async () => {
  const { wiki, id, file } = await acceptedDecision();
  const r = proposeLinkChange(wiki, { doc: id, add: ['src/types.ts'], remove: ['src/auth/**'], reason: '인증 타입으로 옮김' }, NOW);
  assert.equal(r.status, 'proposed');
  assert.equal(r.proposalId, 'LINK-001');
  assert.doesNotMatch(readFileSync(file, 'utf8'), /src\/types\.ts/, '승인 전에는 파일을 바꾸지 않는다');

  const [p] = (await getTodo(wiki)).links;
  assert.deepEqual([p?.id, p?.add, p?.remove, p?.stale], ['LINK-001', ['src/types.ts'], ['src/auth/**'], false]);

  acceptLinkProposal(wiki, 'LINK-001', NOW);
  const text = readFileSync(file, 'utf8');
  assert.match(text, /src\/types\.ts/);
  assert.doesNotMatch(text, /src\/auth/);
  const todo = await getTodo(wiki);
  assert.deepEqual(todo.links, []);
  assert.deepEqual(todo.edited, [], '승인한 연결 변경은 기준점을 옮긴다');
  assert.ok(todo.stale.every(l => l.docId !== id));
});

test('주제 페이지는 바로 반영하고, 이미 있는 대상은 건너뛰고, 없는 대상을 빼면 오류다', async () => {
  const { wiki } = await acceptedDecision();
  const topic = writeIntentDoc(wiki, { type: 'topic', title: '인증 흐름', body: '설명', covers: ['src/types.ts'] }, NOW);
  const r = proposeLinkChange(wiki, { doc: topic.id, add: ['src/types.ts', 'src/auth/**'], reason: '인증 코드도 설명함' }, NOW);
  assert.equal(r.status, 'applied');
  assert.deepEqual(r.added, ['src/auth/**']);
  assert.deepEqual(r.skipped, ['src/types.ts']);
  assert.throws(() => proposeLinkChange(wiki, { doc: topic.id, remove: ['src/nope.ts'], reason: 'x' }, NOW), isError('links.notCovered'));
  assert.throws(() => proposeLinkChange(wiki, { doc: topic.id, add: ['src/types.ts'], reason: 'x' }, NOW), isError('links.nothing'));
  assert.throws(() => proposeLinkChange(wiki, { doc: topic.id, add: ['src/x.ts'], reason: ' ' }, NOW), isError('links.noReason'));
});

test('covers를 직접 고치면 승인 뒤 바뀐 문서로 오르고, 되돌리면 승인 때 covers로 돌아간다', async () => {
  const { wiki, id, file } = await acceptedDecision();
  rewrite(file, readFileSync(file, 'utf8').replace('src/auth/**', 'src/**'));
  await refreshWiki(wiki, { now: NOW });
  const [edited] = (await getTodo(wiki)).edited;
  assert.equal(edited?.docId, id);
  assert.deepEqual([edited?.before?.covers, edited?.after.covers], [['src/auth/**'], ['src/**']]);

  // 확인하지 않은 직접 수정이 있으면 연결 제안을 승인하지 않는다 (그 수정이 기준점에 묻히지 않게)
  proposeLinkChange(wiki, { doc: id, add: ['src/types.ts'], reason: '타입' }, NOW);
  assert.throws(() => acceptLinkProposal(wiki, 'LINK-001', NOW), isError('links.pendingEdit'));

  revertApprovalEdit(wiki, id, NOW);
  assert.match(readFileSync(file, 'utf8'), /src\/auth\/\*\*/);
  assert.deepEqual((await getTodo(wiki)).edited, []);
  rejectLinkProposal(wiki, 'LINK-001', '필요 없음', NOW);
  assert.deepEqual(listLinkProposals(wiki), []);
});
