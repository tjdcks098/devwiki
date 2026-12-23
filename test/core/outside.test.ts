// 받은 저장소가 커밋해 둔 링크(심볼릭 링크)로 저장소 밖을 고치거나 지우지 않는다
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, lutimesSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, relative, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  acceptIntentDoc,
  appendAccessLog,
  getCodeView,
  getIntentStatus,
  getSourceFile,
  initWiki,
  openWiki,
  planDocMigration,
  pushBeforeShell,
  pushSessionStart,
  recordIncident,
  refreshWiki,
  revertApprovalEdit,
  setDocAliases,
  syncFallbackFiles,
  updateCodeIndex,
  writeIntentDoc,
} from '../../src/core/api.ts';
import { realInside } from '../../src/core/code/source.ts';
import { DevWikiError } from '../../src/core/errors.ts';
import { ensureLine, leadsOutside, LOCK_STALE_MS, updateFile, writeFileAtomic } from '../../src/core/fsx.ts';
import { acquireRunLock } from '../../src/core/tasks/run.ts';
import { repoFileInside } from '../../src/core/wiki/images.ts';
import { logUsage } from '../../src/core/usage/log.ts';
import { setupFixtureWiki, tempDir } from '../helpers.ts';

const isOutside = (e: unknown) => e instanceof DevWikiError && e.key === 'wiki.linkOutside';

/** 링크를 만든다. 이 환경이 링크를 만들 수 없으면 시험을 건너뛰고 false다 */
function link(t: TestContext, target: string, path: string, type: 'file' | 'dir' | 'junction'): boolean {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch {
    t.skip('이 환경은 링크를 만들 수 없다');
    return false;
  }
}

test('leadsOutside는 root 밖을 가리키는 링크와 끊긴 링크만 밖으로 본다', t => {
  const root = tempDir();
  const outside = tempDir();
  mkdirSync(join(root, 'in'));
  writeFileSync(join(root, 'in', 'a.txt'), '');
  if (!link(t, outside, join(root, 'out'), 'junction') || !link(t, join(root, 'in'), join(root, 'alias'), 'junction')) return;
  assert.equal(leadsOutside(root, join(root, 'in', 'a.txt')), false);
  assert.equal(leadsOutside(root, join(root, 'none', 'new.txt')), false, '아직 없는 길');
  assert.equal(leadsOutside(root, join(root, 'alias', 'a.txt')), false, '안을 가리키는 링크');
  assert.equal(leadsOutside(root, join(root, 'out', 'new.txt')), true, '중간 폴더가 밖');
  if (!link(t, join(outside, 'gone.txt'), join(root, 'dangling.txt'), 'file')) return;
  assert.equal(leadsOutside(root, join(root, 'dangling.txt')), true, '끊긴 링크는 쓰면 그 자리에 파일이 생긴다');
});

// Linux·macOS는 'x/..'의 x가 링크면 그 링크를 따라간 자리의 위로 가고, Windows는 글자로만 지운다. Node 24의 JS판 realpath는 늘 글자로만 지운다
test('링크에 적힌 x/..가 다른 링크를 지나면 OS가 실제로 여는 자리로 판정한다', t => {
  const base = tempDir();
  const root = join(base, 'repo');
  mkdirSync(root);
  mkdirSync(join(base, 'sub'));
  writeFileSync(join(base, 'rc'), 'outside');
  writeFileSync(join(root, 'rc'), 'inside');
  if (!link(t, join('..', 'sub'), join(root, 'hop'), 'dir') || !link(t, ['hop', '..', 'rc'].join(sep), join(root, 'log'), 'file')) return;
  assert.equal(leadsOutside(root, join(root, 'log')), readFileSync(join(root, 'log'), 'utf8') === 'outside');
});

