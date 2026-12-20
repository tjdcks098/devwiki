import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  addTasks,
  clearTasks,
  getBrief,
  getCodeView,
  listIntentDocs,
  listTasks,
  nextTaskFor,
  proposalOrigin,
  queueInitTasks,
  refreshWiki,
  submitTask,
  writeIntentDoc,
} from '../../../src/core/api.ts';
import { DatabaseSync } from 'node:sqlite';
import type { Db } from '../../../src/core/db/adapter.ts';
import { acceptExplanations, docServesAsExplanation, explanationsOfFile, loadExplanations, selectExplainTargets } from '../../../src/core/tasks/explain.ts';
import { enqueue, TASK_BATCH, type Task } from '../../../src/core/tasks/queue.ts';
import { setupFixtureWiki as setup } from '../../helpers.ts';

const symbolsOf = (path: string, tasks = [] as ReturnType<typeof listTasks>) => tasks.find(x => x.kind === 'explain' && x.path === path);

test('디렉터리는 export된 심볼 중 주석이 설명 노릇을 못 하는 것만, 파일은 고른 그대로 담는다', async () => {
  const { wiki } = setup();
  await addTasks(wiki, { kind: 'explain', path: 'src/util', source: 'cli' });
  const auto = (await nextTaskFor(wiki, 'explain'))!;
  assert.match(auto.text, /### ids \(/);
  assert.match(auto.text, /### VERSION \(/);
  assert.doesNotMatch(auto.text, /### hashPassword/, '주석이 있는 심볼은 빼다');
  assert.doesNotMatch(auto.text, /### internal/, 'export되지 않은 심볼은 빼다');
  assert.match(auto.text, /```\nexport function\* ids/, '본문 줄을 함께 싣는다');
  assert.match(readFileSync(wiki.paths.gitignore, 'utf8'), /^tasks\.yaml$/m, '큐 파일은 커밋하지 않는다');

  clearTasks(wiki);
  await addTasks(wiki, { kind: 'explain', path: 'src/util/helpers.ts', source: 'gui' });
  const pinned = (await nextTaskFor(wiki))!.text;
  assert.match(pinned, /### hashPassword/);
  assert.match(pinned, /### localFn/, 'export되지 않아도 파일을 집으면 담는다');
  await addTasks(wiki, { kind: 'explain', path: 'src/util/helpers.ts#ids', source: 'gui' });
  assert.equal(listTasks(wiki).length, 1, '같은 파일의 설명은 한 작업으로 합친다');
});

test('설명을 제출하면 저장하고 빠진 심볼만 남기며, 코드가 바뀌면 낡았다고 보인다', async () => {
  const { root, wiki } = setup();
  const r = await addTasks(wiki, { kind: 'explain', path: 'src/util/helpers.ts#ids', source: 'gui' });
  await addTasks(wiki, { kind: 'explain', path: 'src/util/helpers.ts#VERSION', source: 'gui' });
  const id = r.added[0]!.id;
  const partial = await submitTask(wiki, id, { explanations: { ids: '0부터 1씩 늘어나는 번호를 끝없이 만든다.', nope: 'x' } });
  assert.deepEqual([partial.done, partial.saved, partial.missing, partial.unknown], [false, 1, ['VERSION'], ['nope']]);
  assert.equal(listTasks(wiki)[0]!.count, 1);
  const done = await submitTask(wiki, id, { explanations: { VERSION: '배포 판 번호.' } });
  assert.deepEqual([done.done, done.remaining], [true, 0]);
  assert.deepEqual(Object.keys(loadExplanations(wiki.paths.explanations)).sort(), ['src/util/helpers.ts#VERSION', 'src/util/helpers.ts#ids']);
  assert.match(readFileSync(wiki.paths.explanations, 'utf8'), /^# /, '머리 주석');

  const view = await getCodeView(wiki, 'src/util/helpers.ts');
  assert.ok(view.kind === 'file');
  assert.deepEqual(view.symbols.find(s => s.qualifiedName === 'ids')!.explanation, { text: '0부터 1씩 늘어나는 번호를 끝없이 만든다.', stale: false, unreviewed: false }, 'AI 세션이 낸 설명은 미검토가 아니다');

  const file = join(root, 'src/util/helpers.ts');
  writeFileSync(file, readFileSync(file, 'utf8').replace('let i = 0;', 'let i = 1;'));
  await refreshWiki(wiki);
  const after = await getCodeView(wiki, 'src/util/helpers.ts');
  assert.ok(after.kind === 'file');
  assert.equal(after.symbols.find(s => s.qualifiedName === 'ids')!.explanation!.stale, true);
  assert.equal(after.symbols.find(s => s.qualifiedName === 'VERSION')!.explanation!.stale, false);
  const again = await addTasks(wiki, { kind: 'explain', path: 'src/util', source: 'cli' });
  assert.equal(again.items, 1, '낡은 설명(ids)만 다시 담는다');
  await assert.rejects(submitTask(wiki, again.added[0]!.id, {}), /needExplanations/);
});

test('초기 적재: 세 갈래를 담고 먼저 꺼내며, 제안에 출처를 달고 note로 끝낸다', async () => {
  const { wiki } = setup();
  const r = await addTasks(wiki, { kind: 'bootstrap', source: 'cli' });
  assert.deepEqual([...new Set(r.added.map(x => x.part))], ['intent', 'decisions', 'topics']);
  await addTasks(wiki, { kind: 'explain', path: 'src/util/helpers.ts', source: 'gui' });
  await addTasks(wiki, { kind: 'bootstrap', part: 'intent', source: 'cli' });
  assert.equal(listTasks(wiki).filter(x => x.part === 'intent').length, 1, '같은 갈래는 다시 담지 않는다');

  const first = (await nextTaskFor(wiki))!;
  assert.equal(first.task.part, 'intent', '초기 적재를 먼저 꺼낸다');
  assert.match(first.text, /- README\.md/);
  assert.match(first.text, new RegExp(`task: "${first.task.id}"`));
  const topicPaths = listTasks(wiki).filter(x => x.part === 'topics').map(x => x.path);
  assert.ok(topicPaths.includes('src/util') && topicPaths.includes('src/auth'), `설명 없는 파일을 위 두 단계 디렉터리별로 묶는다: ${topicPaths.join(', ')}`);
  await assert.rejects(addTasks(wiki, { kind: 'explain', path: 'nope/dir', source: 'cli' }), /notFound/);
  assert.equal((await addTasks(wiki, { kind: 'explain', path: 'README.md', source: 'gui' })).items, 0, '심볼 없는 파일은 담을 것이 없다');
  assert.match((await nextTaskFor(wiki, 'bootstrap'))!.text, /README/);

  const doc = writeIntentDoc(wiki, { type: 'goal', title: 'Login works', origin: proposalOrigin(wiki, first.task.id)! });
  assert.equal((await listIntentDocs(wiki)).find(d => d.id === doc.id)!.origin, 'bootstrap');
  await assert.rejects(submitTask(wiki, first.task.id, {}), /needNote/);
  const done = await submitTask(wiki, first.task.id, { note: '목표 1개 제안' });
  assert.equal(done.done, true);
  assert.equal(listTasks(wiki).some(x => x.id === first.task.id), false);
  assert.throws(() => proposalOrigin(wiki, 'TASK-999'), /notFound/);
});

test('init light는 의도·주제 적재만, full은 과거 결정과 설명까지 담고, brief는 위키가 비어도 대기를 알린다', async () => {
  const { wiki } = setup();
  const light = await queueInitTasks(wiki, 'light');
  assert.deepEqual([light.bootstrap > 0, light.explain], [true, 0]);
  assert.equal(listTasks(wiki).some(x => x.part === 'decisions'), false);
  const brief = (await getBrief(wiki, { source: 'test' })).text;
  assert.match(brief, /waiting \(bootstrap \d+, explain 0, alias 0\)/);
  clearTasks(wiki);
  const full = await queueInitTasks(wiki, 'full');
  assert.ok(full.explain > 0);
  assert.ok(listTasks(wiki).some(x => x.part === 'decisions'));
});

test('같은 파일의 설명 작업은 합치되 한 작업이 넘치면 나눈다', () => {
  const tasks: Task[] = [];
  const now = new Date('2026-12-19T00:00:00Z');
  const names = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `s${from + i}`);
  enqueue(tasks, [{ kind: 'explain', path: 'a.ts', symbols: names(TASK_BATCH - 5), source: 'cli' }], now);
  const added = enqueue(tasks, [{ kind: 'explain', path: 'a.ts', symbols: [...names(3), ...names(10, 100)], source: 'cli' }], now);
  assert.equal(tasks[0]!.symbols!.length, TASK_BATCH, '빈자리를 먼저 채운다');
  assert.deepEqual(added.map(x => x.symbols!.length), [5], '넘친 것은 새 작업으로');
  assert.deepEqual(tasks.map(x => x.id), ['TASK-1', 'TASK-2']);
});

test('한국어 설정에서는 한글이 없는 주석을 설명으로 보지 않는다', () => {
  assert.equal(docServesAsExplanation('사용자를 인증한다.', 'ko'), true);
  assert.equal(docServesAsExplanation('Authenticates the user.', 'ko'), false);
  assert.equal(docServesAsExplanation('Authenticates the user.', 'en'), true);
  assert.equal(docServesAsExplanation('  ', 'en'), false);
  assert.equal(docServesAsExplanation(null, 'ko'), false);
});

test('오버로드는 이름 하나로 설명하고, 설명한 뒤에는 다시 담지 않으며 하나가 바뀌면 낡은 것으로 본다', () => {
  const s = new DatabaseSync(':memory:');
  s.exec('CREATE TABLE symbols (file, name, qualified_name, kind, exported, signature, doc, start_line, end_line, hash); CREATE TABLE files (path)');
  s.exec("INSERT INTO files VALUES ('A.java')");
  s.exec("INSERT INTO symbols VALUES ('A.java','foo','A.foo','method',1,null,null,3,5,'h1'), ('A.java','foo','A.foo','method',1,null,null,7,9,'h2'), ('A.java','bar','A.bar','method',1,null,null,11,12,'h3')");
  const db = { all: (q: string, ...p: never[]) => s.prepare(q).all(...p), get: (q: string, ...p: never[]) => s.prepare(q).get(...p) } as unknown as Db;
  const scope = { path: '', auto: true };
  assert.deepEqual([...selectExplainTargets(db, {}, 'en', [], scope)], [['A.java', ['A.foo', 'A.bar']]]);
  const task = { id: 'T', kind: 'explain', path: 'A.java', symbols: ['A.foo', 'A.bar'], source: 'ai', created_at: '' } as Task;
  const { entries } = acceptExplanations(db, task, { 'A.foo': 'does foo', 'A.bar': 'does bar' });
  assert.equal(entries['A.java#A.bar']!.hash, 'h3', '오버로드가 없으면 그 심볼 해시 그대로다');
  assert.deepEqual([...selectExplainTargets(db, entries, 'en', [], scope)], [], '설명한 오버로드를 다시 담지 않는다');
  assert.deepEqual([...explanationsOfFile(db, entries, 'A.java')].map(([n, e]) => [n, e.stale]), [['A.foo', false], ['A.bar', false]]);
  s.exec("UPDATE symbols SET hash = 'h2b' WHERE hash = 'h2'");
  assert.equal(explanationsOfFile(db, entries, 'A.java').get('A.foo')!.stale, true, '오버로드 하나가 바뀌면 낡았다');
  assert.deepEqual([...selectExplainTargets(db, entries, 'en', [], scope)], [['A.java', ['A.foo']]]);
});
