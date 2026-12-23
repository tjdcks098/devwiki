import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  acceptIntentDoc,
  getBrief,
  getFileContext,
  getReconfirm,
  getTriageBatch,
  humanReconfirm,
  pushStop,
  recordReconfirm,
  refreshWiki,
  rejectIntentDoc,
  submitWikiTriage,
  syncIntentDocs,
  writeIntentDoc,
  type Wiki,
} from '../../../src/core/api.ts';
import { appendLog } from '../../../src/core/intent/doclog.ts';
import { parseIntentDoc, updateFrontmatter } from '../../../src/core/intent/parse.ts';
import { localDate } from '../../../src/core/time.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const pathOf = (wiki: Wiki, id: string) => wiki.db.get<{ path: string }>('SELECT path FROM intent_docs WHERE id = ?', id)!.path;
const fileOf = (root: string, wiki: Wiki, id: string) => readFileSync(join(root, pathOf(wiki, id)), 'utf8');
const statusOf = (wiki: Wiki, id: string) => wiki.db.get<{ status: string }>('SELECT status FROM intent_docs WHERE id = ?', id)!.status;

/** 승인된 결정을 만들고, 결정일과 확인일(승인할 때 승인일로 채워진다)을 과거로 돌린다 */
function decision(root: string, wiki: Wiki, title: string, decidedAt: string, extra: { strength?: 'must' | 'should'; covers?: string[] } = {}): string {
  const id = writeIntentDoc(wiki, { type: 'decision', title, body: `## Decision\n\n${title}.`, covers: extra.covers ?? [], ...(extra.strength && { strength: extra.strength }) }).id;
  acceptIntentDoc(wiki, id);
  const file = join(root, pathOf(wiki, id));
  writeFileSync(file, updateFrontmatter(readFileSync(file, 'utf8'), { decided_at: decidedAt, last_confirmed: decidedAt }));
  // 같은 길이로 같은 시각 단위(Windows는 수 ms) 안에 고친 파일은 문서 지문(크기·수정 시각)이 같아 다시 읽히지 않는다. 시각을 옮겨 둔다
  utimesSync(file, new Date(), new Date(Date.now() - 60_000));
  syncIntentDocs(wiki);
  return id;
}

test('폐기 상태와 새 영역 적용 기록을 읽고, 폐기된 결정은 covers 없음 경고에서 빠진다', () => {
  const retired = parseIntentDoc('d.md', '---\nid: DEC-001\ntype: decision\nstatus: retired\nretired_reason: old\n---\n# D\n');
  assert.equal(retired.doc?.status, 'retired');
  assert.equal(retired.warnings.length, 0);
  const area = parseIntentDoc('d2.md', '---\nid: DEC-002\ntype: decision\nstatus: accepted\ncovers: []\napplicability:\n  - { area: src/billing/, applies: false, reason: legacy, at: 2026-12-19 }\n  - { area: x }\n---\n# D\n');
  assert.deepEqual(area.doc?.applicability, [{ area: 'src/billing', applies: false, reason: 'legacy', at: '2026-12-19' }]);
  assert.equal(area.warnings.filter(w => w.params['field'] === 'applicability').length, 1, '틀린 항목은 경고하고 뺀다');
  const topic = parseIntentDoc('t.md', '---\nid: TOPIC-001\ntype: topic\nstatus: accepted\ncovers: []\napplicability: []\n---\n# T\n');
  assert.equal(topic.warnings.filter(w => w.key === 'intent.warn.notForType').length, 1);
});

test('기록 절: 없으면 만들고, 있으면 그 절 끝(다음 절 앞)에 더한다', () => {
  const a = appendLog('# T\n\nbody\n', 'Log', '- one');
  assert.equal(a, '# T\n\nbody\n\n## Log\n\n- one\n');
  assert.equal(appendLog(a, 'Log', '- two'), '# T\n\nbody\n\n## Log\n\n- one\n- two\n');
  assert.equal(appendLog('# T\n\n## Log\n\n- one\n\n## After\n\nx\n', 'Log', '- two'), '# T\n\n## Log\n\n- one\n- two\n\n## After\n\nx\n');
  // git의 core.autocrlf가 CRLF로 풀어 놓은 문서. 머리만 LF로 다시 쓴 뒤에 불려 줄 끝이 섞여 있다
  assert.equal(appendLog('---\nid: x\n---\n\r\n# T\r\n\r\n## Log\r\n\r\n- one\r\n', 'Log', '- two'), '---\r\nid: x\r\n---\r\n\r\n# T\r\n\r\n## Log\r\n\r\n- one\r\n- two\r\n');
});