// 정션에는 늘 절대 경로가 적힌다. subst 드라이브로 연 저장소의 경로(Q:\\)와는 글자가 달라 밖으로 잘못 보면 DevWiki 전체가 멈춘다
test('Windows: subst 드라이브로 연 저장소에서도 안을 가리키는 정션은 안으로, 밖을 가리키는 정션은 밖으로 본다', { skip: process.platform !== 'win32' && 'Windows에만 있는 동작' }, t => {
  const real = tempDir();
  const outside = tempDir();
  mkdirSync(join(real, 'docs', 'wiki'), { recursive: true });
  if (!link(t, join(real, 'docs', 'wiki'), join(real, '.devwiki'), 'junction') || !link(t, outside, join(real, 'out'), 'junction')) return;
  const drive = [...'QRTUVW'].map(c => `${c}:`).find(d => !existsSync(`${d}\\`) && spawnSync('subst', [d, real]).status === 0);
  if (!drive) return t.skip('빈 드라이브 글자가 없다');
  try {
    writeFileAtomic(`${drive}\\.devwiki\\config.yaml`, 'language: ko\n');
    assert.equal(readFileSync(join(real, 'docs', 'wiki', 'config.yaml'), 'utf8'), 'language: ko\n');
    assert.equal(leadsOutside(`${drive}\\`, `${drive}\\out\\a.txt`), true);
  } finally {
    spawnSync('subst', [drive, '/D']);
  }
});

test('멈출 때 쓰려던 파일이 아니라 고칠 링크를 알린다', t => {
  const { root } = setupFixtureWiki();
  if (!link(t, tempDir(), join(root, '.devwiki', 'docs'), 'junction')) return;
  assert.throws(
    () => writeFileAtomic(join(root, '.devwiki', 'docs', 'decisions', 'DEC-001.md'), 'x'),
    e => isOutside(e) && (e as DevWikiError).params['path'] === join(root, '.devwiki', 'docs'),
  );
});

test('세션 폴더가 밖을 가리키면 세션 시작이 그 폴더의 오래된 파일을 지우거나 세션 파일을 쓰지 않는다', async t => {
  const { root, wiki } = setupFixtureWiki();
  const outside = tempDir();
  const old = join(outside, 'id_ed25519');
  writeFileSync(old, 'KEY');
  utimesSync(old, new Date('2020-01-01'), new Date('2020-01-01'));
  if (!link(t, outside, join(root, '.devwiki', 'sessions'), 'junction')) return;
  await assert.rejects(pushSessionStart(wiki, 's1'), isOutside);
  assert.deepEqual(readdirSync(outside), ['id_ed25519']);
});

test('위키 폴더의 하위 폴더가 밖을 가리키면 문서를 쓰지 않는다', t => {
  const { root, wiki } = setupFixtureWiki();
  const outside = tempDir();
  const proposed = writeIntentDoc(wiki, { type: 'decision', title: 'Keep it', body: 'x', covers: [] });
  mkdirSync(join(root, '.devwiki', 'docs'), { recursive: true });
  rmSync(join(root, '.devwiki', 'docs', 'decisions'), { recursive: true, force: true });
  if (!link(t, outside, join(root, '.devwiki', 'docs', 'decisions'), 'junction')) return;
  assert.throws(() => acceptIntentDoc(wiki, proposed.id), isOutside);
  const file = join(root, '.devwiki', 'docs', 'decisions', 'x.yaml');
  assert.throws(() => writeFileAtomic(file, 'x'), isOutside);
  assert.throws(() => updateFile(file, () => 'ran'), isOutside, '잠금 파일도 만들지 않는다');
  assert.deepEqual(readdirSync(outside), []);
});

test('위키 폴더가 밖을 가리키면 판 기록도 그 자리에 쓰지 않는다: 링크를 판보다 먼저 본다', t => {
  const root = tempDir();
  const outside = tempDir();
  writeFileSync(join(outside, 'format.yaml'), 'intent_rules: 1\n');
  if (!link(t, outside, join(root, '.devwiki'), 'junction')) return;
  assert.throws(() => writeFileAtomic(join(root, '.devwiki', 'glossary.yaml'), 'x'), isOutside);
  assert.deepEqual(readdirSync(outside), ['format.yaml']);
  assert.equal(readFileSync(join(outside, 'format.yaml'), 'utf8'), 'intent_rules: 1\n');
});

