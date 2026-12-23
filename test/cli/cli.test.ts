import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli, tempDir } from '../helpers.ts';

test('--help는 명령 목록을 보여준다', () => {
  const r = runCli(['--help']);
  assert.equal(r.code, 0);
  for (const name of ['init', 'update', 'status', 'mcp', 'hooks', 'serve']) assert.match(r.stdout, new RegExp(`\\b${name}\\b`));
});

test('명령 없이 실행하면 도움말을 보여준다', () => {
  assert.match(runCli([]).stdout, /Usage: devwiki/);
});

test('명령별 도움말은 그 명령의 옵션을 보여준다', () => {
  const r = runCli(['init', '--help']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /--mode <full\|light\|code-only>/);
});

test('--version은 package.json 버전을 출력한다', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(runCli(['--version']).stdout.trim(), pkg.version);
});

test('한국어 출력', () => {
  assert.match(runCli(['--help'], 'ko').stdout, /사용법: devwiki/);
});

test('init은 .devwiki 골격을 만든다', () => {
  const root = tempDir();
  const r = runCli(['init', '--root', root]);
  assert.equal(r.code, 0, r.stderr);
  for (const f of ['config.yaml', '.gitignore', 'index.db']) assert.ok(existsSync(join(root, '.devwiki', f)), f);
  assert.match(r.stdout, /devwiki hooks install \(for OpenAI Codex, devwiki hooks install codex\)/);
  assert.match(readFileSync(join(root, '.devwiki', '.gitignore'), 'utf8'), /^index\.db$/m);
});

test('init은 그때 정해진 언어를 설정에 적어, 언어가 다른 사람이 update해도 AGENTS.md가 바뀌지 않는다', () => {
  const root = tempDir();
  runCli(['init', '--root', root, '--mode', 'code-only'], 'ko');
  assert.match(readFileSync(join(root, '.devwiki', 'config.yaml'), 'utf8'), /^language: ko$/m);
  const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  // DEVWIKI_LANG은 설정보다 앞서므로, 영어 사용자는 사용자 전체 언어(허브 설정)로 흉내 낸다
  const home = tempDir();
  writeFileSync(join(home, 'settings.json'), '{"language":"en"}');
  const { DEVWIKI_LANG: _lang, ...env } = process.env;
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url)), 'update', '--root', root], { encoding: 'utf8', env: { ...env, DEVWIKI_HOME: home } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(root, 'AGENTS.md'), 'utf8'), agents);
});

test('init을 다시 실행해도 기존 설정을 덮어쓰지 않는다', () => {
  const root = tempDir();
  runCli(['init', '--root', root]);
  const config = join(root, '.devwiki', 'config.yaml');
  writeFileSync(config, 'brief:\n  tokens: 1234\n');
  const r = runCli(['init', '--root', root]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Kept existing/);
  assert.equal(readFileSync(config, 'utf8'), 'brief:\n  tokens: 1234\n');
});

test('잘못된 설정이면 init이 오류 코드 1과 이유를 낸다', () => {
  const root = tempDir();
  runCli(['init', '--root', root]);
  writeFileSync(join(root, '.devwiki', 'config.yaml'), 'brief:\n  tokens: zero\n');
  const r = runCli(['init', '--root', root]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /brief\.tokens.*positive integer/);
});

test('사용법 오류는 종료 코드 2를 낸다', () => {
  const root = tempDir();
  assert.equal(runCli(['init', '--root', root, '--mode', 'nope']).code, 2);
  assert.equal(runCli(['init', '--nope']).code, 2);
  assert.equal(runCli(['foo']).code, 2);
});

