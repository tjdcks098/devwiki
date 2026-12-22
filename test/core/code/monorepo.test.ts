import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  createWikiSkeleton,
  getFileBlame,
  getFileHistory,
  getSymbolChanges,
  getWorkingChanges,
  getWorkingSymbolCounts,
  openWiki,
  pushAfterShell,
  updateCodeIndex,
} from '../../../src/core/api.ts';
import { gitChangedFiles, gitStatusAt, gitStatusAtAsync, gitTrackedFiles } from '../../../src/core/code/files.ts';
import { tempDir } from '../../helpers.ts';

const FIXTURE = fileURLToPath(new URL('../../fixtures/sample-ts/', import.meta.url));
const hasGit = spawnSync('git', ['--version']).status === 0;
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

// 위키 루트가 저장소의 하위 폴더(모노레포의 패키지)일 때: git의 status·log·diff는 최상위 기준 경로를 낸다
test('위키 루트가 저장소 하위 폴더여도 바뀐 파일·이력·diff·심볼 변경을 루트 기준 경로로 보고 바깥 파일은 뺀다', { skip: !hasGit && 'git이 없음' }, async () => {
  const top = tempDir();
  const root = join(top, 'packages', 'app');
  mkdirSync(root, { recursive: true });
  cpSync(FIXTURE, root, { recursive: true });
  mkdirSync(join(top, 'other'));
  writeFileSync(join(top, 'other', 'x.ts'), 'export const x = 1;\n');
  git(top, 'init', '-q');
  git(top, 'config', 'user.email', 't@example.com');
  git(top, 'config', 'user.name', 't');
  git(top, 'config', 'core.autocrlf', 'false');
  git(top, 'add', '-A');
  git(top, 'commit', '-qm', 'first');
  createWikiSkeleton(root);
  const wiki = openWiki(root);
  // 임시 폴더를 지우기 전에 닫아야 한다 (Windows는 열린 DB 파일을 지우지 못한다)
  try {
    await updateCodeIndex(wiki);

    const file = 'src/auth/service.ts';
    writeFileSync(join(root, file), readFileSync(join(root, file), 'utf8') + '\nexport function added() {}\n');
    git(top, 'add', '-A');
    git(top, 'commit', '-qm', 'second');
    writeFileSync(join(root, file), readFileSync(join(root, file), 'utf8') + '\nexport function later() {}\n');
    writeFileSync(join(top, 'other', 'x.ts'), 'export const x = 2;\n');

    assert.deepEqual(gitChangedFiles(root)?.filter(p => !p.startsWith('.devwiki/')), [file], '바깥 파일은 빼고 루트 기준으로');
    const changes = await getWorkingChanges(wiki);
    const entry = changes.files.find(f => f.path === file);
    assert.ok(entry, '커밋 전 변경에 루트 기준 경로로 나온다');
    assert.equal(entry.added, 2, 'diff 줄 수도 맞춘다');
    assert.ok(!changes.files.some(f => f.path.includes('other/')));
    assert.deepEqual((await getWorkingSymbolCounts(wiki))[file], { added: 1, modified: 0, removed: 0, names: ['later'] });

    const history = getFileHistory(wiki, file);
    assert.deepEqual(history.commits.map(c => c.path), [file, file, file]);
    const second = history.commits[1]!.hash!;
    const sc = await getSymbolChanges(wiki, file, second);
    assert.deepEqual(sc.added.map(s => s.name), ['added'], '커밋 시점 내용도 루트 기준으로 읽는다');
    assert.ok(getFileBlame(wiki, file).runs.length > 0);
  } finally {
    wiki.close();
  }
});

test('하위 폴더 루트: 함께 띄우는 git(status·ls-files)도 루트 기준이고, 셸 뒤 hook은 루트 안 바뀐 파일과 지운 새 파일을 반영한다', { skip: !hasGit && 'git이 없음' }, async () => {
  const top = tempDir();
  const root = join(top, 'packages', 'app');
  mkdirSync(root, { recursive: true });
  cpSync(FIXTURE, root, { recursive: true });
  mkdirSync(join(top, 'other'));
  writeFileSync(join(top, 'other', 'x.ts'), 'export const x = 1;\n');
  git(top, 'init', '-q');
  git(top, 'config', 'user.email', 't@example.com');
  git(top, 'config', 'user.name', 't');
  git(top, 'config', 'core.autocrlf', 'false');
  git(top, 'add', '-A');
  git(top, 'commit', '-qm', 'first');
  createWikiSkeleton(root);
  const wiki = openWiki(root);
  try {
    await updateCodeIndex(wiki);
    const file = 'src/auth/service.ts';
    writeFileSync(join(root, file), readFileSync(join(root, file), 'utf8') + '\nexport function later() {}\n');
    writeFileSync(join(root, 'src', 'fresh.ts'), 'export function fresh() {}\n');
    writeFileSync(join(top, 'other', 'x.ts'), 'export const x = 2;\n');

    assert.deepEqual(await gitStatusAtAsync(root), gitStatusAt(root), '기다리지 않는 판도 같은 status를 낸다');
    const tracked = await gitTrackedFiles(root);
    assert.ok(tracked?.has(file) && !tracked.has('src/fresh.ts') && ![...tracked].some(p => p.includes('other/')), '추적 파일도 루트 기준이다');

    await pushAfterShell(wiki, 's');
    const names = () => wiki.db.all<{ name: string }>("SELECT name FROM symbols WHERE name IN ('later', 'fresh')").map(r => r.name).sort();
    assert.deepEqual(names(), ['fresh', 'later'], '셸이 고친 파일과 새 파일을 색인한다');
    assert.ok(!wiki.db.all<{ path: string }>('SELECT path FROM files').some(r => r.path.includes('other/')), '루트 밖 파일은 넣지 않는다');

    rmSync(join(root, 'src', 'fresh.ts'));
    await pushAfterShell(wiki, 's');
    assert.deepEqual(names(), ['later'], '셸로 지운 추적 안 된 새 파일을 색인에서 뺀다');
  } finally {
    wiki.close();
  }
});

test('작업 트리 쪽 이름 바꿈(add -N 뒤)의 원래 경로와, 셸로 지운 추적 안 된 파일도 바뀐 파일로 낸다', { skip: !hasGit && 'git이 없음' }, () => {
  const root = tempDir();
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 't@example.com');
  git(root, 'config', 'user.name', 't');
  writeFileSync(join(root, 'old.txt'), 'same content for rename detection\n'.repeat(5));
  writeFileSync(join(root, 'kept.ts'), 'export const k = 1;\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'first');
  writeFileSync(join(root, 'new.txt'), readFileSync(join(root, 'old.txt'), 'utf8'));
  rmSync(join(root, 'old.txt'));
  git(root, 'add', '-N', 'new.txt');
  assert.match(git(root, 'status', '--porcelain'), /^ R /m, 'git이 작업 트리 쪽 이름 바꿈으로 낸다');
  assert.deepEqual(gitChangedFiles(root)?.sort(), ['new.txt', 'old.txt']);

  // 색인에는 있지만 git이 추적하지 않던 새 파일을 지우면 status에 나오지 않는다
  assert.deepEqual(gitChangedFiles(root, ['kept.ts', 'gone.ts', 'new.txt'])?.sort(), ['gone.ts', 'new.txt', 'old.txt']);
});
