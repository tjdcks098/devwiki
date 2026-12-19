import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  updateCodeIndex,
} from '../../../src/core/api.ts';
import { gitChangedFiles } from '../../../src/core/code/files.ts';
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
    assert.deepEqual((await getWorkingSymbolCounts(wiki))[file], { added: 1, modified: 0, removed: 0 });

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
