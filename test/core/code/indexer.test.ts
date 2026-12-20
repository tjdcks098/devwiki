import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import test from 'node:test';
import { getCodeView, getIndexStatus, updateCodeIndex, type Wiki } from '../../../src/core/api.ts';
import { errorLines, loadParsers, withTree } from '../../../src/core/code/parser.ts';
import { excludeFilter, filterByPattern, gitStatusAt, isExcluded, matchesPattern } from '../../../src/core/code/files.ts';
import { ancestors, INDEX_MAX_BYTES } from '../../../src/core/code/indexer.ts';
import { DEFAULT_CONFIG } from '../../../src/core/config/index.ts';
import { setupFixtureWiki as setup, tempDir } from '../../helpers.ts';

const symbolNames = (wiki: Wiki, file: string) =>
  wiki.db.all<{ qualified_name: string }>('SELECT qualified_name FROM symbols WHERE file = ? ORDER BY start_line', file).map(r => r.qualified_name);

/** mtime을 확실히 바꿔, 같은 밀리초 안의 수정도 변경으로 잡히게 한다. */
function rewrite(path: string, content: string, secondsLater = 10) {
  writeFileSync(path, content);
  const t = new Date(Date.now() + secondsLater * 1000);
  utimesSync(path, t, t);
}

test('색인 갱신은 확인하는 동안 양보하고, 그동안은 확인 전 색인이 보이며, 결과는 끝에 한꺼번에 바뀐다. 한 위키의 갱신은 줄 서서 하나씩 돈다', async () => {
  const { root, wiki } = setup();
  await updateCodeIndex(wiki);
  const countUnder = () => wiki.db.get<{ n: number }>("SELECT count(*) AS n FROM files WHERE path LIKE 'src/many/%'")!.n;
  mkdirSync(join(root, 'src', 'many'));
  for (let i = 0; i < 30; i++) writeFileSync(join(root, 'src', 'many', `m${i}.ts`), `export const v${i} = ${i};\n`);
  let done = false;
  const full = updateCodeIndex(wiki, { yieldMs: 0 }).then(r => ((done = true), r));
  const seen: number[] = [];
  // 파일마다 양보하므로, 갱신이 끝나기 전에 이 콜백들이 돈다
  for (let i = 0; i < 3; i++) {
    await new Promise(r => setImmediate(r));
    if (!done) seen.push(countUnder());
  }
  assert.deepEqual(seen, [0, 0, 0], '확인하는 동안은 확인 전 색인');
  // 그사이 들어온 경로 갱신은 전체 갱신이 끝난 뒤에 돈다
  rewrite(join(root, 'src', 'many', 'm0.ts'), 'export const changed = 1;\n');
  const one = updateCodeIndex(wiki, { paths: ['src/many/m0.ts'] }).then(r => (assert.ok(done, '줄 서서 뒤에 돈다'), r));
  assert.ok((await full).changed >= 30);
  assert.equal(countUnder(), 30, '끝나면 한꺼번에');
  await one;
  assert.deepEqual(symbolNames(wiki, 'src/many/m0.ts'), ['changed']);
});

test('일부만 파싱된 파일은 코드 화면에 못 읽은 줄을 주고, 정상 파일은 주지 않는다', async () => {
  const { root, wiki } = setup();
  await updateCodeIndex(wiki);
  const partial = await getCodeView(wiki, 'src/partial.ts');
  assert.ok(partial.kind === 'file');
  assert.deepEqual(partial.parseErrors, { lines: [1], total: 1 });
  const ok = await getCodeView(wiki, 'src/util/helpers.ts');
  assert.ok(ok.kind === 'file' && ok.parseErrors === undefined);

  // 사용자 타입으로 캐스트한 값의 <= 비교: tree-sitter-rust 0.24가 제네릭 시작으로 잘못 읽는다 (CivilSim에서 찾음)
  const parsers = await loadParsers();
  assert.deepEqual(withTree(parsers, 'rust', 'fn f() -> bool {\n    let a = 1;\n    a as SimTime <= b\n}\n', errorLines), [3]);
  assert.deepEqual(withTree(parsers, 'rust', 'fn f() -> bool { (a as SimTime) <= b }\n', errorLines), []);
  writeFileSync(join(root, 'src/partial.ts'), 'export function stillFound(): number {\n  return 1;\n}\n');
  const fixed = await getCodeView(wiki, 'src/partial.ts');
  assert.ok(fixed.kind === 'file' && fixed.parseStatus === 'ok' && fixed.parseErrors === undefined, '고치면 표시가 사라진다');
});