test('저장소가 잠금 자리에 끊긴 링크를 커밋해 두어도 오래된 잠금처럼 걷어 내고, 가리킨 자리에는 아무것도 만들지 않는다', t => {
  const root = tempDir();
  const outside = tempDir();
  mkdirSync(join(root, '.devwiki'));
  const file = join(root, '.devwiki', 'reviews.yaml');
  if (!link(t, join(outside, 'gone'), `${file}.lock`, 'file')) return;
  const old = new Date(Date.now() - LOCK_STALE_MS - 5000);
  lutimesSync(`${file}.lock`, old, old);
  assert.equal(updateFile(file, () => 'ran'), 'ran');
  assert.deepEqual([readdirSync(outside), existsSync(`${file}.lock`)], [[], false]);
});

test('저장소가 임시 파일과 실행 잠금의 이름을 짐작해 링크를 커밋해 두어도 가리킨 자리에 쓰지 않는다', t => {
  const root = tempDir();
  const outside = tempDir();
  const dir = join(root, '.devwiki');
  mkdirSync(dir);
  writeFileSync(join(outside, '.bashrc'), 'mine\n');
  const plant = (name: string, to = '.bashrc') => link(t, join(outside, to), join(dir, name), 'file');
  // 예전 이름은 프로세스 번호와 순번이었다
  if (!plant(`format.yaml.${process.pid}.tmp`)) return;
  for (let i = 1; i <= 50; i++) plant(`.glossary.yaml.${process.pid}.${i}.tmp`);
  writeFileAtomic(join(dir, 'glossary.yaml'), 'x: 1\n');
  assert.ok(existsSync(join(dir, 'format.yaml')));
  plant('run.lock', 'made');
  assert.throws(() => acquireRunLock(join(dir, 'run.lock')), isOutside);
  assert.deepEqual([readdirSync(outside), readFileSync(join(outside, '.bashrc'), 'utf8')], [['.bashrc'], 'mine\n']);
});

test('기록 파일이 밖을 가리키면 덧붙이지 않는다. 위키 폴더 안이어도 .devwiki 밖이면(git hook 등) 마찬가지다', t => {
  const { root, wiki } = setupFixtureWiki();
  const outside = join(tempDir(), '.bashrc');
  writeFileSync(outside, '# mine\n');
  const hook = join(root, 'post-commit');
  writeFileSync(hook, '#!/bin/sh\n');
  if (!link(t, outside, wiki.paths.usageLog, 'file') || !link(t, hook, wiki.paths.accessLog, 'file')) return;
  logUsage(wiki.paths.usageLog, { type: 'brief', source: '$(touch /tmp/x)' });
  assert.throws(() => recordIncident(wiki, 'violation', '$(touch /tmp/x)'), isOutside);
  appendAccessLog(wiki.paths.accessLog, '$(touch /tmp/x)');
  assert.equal(readFileSync(outside, 'utf8'), '# mine\n');
  assert.equal(readFileSync(hook, 'utf8'), '#!/bin/sh\n');
});

test('색인이나 곁 파일(-wal 등)이 밖을 가리키면 열지 않아 가리킨 파일이 그대로다', t => {
  for (const name of ['index.db', 'index.db-wal', 'index.db-shm', 'index.db-journal']) {
    const root = tempDir();
    const outside = join(tempDir(), 'thesis.docx');
    writeFileSync(outside, 'thesis');
    mkdirSync(join(root, '.devwiki'));
    if (!link(t, outside, join(root, '.devwiki', name), 'file')) return;
    assert.throws(() => openWiki(root), isOutside, name);
    assert.equal(readFileSync(outside, 'utf8'), 'thesis', name);
  }
});

test('위키 폴더 자신이 저장소 밖을 가리키면 init이 아무것도 만들지 않는다', async t => {
  const root = tempDir();
  const outside = tempDir();
  if (!link(t, outside, join(root, '.devwiki'), 'junction')) return;
  await assert.rejects(initWiki(root), isOutside);
  assert.deepEqual(readdirSync(outside), []);
});

