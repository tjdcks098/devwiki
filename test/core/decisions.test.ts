// 결정과 코드를 하나씩 맞춰 보며(2026-12-23) 찾은 어긋남이 되살아나지 않는지 본다. 결정 번호는 시험 이름에 적는다
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  acceptIntentDoc,
  addUserRequest,
  getFileHistory,
  getIntentDoc,
  getIntentStatus,
  getOverview,
  pushAfterEdit,
  refreshWiki,
  resolveStaleByAi,
  setReviewWatch,
  untermedCodeNames,
  writeIntentDoc,
} from '../../src/core/api.ts';
import { cpuMs } from '../../src/core/code/treesitter.ts';
import { Db } from '../../src/core/db/adapter.ts';
import { migrate } from '../../src/core/db/schema.ts';
import { usedDocIds } from '../../src/core/lifecycle/reconfirm.ts';
import { setupFixtureWiki, tempDir } from '../helpers.ts';

/** 크기와 시각으로 거르는 색인이 바뀐 것을 놓치지 않게 시각을 밀어 쓴다 */
let tick = 0;
function rewrite(file: string, content: string): void {
  writeFileSync(file, content);
  const at = new Date(Date.now() + ++tick * 10_000);
  utimesSync(file, at, at);
}

const hasGit = spawnSync('git', ['--version']).status === 0;

test('DEC-140: threadCpuUsage가 없는 Node(22)에서도 읽는 시간을 재고 파싱한다', t => {
  const real = process.threadCpuUsage;
  t.after(() => (process.threadCpuUsage = real));
  (process as { threadCpuUsage?: unknown }).threadCpuUsage = undefined;
  assert.ok(cpuMs() > 0);
});

test('DEC-097: 최신 색인은 다른 프로세스가 쓰기 잠금을 쥐고 있어도 기다리지 않고 연다', () => {
  const path = join(tempDir(), 'index.db');
  const [writer, reader] = [new Db(path), new Db(path)];
  migrate(writer);
  writer.exec('BEGIN IMMEDIATE');
  const at = performance.now();
  migrate(reader);
  assert.ok(performance.now() - at < 1000);
  writer.exec('ROLLBACK');
  for (const db of [writer, reader]) db.close();
});

test('DEC-228: AI 지시 파일을 못 쓰는 동안에도 화면에서 이어서 승인할 수 있고, 문서를 고친 뒤의 알림이 나온다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const agents = join(root, 'AGENTS.md');
  rmSync(agents, { force: true });
  mkdirSync(join(agents, 'taken'), { recursive: true });
  const propose = (title: string) => writeIntentDoc(wiki, { type: 'decision', title, body: '## Decision\n\nKeep it.', covers: ['src/types.ts'], strength: 'must' }).id;
  const [first, second] = [propose('First rule'), propose('Second rule')];
  for (const id of [first, second]) {
    const { revision } = await getIntentDoc(wiki, id);
    assert.ok(revision);
    assert.equal(acceptIntentDoc(wiki, id, new Date(), 'gui', revision).id, id);
  }
  const file = join(root, `.devwiki/docs/decisions/${second}.md`);
  rewrite(file, readFileSync(file, 'utf8').replace('Keep it.', 'Keep it as `NO_SUCH_LIMIT`.'));
  assert.match((await pushAfterEdit(wiki, 's', file)).text ?? '', /NO_SUCH_LIMIT/);
});

test('DEC-183: 설정 키 오타는 문서 경고가 많아도 앞에 보인다', async () => {
  const { root, wiki } = setupFixtureWiki();
  mkdirSync(wiki.paths.proposals, { recursive: true });
  for (let i = 0; i < 6; i++) writeFileSync(join(wiki.paths.proposals, `bad${i}.md`), 'no frontmatter\n');
  const file = join(root, '.devwiki', 'config.yaml');
  writeFileSync(file, `${readFileSync(file, 'utf8')}\nlifecyle:\n  reconfirmDays: 3\n`);
  await refreshWiki(wiki);
  assert.equal(getIntentStatus(wiki).warnings[0]?.key, 'config.unknownKey');
});

