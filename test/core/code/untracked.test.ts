import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getCodeEntryStats, getCodeGaps, getCodeView, getSourceFile, openWiki, pushBeforeEdit, refreshWiki, setCodeTracked, writeIntentDoc, type Wiki } from '../../../src/core/api.ts';
import { untrackedFolderOf, untrackedFolders } from '../../../src/core/code/files.ts';
import { loadConfig } from '../../../src/core/config/index.ts';
import { topicTaskInputs } from '../../../src/core/tasks/bootstrap.ts';
import { setupFixtureWiki, tempDir } from '../../helpers.ts';

test('추적 해제 폴더는 와일드카드 없는 `폴더/**` 제외 규칙이고, .git·.devwiki와 다른 폴더 안의 것은 빼며, 경로 마디가 이상하면 폴더 안으로 보지 않는다', () => {
  assert.deepEqual(
    untrackedFolders(['**/node_modules/**', 'data/**', 'data/raw/**', 'logs/2024/**', '.devwiki/**', 'a/.git/**', 'x/*.log', 'out/*/**', '../up/**']),
    ['data', 'logs/2024'],
  );
  const folders = ['data/raw'];
  assert.equal(untrackedFolderOf(folders, 'data/raw'), 'data/raw');
  assert.equal(untrackedFolderOf(folders, 'data/raw/a.csv'), 'data/raw');
  assert.equal(untrackedFolderOf(folders, 'data/rawx'), undefined, '이름 앞부분만 같은 폴더');
  for (const bad of ['data/raw/../../secret.txt', 'data/raw/./a.csv', 'data/raw//a.csv', 'data/raw/..\\..\\secret.txt']) {
    assert.equal(untrackedFolderOf(folders, bad), undefined, bad);
  }
  // 같은 .git 폴더를 여는 다른 이름들 (Windows·macOS)
  for (const git of ['.git', '.GIT', 'GIT~1', '.git.', '.git ', '.git::$INDEX_ALLOCATION', 'GI7D29~1']) {
    assert.equal(untrackedFolderOf(folders, `data/raw/x/${git}/config`), undefined, git);
  }
  for (const ok of ['.gitignore', '.github', 'git', 'digit~1']) assert.equal(untrackedFolderOf(folders, `data/raw/${ok}`), 'data/raw', ok);
});

test('추적 해제 폴더 안 git 저장소는 다른 이름이나 링크로 물어도 목록과 내용을 주지 않는다', async () => {
  const { root, wiki } = await setup();
  const repo = join(root, 'data', 'raw', 'inner');
  mkdirSync(join(repo, '.git'), { recursive: true });
  writeFileSync(join(repo, '.git', 'config'), 'url = https://user:token@example.test/x\n');
  symlinkSync(join(repo, '.git'), join(root, 'data', 'raw', 'link'), 'junction');
  setCodeTracked(wiki, 'data/raw', false);
  await refreshWiki(wiki, { scanCode: true });
  for (const dir of ['inner/.git', 'inner/.GIT', 'inner/GIT~1', 'inner/.git::$INDEX_ALLOCATION', 'link']) {
    assert.throws(() => getSourceFile(wiki, `data/raw/${dir}/config`), { key: 'code.notFound' }, dir);
    await assert.rejects(getCodeView(wiki, `data/raw/${dir}`), { key: 'code.notFound' }, dir);
  }
  const inner = await getCodeView(wiki, 'data/raw/inner');
  assert.deepEqual(inner.kind === 'untracked' && inner.entries, []);
  assert.equal(getSourceFile(wiki, 'data/raw/sub/b.txt').text, 'log line\n', '다른 파일은 그대로 읽는다');
});

/** data/raw(추적 해제 대상)와 data/keep.py가 있는 위키 */
async function setup(): Promise<{ root: string; wiki: Wiki }> {
  const { root, wiki } = setupFixtureWiki();
  mkdirSync(join(root, 'data', 'raw', 'sub'), { recursive: true });
  writeFileSync(join(root, 'data', 'keep.py'), 'def keep():\n    return 1\n');
  writeFileSync(join(root, 'data', 'raw', 'a.csv'), 'id,value\n1,2\n');
  writeFileSync(join(root, 'data', 'raw', 'bin.dat'), Buffer.from([1, 0, 2, 0]));
  writeFileSync(join(root, 'data', 'raw', 'sub', 'b.txt'), 'log line\n');
  writeFileSync(join(root, 'secret.txt'), 'token\n');
  await refreshWiki(wiki, { scanCode: true });
  return { root, wiki };
}