test('log는 사건을 기록하고 report가 그것을 집계해 보여준다', () => {
  const root = tempDir();
  runCli(['init', '--root', root, '--mode', 'code-only']);
  const logged = runCli(['log', 'useless-block', 'blocked', 'for', 'nothing', '--root', root]);
  assert.equal(logged.code, 0, logged.stderr);
  assert.match(logged.stdout, /Logged useless-block \(push mode: inject\)/);
  assert.match(readFileSync(join(root, '.devwiki', 'usage.log'), 'utf8'), /"note":"blocked for nothing"/);
  assert.equal(runCli(['log', 'oops', 'x', '--root', root]).code, 1);
  assert.equal(runCli(['log', '--root', root]).code, 2);
  const late = runCli(['log', 'requery', 'asked again', '--at', '2026-12-20T12:00:00+09:00', '--mode', 'observe', '--ref', 'S-001', '--root', root]);
  assert.equal(late.code, 0, late.stderr);
  assert.match(late.stdout, /push mode: observe/);
  assert.match(readFileSync(join(root, '.devwiki', 'usage.log'), 'utf8'), /"ts":"2026-12-20T03:00:00.000Z","type":"incident","kind":"requery","note":"asked again","mode":"observe","ref":"S-001"/);
  assert.equal(runCli(['log', 'requery', 'x', '--at', 'yesterday', '--root', root]).code, 2, '잘못된 시각');
  assert.equal(runCli(['log', 'requery', 'x', '--mode', 'push', '--root', root]).code, 2, '잘못된 모드');

  const report = runCli(['report', '--since', '2026-01-01', '--root', root]);
  assert.equal(report.code, 0, report.stderr);
  assert.match(report.stdout, /DevWiki effectiveness report \(2026-01-01 to now/);
  assert.match(report.stdout, /## Link rate/);
  assert.equal(runCli(['report', '--since', '2026-13-01', '--root', root]).code, 2, '잘못된 날짜');
  const timed = runCli(['report', '--since', '2026-01-01T09:30', '--until', '2026-12-31T18:00', '--root', root]);
  assert.equal(timed.code, 0, timed.stderr);
  assert.match(timed.stdout, /\(2026-01-01T09:30 to 2026-12-31T18:00/);
});

test('accept·reject·resolve로 제안과 stale을 처리한다', () => {
  const root = tempDir();
  writeFileSync(join(root, 'a.ts'), 'export function a() {}\n');
  runCli(['init', '--root', root, '--mode', 'code-only']);
  const write = (id: string, type: string, title: string, covers = '') =>
    writeFileSync(join(root, '.devwiki', 'proposals', `${id}.md`), `---\nid: ${id}\ntype: ${type}\nstatus: proposed\ntitle: ${title}\n${covers}---\n\n# ${title}\n`);
  mkdirSync(join(root, '.devwiki', 'proposals'), { recursive: true });
  write('DEC-001', 'decision', 'Keep a', 'covers:\n  - a.ts\n');
  write('GOAL-001', 'goal', 'Ship it');
  write('GOAL-002', 'goal', 'Maybe later');

  const accepted = runCli(['accept', 'DEC-001', 'GOAL-001', '--root', root]);
  assert.equal(accepted.code, 0, accepted.stderr);
  assert.match(accepted.stdout, /Accepted DEC-001 → \.devwiki\/docs\/decisions\/DEC-001\.md/);
  assert.match(accepted.stdout, /Accepted GOAL-001/);

  const noReason = runCli(['reject', 'GOAL-002', '--root', root]);
  assert.equal(noReason.code, 1);
  assert.match(noReason.stderr, /reason is required/);
  assert.equal(runCli(['reject', 'GOAL-002', '--reason', 'out of scope', '--root', root]).code, 0);
  assert.match(readFileSync(join(root, '.devwiki', 'proposals', 'GOAL-002.md'), 'utf8'), /rejected_reason: out of scope/);

  writeFileSync(join(root, 'a.ts'), 'export function a() { return 1; }\n');
  runCli(['update', '--root', root]);
  const resolved = runCli(['resolve', 'DEC-001', '--note', 'checked by hand', '--root', root]);
  assert.match(resolved.stdout, /Resolved 1 stale link\(s\) of DEC-001/);
  assert.match(readFileSync(join(root, '.devwiki', 'reviews.yaml'), 'utf8'), /reviewed_by: human/);
  assert.equal(runCli(['accept', '--root', root]).code, 2, 'ID가 없으면 사용법 오류');
});

test('serve는 잘못된 포트를 거부한다', () => {
  const root = tempDir();
  runCli(['init', '--root', root, '--mode', 'code-only']);
  assert.equal(runCli(['serve', '--port', 'abc', '--root', root]).code, 2);
});

test('init은 첫 스캔을 하고, code-only가 아니면 초기 적재와 설명을 AI 작업 큐에 담는다', () => {
  const root = tempDir();
  writeFileSync(join(root, 'a.ts'), 'export function a() {}\n');
  const r = runCli(['init', '--root', root]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Checked 1 files .*1 changed.*1 symbols/);
  assert.match(r.stdout, /Mode "full": queued 3 bootstrap tasks and 1 symbols to explain/);
  assert.match(r.stdout, /process the DevWiki task queue/);
  assert.doesNotMatch(runCli(['init', '--root', root, '--mode', 'code-only']).stdout, /queued/);
  const empty = tempDir();
  assert.equal(runCli(['init', '--root', empty]).code, 0, '심볼이 없는 프로젝트도 full로 시작한다');
  assert.match(runCli(['tasks', 'list', '--root', root]).stdout, /TASK-1  bootstrap:intent/);
});

test('status는 승인 뒤 직접 바뀐 문서를 보인다: 화면을 열지 않는 사람도 연결 제안이 막히기 전에 안다', () => {
  const root = tempDir();
  runCli(['init', '--root', root]);
  const docs = join(root, '.devwiki', 'docs', 'goals');
  mkdirSync(join(root, '.devwiki', 'proposals'), { recursive: true });
  writeFileSync(join(root, '.devwiki', 'proposals', 'GOAL-001.md'), '---\nid: GOAL-001\ntype: goal\nstatus: proposed\ntitle: Ship it\n---\n\n# Ship it\n\nSoon.\n');
  assert.equal(runCli(['accept', 'GOAL-001', '--root', root]).code, 0);
  assert.doesNotMatch(runCli(['status', '--root', root]).stdout, /Changed after approval/);
  const file = join(docs, 'GOAL-001.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace('Soon.', 'Later.'));
  assert.match(runCli(['status', '--root', root]).stdout, /Changed after approval[^\n]*GOAL-001/);
});

test('update와 status는 인덱스를 갱신하고 보여준다', () => {
  const root = tempDir();
  runCli(['init', '--root', root, '--mode', 'code-only']);
  writeFileSync(join(root, 'b.ts'), 'export class B { m() {} }\n');
  const u = runCli(['update', '--root', root]);
  assert.equal(u.code, 0, u.stderr);
  assert.match(u.stdout, /1 changed.*2 symbols/);

  const one = runCli(['update', 'b.ts', '--root', root]);
  assert.match(one.stdout, /Checked 1 files .*0 changed/);

  const s = runCli(['status', '--root', root]);
  assert.match(s.stdout, /Files: 1 \(1 code, 0 partly parsed\)/);
  assert.match(s.stdout, /Symbols: 2/);
  assert.match(s.stdout, /Last full scan: \d{4}-/);
});

test('update가 세는 것은 문서 형식 경고뿐이라고 적어, status의 문서 경고 수와 어긋나 보이지 않는다', () => {
  const root = tempDir();
  runCli(['init', '--root', root, '--mode', 'code-only']);
  writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
  mkdirSync(join(root, '.devwiki/docs/decisions'), { recursive: true });
  writeFileSync(join(root, '.devwiki/docs/decisions/DEC-001.md'), '---\nid: DEC-001\ntype: decision\nstatus: accepted\ntitle: One\ncovers: [a.ts]\nstrength: must\n---\n\n# One\n\nUse `noSuchName`.\n');
  assert.match(runCli(['update', '--root', root]).stdout, /Document format warnings: 0 \(devwiki status lists/);
  assert.match(runCli(['status', '--root', root]).stdout, /Document warnings \(1\):\n.*noSuchName/);
});

test('init 전에 update하면 오류 코드 1과 안내를 낸다', () => {
  const r = runCli(['update', '--root', tempDir()]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Run "devwiki init" first/);
});

const hasGit = spawnSync('git', ['--version']).status === 0;

/** code-only로 초기화한 임시 git 저장소. hooks 명령과 파일 읽기를 함께 준다 */
function hooksRepo() {
  const root = tempDir();
  const git = (...args: string[]) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  git('init', '-q');
  runCli(['init', '--root', root, '--mode', 'code-only']);
  return {
    root, git,
    hooks: (...args: string[]) => runCli(['hooks', ...args, '--root', root]),
    has: (file: string) => existsSync(join(root, file)),
    read: (file: string) => readFileSync(join(root, file), 'utf8'),
  };
}

test('hooks install codex는 Codex 것과 post-commit만 넣고, uninstall codex는 Codex 것만 뺀다 (DEC-195)', { skip: !hasGit && 'git이 없음' }, () => {
  const { hooks, has, read, git, root } = hooksRepo();
  const first = hooks('install', 'codex');
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /Codex hooks written to \.codex\/hooks\.json\n.*MCP server to \.codex\/config\.toml\n[\s\S]*approve them yourself/);
  assert.match(first.stdout, /run "devwiki hooks install codex" again/, 'Node를 옮긴 뒤 이 안내를 따라도 Claude Code 설정이 생기지 않는다');
  assert.match(read('.codex/hooks.json'), /--tool codex --devwiki"/);
  assert.match(read('.codex/config.toml'), /\[mcp_servers\.devwiki\]/);
  assert.match(read('.git/hooks/post-commit'), /devwiki/);
  assert.equal(has('.claude') || has('.mcp.json'), false);
  assert.match(read('.gitignore'), /^\.codex\/hooks\.json\n\.codex\/config\.toml$/m);
  assert.doesNotMatch(git('status', '--porcelain', '-uall').stdout, /\.codex/);

  const again = hooks('install', 'codex');
  assert.match(again.stdout, /hooks in \.codex\/hooks\.json are already up to date[\s\S]*approve/);
  assert.equal(read('.gitignore').match(/hooks\.json/g)?.length, 1);

  hooks('install');
  const removed = hooks('uninstall', 'codex');
  assert.equal(removed.code, 0, removed.stderr);
  assert.equal(removed.stdout, 'Removed DevWiki hooks from .codex/hooks.json\nRemoved the DevWiki MCP server from .codex/config.toml\n');
  assert.deepEqual(['.codex/hooks.json', '.codex/config.toml', '.claude/settings.local.json', '.mcp.json'].map(has), [false, false, true, true]);
  assert.match(read('.git/hooks/post-commit'), /devwiki/);
  assert.match(hooks('uninstall', 'codex').stdout, /No DevWiki hooks were installed/);

  // DevWiki 뒤에 남의 hook이 있으면 빼면서 순번이 당겨져, Codex의 승인이 풀린다
  hooks('install', 'codex');
  const file = join(root, '.codex/hooks.json');
  const config = JSON.parse(read('.codex/hooks.json')) as { hooks: { Stop: unknown[] } };
  config.hooks.Stop.push({ hooks: [{ type: 'command', command: 'echo mine' }] });
  writeFileSync(file, JSON.stringify(config));
  assert.match(hooks('uninstall', 'codex').stdout, /Other hooks in \.codex\/hooks\.json moved[\s\S]*approve them again/);
  assert.match(read('.codex/hooks.json'), /echo mine/);
});

test('인자 없는 hooks install은 Codex가 붙어 있을 때만 함께 새로 맞추고, uninstall은 모두 뺀다', { skip: !hasGit && 'git이 없음' }, () => {
  const { hooks, has, read, root } = hooksRepo();
  const plain = hooks('install');
  assert.doesNotMatch(plain.stdout, /[Cc]odex/);
  assert.match(plain.stdout, /run "devwiki hooks install" again/);
  assert.equal(has('.codex'), false);
  assert.doesNotMatch(read('.gitignore'), /codex/);

  hooks('install', 'codex');
  assert.doesNotMatch(hooks('install').stdout, /approve/, '바뀐 것이 없으면 다시 승인하라고 하지 않는다');
  const file = join(root, '.codex/hooks.json');
  writeFileSync(file, read('.codex/hooks.json').replaceAll('--tool codex', '--tool codex --old'));
  assert.match(hooks('install').stdout, /Claude Code hooks written[\s\S]*Codex hooks written to .*replaced[\s\S]*approve/);
  assert.doesNotMatch(read('.codex/hooks.json'), /--old/);

  // 고칠 수 없는 Codex 설정이 있어도 Claude Code 쪽 설치는 끝난다
  writeFileSync(file, '{ "--devwiki": broken');
  const broken = hooks('install');
  assert.equal(broken.code, 0);
  assert.match(broken.stdout, /Claude Code hooks written/);
  assert.match(broken.stderr, /Could not read or change \.codex\/hooks\.json/);
  assert.equal(read('.codex/hooks.json'), '{ "--devwiki": broken');
  writeFileSync(file, '');
  hooks('install', 'codex');
  assert.equal(hooks('uninstall').code, 0);
  assert.deepEqual(['.codex/hooks.json', '.codex/config.toml'].map(has), [false, false]);
  assert.doesNotMatch(read('.git/hooks/post-commit') + read('.claude/settings.local.json') + read('.mcp.json'), /devwiki/);
});

test('설정이 깨졌거나 밖을 가리키는 링크라 위키가 열리지 않아도 hooks uninstall은 hook을 뺀다', { skip: !hasGit && 'git이 없음' }, t => {
  const { hooks, read, root } = hooksRepo();
  hooks('install');
  writeFileSync(join(root, '.devwiki/config.yaml'), 'language: [\n');
  assert.equal(hooks('install').code, 1);
  const removed = hooks('uninstall');
  assert.equal(removed.code, 0, removed.stderr);
  assert.doesNotMatch(read('.git/hooks/post-commit') + read('.claude/settings.local.json') + read('.mcp.json'), /devwiki/);

  writeFileSync(join(root, '.devwiki/config.yaml'), 'language: en\n');
  hooks('install');
  const outside = join(tempDir(), 'wiki');
  renameSync(join(root, '.devwiki'), outside);
  try {
    symlinkSync(outside, join(root, '.devwiki'), 'junction');
  } catch {
    return t.skip('이 환경은 링크를 만들 수 없다');
  }
  assert.match(hooks('install').stderr, /\.devwiki is a link that points outside/);
  assert.match(hooks('uninstall').stdout, /Removed DevWiki hooks from \.claude/);
});

test('읽지 못하는 설정 파일이 있으면 그 파일을 알리고, uninstall은 나머지 hook을 뺀 뒤 실패로 끝난다', { skip: !hasGit && 'git이 없음' }, () => {
  const { hooks, read, root } = hooksRepo();
  hooks('install');
  // 병합 충돌이나 주석이 든 설정
  writeFileSync(join(root, '.claude/settings.local.json'), '{ // mine\n}');
  const installed = hooks('install');
  assert.equal(installed.code, 1);
  assert.match(installed.stderr, /^Error: .*settings\.local\.json/);
  const removed = hooks('uninstall');
  assert.equal(removed.code, 1);
  assert.match(removed.stderr, /^Could not read or change \.claude\/settings\.local\.json/);
  assert.doesNotMatch(installed.stderr + removed.stderr, /\n\s+at /, '처리되지 않은 오류로 죽지 않는다');
  assert.doesNotMatch(read('.git/hooks/post-commit') + read('.mcp.json'), /devwiki/);
  assert.equal(read('.claude/settings.local.json'), '{ // mine\n}');
});

test('Codex 설정 폴더가 저장소 밖을 가리키는 링크면 그 까닭을 사람이 읽는 글로 알린다', { skip: !hasGit && 'git이 없음' }, t => {
  const { hooks, root } = hooksRepo();
  try {
    symlinkSync(tempDir(), join(root, '.codex'), 'junction');
  } catch {
    return t.skip('이 환경은 링크를 만들 수 없다');
  }
  const r = hooks('install', 'codex');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /link that points outside/);
  assert.doesNotMatch(r.stderr, /hooks\.linkOutside/);
});

// Claude Code는 이 파일을 스스로 만들 때만 사용자의 git이 무시하게 한다. 아직 만들지 않은 PC에서는 이 PC의 경로가 팀 저장소에 커밋됐다
test('hooks install이 만드는 설정 파일은 하나도 커밋되지 않고, 사용자의 git이 이미 무시하면 .gitignore를 늘리지 않는다', { skip: !hasGit && 'git이 없음' }, () => {
  const config = join(tempDir(), 'gitconfig');
  const before = process.env['GIT_CONFIG_GLOBAL'];
  process.env['GIT_CONFIG_GLOBAL'] = config;
  try {
    for (const ignored of ['', '**/.claude/settings.local.json\n']) {
      const excludes = join(tempDir(), 'ignore');
      writeFileSync(excludes, ignored);
      writeFileSync(config, `[core]\n\texcludesFile = "${excludes.replaceAll('\\', '/')}"\n`);
      const { hooks, read, git } = hooksRepo();
      hooks('install');
      hooks('install');
      assert.doesNotMatch(git('status', '--porcelain', '-uall').stdout, /\.claude|\.mcp/);
      assert.equal(read('.gitignore'), ignored ? '.mcp.json\n' : '.claude/settings.local.json\n.mcp.json\n');
    }
  } finally {
    if (before === undefined) delete process.env['GIT_CONFIG_GLOBAL'];
    else process.env['GIT_CONFIG_GLOBAL'] = before;
  }
});

test('hooks install: 팀이 함께 쓰는 파일(.mcp.json, core.hooksPath의 post-commit)에 이 PC의 경로를 쓰면 커밋하지 말라고 알린다', { skip: !hasGit && 'git이 없음' }, () => {
  const { hooks, git, root } = hooksRepo();
  assert.doesNotMatch(hooks('install').stderr, /git tracks/);
  hooks('uninstall');
  mkdirSync(join(root, '.githooks'));
  writeFileSync(join(root, '.githooks', 'post-commit'), '#!/bin/sh\necho team\n');
  git('config', 'core.hooksPath', '.githooks');
  git('add', '-f', '.mcp.json', '.githooks');
  assert.match(hooks('install').stderr, /files that git tracks: \.mcp\.json \.githooks\/post-commit\n/);
});

// git은 post-commit에 GIT_DIR·GIT_INDEX_FILE을 물려준다. 그대로 쓰면 하위 폴더 위키가 저장소 맨 위의 .gitignore를 보지 못했다
test('다른 작업트리에서 한 커밋의 post-commit이 갱신해도, 무시한 파일을 색인하지 않는다', { skip: !hasGit && 'git이 없음' }, () => {
  const top = tempDir();
  const tree = join(tempDir(), 'tree');
  const git = (...args: string[]) => spawnSync('git', ['-C', top, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
  git('init', '-q');
  const root = join(top, 'packages', 'app');
  mkdirSync(join(root, 'out-gen'), { recursive: true });
  writeFileSync(join(top, '.gitignore'), 'out-gen/\n');
  writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(root, 'out-gen', 'g.ts'), 'export const g = 1;\n');
  git('add', '-A');
  git('commit', '-qm', 'a');
  assert.equal(git('worktree', 'add', '-q', tree).status, 0);
  runCli(['init', '--root', root, '--mode', 'code-only']);
  const env = { GIT_DIR: join(top, '.git', 'worktrees', 'tree'), GIT_INDEX_FILE: join(top, '.git', 'worktrees', 'tree', 'index') };
  Object.assign(process.env, env);
  try {
    assert.match(runCli(['update', '--root', root]).stdout, /index has 1 symbols/);
  } finally {
    for (const name of Object.keys(env)) delete process.env[name];
  }
});

test('.devwiki를 먼저 지웠어도 hooks uninstall은 남은 hook을 빼고, 뺄 것도 위키도 없으면 위키가 없다고 알린다', { skip: !hasGit && 'git이 없음' }, () => {
  const { hooks, read, root } = hooksRepo();
  hooks('install');
  rmSync(join(root, '.devwiki'), { recursive: true });
  const removed = hooks('uninstall');
  assert.equal(removed.code, 0, removed.stderr);
  assert.doesNotMatch(read('.git/hooks/post-commit') + read('.claude/settings.local.json') + read('.mcp.json'), /devwiki/);
  const again = hooks('uninstall');
  assert.equal(again.code, 1);
  assert.match(again.stderr, /devwiki init/);
});

test('하위 폴더에서 hooks uninstall을 하면 위키가 있는 폴더를 알리고 아무것도 빼지 않는다', { skip: !hasGit && 'git이 없음' }, () => {
  const { hooks, read, root } = hooksRepo();
  hooks('install');
  mkdirSync(join(root, 'sub'));
  const before = read('.git/hooks/post-commit');
  const r = runCli(['hooks', 'uninstall', '--root', join(root, 'sub')]);
  assert.equal(r.code, 1);
  assert.ok(r.stderr.includes('--root "' + root + '"'), r.stderr);
  assert.equal(read('.git/hooks/post-commit'), before);
});

test('hooks install codex: git이 추적하는 설정 파일이 있으면 아무것도 쓰지 않고 멈추며, 모르는 도구 이름은 사용법 오류다', { skip: !hasGit && 'git이 없음' }, () => {
  const { root, hooks, has, read, git } = hooksRepo();
  mkdirSync(join(root, '.codex'));
  writeFileSync(join(root, '.codex/config.toml'), 'model = "x"\n');
  git('add', '-f', '.codex/config.toml');
  const r = hooks('install', 'codex');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /git tracks: \.codex\/config\.toml[\s\S]*git rm --cached \.codex\/config\.toml/);
  assert.equal(read('.codex/config.toml'), 'model = "x"\n');
  assert.deepEqual(['.codex/hooks.json', '.gitignore', '.git/hooks/post-commit'].map(has), [false, false, false]);
  assert.equal(hooks('install', 'codx').code, 2);
  assert.equal(hooks('uninstall', 'codx').code, 2);
});

test('이미 문서가 있는 위키에서 다시 init하면 초기 적재를 담지 않고 그 문서가 AI에게 간다고 알리며, --mode를 적으면 담는다. 첫 승인까지 갈 길은 문서가 없을 때만 알린다', () => {
  const root = tempDir();
  writeFileSync(join(root, 'a.ts'), 'export function a() {}\n');
  const first = runCli(['init', '--root', root]).stdout;
  assert.match(first, /accept them in the Review tab/);
  assert.doesNotMatch(first, /only if you trust it/);
  runCli(['tasks', 'clear', '--root', root]);
  mkdirSync(join(root, '.devwiki', 'docs', 'goals'), { recursive: true });
  writeFileSync(join(root, '.devwiki', 'docs', 'goals', 'GOAL-001.md'), '---\nid: GOAL-001\ntype: goal\nstatus: accepted\ntitle: Ship it\n---\n\n# Ship it\n');
  const again = runCli(['init', '--root', root]);
  assert.equal(again.code, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /accept them in the Review tab/);
  assert.match(again.stdout, /already has 1 documents.*only if you trust it/, '받은 문서가 AI에게 그대로 간다고 알린다');
  assert.match(again.stdout, /already has documents, so no bootstrap work was queued.*--mode full/);
  assert.match(runCli(['tasks', 'list', '--root', root]).stdout, /queue is empty/);
  assert.match(runCli(['init', '--root', root, '--mode', 'full']).stdout, /queued 3 bootstrap tasks/);
});

test('하위 폴더에서 실행하면 위쪽 위키가 어디인지 알리고, init은 --nested 없이는 하나 더 만들지 않는다', () => {
  const root = tempDir();
  runCli(['init', '--root', root, '--mode', 'code-only']);
  const sub = join(root, 'packages', 'app');
  mkdirSync(sub, { recursive: true });
  const status = runCli(['status', '--root', sub]);
  assert.equal(status.code, 1);
  assert.ok(status.stderr.includes(`--root "${root}"`), status.stderr);
  assert.doesNotMatch(status.stderr, /Run "devwiki init" first/);

  const stopped = runCli(['init', '--root', sub]);
  assert.equal(stopped.code, 1);
  assert.match(stopped.stderr, /already has a DevWiki wiki[\s\S]*devwiki init --nested/);
  assert.equal(existsSync(join(sub, '.devwiki')), false, '멈추면 아무것도 만들지 않는다');
  assert.equal(existsSync(join(sub, 'AGENTS.md')), false);

  assert.equal(runCli(['init', '--root', sub, '--nested', '--mode', 'code-only']).code, 0);
  assert.equal(runCli(['init', '--root', sub, '--mode', 'code-only']).code, 0, '이미 따로 만든 위키는 다시 묻지 않는다');
  assert.equal(runCli(['status', '--root', sub]).code, 0);

  // 안쪽에 있는 다른 git 저장소는 이 위키의 하위 폴더가 아니다
  const other = join(root, 'other', 'src');
  mkdirSync(join(root, 'other', '.git'), { recursive: true });
  mkdirSync(other);
  assert.match(runCli(['status', '--root', other]).stderr, /Run "devwiki init" first/);
  assert.equal(runCli(['init', '--root', join(root, 'other'), '--mode', 'code-only']).code, 0);
});

test('git이 없으면 init이 .gitignore를 적용하지 못했다고 알리고, .gitignore가 없으면 말하지 않는다', { skip: spawnSync('git', ['--version']).status !== 0 && 'git이 없음' }, () => {
  const root = tempDir();
  writeFileSync(join(root, '.gitignore'), '.venv/\n');
  assert.doesNotMatch(runCli(['init', '--root', root, '--mode', 'code-only']).stderr, /gitignore/);
  const path = process.env['PATH'];
  process.env['PATH'] = '';
  try {
    const r = runCli(['init', '--root', root, '--mode', 'code-only']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /\.gitignore was not applied/);
    assert.doesNotMatch(runCli(['init', '--root', tempDir(), '--mode', 'code-only']).stderr, /gitignore/);
  } finally {
    process.env['PATH'] = path;
  }
});