test('첫 전체 스캔은 모든 파일을 넣고 TS/JS만 파싱한다', async () => {
  const { wiki } = setup();
  const s = await updateCodeIndex(wiki);
  assert.equal(s.full, true);
  assert.equal(s.scanned, 8);
  assert.equal(s.changed, 8);
  assert.deepEqual(s.partial, ['src/partial.ts']);

  const files = wiki.db.all<{ path: string; lang: string | null; parse_status: string }>('SELECT path, lang, parse_status FROM files ORDER BY path');
  // node:sqlite의 행은 null 프로토타입 객체라 펼쳐서 비교한다.
  assert.deepEqual({ ...files.find(f => f.path === 'README.md') }, { path: 'README.md', lang: 'markdown', parse_status: 'unsupported' });
  assert.equal(files.find(f => f.path === 'src/view.tsx')?.lang, 'tsx');
  assert.deepEqual(symbolNames(wiki, 'src/auth/service.ts'), [
    'AuthService', 'AuthService.login', 'AuthService.audit', 'AuthService.refresh', 'createAuth',
  ]);
  assert.deepEqual(symbolNames(wiki, 'src/util/helpers.ts'), ['hashPassword', 'ids', 'VERSION', 'localFn']);
});

test('변경이 없으면 다시 처리하지 않는다', async () => {
  const { wiki } = setup();
  await updateCodeIndex(wiki);
  const s = await updateCodeIndex(wiki);
  assert.equal(s.changed, 0);
  assert.equal(s.removed, 0);
});

test('추출기 버전이 다르면 내용이 같은 코드 파일도 다시 파싱한다', async () => {
  const { wiki } = setup();
  await updateCodeIndex(wiki);
  // 옛 추출기가 남긴 결과를 흉내 낸다.
  wiki.db.run("UPDATE meta SET value = '0' WHERE key = 'extractor_version'");
  wiki.db.run("UPDATE symbols SET exported = 1 WHERE name = 'audit'");

  const partial = await updateCodeIndex(wiki, { paths: ['src/auth/service.ts'] });
  assert.equal(partial.changed, 1, '경로 지정 갱신도 버전이 다르면 다시 파싱한다');

  const s = await updateCodeIndex(wiki);
  assert.equal(s.changed, 7, '코드 파일 7개만 다시 파싱하고 README는 건너뛴다');
  assert.equal(wiki.db.get<{ exported: number }>("SELECT exported FROM symbols WHERE name = 'audit'")?.exported, 0);
  assert.equal((await updateCodeIndex(wiki)).changed, 0, '버전을 기록한 뒤에는 다시 건너뛴다');
});

test('수정 시각만 바뀌고 내용이 같으면 변경으로 세지 않는다', async () => {
  const { root, wiki } = setup();
  await updateCodeIndex(wiki);
  const t = new Date(Date.now() + 60_000);
  utimesSync(join(root, 'src/types.ts'), t, t);
  assert.equal((await updateCodeIndex(wiki)).changed, 0);
});

test('고친 파일만 다시 파싱하고 심볼을 바꾼다', async () => {
  const { root, wiki } = setup();
  await updateCodeIndex(wiki);
  rewrite(join(root, 'src/types.ts'), 'export interface Account { id: string }\n');
  const s = await updateCodeIndex(wiki);
  assert.equal(s.changed, 1);
  assert.deepEqual(symbolNames(wiki, 'src/types.ts'), ['Account']);
});

test('지운 파일은 심볼과 함께 사라진다', async () => {
  const { root, wiki } = setup();
  await updateCodeIndex(wiki);
  rmSync(join(root, 'src/legacy.js'));
  const s = await updateCodeIndex(wiki);
  assert.equal(s.removed, 1);
  assert.equal(wiki.db.get('SELECT * FROM files WHERE path = ?', 'src/legacy.js'), undefined);
  assert.deepEqual(symbolNames(wiki, 'src/legacy.js'), []);
});