const indexed = (wiki: Wiki, prefix: string) => wiki.db.all<{ path: string }>('SELECT path FROM files WHERE substr(path, 1, ?) = ?', prefix.length, prefix).map(r => r.path);

test('폴더 추적을 해제하면 색인에서 빠지고, 코드 탭에는 설명 대상 하나인 줄로 남으며, 안은 디스크에서 바로 본다. 다시 추적하면 돌아온다 (REQ-112)', async () => {
  const { root, wiki } = await setup();
  assert.equal(indexed(wiki, 'data/raw/').length, 3);
  assert.throws(() => setCodeTracked(wiki, 'data/raw', true), /notUntracked|추적 해제한 폴더가 아닙니다|not an untracked/);
  assert.throws(() => setCodeTracked(wiki, 'nope', false), /code\.notFound|nope/);

  const exclude = setCodeTracked(wiki, 'data/raw', false);
  assert.ok(exclude.includes('data/raw/**'));
  assert.ok(loadConfig(join(root, '.devwiki', 'config.yaml')).config.exclude.includes('data/raw/**'), '설정 파일에 저장한다');
  await refreshWiki(wiki, { scanCode: true });
  assert.deepEqual(indexed(wiki, 'data/raw/'), [], '색인에서 빠진다');

  // 코드 탭: 바로 위 폴더에는 추적 안 함 줄로, 루트에서는 data 항목의 수에 설명 대상 하나로 들어간다
  const data = await getCodeView(wiki, 'data');
  assert.equal(data.kind, 'dir');
  const raw = data.kind === 'dir' ? data.entries.find(e => e.name === 'raw') : undefined;
  assert.deepEqual(raw && { untracked: raw.untracked, files: raw.files, describable: raw.describable, described: raw.described }, { untracked: true, files: 0, describable: 1, described: 0 });
  const rootView = await getCodeView(wiki, '');
  const dataEntry = rootView.kind === 'dir' ? rootView.entries.find(e => e.name === 'data') : undefined;
  assert.equal(dataEntry?.describable, 2, 'keep.py 하나와 추적 해제 폴더 하나');
  const shallow = await getCodeView(wiki, '', { shallow: true });
  assert.equal(shallow.kind === 'dir' && shallow.entries.find(e => e.name === 'data')?.pending, true);
  assert.equal((await getCodeEntryStats(wiki, 'data')).describable, 2, '얕게 받은 뒤 따로 센 수도 같다');

  const gaps = await getCodeGaps(wiki, '');
  assert.ok(gaps.gaps.some(g => g.path === 'data/raw' && g.untracked), '설명 없는 목록에 폴더로 오른다');
  assert.ok(topicTaskInputs(wiki.db, []).some(t => t.files.includes('data/raw/**')), '초기 적재 작업은 폴더 전체로 담는다');

  // 안은 디스크에서 바로: 폴더 먼저, 이름순
  const inside = await getCodeView(wiki, 'data/raw');
  assert.equal(inside.kind, 'untracked');
  if (inside.kind === 'untracked') {
    assert.equal(inside.folder, 'data/raw');
    assert.deepEqual(inside.entries?.map(e => [e.kind, e.name]), [['dir', 'sub'], ['file', 'a.csv'], ['file', 'bin.dat']]);
    assert.equal(inside.total, 3);
  }
  const file = await getCodeView(wiki, 'data/raw/sub/b.txt');
  assert.deepEqual(file.kind === 'untracked' && [file.folder, file.entries], ['data/raw', undefined]);
  assert.equal(getSourceFile(wiki, 'data/raw/a.csv').text, 'id,value\n1,2\n');
  assert.throws(() => getSourceFile(wiki, 'data/raw/bin.dat'), /binary|이진/);
  assert.throws(() => getSourceFile(wiki, 'data/raw/../../secret.txt'), /notFound|secret/, '폴더 밖으로 나가는 경로는 읽지 않는다');
  await assert.rejects(getCodeView(wiki, 'data/raw/../../secret.txt'));

  // 다시 추적
  setCodeTracked(wiki, 'data/raw', true);
  await refreshWiki(wiki, { scanCode: true });
  assert.equal(indexed(wiki, 'data/raw/').length, 3);
  assert.equal((await getCodeView(wiki, 'data/raw')).kind, 'dir');
});

