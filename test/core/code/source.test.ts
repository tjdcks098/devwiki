import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getSourceFile, searchCodeLines, updateCodeIndex } from '../../../src/core/api.ts';
import { realInside, SOURCE_MAX_BYTES } from '../../../src/core/code/source.ts';
import { DevWikiError } from '../../../src/core/errors.ts';
import { setupFixtureWiki as setup, tempDir } from '../../helpers.ts';

const errorKey = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof DevWikiError) return e.key;
    throw e;
  }
  return null;
};

test('소스 보기는 인덱스에 있는 파일의 지금 내용과 언어를 준다', async () => {
  const { root, wiki } = setup();
  await updateCodeIndex(wiki);
  const file = getSourceFile(wiki, 'src/auth/service.ts');
  assert.equal(file.lang, 'typescript');
  assert.equal(file.text, readFileSync(join(root, 'src/auth/service.ts'), 'utf8'));
});

test('소스 보기는 인덱스에 없는 파일, 저장소 밖 경로, 글자가 아닌 파일, 너무 큰 파일을 주지 않는다', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src/blob.dat'), Buffer.from([0x41, 0x00, 0x42]));
  writeFileSync(join(root, 'src/huge.txt'), 'a'.repeat(SOURCE_MAX_BYTES + 1));
  await updateCodeIndex(wiki);
  // 인덱스를 만든 뒤 생긴 파일(또는 제외 설정으로 뺀 파일)은 디스크에 있어도 읽지 않는다
  writeFileSync(join(root, 'src/later.ts'), 'export const x = 1;\n');
  assert.equal(errorKey(() => getSourceFile(wiki, 'src/later.ts')), 'code.notFound');
  assert.equal(errorKey(() => getSourceFile(wiki, '../outside.ts')), 'code.notFound');
  assert.equal(errorKey(() => getSourceFile(wiki, 'src/blob.dat')), 'code.binary');
  assert.equal(errorKey(() => getSourceFile(wiki, 'src/huge.txt')), 'code.tooLarge');
});

test('저장소 밖을 가리키는 링크는 색인·소스 보기·본문 검색에 들어오지 않고, 안을 가리키는 링크는 그대로 쓴다', async t => {
  const { root, wiki } = setup();
  const outside = mkdtempSync(join(tmpdir(), 'devwiki-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.ts'), 'export const leaked = "outside-secret";\n');
  try {
    symlinkSync(join(outside, 'secret.ts'), join(root, 'src/out.ts'), 'file');
    symlinkSync(join(root, 'src/types.ts'), join(root, 'src/alias.ts'), 'file');
  } catch {
    t.skip('이 환경은 링크를 만들 수 없다');
    return;
  }
  // 폴더를 직접 돌 때는 링크를 아예 넣지 않는다. git 목록(ls-files)은 링크도 넣으므로 git 저장소에서 본다
  if (spawnSync('git', ['init', '-q'], { cwd: root }).status !== 0) {
    t.skip('git이 없음');
    return;
  }
  await updateCodeIndex(wiki);
  assert.equal(errorKey(() => getSourceFile(wiki, 'src/out.ts')), 'code.notFound');
  assert.equal((await searchCodeLines(wiki, 'outside-secret')).hits.length, 0);
  assert.equal(getSourceFile(wiki, 'src/alias.ts').text, readFileSync(join(root, 'src/types.ts'), 'utf8'));
});

test('중간 디렉터리가 저장소 밖을 가리키는 링크(junction)여도 색인하지 않는다', async t => {
  const { root, wiki } = setup();
  const outside = mkdtempSync(join(tmpdir(), 'devwiki-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.ts'), 'export function leakedSecretFn() {}\n');
  try {
    symlinkSync(outside, join(root, 'src/ext'), 'junction');
  } catch {
    t.skip('이 환경은 링크를 만들 수 없다');
    return;
  }
  await updateCodeIndex(wiki, { paths: ['src/ext/secret.ts'] });
  assert.equal(wiki.db.get('SELECT 1 AS x FROM files WHERE path = ?', 'src/ext/secret.ts'), undefined);
  assert.equal(wiki.db.get("SELECT 1 AS x FROM symbols WHERE name = 'leakedSecretFn'"), undefined);
});