test('경로를 지정하면 그 파일만 확인하고, 없는 파일은 지운다', async () => {
  const { root, wiki } = setup();
  await updateCodeIndex(wiki);
  rewrite(join(root, 'src/types.ts'), 'export type Only = 1;\n');
  rewrite(join(root, 'src/view.tsx'), 'export const Other = () => null;\n');
  rmSync(join(root, 'src/legacy.js'));
  mkdirSync(join(root, 'src/new'));
  writeFileSync(join(root, 'src/new/feature.ts'), 'export function feature() {}\n');

  const s = await updateCodeIndex(wiki, { paths: ['src/types.ts', join(root, 'src/legacy.js'), 'src/new/feature.ts'] });
  assert.equal(s.full, false);
  assert.equal(s.changed, 2);
  assert.equal(s.removed, 1);
  assert.deepEqual(symbolNames(wiki, 'src/types.ts'), ['Only']);
  assert.deepEqual(symbolNames(wiki, 'src/view.tsx'), ['Greeting'], '지정하지 않은 파일은 그대로다');
  assert.ok(wiki.db.get('SELECT * FROM dirs WHERE path = ?', 'src/new'));
});

test('디렉터리의 처음 본 시각은 유지되고, 비면 지운다', async () => {
  const { root, wiki } = setup();
  await updateCodeIndex(wiki, { now: new Date('2026-01-01T00:00:00Z') });
  mkdirSync(join(root, 'src/later'));
  writeFileSync(join(root, 'src/later/x.ts'), 'export const x = 1;\n');
  await updateCodeIndex(wiki, { now: new Date('2026-02-01T00:00:00Z') });

  const firstSeen = (path: string) => wiki.db.get<{ first_seen: string }>('SELECT first_seen FROM dirs WHERE path = ?', path)?.first_seen;
  assert.equal(firstSeen('src/auth'), '2026-01-01T00:00:00.000Z');
  assert.equal(firstSeen('src/later'), '2026-02-01T00:00:00.000Z');

  rmSync(join(root, 'src/later'), { recursive: true });
  await updateCodeIndex(wiki);
  assert.equal(firstSeen('src/later'), undefined);
});

test('제외 경로는 점으로 시작하는 파일까지 거른다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'node_modules/dep/.bin'), { recursive: true });
  writeFileSync(join(root, 'node_modules/dep/index.js'), 'function dep() {}\n');
  writeFileSync(join(root, 'node_modules/dep/.bin/tool'), 'x');
  writeFileSync(join(root, 'node_modules/.package-lock.json'), '{}');
  await updateCodeIndex(wiki);
  const paths = wiki.db.all<{ path: string }>('SELECT path FROM files').map(r => r.path);
  assert.ok(!paths.some(p => p.startsWith('node_modules') || p.startsWith('.devwiki')), paths.join(', '));
});

test('isExcluded는 상위 디렉터리 규칙을 점 파일에도 적용한다', () => {
  const ex = DEFAULT_CONFIG.exclude;
  assert.equal(isExcluded('.devwiki/.gitignore', ex), true);
  assert.equal(isExcluded('pkg/node_modules/.bin/x', ex), true);
  assert.equal(isExcluded('src/.env.example', ex), false);
  assert.equal(isExcluded('src/a.ts', ex), false);
});

test('matchesPattern은 glob과, 맞는 디렉터리 아래의 점 파일까지 맞춘다', () => {
  assert.equal(matchesPattern('src/auth/service.ts', 'src/auth/**'), true);
  assert.equal(matchesPattern('src/auth/.env', 'src/auth/**'), true);
  assert.equal(matchesPattern('src/authx/a.ts', 'src/auth/**'), false);
  assert.equal(matchesPattern('src/a.ts', 'src/*.ts'), true);
});

test('matchesPattern의 빠른 길은 결과를 바꾸지 않는다', () => {
  // 빠른 길 없이 계산한 기준값과 비교한다.
  const slow = (p: string, g: string) =>
    posix.matchesGlob(p, g) || p.split('/').slice(0, -1).some((_, i, a) => posix.matchesGlob(`${a.slice(0, i + 1).join('/')}/_`, g));
  const paths = ['src/a.ts', 'src/auth/service.ts', 'src/auth/.env', 'pkg/node_modules/x/.bin/y', '.devwiki/.gitignore', 'README.md', 'a/b/c/d.tsx', 'srcx/a.ts', 'src'];
  const globs = ['src/**', 'src/*.ts', '**/node_modules/**', '.devwiki/**', '{src,pkg}/**', 'src/auth/**', 'a/b/**/*.tsx', 'README.md', 'src/a?.ts', '*', '**', 'src/[ab]*.ts'];
  for (const p of paths) for (const g of globs) assert.equal(matchesPattern(p, g), slow(p, g), `${p} vs ${g}`);
});

