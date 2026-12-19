import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  addTasks,
  estimateRun,
  getCodeView,
  getTodo,
  writeTerm,
  listTasks,
  listUnreviewedExplanations,
  nextTaskFor,
  refreshWiki,
  reviewExplanation,
  runTasks,
  submitTask,
} from '../../../src/core/api.ts';
import { DevWikiError } from '../../../src/core/errors.ts';
import type { ExplainRequest, LlmProvider } from '../../../src/core/llm/provider.ts';
import { loadExplanations } from '../../../src/core/tasks/explain.ts';
import { acquireRunLock } from '../../../src/core/tasks/run.ts';
import { setupFixtureWiki as setup } from '../../helpers.ts';

/** 받은 글의 ### 제목에서 심볼 이름을 뽑아 "설명: 이름"으로 답하는 가짜 제공자 */
function fakeProvider(opts: { skip?: string[]; fail?: (req: ExplainRequest) => Error | undefined } = {}): LlmProvider & { seen: ExplainRequest[]; batches: Map<string, ExplainRequest[]>; ended: Set<string> } {
  const seen: ExplainRequest[] = [];
  const batches = new Map<string, ExplainRequest[]>();
  const ended = new Set<string>();
  const answer = (req: ExplainRequest) => {
    const names = [...req.prompt.matchAll(/^### (\S+)/gm)].map(m => m[1]!).filter(n => !opts.skip?.includes(n));
    return { explanations: Object.fromEntries(names.map(n => [n, `설명: ${n}`])), usage: { input: 100, output: 10 } };
  };
  return {
    name: 'fake',
    model: 'fake-1',
    seen,
    batches,
    ended,
    async explain(req) {
      seen.push(req);
      const err = opts.fail?.(req);
      if (err) throw err;
      return answer(req);
    },
    async submitBatch(reqs) {
      const id = `batch-${batches.size + 1}`;
      batches.set(id, [...reqs]);
      return id;
    },
    async collectBatch(id) {
      if (!ended.has(id)) return { ended: false, replies: new Map() };
      return { ended: true, replies: new Map(batches.get(id)!.map(r => [r.id, answer(r)])) };
    },
  };
}

test('실행기는 설명 작업을 보내 저장하고, 저장한 설명은 사람이 볼 때까지 미검토다', async () => {
  const { wiki } = setup();
  await addTasks(wiki, { kind: 'explain', path: 'src/util/helpers.ts', source: 'cli' });
  const provider = fakeProvider();
  const plan = await estimateRun(wiki);
  assert.equal(plan.tasks, 1);
  assert.ok(plan.inputTokens > 0);

  const r = await runTasks(wiki, { source: 'cli', provider });
  assert.equal(r.done.length, 1);
  assert.ok(r.saved > 0);
  assert.deepEqual(r.usage, { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 });
  assert.equal(provider.seen[0]!.reference, undefined, '용어집이 비어 있으면 참고 자료를 붙이지 않는다');
  assert.equal(listTasks(wiki).length, 0);
  assert.doesNotMatch(provider.seen[0]!.prompt, /wiki_task_submit/, '실행기에는 AI 세션용 제출 안내를 싣지 않는다');
  assert.match(provider.seen[0]!.system, /한국어|English/);

  const saved = loadExplanations(wiki.paths.explanations)['src/util/helpers.ts#hashPassword']!;
  assert.equal(saved.text, '설명: hashPassword');
  assert.equal(saved.by, 'runner');
  assert.equal(saved.reviewed, false);
  assert.match(readFileSync(wiki.paths.explanations, 'utf8'), /reviewed: false/);

  const view = await getCodeView(wiki, 'src/util/helpers.ts');
  assert.ok(view.kind === 'file' && view.symbols.find(s => s.qualifiedName === 'hashPassword')?.explanation?.unreviewed);
  assert.ok((await getTodo(wiki)).explanations.some(e => e.key === 'src/util/helpers.ts#hashPassword'));
  assert.match(readFileSync(wiki.paths.usageLog, 'utf8'), /"type":"llm\.run"/);
});

test('사람이 확인·고치기·지우기로 설명을 본다. AI 세션이 낸 설명에는 미검토 표시가 없다', async () => {
  const { wiki } = setup();
  await addTasks(wiki, { kind: 'explain', path: 'src/util/helpers.ts', source: 'cli' });
  await runTasks(wiki, { source: 'cli', provider: fakeProvider() });
  const keys = listUnreviewedExplanations(wiki).map(e => e.key);
  assert.ok(keys.length >= 2);
  const [a, b, c] = keys as [string, string, string | undefined];

  reviewExplanation(wiki, a, { action: 'accept' });
  reviewExplanation(wiki, b, { action: 'edit', text: '  사람이 고친 설명  ' });
  if (c) reviewExplanation(wiki, c, { action: 'remove' });
  const all = loadExplanations(wiki.paths.explanations);
  assert.deepEqual([all[a]!.by, all[a]!.reviewed], ['runner', undefined]);
  assert.deepEqual([all[b]!.text, all[b]!.by, all[b]!.reviewed], ['사람이 고친 설명', 'human', undefined]);
  if (c) assert.equal(all[c], undefined);
  assert.throws(() => reviewExplanation(wiki, 'src/nope.ts#x', { action: 'accept' }), (e: unknown) => e instanceof DevWikiError && e.key === 'explain.notFound');
  assert.throws(() => reviewExplanation(wiki, a, { action: 'edit', text: ' ' }), (e: unknown) => e instanceof DevWikiError && e.key === 'explain.emptyText');

  await addTasks(wiki, { kind: 'explain', path: 'src/auth/service.ts', source: 'cli' });
  const task = (await nextTaskFor(wiki, 'explain'))!;
  assert.match(task.text, /wiki_task_submit/, 'AI 세션에는 제출 안내를 싣는다');
  const name = /^### (\S+)/m.exec(task.text)![1]!;
  await submitTask(wiki, task.task.id, { explanations: { [name]: '세션이 쓴 설명' } });
  const fromSession = loadExplanations(wiki.paths.explanations)[`src/auth/service.ts#${name}`]!;
  assert.deepEqual([fromSession.by, fromSession.reviewed], [undefined, undefined]);
});

test('코드가 바뀌어 낡은 설명은 실행할 때 다시 담아 고쳐 쓴다', async () => {
  const { root, wiki } = setup();
  await addTasks(wiki, { kind: 'explain', path: 'src/util/helpers.ts#hashPassword', source: 'cli' });
  await runTasks(wiki, { source: 'cli', provider: fakeProvider() });
  const file = join(root, 'src/util/helpers.ts');
  writeFileSync(file, readFileSync(file, 'utf8').replace('password.split', 'password.trim().split'));
  await refreshWiki(wiki);
  const plan = await estimateRun(wiki);
  assert.equal(plan.staleSymbols, 1);
  assert.equal(listTasks(wiki).length, 0, '어림은 큐를 바꾸지 않는다');

  const provider = fakeProvider();
  const r = await runTasks(wiki, { source: 'cli', provider });
  assert.equal(r.staleQueued, 1);
  assert.equal(r.done.length, 1);
  assert.match(provider.seen[0]!.prompt, /### hashPassword/);
  assert.equal(listUnreviewedExplanations(wiki).find(e => e.symbol === 'hashPassword')?.stale, false);
});

test('빠진 심볼은 작업에 남고, 실패한 작업은 큐에 남으며, 인증 오류면 거기서 멈춘다', async () => {
  const { wiki } = setup();
  await addTasks(wiki, { kind: 'explain', path: 'src/util/helpers.ts', source: 'cli' });
  await addTasks(wiki, { kind: 'explain', path: 'src/auth/service.ts', source: 'cli' });

  const partial = await runTasks(wiki, { source: 'cli', limit: 1, provider: fakeProvider({ skip: ['hashPassword'] }) });
  assert.equal(partial.partial.length, 1);
  assert.deepEqual(listTasks(wiki).find(x => x.path === 'src/util/helpers.ts')?.count, 1);

  const auth = fakeProvider({ fail: () => new DevWikiError('llm.auth', { detail: '401' }) });
  const stopped = await runTasks(wiki, { source: 'cli', provider: auth });
  assert.equal(auth.seen.length, 1, '인증 오류는 다음 작업도 실패하니 멈춘다');
  assert.equal(stopped.failed.length, 1);
  assert.match(stopped.failed[0]!.error, /ant auth login/);

  const flaky = fakeProvider({ fail: req => (req.prompt.includes('src/auth/service.ts') ? new Error('boom') : undefined) });
  const r = await runTasks(wiki, { source: 'cli', provider: flaky });
  assert.deepEqual(r.failed.map(f => f.error), ['boom']);
  assert.equal(r.remaining, 1, '실패한 작업은 큐에 남는다');
});

test('묶음으로 보내면 결과를 기다리는 동안 꺼내지 않고, 끝나면 다음 실행에서 거둔다', async () => {
  const { wiki } = setup();
  await addTasks(wiki, { kind: 'explain', path: 'src/util/helpers.ts', source: 'cli' });
  const provider = fakeProvider();
  const sent = await runTasks(wiki, { source: 'cli', batch: true, provider });
  assert.deepEqual(sent.submitted, { batch: 'batch-1', tasks: 1 });
  assert.equal(provider.seen.length, 0, '묶음은 바로 부르지 않는다');
  assert.equal(await nextTaskFor(wiki, 'explain'), null, '묶음으로 보낸 작업은 AI 세션도 꺼내지 않는다');
  await addTasks(wiki, { kind: 'explain', path: 'src/util/helpers.ts#hashPassword', source: 'gui' });
  assert.equal(listTasks(wiki).length, 1, '보낸 작업에 같은 심볼을 다시 담지 않는다');

  const waiting = await runTasks(wiki, { source: 'cli', provider });
  assert.equal(waiting.waitingBatches, 1);
  assert.equal(waiting.collected, 0);

  provider.ended.add('batch-1');
  const got = await runTasks(wiki, { source: 'cli', provider });
  assert.equal(got.collected, 1);
  assert.equal(got.waitingBatches, 0);
  assert.equal(listTasks(wiki).length, 0);
  assert.equal(loadExplanations(wiki.paths.explanations)['src/util/helpers.ts#hashPassword']?.reviewed, false);
});

test('실행기는 꺼져 있으면 돌지 않고, 한 번에 하나만 돈다', async () => {
  const { wiki } = setup();
  await assert.rejects(runTasks(wiki, { source: 'cli' }), (e: unknown) => e instanceof DevWikiError && e.key === 'llm.disabled');
  const release = acquireRunLock(wiki.paths.runLock);
  try {
    await assert.rejects(runTasks(wiki, { source: 'gui', provider: fakeProvider() }), (e: unknown) => e instanceof DevWikiError && e.key === 'llm.busy');
  } finally {
    release();
  }
  writeFileSync(wiki.paths.runLock, '999999999');
  const r = await runTasks(wiki, { source: 'cli', provider: fakeProvider() });
  assert.equal(r.failed.length, 0, '죽은 프로세스의 잠금은 넘겨받는다');
});

test('실행기는 용어집 전체를 모든 작업에 같은 참고 자료로 붙이고, 캐시 사용량을 따로 더한다', async () => {
  const { wiki } = setup();
  writeTerm(wiki, { code: 'hashPassword', term: '비밀번호 해시', def: '비밀번호를 저장할 모양으로 바꾼다.' });
  writeTerm(wiki, { code: 'Zebra', term: '얼룩말', def: '작업 코드에는 나오지 않는 용어.' });
  await addTasks(wiki, { kind: 'explain', path: 'src/util/helpers.ts', source: 'cli' });
  await addTasks(wiki, { kind: 'explain', path: 'src/auth/service.ts', source: 'cli' });

  const base = fakeProvider();
  let calls = 0;
  const provider: LlmProvider = {
    ...base,
    async explain(req) {
      const reply = await base.explain(req);
      return { ...reply, usage: { ...reply.usage, cacheRead: calls++ ? 80 : 0, cacheWrite: calls === 1 ? 80 : 0 } };
    },
  };
  const plan = await estimateRun(wiki);
  const r = await runTasks(wiki, { source: 'cli', provider });
  assert.equal(base.seen.length, 2);
  const [a, b] = base.seen;
  assert.match(a!.reference ?? '', /`hashPassword` → 비밀번호 해시: 비밀번호를 저장할 모양으로 바꾼다\./);
  assert.match(a!.reference ?? '', /`Zebra` → 얼룩말/, '코드에 이름이 안 나온 용어도 넣는다');
  assert.equal(a!.reference, b!.reference, '작업이 달라도 참고 자료는 같다(캐시)');
  assert.doesNotMatch(a!.prompt, /얼룩말/, '용어집은 작업 글에 섞지 않는다');
  assert.deepEqual([r.usage.cacheRead, r.usage.cacheWrite], [80, 80]);
  assert.ok(plan.inputTokens > (a!.reference!.length / 3) * 2, '어림에 참고 자료도 센다');
});

test('AI 세션의 작업 글에는 작업 코드에 나온 용어만 붙인다', async () => {
  const { wiki } = setup();
  writeTerm(wiki, { code: 'hashPassword', term: '비밀번호 해시', def: '비밀번호를 저장할 모양으로 바꾼다.' });
  writeTerm(wiki, { code: 'Zebra', term: '얼룩말', def: '작업 코드에는 나오지 않는 용어.' });
  await addTasks(wiki, { kind: 'explain', path: 'src/util/helpers.ts#hashPassword', source: 'cli' });
  const { text } = (await nextTaskFor(wiki, 'explain'))!;
  assert.match(text, /`hashPassword` → 비밀번호 해시/);
  assert.doesNotMatch(text, /얼룩말/);
});
