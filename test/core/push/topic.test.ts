import assert from 'node:assert/strict';
import { readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  acceptIntentDoc,
  getBrief,
  getWikiPage,
  pushAfterEdit,
  pushBeforeEdit,
  pushRead,
  pushStop,
  refreshWiki,
  writeIntentDoc,
} from '../../../src/core/api.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const S = 'session-topic';

/** 주제 페이지 두 개(상위·하위)와, 주제 페이지가 링크한 결정 하나 */
async function withTopics() {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Auth is required', body: '## Decision\n\nEvery handler checks the token.', covers: ['src/auth/**'] }).id;
  acceptIntentDoc(wiki, dec);
  const parent = writeIntentDoc(wiki, {
    type: 'topic',
    title: 'Authentication',
    body: `Login goes through \`src/auth/service.ts\`. Passwords are hashed by \`src/util/helpers.ts\`.\n\n## Decided\n\n- [[${dec}]]`,
  });
  const child = writeIntentDoc(wiki, { type: 'topic', title: 'Login screen', body: 'Drawn by `src/view.tsx`.', parent: parent.id });
  await refreshWiki(wiki);
  return { root, wiki, dec, parent: parent.id, child: child.id };
}

const pushEvents = (root: string) =>
  readFileSync(join(root, '.devwiki/usage.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>).filter(e => e['type'] === 'push');

test('주제만 걸린 파일: 읽을 때 요약을 한 번 붙이고, 편집은 막지 않는다', async () => {
  const { root, wiki, parent } = await withTopics();
  const file = join(root, 'src/util/helpers.ts');
  const read = await pushRead(wiki, S, file);
  assert.equal(read.kind, 'attach');
  assert.match(read.text!, new RegExp(`${parent} Authentication`));
  assert.match(read.text!, /Login goes through/);
  assert.match(read.text!, /wiki_page/);
  assert.doesNotMatch(read.text!, /decisions that apply/i, '결정이 없으면 결정 머리말도 없다');
  assert.equal((await pushRead(wiki, S, file)).kind, 'none', '세션당 한 번');
  assert.equal(pushBeforeEdit(wiki, 'fresh-session', file).kind, 'none', '주제만으로는 막지 않는다');
});

test('결정과 주제가 함께 걸린 파일은 결정 때문에 한 번 막고, 막을 때 주제 요약도 함께 보여준다', async () => {
  const { root, wiki, dec, parent } = await withTopics();
  const denied = pushBeforeEdit(wiki, S, join(root, 'src/auth/service.ts'));
  assert.equal(denied.kind, 'deny');
  assert.match(denied.text!, new RegExp(dec));
  assert.match(denied.text!, new RegExp(parent));
});

test('연결 코드가 바뀌면 주제 페이지 stale을 알리고(막지 않음) 회고에 넣되, 측정의 stale에는 세지 않는다', async () => {
  const { root, wiki, parent } = await withTopics();
  const file = join(root, 'src/util/helpers.ts');
  writeFileSync(file, readFileSync(file, 'utf8') + '\nexport const extra = 1;\n');
  const t = new Date(Date.now() + 10_000);
  utimesSync(file, t, t);
  const notice = await pushAfterEdit(wiki, S, file);
  assert.equal(notice.kind, 'notice');
  assert.match(notice.text!, new RegExp(`${parent} \\(Authentication\\) → src/util/helpers.ts`));
  assert.match(notice.text!, /wiki_resolve_stale/);
  const after = pushEvents(root).filter(e => e['event'] === 'after_edit').at(-1)!;
  assert.deepEqual(after['topicStale'], [parent]);
  assert.equal(after['stale'], undefined);

  const stop = pushStop(wiki, S, false);
  assert.equal(stop.kind, 'block');
  assert.match(stop.text!, new RegExp(`${parent} → src/util/helpers.ts`));
  const stopEvent = pushEvents(root).filter(e => e['event'] === 'stop').at(-1)!;
  assert.equal(stopEvent['stale'], 0);
  assert.equal(stopEvent['topicStale'], 1);
});

test('brief는 주제 목차(제목 + 한 줄)를 트리로 넣는다', async () => {
  const { wiki, parent, child } = await withTopics();
  const brief = await getBrief(wiki, { source: 'test' });
  assert.match(brief.text, new RegExp(`\\n- ${parent} Authentication — Login goes through`));
  assert.match(brief.text, new RegExp(`\\n  - ${child} Login screen`));
});

test('wiki_page는 서술과 합성한 자동 부분(정한 것, 하위 주제, 연결 코드)을 함께 준다', async () => {
  const { wiki, dec, parent, child } = await withTopics();
  const page = await getWikiPage(wiki, parent, { source: 'test' });
  assert.match(page, new RegExp(`^# ${parent} Authentication`));
  assert.match(page, /Login goes through/);
  assert.match(page, new RegExp(`- ${dec} \\[accepted · should\\] Auth is required — Every handler checks the token.`));
  assert.match(page, new RegExp(`- ${child} Login screen`));
  assert.match(page, /- src\/util\/helpers.ts \(ok · body link\)/);
  assert.match(await getWikiPage(wiki, child, { source: 'test' }), new RegExp(`Parent topic: ${parent} Authentication`));
  await assert.rejects(getWikiPage(wiki, 'TOPIC-999', { source: 'test' }), (e: Error & { key?: string }) => e.key === 'intent.notFound');
});

test('brief 예산이 결정으로 다 차도 주제 목차는 들어간다 (목차를 결정보다 먼저 채움)', async () => {
  const { wiki, parent } = await withTopics();
  for (let k = 0; k < 40; k++) {
    acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: `Rule ${k} ${'word '.repeat(60)}`, body: `## Decision\n\n${'long text '.repeat(20)}`, covers: ['src/**'] }).id);
  }
  const brief = await getBrief(wiki, { source: 'test' });
  assert.ok(brief.omittedDecisions > 0, '결정 일부는 예산 때문에 빠진다');
  assert.match(brief.text, new RegExp(`- ${parent} Authentication`));
});