test('ancestors는 상위 디렉터리를 바깥부터 돌려준다', () => {
  assert.deepEqual(ancestors('src/a/b.ts'), ['src', 'src/a']);
  assert.deepEqual(ancestors('README.md'), []);
});

const hasGit = spawnSync('git', ['--version']).status === 0;

test('git 저장소에서는 .gitignore를 따른다', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = setup();
  spawnSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, '.gitignore'), 'src/legacy.js\n');
  const s = await updateCodeIndex(wiki);
  const paths = wiki.db.all<{ path: string }>('SELECT path FROM files').map(r => r.path);
  assert.ok(!paths.includes('src/legacy.js'));
  assert.ok(paths.includes('.gitignore'));
  assert.equal(s.scanned, 8, '7개 fixture + .gitignore');

  // 경로 지정 갱신에서도 무시된 새 파일은 넣지 않는다.
  writeFileSync(join(root, 'src/legacy.js'), 'function changed() {}\n');
  await updateCodeIndex(wiki, { paths: ['src/legacy.js'] });
  assert.equal(wiki.db.get('SELECT * FROM files WHERE path = ?', 'src/legacy.js'), undefined);
});

test('getIndexStatus는 집계를 돌려준다', async () => {
  const { wiki } = setup();
  assert.equal(getIndexStatus(wiki).lastFullScan, null);
  await updateCodeIndex(wiki);
  const s = getIndexStatus(wiki);
  assert.equal(s.files, 8);
  assert.equal(s.codeFiles, 7);
  assert.deepEqual(s.partialFiles, ['src/partial.ts']);
  assert.ok(s.symbols > 0);
  assert.ok(s.lastFullScan);
});

test('Rust 파일도 파싱하고, 옛 추출기가 지원 안 함으로 남긴 .rs 파일은 다시 파싱한다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'src/engine'), { recursive: true });
  writeFileSync(join(root, 'src/engine/store.rs'), 'pub struct Store;\nimpl Store {\n    pub fn get(&self) -> u32 { 0 }\n}\n');
  await updateCodeIndex(wiki);
  assert.equal(wiki.db.get<{ lang: string; parse_status: string }>("SELECT lang, parse_status FROM files WHERE path = 'src/engine/store.rs'")?.parse_status, 'ok');
  assert.deepEqual(symbolNames(wiki, 'src/engine/store.rs'), ['Store', 'Store::get']);

  // Rust를 읽지 못하던 판이 만든 인덱스를 흉내 낸다 (파일은 그대로라 크기·시각으로는 건너뛰게 된다)
  wiki.db.run("UPDATE meta SET value = '1' WHERE key = 'extractor_version'");
  wiki.db.run("DELETE FROM symbols WHERE file = 'src/engine/store.rs'");
  wiki.db.run("UPDATE files SET parse_status = 'unsupported' WHERE path = 'src/engine/store.rs'");
  await updateCodeIndex(wiki);
  assert.deepEqual(symbolNames(wiki, 'src/engine/store.rs'), ['Store', 'Store::get']);
});

test('언어 지원이 새로 생긴 파일은 추출기 버전이 같아도 다시 파싱하고, 기본 지원 언어는 코드 화면에 표시한다', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src/tool.py'), 'def run():\n    pass\n');
  writeFileSync(join(root, 'src/App.java'), 'public class App { void main() {} }\n');
  await updateCodeIndex(wiki);
  assert.deepEqual(symbolNames(wiki, 'src/tool.py'), ['run']);
  assert.deepEqual(symbolNames(wiki, 'src/App.java'), ['App', 'App.main']);

  // Python을 이름만 기록하던 판이 만든 인덱스를 흉내 낸다. 판 번호는 그대로다
  wiki.db.run("DELETE FROM symbols WHERE file = 'src/tool.py'");
  wiki.db.run("UPDATE files SET parse_status = 'unsupported' WHERE path = 'src/tool.py'");
  await updateCodeIndex(wiki);
  assert.deepEqual(symbolNames(wiki, 'src/tool.py'), ['run']);

  const java = await getCodeView(wiki, 'src/App.java');
  const py = await getCodeView(wiki, 'src/tool.py');
  assert.ok(java.kind === 'file' && java.basicSupport === true);
  assert.ok(py.kind === 'file' && py.basicSupport === undefined);
});

