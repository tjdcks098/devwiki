import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getCodeActivity, getRecentInDir, getSymbolChanges, getSymbolHistory, getSymbolPatch, getWorkingLineChanges, getWorkingSymbolCounts, getFileBlame, getLastCodeChanges, getFileCommitPatch, getFileHistory, getWorkingChanges, getWorkingPatch, refreshWiki, writeIntentDoc } from '../../../src/core/api.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const hasGit = spawnSync('git', ['--version']).status === 0;

test('변경 이력: 이 파일을 바꾼 커밋(이름 바뀐 앞쪽 포함)과 커밋 전 변경, 커밋별 바뀐 줄', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = setupFixtureWiki();
  const g = (...args: string[]) => spawnSync('git', ['-c', 'user.name=tester', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' });
  g('init', '-q');
  g('add', '-A');
  g('commit', '-qm', 'first');
  mkdirSync(join(root, 'src/shared'), { recursive: true });
  renameSync(join(root, 'src/types.ts'), join(root, 'src/shared/types.ts'));
  g('add', '-A');
  g('commit', '-qm', 'move types');
  const file = join(root, 'src/shared/types.ts');
  writeFileSync(file, readFileSync(file, 'utf8') + 'export type Second = 2;\n');
  g('commit', '-qam', 'add Second');
  writeFileSync(file, readFileSync(file, 'utf8') + 'export type Draft = 3;\n');
  writeFileSync(join(root, 'src/shared/new.ts'), 'export const n = 1;\n');
  await refreshWiki(wiki);

  const h = getFileHistory(wiki, 'src/shared/types.ts');
  assert.equal(h.available, true);
  assert.deepEqual(h.commits.map(c => c.subject), [null, 'add Second', 'move types', 'first'], '커밋 전 변경이 맨 앞');
  assert.equal(h.commits.at(-1)!.path, 'src/types.ts', '이름 바뀌기 전 경로');
  assert.equal(h.commits[1]!.author, 'tester');

  assert.match(getFileCommitPatch(wiki, 'src/shared/types.ts', null).patch, /^\+export type Draft = 3;$/m);
  const second = getFileCommitPatch(wiki, 'src/shared/types.ts', h.commits[1]!.hash, h.commits[1]!.path).patch;
  assert.match(second, /^\+export type Second = 2;$/m);
  assert.doesNotMatch(second, /Draft/);
  assert.match(getFileCommitPatch(wiki, 'src/shared/types.ts', h.commits[3]!.hash, 'src/types.ts').patch, /^\+/m, '처음 만든 커밋은 모두 + 줄');

  assert.equal(getFileHistory(wiki, 'src/shared/new.ts').untracked, true);
  assert.throws(() => getFileCommitPatch(wiki, 'src/shared/types.ts', 'HEAD; rm'), /types\.ts/);
  assert.throws(() => getFileHistory(wiki, 'nope.ts'), /nope\.ts/);
});

test('커밋 전 변경: 바뀐 파일·줄 수·걸린 문서, 파일별 diff (위키 문서는 따로 센다)', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = setupFixtureWiki();
  const g = (...args: string[]) => spawnSync('git', ['-c', 'user.name=tester', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' });
  await refreshWiki(wiki);
  const doc = writeIntentDoc(wiki, { type: 'decision', title: '타입 결정', body: '본문', covers: ['src/types.ts'] });
  acceptIntentDoc(wiki, doc.id);
  const pinned = writeIntentDoc(wiki, { type: 'decision', title: '사용자 결정', body: '본문', covers: ['src/types.ts#User', 'src/types.ts'] });
  acceptIntentDoc(wiki, pinned.id);
  g('init', '-q');
  g('add', '-A');
  g('commit', '-qm', 'base');
  const file = join(root, 'src/types.ts');
  writeFileSync(file, readFileSync(file, 'utf8') + 'export type Draft = 3;\n');
  writeFileSync(join(root, 'src/new.ts'), 'export const a = 1;\nexport const b = 2;\n');
  writeIntentDoc(wiki, { type: 'decision', title: '새 제안', body: '본문', covers: [] });
  await refreshWiki(wiki);

  const c = await getWorkingChanges(wiki);
  assert.equal(c.available, true);
  assert.deepEqual(c.files.map(f => [f.path, f.status]), [['src/new.ts', '?'], ['src/types.ts', 'M']]);
  const types = c.files.find(f => f.path === 'src/types.ts')!;
  assert.deepEqual([types.added, types.removed], [1, 0]);
  assert.deepEqual(types.docs.map(d => d.id), [doc.id, pinned.id]);
  assert.equal(types.docs[0]!.state, 'stale');
  assert.deepEqual(types.docs.map(d => d.symbols), [[], ['User']], '콕 집어 건 심볼만 알린다. 파일로만 걸렸으면 빈 목록');
  assert.ok(c.wikiFiles >= 1, '위키 문서 변경은 목록에 넣지 않고 센다');

  assert.match(getWorkingPatch(wiki, 'src/types.ts').patch, /^\+export type Draft = 3;$/m);
  assert.match(getWorkingPatch(wiki, 'src/new.ts').patch, /^\+export const b = 2;$/m, '새 파일은 모두 + 줄');
  assert.throws(() => getWorkingPatch(wiki, 'src/util/helpers.ts'), /helpers/, '바뀌지 않은 파일은 받지 않는다');
});

test('줄별 커밋·코드 활동·최근 코드 변경: git 한 번으로 줄 묶음, 주제와 정한 결정의 커밋, 문서별 마지막 변경', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = setupFixtureWiki();
  const g = (...args: string[]) => spawnSync('git', ['-c', 'user.name=tester', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' });
  await refreshWiki(wiki);
  const dec = writeIntentDoc(wiki, { type: 'decision', title: '도우미 결정', body: '본문', covers: ['src/util/**'] });
  acceptIntentDoc(wiki, dec.id);
  const topic = writeIntentDoc(wiki, { type: 'topic', title: '타입 주제', body: `[[${dec.id}]]를 따른다.`, covers: ['src/types.ts'] });
  g('init', '-q');
  g('add', '-A');
  g('commit', '-qm', 'first');
  const file = join(root, 'src/types.ts');
  writeFileSync(file, readFileSync(file, 'utf8') + 'export type Second = 2;\n');
  g('commit', '-qam', 'add Second');
  writeFileSync(file, readFileSync(file, 'utf8') + 'export type Draft = 3;\n');
  await refreshWiki(wiki);

  const lines = readFileSync(file, 'utf8').split('\n').length - 1;
  const b = getFileBlame(wiki, 'src/types.ts');
  assert.equal(b.available, true);
  const subjects = b.runs.map(r => (r.hash ? b.commits[r.hash]!.subject : null));
  assert.deepEqual(subjects, ['first', 'add Second', null], '같은 커밋이 이어진 줄은 한 묶음, 커밋 전 줄은 null');
  assert.deepEqual([b.runs[0]!.start, b.runs.at(-1)!.end], [1, lines]);
  assert.equal(b.commits[b.runs[1]!.hash!]!.author, 'tester');
  writeFileSync(join(root, 'src/util/fresh.ts'), 'export const f = 1;\n');
  await refreshWiki(wiki);
  assert.equal(getFileBlame(wiki, 'src/util/fresh.ts').untracked, true);

  const a = await getCodeActivity(wiki, topic.id);
  assert.deepEqual(a.docs, [topic.id, dec.id], '주제와 본문에서 끌어온 결정');
  assert.deepEqual(a.commits.map(c => c.subject), ['add Second', 'first']);
  assert.deepEqual(a.commits[0]!.files, [{ path: 'src/types.ts', docs: [topic.id] }]);
  assert.ok(a.commits[1]!.files.some(f => f.path === 'src/util/helpers.ts' && f.docs.includes(dec.id)), 'glob 대상도 :(glob)로 찾는다');

  const last = await getLastCodeChanges(wiki);
  assert.equal(last.available, true);
  assert.equal(last.docs[dec.id]!.uncommitted, true, 'glob 아래 새 파일도 커밋 전 변경');
  assert.ok(last.docs[dec.id]!.at, '커밋 시각도 함께');
});

test('바뀐 심볼 요약(커밋 전·커밋)과 디렉터리 항목별 최근 변경', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = setupFixtureWiki();
  const g = (...args: string[]) => spawnSync('git', ['-c', 'user.name=tester', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' });
  const file = join(root, 'src/types.ts');
  // Windows에서 autocrlf로 받은 저장소는 예제가 CRLF다. 아래 줄 단위 수정이 맞도록 첫 커밋 전에 LF로 맞춘다
  writeFileSync(file, readFileSync(file, 'utf8').replaceAll('\r\n', '\n'));
  g('init', '-q');
  g('config', 'core.autocrlf', 'false');
  g('add', '-A');
  g('commit', '-qm', 'first');
  // User 수정, UserId 삭제, Added 추가, Role은 그대로 (위치만 옮김)
  writeFileSync(file, readFileSync(file, 'utf8').replace('  name: string;\n', '  name: string;\n  email: string;\n').replace("export type UserId = User['id'];\n", '') + 'export type Added = 1;\n');
  await refreshWiki(wiki);

  const names = (list: { name: string }[]) => list.map(s => s.name);
  const work = await getSymbolChanges(wiki, 'src/types.ts', null);
  assert.equal(work.supported, true);
  assert.deepEqual([names(work.added), names(work.modified), names(work.removed)], [['Added'], ['User'], ['UserId']]);
  await assert.rejects(getSymbolChanges(wiki, 'src/auth/service.ts', null), /service/, '바뀌지 않은 파일은 받지 않는다');
  assert.deepEqual((await getWorkingSymbolCounts(wiki))['src/types.ts'], { added: 1, modified: 1, removed: 1, names: ['Added', 'User', 'UserId'] });
  const lines = getWorkingLineChanges(wiki, 'src/types.ts');
  const text = readFileSync(file, 'utf8').split('\n');
  const addedLines = lines.added.flatMap(([a, b]) => text.slice(a - 1, b));
  assert.ok(addedLines.includes('  email: string;') && addedLines.includes('export type Added = 1;'), '추가한 줄 (지금 파일의 줄 번호)');
  assert.equal(lines.deletedAfter.length, 1, 'UserId 줄을 지운 자리');
  assert.deepEqual(getWorkingLineChanges(wiki, 'src/auth/service.ts'), { available: true, added: [], modified: [], deletedAfter: [], before: [] }, '바뀌지 않은 파일은 빈 표시');
  assert.ok(lines.before.some(b => b.text === "export type UserId = User['id'];"), '지운 줄의 이전 내용');

  g('commit', '-qam', 'change types');
  const head = g('rev-parse', 'HEAD').stdout.trim();
  const committed = await getSymbolChanges(wiki, 'src/types.ts', head, 'src/types.ts');
  assert.deepEqual([names(committed.added), names(committed.modified), names(committed.removed)], [['Added'], ['User'], ['UserId']]);
  const first = g('rev-list', '--max-parents=0', 'HEAD').stdout.trim();
  assert.ok((await getSymbolChanges(wiki, 'src/types.ts', first, 'src/types.ts')).added.length >= 3, '첫 커밋은 모두 추가');
  await assert.rejects(getSymbolChanges(wiki, 'src/types.ts', 'not-a-hash'), /not-a-hash/);

  const hist = await getSymbolHistory(wiki, 'src/types.ts', 'User');
  assert.deepEqual(hist.commits.map(c => [c.subject, c.change]), [['change types', 'modified'], ['first', 'added']], '심볼이 생긴 커밋에서 멈춘다');
  assert.deepEqual((await getSymbolHistory(wiki, 'src/types.ts', 'Role')).commits.map(c => c.change), ['added'], '위치만 옮긴 커밋은 넣지 않는다');
  const patch = await getSymbolPatch(wiki, 'src/types.ts', 'User', hist.commits[0]!.hash);
  assert.ok(patch.before!.startsWith('export interface User') && !patch.before!.includes('email') && patch.after!.includes('email'), '그 커밋에서 그 심볼만');
  assert.ok(!patch.after!.includes('Added'), '함께 바뀐 다른 심볼은 넣지 않는다');
  assert.equal((await getSymbolPatch(wiki, 'src/types.ts', 'User', hist.commits[1]!.hash)).before, null, '생긴 커밋은 바뀌기 전이 없다');
  await assert.rejects(getSymbolPatch(wiki, 'src/types.ts', 'User', 'HEAD; rm'), /types/, '커밋 해시만 받는다');
  writeFileSync(join(root, 'src/util/helpers.ts'), readFileSync(join(root, 'src/util/helpers.ts'), 'utf8') + '// draft\n');
  const top = getRecentInDir(wiki, '');
  assert.equal(top.entries['src']!.uncommitted, true);
  const src = getRecentInDir(wiki, 'src');
  assert.equal(src.entries['src/util']!.uncommitted, true);
  assert.equal(src.entries['src/types.ts']!.uncommitted, false);
  assert.ok(src.entries['src/types.ts']!.at! >= src.entries['src/auth']!.at!, '나중에 바꾼 파일이 더 최근');
});

test('리뷰 수정: CRLF 작업 트리, 한글 경로, 이름 바꿈 줄 수, 새 파일 줄 수, 지운 파일 이력, 제외 파일', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = setupFixtureWiki();
  const g = (...args: string[]) => spawnSync('git', ['-c', 'user.name=tester', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' });
  g('init', '-q');
  g('config', 'core.autocrlf', 'true');
  const two = (y: number) => `export function a() {\n  return 1;\n}\nexport function b() {\n  return ${y};\n}\n`;
  writeFileSync(join(root, 'src/crlf.ts'), two(2));
  writeFileSync(join(root, 'src/한글.ts'), 'export function k() {\n  return 1;\n}\n');
  writeFileSync(join(root, 'src/gone.ts'), 'export const gone = 1;\n');
  g('add', '-A');
  g('commit', '-qm', 'base');
  // git에는 LF로 담기고 작업 트리는 CRLF인 상태에서 b만 고친다
  writeFileSync(join(root, 'src/crlf.ts'), two(3).replace(/\n/g, '\r\n'));
  writeFileSync(join(root, 'src/한글.ts'), 'export function k() {\n  return 2;\n}\n');
  g('commit', '-qm', 'k 고침', '--', 'src/한글.ts');
  g('rm', '-q', 'src/gone.ts');
  g('commit', '-qm', 'gone 지움');
  g('mv', 'src/util/helpers.ts', 'src/util/helpers2.ts');
  writeFileSync(join(root, 'src/util/helpers2.ts'), readFileSync(join(root, 'src/util/helpers2.ts'), 'utf8') + 'export const more = 1;\n');
  writeFileSync(join(root, 'src/fresh.ts'), 'export const x = 1;\nexport const y = 2;\n');
  mkdirSync(join(root, 'secret'));
  writeFileSync(join(root, 'secret/key.ts'), 'export const key = "s3cr3t";\n');
  wiki.config.exclude.push('secret/**');
  await refreshWiki(wiki);

  const crlf = await getSymbolChanges(wiki, 'src/crlf.ts', null);
  assert.deepEqual(crlf.modified.map(s => s.name), ['b'], 'CRLF만 다른 a는 수정이 아니다');
  assert.equal((await getWorkingSymbolCounts(wiki))['src/crlf.ts']?.modified, 1);

  const kh = getFileHistory(wiki, 'src/한글.ts');
  assert.deepEqual(kh.commits.map(c => c.path), ['src/한글.ts', 'src/한글.ts'], '한글 경로가 따옴표·8진수로 바뀌지 않는다');
  assert.deepEqual((await getSymbolChanges(wiki, 'src/한글.ts', kh.commits[0]!.hash)).modified.map(s => s.name), ['k']);

  const c = await getWorkingChanges(wiki);
  const renamed = c.files.find(f => f.path === 'src/util/helpers2.ts')!;
  assert.equal(renamed.status, 'R');
  assert.deepEqual([renamed.added, renamed.removed], [1, 0], '이름 바꾼 파일도 줄 수가 나온다');
  assert.deepEqual([c.files.find(f => f.path === 'src/fresh.ts')!.added], [2], '끝 줄바꿈 뒤 빈 조각은 세지 않는다');
  assert.match(getWorkingPatch(wiki, 'src/fresh.ts').patch, /^@@ -0,0 \+1,2 @@\n\+export const x = 1;\n\+export const y = 2;$/);

  const gone = getFileHistory(wiki, 'src/gone.ts');
  assert.deepEqual(gone.commits.map(x => x.subject), ['gone 지움', 'base'], '지운 파일도 이력을 본다');
  assert.match(getFileCommitPatch(wiki, 'src/gone.ts', gone.commits[0]!.hash).patch, /^-export const gone = 1;$/m);

  assert.throws(() => getWorkingPatch(wiki, 'secret/key.ts'), /secret/, '제외 파일의 내용은 diff로도 주지 않는다');
  assert.throws(() => getFileHistory(wiki, 'secret/key.ts'), /secret/);
  assert.throws(() => getFileCommitPatch(wiki, 'src/types.ts', null, 'secret/key.ts'), /secret/);
});

test('심볼 이력: 갈라진 이력에서 커밋마다 제 부모와 비교한다', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = setupFixtureWiki();
  const at = (day: number) => ({ ...process.env, GIT_AUTHOR_DATE: `2026-01-0${day}T00:00:00`, GIT_COMMITTER_DATE: `2026-01-0${day}T00:00:00` });
  const g = (day: number, ...args: string[]) => spawnSync('git', ['-c', 'user.name=tester', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8', env: at(day) });
  const file = join(root, 'src/m.ts');
  const y = (n: number) => `export function Y() {\n  return ${n};\n}\n`;
  const x = 'export function X() {\n  return 1;\n}\n';
  g(1, 'init', '-q', '-b', 'main');
  writeFileSync(file, y(0));
  g(1, 'add', '-A');
  g(1, 'commit', '-qm', 'base');
  g(2, 'checkout', '-qb', 'side');
  writeFileSync(file, y(0) + x);
  g(2, 'commit', '-qam', 'X 추가');
  g(3, 'checkout', '-q', 'main');
  writeFileSync(file, y(9));
  g(3, 'commit', '-qam', 'Y 고침');
  g(4, 'merge', '-q', 'side', '-m', 'merge');
  await refreshWiki(wiki);

  // 날짜순 이력은 'Y 고침', 'X 추가', base: 'Y 고침'을 'X 추가'와 비교하면 X를 지운 것처럼 보인다
  assert.deepEqual((await getSymbolHistory(wiki, 'src/m.ts', 'X')).commits.map(c => [c.subject, c.change]), [['X 추가', 'added']]);
  assert.deepEqual((await getSymbolHistory(wiki, 'src/m.ts', 'Y')).commits.map(c => [c.subject, c.change]), [['Y 고침', 'modified'], ['base', 'added']]);
});

test('2차 검진 수정: 경로를 패턴으로 읽어 제외 파일·다른 파일이 섞이지 않고, 스테이지한 이름 바꿈은 옛 경로와 견준다', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = setupFixtureWiki();
  const g = (...args: string[]) => spawnSync('git', ['-c', 'user.name=tester', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' });
  g('init', '-q');
  mkdirSync(join(root, 'secret'));
  writeFileSync(join(root, 'secret/key.ts'), 'export const key = "TOPSECRET";\n');
  mkdirSync(join(root, 'src/[id]'));
  mkdirSync(join(root, 'src/i'));
  writeFileSync(join(root, 'src/[id]/page.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, 'src/i/page.ts'), 'export const b = 1;\n');
  g('add', '-A');
  g('commit', '-qm', 'base');
  writeFileSync(join(root, 'src/i/page.ts'), 'export const b = 2;\n');
  g('commit', '-qam', 'i만 고침');
  writeFileSync(join(root, 'src/i/page.ts'), 'export const b = 3;\n');
  wiki.config.exclude.push('secret/**');
  await refreshWiki(wiki);
  const head = g('rev-parse', 'HEAD').stdout.trim();

  for (const p of ['*', 'secret', './secret/key.ts', ':(glob)**', 'secret*', 'src//types.ts']) {
    assert.throws(() => getFileCommitPatch(wiki, p, head, p), /code|없/, `${p}는 받지 않는다`);
    assert.throws(() => getFileHistory(wiki, p), /code|없/, `${p} 이력은 받지 않는다`);
  }
  assert.throws(() => getFileCommitPatch(wiki, 'src/types.ts', head, 'src'), /src/, '디렉터리 경로로 그 아래 diff를 받지 않는다');
  assert.deepEqual(getFileHistory(wiki, 'src/[id]/page.ts').commits.map(c => c.subject), ['base'], "'[id]'를 패턴으로 읽지 않는다");
  assert.equal(getFileCommitPatch(wiki, 'src/[id]/page.ts', null).patch, '', '다른 파일 diff가 섞이지 않는다');

  g('commit', '-qam', 'i 다시');
  g('mv', 'src/types.ts', 'src/types2.ts');
  writeFileSync(join(root, 'src/types2.ts'), readFileSync(join(root, 'src/types2.ts'), 'utf8') + 'export type Extra = 1;\n');
  await refreshWiki(wiki);
  const sym = await getSymbolHistory(wiki, 'src/types2.ts', 'Extra');
  assert.deepEqual(sym.commits.map(c => [c.subject, c.change]), [[null, 'added']]);
  const role = (await getSymbolHistory(wiki, 'src/types2.ts', 'Role')).commits;
  assert.ok(role.every(c => c.subject !== null), '고치지 않은 심볼에 커밋 전 변경이 붙지 않는다');
  assert.doesNotMatch(getFileCommitPatch(wiki, 'src/types2.ts', null).patch, /^\+export type Role/m, '이름 바꾼 파일 전체가 + 줄이 되지 않는다');
});