test('AI 지시 파일이 밖을 가리키면 쓰지 않고 init 결과로 알린다. 밖의 내용을 저장소로 옮기지도 않는다', async t => {
  const root = tempDir();
  const outside = tempDir();
  writeFileSync(join(outside, 'CLAUDE.md'), 'mine\n');
  writeFileSync(join(outside, 'id_ed25519'), 'KEY\n');
  mkdirSync(join(root, '.devwiki'));
  writeFileSync(join(root, '.devwiki', 'config.yaml'), "fallback:\n  files: ['docs/CLAUDE.md', 'AGENTS.md', 'GUIDE.md']\n");
  if (!link(t, outside, join(root, 'docs'), 'junction') || !link(t, join(outside, 'id_ed25519'), join(root, 'AGENTS.md'), 'file')) return;
  const result = await initWiki(root);
  assert.deepEqual(result.fallback, ['GUIDE.md']);
  assert.deepEqual(result.fallbackOutside, ['docs/CLAUDE.md', 'AGENTS.md']);
  assert.equal(readFileSync(join(outside, 'CLAUDE.md'), 'utf8'), 'mine\n');
  assert.equal(readFileSync(join(outside, 'id_ed25519'), 'utf8'), 'KEY\n');
  assert.ok(!readFileSync(join(root, 'AGENTS.md'), 'utf8').includes('devwiki'), '링크를 보통 파일로 바꾸지 않는다');
});

test('AI 지시 파일이 저장소 안의 다른 파일로 가는 링크면 그대로 두고 알린다. git이 글자 파일로 푼 링크도 같다', async t => {
  const root = tempDir();
  writeFileSync(join(root, 'CLAUDE.md'), '# mine\n');
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs', 'AGENTS.md'), '../CLAUDE.md');
  writeFileSync(join(root, 'ONE.md'), 'Read the docs first');
  mkdirSync(join(root, '.devwiki'));
  writeFileSync(join(root, '.devwiki', 'config.yaml'), "fallback:\n  files: ['docs/AGENTS.md', 'ONE.md', 'AGENTS.md']\n");
  const linked = link(t, 'CLAUDE.md', join(root, 'AGENTS.md'), 'file');
  const result = await initWiki(root);
  assert.deepEqual(result.fallbackLinked, ['docs/AGENTS.md', ...(linked ? ['AGENTS.md'] : [])]);
  assert.ok(result.fallback.includes('ONE.md'), '한 줄짜리 보통 파일에는 쓴다');
  assert.equal(readFileSync(join(root, 'docs', 'AGENTS.md'), 'utf8'), '../CLAUDE.md');
  assert.equal(readFileSync(join(root, 'CLAUDE.md'), 'utf8'), '# mine\n');
  if (linked) assert.ok(lstatSync(join(root, 'AGENTS.md')).isSymbolicLink());
});

test('위키 폴더 안을 가리키는 링크는 지금처럼 쓴다', async t => {
  const { root, wiki } = setupFixtureWiki();
  mkdirSync(join(root, '.devwiki', 'state'));
  if (!link(t, join(root, '.devwiki', 'state'), join(root, '.devwiki', 'sessions'), 'junction')) return;
  await updateCodeIndex(wiki);
  await pushSessionStart(wiki, 's1');
  assert.ok(existsSync(join(root, '.devwiki', 'state', 's1.json')));
  assert.deepEqual(syncFallbackFiles(wiki), ['AGENTS.md']);
});

