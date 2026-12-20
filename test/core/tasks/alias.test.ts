import assert from 'node:assert/strict';
import test from 'node:test';
import { addTasks, estimateRun, getIntentDoc, nextTaskFor, runTasks, submitTask, suggestAliases, writeIntentDoc, writeTerm, listTasks } from '../../../src/core/api.ts';
import { DevWikiError } from '../../../src/core/errors.ts';
import { loadGlossary } from '../../../src/core/glossary/glossary.ts';
import type { ExplainRequest, LlmProvider } from '../../../src/core/llm/provider.ts';
import { setupFixtureWiki as setup } from '../../helpers.ts';

/** 작업 글의 `- term:…:`·`- doc:…:` 줄에서 열쇠를 뽑아, 정해 둔 말을 쉼표로 이어 답하는 가짜 제공자 */
function aliasProvider(words: Record<string, string>): LlmProvider & { seen: ExplainRequest[] } {
  const seen: ExplainRequest[] = [];
  return {
    name: 'fake',
    model: 'fake-1',
    seen,
    async explain(req) {
      seen.push(req);
      const keys = [...req.prompt.matchAll(/^- ((?:term|doc):\S+?):/gm)].map(m => m[1]!);
      return { explanations: Object.fromEntries(keys.map(k => [k, words[k] ?? ''])), usage: { input: 50, output: 5 } };
    },
  };
}

async function seeded() {
  const { root, wiki } = setup();
  writeTerm(wiki, { code: 'hashPassword', term: 'password hash', def: 'Hashes a password.' });
  writeTerm(wiki, { code: 'AuthService', term: 'auth service', def: 'Checks tokens.', aliases: ['auth'] });
  const bare = writeIntentDoc(wiki, { type: 'topic', title: 'Ingest pipeline', body: 'Collects files and cleans them.' });
  writeIntentDoc(wiki, { type: 'topic', title: 'Reports', body: 'Weekly numbers.', aliases: ['stats'] });
  writeIntentDoc(wiki, { type: 'decision', title: 'Use tokens', body: '## Decision\n\nTokens.' });
  return { root, wiki, bare: bare.id };
}

test('별칭 작업: 비우면 별칭 없는 용어·주제만 담고, AI 세션이 낸 말은 지금 말에 더하며, 이름과 같은 말은 뺀다', async () => {
  const { wiki, bare } = await seeded();
  const added = await addTasks(wiki, { kind: 'alias', path: '', source: 'ai' });
  assert.equal(added.items, 2, '다른 말이 있는 용어, 별칭이 있는 주제, 결정은 담지 않는다');
  assert.equal((await addTasks(wiki, { kind: 'alias', path: '', source: 'ai' })).items, 0, '이미 담긴 대상은 다시 담지 않는다');

  const next = (await nextTaskFor(wiki, 'alias'))!;
  assert.match(next.text, /- term:hashPassword: /);
  assert.match(next.text, new RegExp(`- doc:${bare}: `));
  assert.match(next.text, /wiki_task_submit/);

  const first = await submitTask(wiki, next.task.id, { aliases: { 'term:hashPassword': ['pw hash', 'Password Hash', 'PW HASH'], 'term:Nope': ['x'] } });
  assert.deepEqual([first.done, first.saved, first.missing, first.unknown], [false, 1, [`doc:${bare}`], ['term:Nope']]);
  assert.deepEqual(loadGlossary(wiki.paths.glossary)['hashPassword']?.aliases, ['pw hash'], '말과 같은 말·겹친 말은 뺀다');
  const done = await submitTask(wiki, next.task.id, { aliases: { [`doc:${bare}`]: ['ETL', 'ingest pipeline'] } });
  assert.equal(done.done, true);
  assert.deepEqual((await getIntentDoc(wiki, bare)).aliases, ['ETL'], '제목과 같은 말은 뺀다');

  // 하나를 집으면 별칭이 있어도 담고, 만든 말은 사람이 넣은 말 뒤에 더한다
  const pinned = await addTasks(wiki, { kind: 'alias', path: 'AuthService', source: 'ai' });
  assert.equal(pinned.items, 1);
  await submitTask(wiki, pinned.added[0]!.id, { aliases: { 'term:AuthService': ['authentication'] } });
  assert.deepEqual(loadGlossary(wiki.paths.glossary)['AuthService']?.aliases, ['auth', 'authentication']);
  assert.equal(listTasks(wiki).length, 0);

  await assert.rejects(addTasks(wiki, { kind: 'alias', path: 'NoSuchThing', source: 'ai' }), (e: unknown) => e instanceof DevWikiError && e.key === 'tasks.aliasTargetNotFound');
  await assert.rejects(submitTask(wiki, (await addTasks(wiki, { kind: 'alias', path: 'hashPassword', source: 'ai' })).added[0]!.id, {}), (e: unknown) => e instanceof DevWikiError && e.key === 'tasks.needAliases');
});

test('실행기는 별칭 작업도 보내 바로 저장하고, GUI 제안은 큐 없이 대상 하나를 만든다', async () => {
  const { wiki, bare } = await seeded();
  await addTasks(wiki, { kind: 'alias', path: '', source: 'gui' });
  const plan = await estimateRun(wiki);
  assert.equal(plan.aliasTargets, 2);
  assert.equal(plan.tasks, 1);

  const provider = aliasProvider({ 'term:hashPassword': 'pw hash, password digest', [`doc:${bare}`]: 'ETL\ndata ingest' });
  const r = await runTasks(wiki, { source: 'gui', provider });
  assert.deepEqual([r.saved, r.done.length, r.remaining], [2, 1, 0]);
  assert.match(provider.seen[0]!.system, /search|검색/);
  assert.deepEqual(loadGlossary(wiki.paths.glossary)['hashPassword']?.aliases, ['pw hash', 'password digest']);
  assert.deepEqual((await getIntentDoc(wiki, bare)).aliases, ['ETL', 'data ingest'], '줄바꿈으로 나눈 답도 받는다');

  const one = await suggestAliases(wiki, 'term:AuthService', { provider: aliasProvider({ 'term:AuthService': 'login service, auth' }) });
  assert.deepEqual(one, { key: 'term:AuthService', aliases: ['auth', 'login service'], added: 1 });
  assert.equal(listTasks(wiki).length, 0, 'GUI 제안은 큐를 쓰지 않는다');
});