test('안 쓰인 결정: 주기가 지나면 AI 선별 후보가 되고, 고른 것만 재확인함으로 가며, must를 세 번 고르지 않으면 사람에게 올린다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const now = new Date();
  const today = localDate(now);
  const a = decision(root, wiki, 'Use REST', '2026-09-01');
  const b = decision(root, wiki, 'Keep sessions in memory', '2026-09-01', { strength: 'must' });
  const used = decision(root, wiki, 'Log every call', '2026-09-01');
  decision(root, wiki, 'Fresh one', today);
  // 최근 파일 문맥으로 붙은 결정은 쓰인 것이라 주기적으로 묻지 않는다
  appendFileSync(wiki.paths.usageLog, `${JSON.stringify({ ts: now.toISOString(), type: 'push', event: 'read', action: 'attach', docs: [used] })}\n`);

  assert.deepEqual(getReconfirm(wiki, now).triage.count, 2);
  const batch = getTriageBatch(wiki, now)!;
  assert.match(batch, new RegExp(`- ${a} \\[should`));
  assert.match(batch, new RegExp(`- ${b} \\[must`));
  assert.doesNotMatch(batch, new RegExp(`${used} `));
  assert.match(batch, /wiki_reconfirm_triage/);
  assert.match((await getBrief(wiki, { source: 'test' })).text, /2 decisions await reconfirmation screening/);

  // 주기가 지난 지 7일이 넘었으면 응답 끝에서 한 번 막고, 7일 안에는 다시 막지 않는다
  const stop = pushStop(wiki, 'sess-rc', false, now);
  assert.equal(stop.kind, 'block');
  assert.match(stop.text!, /wiki_reconfirm_triage/);
  assert.equal(pushStop(wiki, 'sess-rc', false, now).kind, 'none');

  assert.throws(() => submitWikiTriage(wiki, [a], [{ id: a, reason: ' ' }], now), /reason/i);
  const first = submitWikiTriage(wiki, [a, b], [{ id: a, reason: 'we moved to gRPC in recent commits' }], now);
  assert.deepEqual(first, { picked: 1, floor: [] });
  let view = getReconfirm(wiki, now);
  assert.deepEqual(view.queue.map(q => [q.doc, q.trigger, q.by]), [[a, 'triage', 'ai']]);
  assert.equal(view.triage.count, 0, '고르지 않은 것도 이번 주기에는 다시 묻지 않는다');
  assert.match((await getBrief(wiki, { source: 'test' })).text, new RegExp(`${a} AI screening: we moved to gRPC`));

  submitWikiTriage(wiki, [b], [], now);
  assert.deepEqual(submitWikiTriage(wiki, [b], [], now).floor, [b], 'must를 연속 세 번 고르지 않으면 사람에게 올린다');
  view = getReconfirm(wiki, now);
  assert.deepEqual(view.queue.map(q => [q.doc, q.trigger]), [[a, 'triage'], [b, 'floor']]);

  // 사람: 유지는 확인일을 바꾸고 기록 절에 남긴다
  humanReconfirm(wiki, a, { action: 'keep', note: 'still REST for public API' }, now);
  const textA = fileOf(root, wiki, a);
  assert.match(textA, new RegExp(`last_confirmed: ${today}`));
  assert.match(textA, /## Reconfirmation log\n\n- .*kept \(user\) — still REST for public API/);
  // 수정 요청은 대체 결정을 승인하거나 유지로 답할 때까지 brief에 남는다
  humanReconfirm(wiki, b, { action: 'revise', reason: 'use Redis' }, now);
  assert.match((await getBrief(wiki, { source: 'test' })).text, new RegExp(`${b} the user asked to revise it: use Redis`));
  // 대체 제안이 올라오면 사람 차례라 brief에서 빠지고, 재확인함에는 그 제안이 붙는다. 거절하면 다시 AI에게 넘어간다
  const next = writeIntentDoc(wiki, { type: 'decision', title: 'Redis sessions', supersedes: b, body: 'Use Redis.' }).id;
  await refreshWiki(wiki);
  assert.deepEqual(getReconfirm(wiki).queue.find(q => q.doc === b)?.proposal, { id: next, title: 'Redis sessions' });
  assert.doesNotMatch((await getBrief(wiki, { source: 'test' })).text, new RegExp(`${b} the user asked`));
  rejectIntentDoc(wiki, next, 'not now');
  assert.match((await getBrief(wiki, { source: 'test' })).text, new RegExp(`${b} the user asked to revise it: use Redis`));
  // 요청보다 먼저 올라와 있던 제안은 그 요청에 답한 것이 아니다. 요청은 AI에게 가고, 그 뒤에 올린 제안만 답으로 친다
  const early = writeIntentDoc(wiki, { type: 'decision', title: 'Early draft', supersedes: b, body: 'Draft.' }).id;
  await refreshWiki(wiki);
  humanReconfirm(wiki, b, { action: 'revise', reason: 'set the expiry too' }, now);
  assert.equal(getReconfirm(wiki).queue.find(q => q.doc === b)?.proposal, undefined);
  assert.match((await getBrief(wiki, { source: 'test' })).text, new RegExp(`${b} the user asked to revise it: set the expiry too`));
  const answer = writeIntentDoc(wiki, { type: 'decision', title: 'With expiry', supersedes: b, body: 'Expiry too.' }).id;
  await refreshWiki(wiki);
  assert.equal(getReconfirm(wiki).queue.find(q => q.doc === b)?.proposal?.id, answer);
  assert.doesNotMatch(readFileSync(join(wiki.paths.dir, 'reconfirm.yaml'), 'utf8'), /[&*]a1/, 'yaml 별칭으로 적지 않는다');
  for (const p of [early, answer]) rejectIntentDoc(wiki, p, 'not now');
  // 폐기는 이유가 필수이고, 효력이 끝나 재확인함에서 빠진다
  assert.throws(() => humanReconfirm(wiki, b, { action: 'retire', reason: '' }, now), /reason/i);
  humanReconfirm(wiki, b, { action: 'retire', reason: 'sessions are gone' }, now);
  assert.equal(statusOf(wiki, b), 'retired');
  assert.match(fileOf(root, wiki, b), /retired_reason: sessions are gone/);
  assert.deepEqual(getReconfirm(wiki, now).queue, []);
  assert.throws(() => humanReconfirm(wiki, b, { action: 'keep' }, now), /notLifecycle/);
});

