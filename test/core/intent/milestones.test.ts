import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  acceptIntentDoc,
  addUserRequest,
  confirmWikiMilestone,
  getBrief,
  getTodo,
  getWork,
  pushAfterShell,
  pushSessionStart,
  recordMilestoneProgress,
  refreshWiki,
  writeIntentDoc,
  type Wiki,
} from '../../../src/core/api.ts';
import { parseIntentDoc } from '../../../src/core/intent/parse.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const S = 'session-milestone';

function milestone(wiki: Wiki, title: string, extra: { order?: number; due?: string; progress?: 'planned' | 'active' } = {}, accept = true): string {
  const id = writeIntentDoc(wiki, { type: 'milestone', title, body: `## Goal\n\n${title} goal.\n\n## Done when\n\n- it works`, ...extra }).id;
  if (accept) acceptIntentDoc(wiki, id);
  return id;
}

const fileOf = (root: string, wiki: Wiki, id: string) =>
  readFileSync(join(root, wiki.db.get<{ path: string }>('SELECT path FROM intent_docs WHERE id = ?', id)!.path), 'utf8');

test('마일스톤 문서: order·due·progress를 읽고, 다른 종류에 적힌 그 필드와 틀린 값은 경고한다', () => {
  const ok = parseIntentDoc('ms.md', '---\nid: MS-001\ntype: milestone\nstatus: accepted\norder: 2\ndue: 2027-03-01\nprogress: active\n---\n# M\n');
  assert.deepEqual(ok.doc?.milestone, { order: 2, due: '2027-03-01', progress: 'active', doneAt: null });
  const bad = parseIntentDoc('ms2.md', '---\nid: MS-002\ntype: milestone\nstatus: accepted\ndue: soon\nprogress: halfway\n---\n# M\n');
  // 틀린 날짜는 다른 날짜 필드(decided_at 등)처럼 경고하고 적힌 대로 둔다. 틀린 진행은 예정으로 본다
  assert.deepEqual(bad.doc?.milestone, { order: null, due: 'soon', progress: 'planned', doneAt: null });
  assert.equal(bad.warnings.length, 2);
  const other = parseIntentDoc('d.md', '---\nid: DEC-001\ntype: decision\nstatus: accepted\norder: 1\n---\n# D\n');
  assert.equal(other.doc?.milestone, null);
  assert.deepEqual(other.warnings.filter(w => w.key === 'intent.warn.notForType').map(w => w.params['field']), ['order']);
});

test('마일스톤 제안: 승인이 필요하고, 마일스톤 아닌 문서의 order와 틀린 날짜·진행은 거절한다', () => {
  const { wiki } = setupFixtureWiki();
  const w = writeIntentDoc(wiki, { type: 'milestone', title: 'Beta', order: 1, due: '2027-01-31' });
  assert.match(w.id, /^MS-\d+$/);
  assert.equal(w.status, 'proposed');
  assert.throws(() => writeIntentDoc(wiki, { type: 'decision', title: 'X', order: 1 }), /milestone/i);
  assert.throws(() => writeIntentDoc(wiki, { type: 'milestone', title: 'X', due: '31/01/2027' }));
  assert.throws(() => writeIntentDoc(wiki, { type: 'milestone', title: 'X', progress: 'done' as 'active' }));
});

test('진행 기록: 예정이 진행 중이 되고, 완료는 제안(review)만 하며 사람이 확정하거나 이유와 함께 되돌린다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const id = milestone(wiki, 'Beta', { order: 1 });
  const now = new Date('2026-12-19T03:00:00Z');
  assert.equal(recordMilestoneProgress(wiki, id, { note: 'login screen done' }, now), 'active');
  assert.equal(recordMilestoneProgress(wiki, id, { note: 'all criteria met', done: true }, now), 'review');
  assert.equal((await getTodo(wiki)).milestones.map(m => m.id).join(), id, '검토 탭이 완료 확인을 보여준다');

  assert.equal(confirmWikiMilestone(wiki, id, false, 'perf not measured', now), 'active');
  assert.throws(() => confirmWikiMilestone(wiki, id, true, undefined, now), /review/i, '완료 제안이 없으면 확정할 수 없다');
  recordMilestoneProgress(wiki, id, { note: 'measured', done: true }, now);
  assert.equal(confirmWikiMilestone(wiki, id, true, undefined, now), 'done');
  assert.throws(() => recordMilestoneProgress(wiki, id, { note: 'more' }, now), /done/i);

  const text = fileOf(root, wiki, id);
  assert.match(text, /progress: done/);
  assert.match(text, /done_at: 2026-12-19/);
  const log = text.slice(text.lastIndexOf('## '));
  assert.equal(log.split('\n').filter(l => l.startsWith('- ')).length, 5, '진행·완료 제안·되돌림(이유)·완료 제안·확정이 한 절에 쌓인다');
  assert.match(log, /perf not measured/);
  assert.equal((await getTodo(wiki)).milestones.length, 0);
});