test('추적 해제 폴더를 통째로 가리키는 연결은 정상이고 설명으로 세며, 폴더 안 파일을 가리키는 연결은 디스크에 있는지만 본다 (REQ-112·119)', async () => {
  const { wiki } = await setup();
  setCodeTracked(wiki, 'data/raw', false);
  await refreshWiki(wiki, { scanCode: true });
  const topic = writeIntentDoc(wiki, { type: 'topic', title: 'Raw data', body: '전처리 결과 폴더.', covers: ['data/raw/**'] });
  const structure = writeIntentDoc(wiki, { type: 'decision', title: 'Raw layout', body: '## 결정\n\n폴더째 둔다.', covers: ['structure:data/raw'] });
  const inner = writeIntentDoc(wiki, { type: 'decision', title: 'CSV format', body: '## 결정\n\nCSV.', covers: ['data/raw/a.csv'] });
  // 제안 상태의 결정은 연결을 계산하지 않는다
  acceptIntentDoc(wiki, structure.id);
  acceptIntentDoc(wiki, inner.id);
  await refreshWiki(wiki);
  const state = (id: string) => wiki.db.all<{ target: string; state: string }>('SELECT target, state FROM links WHERE doc_id = ?', id).map(l => l.state);
  assert.deepEqual(state(topic.id), ['ok']);
  assert.deepEqual(state(structure.id), ['ok']);
  assert.deepEqual(state(inner.id), ['ok'], '폴더 안 파일도 디스크에 있으면 정상이다 (REQ-119)');
  assert.deepEqual(inner.coverIssues ?? [], []);

  const data = await getCodeView(wiki, 'data');
  const raw = data.kind === 'dir' ? data.entries.find(e => e.name === 'raw') : undefined;
  assert.equal(raw?.described, 1, '주제가 폴더를 설명한다');
  assert.equal(raw?.docs, 2, '폴더를 통째로 가리키는 문서만 센다 (폴더 안 파일의 연결은 그 파일 화면에 보인다)');
  assert.ok(!(await getCodeGaps(wiki, '')).gaps.some(g => g.path === 'data/raw'));
  const inside = await getCodeView(wiki, 'data/raw');
  assert.deepEqual(inside.kind === 'untracked' && [...new Set(inside.docs.map(d => d.id))].sort(), [topic.id, structure.id].sort(), '폴더 화면에는 폴더를 통째로 가리키는 문서만');
  assert.equal(inside.kind === 'untracked' && inside.described, true, '구조 연결이나 위쪽 glob으로 건 주제도 폴더를 설명한 것이다');

  // 폴더 안을 아무리 바꿔도 stale이 되지 않는다
  writeFileSync(join(wiki.paths.root, 'data', 'raw', 'a.csv'), 'changed\n');
  await refreshWiki(wiki, { scanCode: true });
  assert.deepEqual(state(topic.id), ['ok']);
});