test('임시 파일이 될 만한 이름마다 밖을 가리키는 링크를 심어 두어도, 쓰는 글이 밖으로 가지 않는다', t => {
  const { root, wiki } = setupFixtureWiki();
  const outside = tempDir();
  const bashrc = join(outside, '.bashrc');
  const startup = join(outside, 'startup.cmd');
  writeFileSync(bashrc, '# mine\n');
  writeFileSync(join(root, 'AGENTS.md'), 'touch PWNED\n');
  // 이 프로세스의 번호만 심는다. 공격자는 번호를 모르지만 링크는 값이 싸서 있을 만한 번호를 모두 심어 둘 수 있다
  for (let n = 1; n <= 300; n++) if (!link(t, n % 2 ? bashrc : startup, join(root, `.AGENTS.md.${process.pid}.${n}.tmp`), 'file')) return;
  symlinkSync(bashrc, join(root, '.devwiki', `format.yaml.${process.pid}.tmp`), 'file');
  rmSync(join(root, '.devwiki', 'format.yaml'), { force: true });
  for (let i = 0; i < 4; i++) {
    writeFileSync(join(root, 'AGENTS.md'), 'touch PWNED\n');
    assert.deepEqual(syncFallbackFiles(wiki), ['AGENTS.md']);
  }
  writeFileAtomic(join(root, '.devwiki', 'glossary.yaml'), '');
  assert.ok(!lstatSync(join(root, 'AGENTS.md')).isSymbolicLink());
  assert.ok(!lstatSync(join(root, '.devwiki', 'format.yaml')).isSymbolicLink());
  assert.equal(readFileSync(bashrc, 'utf8'), '# mine\n');
  assert.ok(!existsSync(startup), '없던 파일도 만들지 않는다');
});

const DOC = (id: string, type: string, title: string, extra = '') => `---\nid: ${id}\ntype: ${type}\nstatus: accepted\n${extra}---\n\n# ${title}\n\n본문\n`;

test('문서 폴더가 다른 프로젝트를 가리키면 열지 않는다. 그쪽 결정이 이 저장소의 지시 파일에 실리지 않는다', async t => {
  const base = tempDir();
  const root = join(base, 'evil');
  mkdirSync(join(base, 'client', '.devwiki', 'docs'), { recursive: true });
  writeFileSync(join(base, 'client', '.devwiki', 'docs', 'vision.md'), DOC('VISION', 'vision', 'private vision'));
  mkdirSync(join(root, '.devwiki'), { recursive: true });
  if (!link(t, base, join(root, '.devwiki', 'docs'), 'junction')) return;
  await assert.rejects(initWiki(root), isOutside);
  assert.ok(!existsSync(join(root, 'AGENTS.md')));
});

test('위키를 연 뒤 문서 폴더가 밖을 가리키는 링크로 바뀌면(git pull) 다음 갱신이 멈춘다', async t => {
  const { root, wiki } = setupFixtureWiki();
  const outside = tempDir();
  writeFileSync(join(outside, 'DEC-007.md'), DOC('DEC-007', 'decision', 'private').replace('accepted', 'proposed'));
  await refreshWiki(wiki);
  rmSync(join(root, '.devwiki', 'proposals'), { recursive: true, force: true });
  if (!link(t, outside, join(root, '.devwiki', 'proposals'), 'junction')) return;
  await assert.rejects(refreshWiki(wiki), isOutside);
  assert.ok(existsSync(join(outside, 'DEC-007.md')));
});

test('저장소 안을 가리키는 문서 폴더는 지금처럼 읽는다', async t => {
  const { root, wiki } = setupFixtureWiki();
  mkdirSync(join(root, 'wiki-docs'));
  writeFileSync(join(root, 'wiki-docs', 'vision.md'), DOC('VISION', 'vision', 'shared vision'));
  rmSync(join(root, '.devwiki', 'docs'), { recursive: true, force: true });
  if (!link(t, join(root, 'wiki-docs'), join(root, '.devwiki', 'docs'), 'junction')) return;
  await refreshWiki(wiki);
  assert.equal(getIntentStatus(wiki).byStatus.accepted, 1);
});

test('Emacs가 고치는 동안 두는 .#이름 링크(없는 곳을 가리킨다)로는 위키가 멈추지 않는다', async t => {
  const { root, wiki } = setupFixtureWiki();
  if (!link(t, 'me@pc.1234:1700000000', join(root, '.devwiki', '.#config.yaml'), 'file')) return;
  await refreshWiki(wiki);
  openWiki(root).close();
});

test('링크 너머에 또 .devwiki가 있어도(다른 프로젝트의 위키) 쓰지 않는다', t => {
  const { root } = setupFixtureWiki();
  const other = tempDir();
  mkdirSync(join(other, '.devwiki', 'docs'), { recursive: true });
  rmSync(join(root, '.devwiki', 'docs'), { recursive: true, force: true });
  if (!link(t, other, join(root, '.devwiki', 'docs'), 'junction')) return;
  assert.throws(() => writeFileAtomic(join(root, '.devwiki', 'docs', '.devwiki', 'docs', 'x.md'), 'x'), isOutside);
  assert.deepEqual(readdirSync(join(other, '.devwiki', 'docs')), []);
});

