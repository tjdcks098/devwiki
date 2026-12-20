import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getCodeEntryStats, getCodeGaps, getCodeView, getSourceFile, refreshWiki, setCodeTracked, writeIntentDoc, type Wiki } from '../../../src/core/api.ts';
import { untrackedFolderOf, untrackedFolders } from '../../../src/core/code/files.ts';
import { loadConfig } from '../../../src/core/config/index.ts';
import { topicTaskInputs } from '../../../src/core/tasks/bootstrap.ts';
import { setupFixtureWiki } from '../../helpers.ts';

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

test('추적 해제 폴더를 통째로 가리키는 연결은 정상이고 설명으로 세며, 폴더 안 파일을 가리키는 연결은 색인에서 제외된 경로로 끊긴다 (REQ-112)', async () => {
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
  assert.deepEqual(state(inner.id), ['broken']);
  assert.deepEqual(inner.coverIssues?.map(i => i.reason), ['excluded']);

  const data = await getCodeView(wiki, 'data');
  const raw = data.kind === 'dir' ? data.entries.find(e => e.name === 'raw') : undefined;
  assert.equal(raw?.described, 1, '주제가 폴더를 설명한다');
  assert.equal(raw?.docs, 2, '폴더를 통째로 가리키는 문서만 센다 (폴더 안 파일의 연결은 끊김으로 따로 알린다)');
  assert.ok(!(await getCodeGaps(wiki, '')).gaps.some(g => g.path === 'data/raw'));
  const inside = await getCodeView(wiki, 'data/raw');
  assert.deepEqual(inside.kind === 'untracked' && [...new Set(inside.docs.map(d => d.id))].sort(), [topic.id, structure.id].sort(), '폴더 화면에는 폴더를 통째로 가리키는 문서만');

  // 폴더 안을 아무리 바꿔도 stale이 되지 않는다
  writeFileSync(join(wiki.paths.root, 'data', 'raw', 'a.csv'), 'changed\n');
  await refreshWiki(wiki, { scanCode: true });
  assert.deepEqual(state(topic.id), ['ok']);
});