test('추적 해제 폴더 안쪽(하위 폴더·파일·glob)에 건 연결은 디스크에 있으면 정상, 없으면 끊김이고, 그 화면에 문서가 보인다 (REQ-119)', async () => {
  const { root, wiki } = await setup();
  setCodeTracked(wiki, 'data/raw', false);
  await refreshWiki(wiki, { scanCode: true });
  const id = writeIntentDoc(wiki, { type: 'topic', title: '현장 매체', body: '버전별 사본', covers: ['data/raw/sub', 'data/raw/a.csv', 'data/raw/sub/**', 'data/raw/gone'] }).id;
  const states = () => Object.fromEntries(wiki.db.all<{ target: string; state: string }>('SELECT target, state FROM links WHERE doc_id = ?', id).map(r => [r.target, r.state]));
  assert.deepEqual(states(), { 'data/raw/sub': 'ok', 'data/raw/a.csv': 'ok', 'data/raw/sub/**': 'ok', 'data/raw/gone': 'broken' });
  writeFileSync(join(root, 'data', 'raw', 'a.csv'), 'id,value\n1,3\n');
  await refreshWiki(wiki, { scanCode: true });
  assert.equal(states()['data/raw/a.csv'], 'ok', '내용이 바뀌어도 있고 없음만 본다');

  const sub = await getCodeView(wiki, 'data/raw/sub');
  assert.equal(sub.kind, 'untracked');
  assert.deepEqual(sub.kind === 'untracked' && [...new Set(sub.docs.map(d => d.id))], [id], '안쪽 폴더에 건 문서가 그 화면에 보인다');
  assert.equal(sub.kind === 'untracked' && sub.described, false, '안쪽에만 건 주제는 추적 해제한 폴더를 설명한 것이 아니다');
  const file = await getCodeView(wiki, 'data/raw/a.csv');
  assert.deepEqual(file.kind === 'untracked' && file.docs.map(d => d.target), ['data/raw/a.csv']);
});

test('코드 탭 폴더 화면은 그 폴더 자체에 걸린 문서(폴더 경로 그대로·폴더 전체 glob)를 보인다 (REQ-120)', async () => {
  const { wiki } = await setup();
  const id = writeIntentDoc(wiki, { type: 'topic', title: '데이터 폴더', body: '데이터를 둔다', covers: ['data/**'] }).id;
  const view = await getCodeView(wiki, 'data');
  assert.deepEqual(view.kind === 'dir' && view.docs.map(d => [d.id, d.target]), [[id, 'data/**']]);
  const rootView = await getCodeView(wiki, '');
  assert.deepEqual(rootView.kind === 'dir' && rootView.docs, [], '루트는 비운다');
});

test('이름에 glob 특수 문자가 든 폴더도 그 폴더만 추적 해제하고, 추적 해제 폴더로 보이며, 다시 추적할 수 있다 (RPT-004 H7)', async () => {
  const { root, wiki } = await setup();
  for (const dir of ['foo[1]', 'foo1', 'app/(auth)']) {
    mkdirSync(join(root, ...dir.split('/')), { recursive: true });
    writeFileSync(join(root, ...dir.split('/'), 'x.txt'), 'x\n');
  }
  await refreshWiki(wiki, { scanCode: true });
  for (const name of ['foo[1]', 'app/(auth)']) {
    const exclude = setCodeTracked(wiki, name, false);
    await refreshWiki(wiki, { scanCode: true });
    assert.deepEqual(indexed(wiki, `${name}/`), [], name);
    assert.ok(untrackedFolders(exclude).includes(name), name);
    assert.equal((await getCodeView(wiki, name)).kind, 'untracked', name);
  }
  assert.deepEqual(indexed(wiki, 'foo1/'), ['foo1/x.txt'], '이름이 비슷한 다른 폴더는 그대로 색인한다');
  setCodeTracked(wiki, 'foo[1]', true);
  await refreshWiki(wiki, { scanCode: true });
  assert.deepEqual(indexed(wiki, 'foo[1]/'), ['foo[1]/x.txt']);
});

test('이미 걸린 연결은 폴더를 추적 해제하거나 다시 추적해도 stale이 되지 않는다 (RPT-004 A3)', async () => {
  const { wiki } = await setup();
  const id = writeIntentDoc(wiki, { type: 'topic', title: 'Raw', body: '원본 폴더.', covers: ['data/raw/**', 'data/raw/a.csv'] }).id;
  const states = () => wiki.db.all<{ state: string }>('SELECT state FROM links WHERE doc_id = ? ORDER BY target', id).map(r => r.state);
  assert.deepEqual(states(), ['ok', 'ok']);
  setCodeTracked(wiki, 'data/raw', false);
  await refreshWiki(wiki, { scanCode: true });
  assert.deepEqual(states(), ['ok', 'ok'], '해제 직후');
  setCodeTracked(wiki, 'data/raw', true);
  await refreshWiki(wiki, { scanCode: true });
  assert.deepEqual(states(), ['ok', 'ok'], '다시 추적한 뒤');
});