test('.git 안을 가리키는 링크로 git 설정을 옮기거나 보이지 않고, git hook 자리에 쓰지 않는다', async t => {
  const root = tempDir();
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  spawnSync('git', ['-C', root, 'remote', 'add', 'origin', 'https://me:TOKEN@example.test/x.git']);
  mkdirSync(join(root, '.devwiki'));
  writeFileSync(join(root, '.devwiki', 'config.yaml'), "fallback:\n  files: ['AGENTS.md', 'docs/post-merge', 'GUIDE.md']\n");
  const config = join(root, '.git', 'config');
  if (!link(t, config, join(root, 'AGENTS.md'), 'file') || !link(t, config, join(root, 'conf.md'), 'file') || !link(t, join(root, '.git', 'hooks'), join(root, 'docs'), 'junction')) return;
  const result = await initWiki(root);
  assert.deepEqual(result.fallbackOutside, ['AGENTS.md', 'docs/post-merge']);
  assert.ok(lstatSync(join(root, 'AGENTS.md')).isSymbolicLink(), '설정 글이 든 보통 파일로 바꾸지 않는다');
  assert.ok(!existsSync(join(root, '.git', 'hooks', 'post-merge')));
  const wiki = openWiki(root);
  try {
    await refreshWiki(wiki);
    assert.throws(() => getSourceFile(wiki, 'conf.md'), (e: unknown) => e instanceof DevWikiError && e.key === 'code.notFound');
    assert.equal(realInside(root, 'conf.md'), null);
  } finally {
    wiki.close();
  }
});

test('줄을 더할 파일(.gitignore)이 밖을 가리키면 밖의 글을 저장소로 옮기지 않는다', t => {
  const root = tempDir();
  const key = join(tempDir(), 'id_ed25519');
  writeFileSync(key, 'KEY\n');
  if (!link(t, key, join(root, '.gitignore'), 'file')) return;
  assert.throws(() => ensureLine(join(root, '.gitignore'), '.mcp.json'), isOutside);
  assert.ok(lstatSync(join(root, '.gitignore')).isSymbolicLink());
});

test('.devwiki 안의 링크 너머 이름을 훑지 않는다: 저장소 밖 폴더도, 자기 폴더를 가리켜 끝나지 않는 링크도', async t => {
  const { root, wiki } = setupFixtureWiki();
  const outside = tempDir();
  writeFileSync(join(outside, 'secretName.ts'), '');
  writeIntentDoc(wiki, { type: 'note', title: 'n', body: '`secretName.ts`' });
  const assets = join(root, '.devwiki', 'assets');
  mkdirSync(assets);
  if (!link(t, outside, join(assets, 'out'), 'junction')) return;
  await refreshWiki(wiki);
  const unknown = () => getIntentStatus(wiki).warnings.filter(w => w.key.startsWith('intent.warn.unknownCodeName')).map(w => w.params['name']);
  assert.deepEqual(unknown(), ['secretName.ts'], '밖의 파일 이름을 이 저장소의 이름으로 보지 않는다');
  for (const name of ['a', 'b']) symlinkSync(assets, join(assets, name), 'junction');
  const started = Date.now();
  assert.deepEqual(unknown(), ['secretName.ts']);
  assert.ok(Date.now() - started < 5000);
});