test('승인 전이거나 마일스톤이 아니면 진행을 기록할 수 없고, note는 비울 수 없다', () => {
  const { wiki } = setupFixtureWiki();
  const proposed = milestone(wiki, 'Later', {}, false);
  assert.throws(() => recordMilestoneProgress(wiki, proposed, { note: 'x' }), /accepted|approv/i);
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'D' }).id;
  acceptIntentDoc(wiki, dec);
  assert.throws(() => recordMilestoneProgress(wiki, dec, { note: 'x' }), /milestone/i);
  const id = milestone(wiki, 'Now');
  assert.throws(() => recordMilestoneProgress(wiki, id, { note: '  ' }));
});

test('작업 보기: 요청을 마일스톤 밑에 모으고(대체된 옛 ID도 새 마일스톤으로), 없는 마일스톤은 거절한다', async () => {
  const { wiki } = setupFixtureWiki();
  const old = milestone(wiki, 'Beta v1', { order: 2 });
  const first = milestone(wiki, 'Alpha', { order: 1 });
  const r1 = addUserRequest(wiki, 'make login', new Date(), old);
  addUserRequest(wiki, 'unrelated');
  assert.throws(() => addUserRequest(wiki, 'bad', new Date(), 'MS-999'), /MS-999/);
  const next = writeIntentDoc(wiki, { type: 'milestone', title: 'Beta v2', order: 2, supersedes: old }).id;
  acceptIntentDoc(wiki, next);
  recordMilestoneProgress(wiki, next, { note: 'started' });

  const work = await getWork(wiki);
  assert.deepEqual(work.milestones.map(m => [m.id, m.progress]), [[next, 'active'], [first, 'planned']], '진행 중이 먼저, 대체된 것은 빠진다');
  assert.deepEqual(work.milestones[0]!.requests.map(r => r.id), [r1.id]);
  assert.deepEqual(work.unlinked.map(r => r.text), ['unrelated']);
  assert.equal((await getTodo(wiki) as unknown as Record<string, unknown>)['requests'], undefined, '요청은 검토 탭에서 빠졌다');
});

test('brief: 진행 중인 마일스톤을, 없으면 다음 예정 하나를 넣는다', async () => {
  const { wiki } = setupFixtureWiki();
  const a = milestone(wiki, 'Alpha', { order: 1, due: '2027-02-01' });
  const b = milestone(wiki, 'Beta', { order: 2 });
  let text = (await getBrief(wiki, { source: 'api' })).text;
  assert.match(text, /## Next milestone/);
  assert.match(text, new RegExp(`${a} \\[planned · due 2027-02-01\\] Alpha`));
  assert.doesNotMatch(text, new RegExp(b));
  recordMilestoneProgress(wiki, b, { note: 'started' });
  text = (await getBrief(wiki, { source: 'api' })).text;
  assert.match(text, /## Current milestones/);
  assert.match(text, new RegExp(`${b} \\[in progress\\] Beta`));
  assert.doesNotMatch(text, new RegExp(`${a} `));
});

const hasGit = spawnSync('git', ['--version']).status === 0;
const git = (root: string, ...args: string[]) =>
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, encoding: 'utf8' });

test('커밋 알림: 세션 중 새 커밋이 생기면 지금 마일스톤의 진행을 묻고(막지 않음), 같은 커밋은 다시 알리지 않는다', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = setupFixtureWiki();
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  await refreshWiki(wiki);
  await pushSessionStart(wiki, S);
  assert.equal((await pushAfterShell(wiki, S)).kind, 'none', '커밋이 없으면 알릴 것이 없다');

  writeFileSync(join(root, 'README.md'), '# changed\n');
  git(root, 'commit', '-qam', 'docs: readme');
  assert.equal((await pushAfterShell(wiki, S)).kind, 'none', '승인된 마일스톤이 없으면 알리지 않는다');

  const id = milestone(wiki, 'Alpha', { order: 1 });
  writeFileSync(join(root, 'README.md'), '# changed again\n');
  git(root, 'commit', '-qam', 'feat: alpha part');
  const notice = await pushAfterShell(wiki, S);
  assert.equal(notice.kind, 'notice');
  assert.match(notice.text!, /feat: alpha part/);
  assert.doesNotMatch(notice.text!, /docs: readme/, '이미 지나간 커밋은 다시 넣지 않는다');
  assert.match(notice.text!, new RegExp(`${id} \\[planned\\] Alpha`));
  assert.match(notice.text!, /wiki_milestone/);
  assert.equal((await pushAfterShell(wiki, S)).kind, 'none');
});