test('AI 기록: 유지는 바로 확인일을 바꾸고 사람이 확인하거나 되돌리며, raise는 재확인함에 올린다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const now = new Date();
  const id = decision(root, wiki, 'Use REST', '2026-09-01');
  assert.throws(() => recordReconfirm(wiki, id, 'keep', '  ', undefined, now), /note/i);
  assert.throws(() => recordReconfirm(wiki, id, 'applies', 'x', undefined, now), /area/i);

  recordReconfirm(wiki, id, 'keep', 'user said keep', undefined, now);
  assert.match(fileOf(root, wiki, id), new RegExp(`last_confirmed: ${localDate(now)}`));
  assert.deepEqual(getReconfirm(wiki, now).ai.map(r => [r.doc, r.action, r.note]), [[id, 'keep', 'user said keep']]);
  humanReconfirm(wiki, id, { action: 'revertAi', record: 'keep' }, now);
  assert.match(fileOf(root, wiki, id), /last_confirmed: 2026-09-01/, '되돌리면 이전 확인일로 돌아간다');
  let view = getReconfirm(wiki, now);
  assert.deepEqual(view.ai, []);
  assert.deepEqual(view.queue.map(q => [q.doc, q.trigger]), [[id, 'use']], '되돌린 판단은 사람이 다시 보게 재확인함에 올린다');

  humanReconfirm(wiki, id, { action: 'keep' }, now);
  recordReconfirm(wiki, id, 'raise', 'conflicts with the new gRPC gateway', undefined, now);
  view = getReconfirm(wiki, now);
  assert.deepEqual(view.queue.map(q => [q.doc, q.trigger, q.reason]), [[id, 'use', 'conflicts with the new gRPC gateway']]);
  recordReconfirm(wiki, id, 'keep', 'user confirmed', undefined, now);
  humanReconfirm(wiki, id, { action: 'confirmAi', record: 'keep' }, now);
  view = getReconfirm(wiki, now);
  assert.deepEqual([view.ai, view.queue], [[], []], 'AI 유지 기록은 재확인함 항목도 닫는다');
});