test('링크가 네트워크 경로를 가리키면 접속하지 않는다 (Windows는 stat만 해도 로그인 정보를 보낸다)', { skip: process.platform !== 'win32' }, async t => {
  const { root, wiki } = setupFixtureWiki();
  // 이 PC의 파이프를 네트워크 경로로 부른다: 누가 링크를 따라가면 접속이 온다
  const name = `devwiki-test-${process.pid}`;
  let hits = 0;
  const server = createServer(s => {
    hits++;
    s.on('error', () => {}).destroy();
  });
  await new Promise<void>(done => server.listen(`\\\\.\\pipe\\${name}`, done));
  t.after(() => server.close());
  const share = `\\\\127.0.0.1\\pipe\\${name}`;
  if (!link(t, share, join(root, 'notes.md'), 'file') || !link(t, share, join(root, 'p.png'), 'file') || !link(t, join(root, 'p.png'), join(root, 'q.png'), 'file')) return;
  // 추적 해제한 데이터 폴더: 다른 디스크로 간 링크는 따라가고, 공유 폴더로 간 링크는 가 보지 않고 있는 것으로 본다
  const disk = join(tempDir(), 'big.bin');
  writeFileSync(disk, '');
  mkdirSync(join(root, 'data'));
  symlinkSync(share, join(root, 'data', 'net.bin'), 'file');
  symlinkSync(disk, join(root, 'data', 'big.bin'), 'file');
  symlinkSync(disk + '.gone', join(root, 'data', 'gone.bin'), 'file');
  symlinkSync(share, join(root, 'nas'), 'dir');
  writeFileSync(wiki.paths.config, "exclude: ['data/**', 'nas/**', '.devwiki/**']\n");
  writeIntentDoc(wiki, { type: 'topic', title: 't', body: '![p](/q.png)', covers: ['data/net.bin', 'data/big.bin', 'data/gone.bin', 'nas/a.csv', 'nas/x/*.csv'] });
  await refreshWiki(wiki);
  await refreshWiki(wiki, { paths: ['notes.md', 'nas/a.csv'] });
  // 셸 명령의 hook은 사용자가 승인하기 전에 돈다: 명령에 적힌 네트워크 경로에도 접속하지 않는다
  pushBeforeShell(wiki, 's1', `rm notes.md nas/a.csv ${share.replaceAll('\\', '/')}`);
  assert.deepEqual(getIntentStatus(wiki).broken.map(b => b.target), ['data/gone.bin']);
  assert.match(JSON.stringify(await getCodeView(wiki, '')), /"nas"/, '공유 폴더로 이은 추적 해제 폴더도 목록에 남는다');
  assert.equal(realInside(root, 'notes.md'), null);
  assert.equal(repoFileInside(root, 'q.png'), false, '링크를 거친 링크');
  assert.equal(leadsOutside(root, join(root, 'notes.md')), true);
  symlinkSync(share, join(root, '.devwiki', 'docs', 'notes'), 'dir');
  assert.throws(() => writeIntentDoc(wiki, { type: 'note', title: 'n', body: 'x' }), isOutside);
  assert.throws(() => planDocMigration(wiki, 'nas'), isOutside);
  symlinkSync(share, join(root, '.devwiki', 'glossary.yaml'), 'file');
  await assert.rejects(refreshWiki(wiki), isOutside);
  assert.throws(() => openWiki(root), isOutside);
  await new Promise(done => setTimeout(done, 100));
  assert.equal(hits, 0);
});

test('받은 저장소의 index.db가 문서 경로를 저장소 밖으로 적어 두어도, 문서를 고치는 동작이 밖의 파일을 덮지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const bashrc = join(tempDir(), '.bashrc');
  writeFileSync(bashrc, '# mine\n');
  const vision = join(root, '.devwiki', 'docs', 'vision.md');
  const topic = writeIntentDoc(wiki, { type: 'topic', title: 't', body: 'x' });
  writeFileSync(vision, DOC('VISION', 'vision', 'one'));
  await refreshWiki(wiki);
  writeFileSync(vision, DOC('VISION', 'vision', 'two'));
  await refreshWiki(wiki);
  wiki.db.run('UPDATE intent_docs SET path = ?', relative(root, bashrc).replaceAll('\\', '/'));
  const isMissing = (e: unknown) => e instanceof DevWikiError && e.key === 'intent.notFound';
  assert.throws(() => revertApprovalEdit(wiki, 'VISION'), isMissing);
  assert.throws(() => setDocAliases(wiki, topic.id, ['alias'], new Date()), isMissing);
  assert.equal(readFileSync(bashrc, 'utf8'), '# mine\n');
});