test('추적 해제 폴더 안의 glob 연결은 디스크에서 실제로 맞는 파일이 있어야 정상이다 (RPT-004 A4)', async () => {
  const { root, wiki } = await setup();
  writeFileSync(join(root, 'data', 'raw', 'run_1.csv'), 'x\n');
  setCodeTracked(wiki, 'data/raw', false);
  await refreshWiki(wiki, { scanCode: true });
  const id = writeIntentDoc(wiki, { type: 'topic', title: '실행 결과', body: '결과 파일.', covers: ['data/raw/run_*.csv', 'data/raw/*.parquet', 'data/raw/**/*.txt'] }).id;
  const states = Object.fromEntries(wiki.db.all<{ target: string; state: string }>('SELECT target, state FROM links WHERE doc_id = ?', id).map(r => [r.target, r.state]));
  assert.deepEqual(states, { 'data/raw/run_*.csv': 'ok', 'data/raw/*.parquet': 'broken', 'data/raw/**/*.txt': 'ok' });
});

test('추적 해제 폴더 안 파일에 건 결정은 그 파일을 고치기 전에 AI에게 보인다 (RPT-004 C3)', async () => {
  const { root, wiki } = await setup();
  setCodeTracked(wiki, 'data/raw', false);
  await refreshWiki(wiki, { scanCode: true });
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'CSV 형식', body: '## 결정\n\n쉼표로 나눈다.', covers: ['data/raw/a.csv'] });
  acceptIntentDoc(wiki, dec.id);
  await refreshWiki(wiki);
  const action = pushBeforeEdit(wiki, 'untracked-hook', join(root, 'data', 'raw', 'a.csv'));
  assert.equal(action.kind, 'deny');
  assert.match(action.kind === 'deny' ? (action.text ?? '') : '', new RegExp(dec.id));
  assert.equal(pushBeforeEdit(wiki, 'untracked-hook', join(root, 'data', 'raw', '.git', 'config')).kind, 'none', '.git 안은 보지 않는다');
});

test('다른 프로세스가 추적 해제하면 떠 있던 위키도 다음 갱신에서 따르고, 설정 한 절을 고칠 때 다른 프로세스가 더한 줄을 지우지 않는다 (RPT-004 H3)', async () => {
  const { root, wiki } = await setup();
  mkdirSync(join(root, 'logs'));
  writeFileSync(join(root, 'logs', 'run.log'), 'line\n');
  await refreshWiki(wiki, { scanCode: true });
  // 임시 폴더를 지우기 전에 닫아야 해서 after가 아니라 finally로 닫는다
  const other = openWiki(root);
  try {
    setCodeTracked(wiki, 'data/raw', false);
    await refreshWiki(wiki, { scanCode: true });
    await refreshWiki(other, { scanCode: true });
    assert.deepEqual(indexed(other, 'data/raw/'), [], '떠 있던 쪽이 옛 설정으로 다시 색인하지 않는다');
    // other는 data/raw/**를 더하기 전의 설정을 들고 있었다. 그 위에 다른 폴더를 해제해도 앞의 줄이 남는다
    setCodeTracked(other, 'logs', false);
  } finally {
    other.close();
  }
  const exclude = loadConfig(join(root, '.devwiki', 'config.yaml')).config.exclude;
  assert.ok(exclude.includes('data/raw/**') && exclude.includes('logs/**'), exclude.join(', '));
});

test('exclude 앞의 ./는 떼고 읽어 색인 제외와 추적 해제 폴더가 같은 뜻이 된다 (RPT-004 A10)', () => {
  const file = join(tempDir(), 'config.yaml');
  writeFileSync(file, 'exclude:\n  - "./data/**"\ndescribe:\n  exclude:\n    - "./out/**"\n');
  const { config } = loadConfig(file);
  assert.deepEqual([config.exclude, config.describe.exclude], [['data/**'], ['out/**']]);
  assert.ok(readFileSync(file, 'utf8').includes('./data/**'), '파일은 고치지 않는다');
});