test('목록에 디렉터리(서브모듈)가 섞여도 전체 색인이 실패하지 않고 그 항목만 건너뛴다', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = setup();
  spawnSync('git', ['init', '-q'], { cwd: root });
  mkdirSync(join(root, 'vendor/lib'), { recursive: true });
  // 서브모듈 항목(gitlink)은 git ls-files에 경로로 나오지만 작업 트리에서는 디렉터리다
  const gitlink = spawnSync('git', ['update-index', '--add', '--cacheinfo', '160000,' + '1'.repeat(40) + ',vendor/lib'], { cwd: root });
  assert.equal(gitlink.status, 0, String(gitlink.stderr));
  const s = await updateCodeIndex(wiki);
  const paths = wiki.db.all<{ path: string }>('SELECT path FROM files').map(r => r.path);
  assert.ok(!paths.includes('vendor/lib'));
  assert.ok(paths.includes('src/auth/service.ts'), '다른 파일은 그대로 색인한다');
  assert.deepEqual(s.unreadable, []);
});

test('상한보다 큰 파일은 읽지 않고 크기·시각으로 바뀜만 잡는다', async () => {
  const { root, wiki } = setup();
  const big = join(root, 'data/huge.ts');
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(big, Buffer.alloc(INDEX_MAX_BYTES + 1, 'a'));
  await updateCodeIndex(wiki);
  const row = () => wiki.db.get<{ hash: string; text: number; parse_status: string }>('SELECT hash, text, parse_status FROM files WHERE path = ?', 'data/huge.ts');
  const first = { ...row()! };
  assert.match(first.hash, /^size:/);
  assert.deepEqual([first.text, first.parse_status], [0, 'unsupported']);
  assert.equal((await updateCodeIndex(wiki)).changed, 0, '그대로면 다시 쓰지 않는다');

  writeFileSync(big, Buffer.alloc(INDEX_MAX_BYTES + 2, 'b'));
  const t = new Date(Date.now() + 10_000);
  utimesSync(big, t, t);
  const s = await updateCodeIndex(wiki);
  assert.deepEqual(s.changedPaths, ['data/huge.ts']);
  assert.notEqual(row()?.hash, first.hash);
});

test('대소문자를 가리지 않는 파일 시스템에서 다른 대소문자로 부른 경로는 같은 파일로 갱신한다', { skip: !caseInsensitive() && '대소문자를 가리는 파일 시스템' }, async () => {
  const { root, wiki } = setup();
  await updateCodeIndex(wiki);
  writeFileSync(join(root, 'src/auth/service.ts'), 'export function renamed() {}\n');
  const s = await updateCodeIndex(wiki, { paths: ['SRC/Auth/Service.TS'] });
  assert.deepEqual(s.changedPaths, ['src/auth/service.ts']);
  const rows = wiki.db.all<{ path: string }>("SELECT path FROM files WHERE lower(path) = 'src/auth/service.ts'").map(r => r.path);
  assert.deepEqual(rows, ['src/auth/service.ts']);
  assert.deepEqual(symbolNames(wiki, 'src/auth/service.ts'), ['renamed']);
});

function caseInsensitive(): boolean {
  const dir = tempDir();
  writeFileSync(join(dir, 'a.txt'), '');
  return existsSync(join(dir, 'A.TXT'));
}

test('excludeFilter는 isExcluded와 같은 답을 낸다 (폴더 답을 기억해도)', () => {
  const exclude = [...DEFAULT_CONFIG.exclude, 'docs/gen/**', 'src/*.tmp', '**/.cache/**'];
  const paths = [
    'src/a.ts', 'src/b.tmp', 'src/x/c.tmp', 'node_modules/p/i.js', 'pkg/node_modules/p/i.js', 'docs/gen/a.md', 'docs/gen/.hidden',
    'docs/genx/a.md', '.devwiki/index.db', '.devwiki/.gitignore', 'a/.cache/b/c.txt', 'a/b/.cache', 'dist', 'x/dist/y.js', 'README.md',
  ];
  const filter = excludeFilter(exclude);
  // 같은 폴더를 여러 번 물어도 답이 같아야 한다
  for (const p of [...paths, ...paths]) assert.equal(filter(p), isExcluded(p, exclude), p);
});