test('폴더 실제 경로를 기억하는 모드도 밖을 가리키는 파일 링크·폴더 링크는 null, 저장소 안 파일은 실제 경로를 준다', t => {
  const root = tempDir();
  const outside = mkdtempSync(join(tmpdir(), 'devwiki-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.ts'), 'x');
  writeFileSync(join(root, 'in.ts'), 'x');
  try {
    symlinkSync(join(outside, 'secret.ts'), join(root, 'out.ts'), 'file');
    symlinkSync(outside, join(root, 'ext'), 'junction');
  } catch {
    t.skip('이 환경은 링크를 만들 수 없다');
    return;
  }
  const dirs = new Map<string, string>();
  assert.equal(realInside(root, 'out.ts', dirs), null);
  assert.equal(realInside(root, 'ext/secret.ts', dirs), null);
  assert.equal(realInside(root, 'ext/secret.ts', dirs), null, '기억한 폴더로 다시 물어도');
  assert.equal(realInside(root, 'in.ts', dirs), realInside(root, 'in.ts'));
  assert.equal(realInside(root, 'none.ts', dirs), null, '없는 파일');
});

test('UNC·다른 드라이브 경로는 실제 경로를 찾기 전에 글자로 거른다 (네트워크 접속 없이 바로 null)', { skip: process.platform !== 'win32' && 'Windows 전용' }, () => {
  const root = tempDir();
  for (const p of ['\\\\192.0.2.1\\s\\x.ts', '//192.0.2.1/s/x.ts', '\\\\?\\UNC\\192.0.2.1\\s\\x.ts']) {
    const started = Date.now();
    assert.equal(realInside(root, p), null, p);
    assert.ok(Date.now() - started < 1000, `${p}: ${Date.now() - started}ms`);
  }
});

test('드라이브 루트도 저장소 루트로 쓸 수 있다', { skip: process.platform !== 'win32' && 'Windows 전용' }, () => {
  const drive = process.env.SystemDrive ?? 'C:';
  assert.notEqual(realInside(`${drive}\\`, 'Windows'), null);
});

test('전체 확인이 미리 stat한 색인 파일도 링크 판정을 그대로 한다: 색인 뒤 밖을 가리키게 바뀐 폴더·파일은 색인에서 빠진다', async t => {
  const { root, wiki } = setup();
  const outside = mkdtempSync(join(tmpdir(), 'devwiki-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'inner.ts'), 'export function leakedInnerFn() {}\n');
  writeFileSync(join(outside, 'secret.ts'), 'export function leakedSecretFn() {}\n');
  mkdirSync(join(root, 'src/ext'));
  writeFileSync(join(root, 'src/ext/inner.ts'), 'export function innerFn() {}\n');
  writeFileSync(join(root, 'src/swap.ts'), 'export function swapFn() {}\n');
  await updateCodeIndex(wiki);
  assert.ok(wiki.db.get('SELECT 1 AS x FROM files WHERE path = ?', 'src/ext/inner.ts'));
  rmSync(join(root, 'src/ext'), { recursive: true });
  rmSync(join(root, 'src/swap.ts'));
  try {
    symlinkSync(outside, join(root, 'src/ext'), 'junction');
    symlinkSync(join(outside, 'secret.ts'), join(root, 'src/swap.ts'), 'file');
  } catch {
    t.skip('이 환경은 링크를 만들 수 없다');
    return;
  }
  // 색인 목록이 아니라 디스크를 훑게 git 저장소가 아닌 채로 두고, 같은 경로가 미리 stat 대상(지난번 색인 파일)이 되게 한다
  await updateCodeIndex(wiki);
  assert.equal(wiki.db.get('SELECT 1 AS x FROM files WHERE path = ?', 'src/ext/inner.ts'), undefined);
  assert.equal(wiki.db.get('SELECT 1 AS x FROM files WHERE path = ?', 'src/swap.ts'), undefined);
  assert.equal(wiki.db.get("SELECT 1 AS x FROM symbols WHERE name IN ('leakedInnerFn', 'leakedSecretFn')"), undefined);
});