test('쓰인 결정: 확인이 주기보다 오래됐으면 파일 문맥에 지금 흐름과 비교하라고 붙인다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const old = decision(root, wiki, 'Hash passwords', '2026-09-01', { covers: ['src/auth/service.ts'] });
  const context = await getFileContext(wiki, ['src/auth/service.ts'], { source: 'test' });
  assert.match(context.text!, new RegExp(`## ${old} `));
  assert.match(context.text!, /last confirmed \d+ days ago.*wiki_reconfirm/);
  humanReconfirm(wiki, old, { action: 'keep' });
  assert.doesNotMatch((await getFileContext(wiki, ['src/auth/service.ts'], { source: 'test' })).text!, /days ago/);
});

test('새 영역: 결정 이후 생긴 디렉터리는 must면 재확인함에, should면 참고로만 알리고, 판단을 기록하면 사라진다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const yesterday = localDate(new Date(Date.now() - 86_400_000));
  const must = decision(root, wiki, 'All src code is strict', yesterday, { strength: 'must', covers: ['src/**'] });
  const should = decision(root, wiki, 'Prefer small files', yesterday, { covers: ['src/**'] });
  assert.deepEqual(getReconfirm(wiki).queue, [], '첫 색인 때 있던 디렉터리는 옛 영역이다');

  mkdirSync(join(root, 'src/billing/stripe'), { recursive: true });
  writeFileSync(join(root, 'src/billing/stripe/pay.ts'), 'export const pay = 1;\n');
  await refreshWiki(wiki);
  assert.deepEqual(getReconfirm(wiki).queue.map(q => [q.doc, q.trigger, q.area]), [[must, 'new_area', 'src/billing']], 'should는 재확인함에 넣지 않는다');
  const context = (await getFileContext(wiki, ['src/billing/stripe/pay.ts'], { source: 'test' })).text!;
  assert.match(context, /created after the decision \(src\/billing\)\. Apply it/);
  assert.match(context, /created after the decision \(src\/billing\)\. Treat it as reference only/);

  humanReconfirm(wiki, must, { action: 'applies', area: 'src/billing', reason: 'billing is strict too' });
  recordReconfirm(wiki, should, 'excepts', 'generated SDK files are large', 'src/billing');
  assert.deepEqual(getReconfirm(wiki).queue, []);
  assert.match(fileOf(root, wiki, must), /applicability:\n\s+- area: src\/billing\n\s+applies: true/);
  assert.doesNotMatch((await getFileContext(wiki, ['src/billing/stripe/pay.ts'], { source: 'test' })).text!, /created after the decision/);
  // AI의 예외 판단을 되돌리면 적용 기록에서 빠지고 다시 알린다
  humanReconfirm(wiki, should, { action: 'revertAi', record: 'excepts', area: 'src/billing' });
  assert.match((await getFileContext(wiki, ['src/billing/stripe/pay.ts'], { source: 'test' })).text!, /Treat it as reference only/);
});

test('AI 기록을 되돌리면 AI가 여러 번 기록했어도 그 전의 사람 판단으로 돌아간다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const now = new Date();
  const id = decision(root, wiki, 'All src code is strict', '2026-09-01', { strength: 'must', covers: ['src/**'] });
  humanReconfirm(wiki, id, { action: 'applies', area: 'src/billing', reason: 'billing is strict too' }, now);
  recordReconfirm(wiki, id, 'excepts', 'generated code', 'src/billing', now);
  recordReconfirm(wiki, id, 'excepts', 'still generated', 'src/billing', now);
  assert.match(fileOf(root, wiki, id), /area: src\/billing\n\s+applies: false/);
  humanReconfirm(wiki, id, { action: 'revertAi', record: 'excepts', area: 'src/billing' }, now);
  assert.match(fileOf(root, wiki, id), /area: src\/billing\n\s+applies: true\n\s+reason: billing is strict too/, '사람이 정한 적용으로 돌아간다');

  recordReconfirm(wiki, id, 'keep', 'first', undefined, now);
  recordReconfirm(wiki, id, 'keep', 'second', undefined, now);
  humanReconfirm(wiki, id, { action: 'revertAi', record: 'keep' }, now);
  assert.match(fileOf(root, wiki, id), /last_confirmed: 2026-09-01/, 'AI가 두 번 유지해도 처음 확인일로 돌아간다');
});