test('matchesPattern은 글자 조각으로 먼저 걸러도 경로와 상위 폴더 가상 파일에 glob을 모두 대본 답과 같다', () => {
  const patterns = [
    '**/node_modules/**', '**/.git/**', '.devwiki/**', 'src/**', 'src/a/*.ts', '**/x/*.ts', 'a/{b,c}/**', '**/b/c', '!a/b', 'a/**/z/*',
    '**/Node_Modules/**', 'docs/gen/**', '**/*.lock', 'a/b', 'a/b/', '**/_', '[ab]/x/**', 'a/./b', './src/**', 'a/../a/b',
  ];
  const paths = [
    'node_modules/p/i.js', 'pkg/node_modules/p/i.js', 'pkg/node_modulesx/i.js', 'a/.git/x', '.git/x', '.devwiki/a.md', 'src/a/b.ts', 'src/a/x/b.ts',
    'q/x/y.ts', 'x/y.ts', '.h/x/y.ts', 'a/b/c', 'a/c/d', 'a/b', 'z/b/c', 'a/q/z/w', 'a/z/w', 'docs/gen/.h', 'b/x/y', 'a/x/q', 'y.lock', '_',
  ];
  const reference = (path: string, pattern: string) => {
    const parts = path.split('/');
    const candidates = [path, ...parts.slice(1).map((_, i) => `${parts.slice(0, i + 1).join('/')}/_`)];
    return candidates.some(c => posix.matchesGlob(c, pattern));
  };
  for (const pattern of patterns) for (const path of paths) assert.equal(matchesPattern(path, pattern), reference(path, pattern), `${pattern} ${path}`);
  // 같은 목록에 패턴을 여럿 대며 후보를 기억해도 경로마다 matchesPattern을 부른 답과 같다
  const rows = paths.map(path => ({ path }));
  for (const pattern of [...patterns, ...patterns]) {
    assert.deepEqual(filterByPattern(rows, pattern).map(r => r.path), paths.filter(p => matchesPattern(p, pattern)), pattern);
  }
});

test("excludeFilter는 '**/이름' 꼴 규칙을 이름으로 먼저 걸러도 isExcluded와 같은 답을 낸다 (점 폴더·점 파일·'_' 폴더·중괄호)", () => {
  const exclude = ['**/*.lock', '**/package-lock.json', '**/{a,b}.txt', '**/_', '**/.env*', '**/x/*.ts'];
  const paths = [
    'x.lock', 'a/b.lock', '.github/c.lock', 'a/.lock', 'a/.x.lock', 'pkg/package-lock.json', 'package-lock.json', 'a/a.txt', 'b.txt',
    'c/c.txt', 'dir/_', '_', 'q/_/r.ts', '.env.local', 'a/.env', 'deep/x/y/z.ts', 'deep/x/z.ts', 'x/z.ts', '.hidden/x/z.ts',
  ];
  const filter = excludeFilter(exclude);
  for (const p of [...paths, ...paths]) assert.equal(filter(p), isExcluded(p, exclude), p);
  for (const pattern of exclude) {
    const one = excludeFilter([pattern]);
    for (const p of paths) assert.equal(one(p), isExcluded(p, [pattern]), `${pattern} ${p}`);
  }
});

test('gitStatusAt은 status와 HEAD를 한 번에 읽고, v1 꼴 상태와 이름 바꿈의 원래 경로를 준다', { skip: spawnSync('git', ['--version']).status !== 0 && 'git이 없음' }, () => {
  const root = tempDir();
  const g = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, encoding: 'utf8' });
  g('init', '-q');
  writeFileSync(join(root, 'keep.ts'), 'a\n');
  assert.equal(gitStatusAt(root)?.head, undefined, '커밋이 없으면 HEAD가 없다');
  writeFileSync(join(root, 'old name.ts'), 'export const x = 1;\n'.repeat(20));
  writeFileSync(join(root, 'gone.ts'), 'b\n');
  g('add', '-A');
  g('commit', '-qm', 'init');
  const head = g('rev-parse', 'HEAD').stdout.trim();
  writeFileSync(join(root, 'keep.ts'), 'changed\n');
  rmSync(join(root, 'gone.ts'));
  g('mv', 'old name.ts', 'new name.ts');
  writeFileSync(join(root, 'fresh file.ts'), 'c\n');
  const status = gitStatusAt(root)!;
  assert.equal(status.head, head);
  const byPath = Object.fromEntries(status.entries.map(e => [e.path, [e.xy, e.from]]));
  assert.deepEqual(byPath, {
    'keep.ts': [' M', null],
    'gone.ts': [' D', null],
    'new name.ts': ['R ', 'old name.ts'],
    'fresh file.ts': ['??', null],
  });
  assert.deepEqual(gitStatusAt(root, ['keep.ts'])!.entries.map(e => e.path), ['keep.ts'], '경로로 좁힌다');
});