test('DEC-091: 이름에 특수 문자가 든 폴더도 주요 코드로 고르면 그 안의 연결만 확인을 기다린다', async () => {
  const { root, wiki } = setupFixtureWiki();
  for (const dir of ['(auth)', '(shop)']) {
    mkdirSync(join(root, 'src', dir), { recursive: true });
    writeFileSync(join(root, 'src', dir, 'page.ts'), 'export const a = 1;\n');
  }
  await refreshWiki(wiki);
  const id = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: 'Auth page', body: '## Decision\n\nOne page.', covers: ['src/(auth)/page.ts'] }).id).id;
  rewrite(join(root, 'src/(auth)/page.ts'), 'export const b = 2;\n');
  await refreshWiki(wiki);
  await resolveStaleByAi(wiki, [{ docId: id, note: 'one page still' }]);
  const waiting = async () => (await getOverview(wiki)).aiUnconfirmed;
  setReviewWatch(wiki, 'src/(auth)', true);
  assert.equal(await waiting(), 1);
  assert.deepEqual(setReviewWatch(wiki, 'src/(auth)', false), []);
  setReviewWatch(wiki, 'src/(shop)', true);
  assert.equal(await waiting(), 0);
});

test('DEC-104: 용어집을 읽지 못하면 이미 등록한 이름까지 등록하라고 권하지 않는다', async () => {
  const { wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  assert.deepEqual(untermedCodeNames(wiki, 'Uses `AuthService`.'), ['AuthService']);
  writeFileSync(wiki.paths.glossary, 'AuthService: [\n');
  assert.deepEqual(untermedCodeNames(wiki, 'Uses `AuthService`.'), []);
});

test('DEC-093: 여러 줄로 적은 요청은 줄 사이를 " / "로 잇는다', () => {
  const { wiki } = setupFixtureWiki();
  assert.equal(addUserRequest(wiki, 'Fix login\n\n  then   ship it\r\n').text, 'Fix login / then ship it');
});

test('DEC-101: 추적하지 않는 파일을 숨기도록 git을 설정한 사람에게도 새 파일을 새 파일로 보인다', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = setupFixtureWiki();
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('config', 'status.showUntrackedFiles', 'no');
  writeFileSync(join(root, 'src/fresh.ts'), 'export const fresh = 1;\n');
  await refreshWiki(wiki);
  assert.equal(getFileHistory(wiki, 'src/fresh.ts').untracked, true);
});

test('DEC-084: 셸 명령 앞에서 막고 보인 결정도 쓰인 결정으로 센다', () => {
  const { wiki } = setupFixtureWiki();
  const now = new Date();
  mkdirSync(wiki.paths.dir, { recursive: true });
  writeFileSync(wiki.paths.usageLog, `${JSON.stringify({ ts: now.toISOString(), type: 'push', event: 'before_shell', action: 'deny', docs: ['DEC-001'] })}\n`);
  assert.deepEqual([...usedDocIds({ db: wiki.db, paths: wiki.paths, now, days: 30 } as never)], ['DEC-001']);
});

test('DEC-197: 한 묶음에 같은 문서를 대상 없이 두 번 적어도 값 바뀜을 함께 닫지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const put = (n: number, extra = '') => rewrite(join(root, 'src/limit.ts'), `export const MAX_ROWS = ${n};\n${extra}`);
  put(40);
  await refreshWiki(wiki);
  const id = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: 'Rows', body: '## Decision\n\nAt most 40 rows (`MAX_ROWS`).', covers: ['src/types.ts'] }).id).id;
  put(50);
  rewrite(join(root, 'src/types.ts'), 'export type Changed = 1;\n');
  await refreshWiki(wiki);
  await resolveStaleByAi(wiki, [{ docId: id, note: 'types are fine' }, { docId: id, note: 'types are fine' }]);
  assert.deepEqual(wiki.db.all<{ state: string }>("SELECT state FROM links WHERE doc_id = ? AND source = 'value'", id).map(r => r.state), ['drift']);
});
