import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { CODEX_CONFIG, codexMcpInstalled, installCodexMcp, installMcpConfig, mcpConfigPath, uninstallCodexMcp, uninstallMcpConfig } from '../../src/mcp/install.ts';
import { tempDir } from '../helpers.ts';

const read = (root: string) => JSON.parse(readFileSync(mcpConfigPath(root), 'utf8')) as Record<string, unknown>;

test('.mcp.json: devwiki 서버만 넣고 바꾸고 빼며, 다른 서버와 설정은 그대로 둔다', () => {
  const root = tempDir();
  writeFileSync(mcpConfigPath(root), JSON.stringify({ mcpServers: { other: { command: 'x', args: ['a'] } }, extra: true }));
  assert.equal(installMcpConfig(root, '/l/devwiki.mjs', '/n/node'), true);
  const posixRoot = root.replace(/\\/g, '/');
  assert.deepEqual(read(root), {
    mcpServers: { other: { command: 'x', args: ['a'] }, devwiki: { command: '/n/node', args: ['/l/devwiki.mjs', 'mcp', '--root', posixRoot] } },
    extra: true,
  });
  assert.equal(installMcpConfig(root, '/l/devwiki.mjs', '/n/node'), false, '같으면 쓰지 않는다');
  assert.equal(installMcpConfig(root, '/l2/devwiki.mjs', '/n/node'), true, '경로가 바뀌면 바꾼다');
  assert.equal(uninstallMcpConfig(root), true);
  assert.deepEqual(read(root), { mcpServers: { other: { command: 'x', args: ['a'] } }, extra: true });
  assert.equal(uninstallMcpConfig(root), false);
});

test('.mcp.json: git 저장소면 개인 경로가 커밋되지 않게 .gitignore에 더하고, 아니면 .gitignore를 만들지 않는다', () => {
  const plain = tempDir();
  installMcpConfig(plain, '/l/devwiki.mjs');
  assert.equal(existsSync(join(plain, '.gitignore')), false);

  const repo = tempDir();
  mkdirSync(join(repo, '.git'));
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
  installMcpConfig(repo, '/l/devwiki.mjs');
  installMcpConfig(repo, '/l2/devwiki.mjs');
  assert.equal(readFileSync(join(repo, '.gitignore'), 'utf8'), 'node_modules\n.mcp.json\n');
});

test('.mcp.json: 읽지 못하면 파일 이름을 대고 멈추며, 그 줄에 든 토큰을 보이지 않고 파일도 그대로 둔다', () => {
  const root = tempDir();
  const text = `{"mcpServers":{"x":{"env":{"KEY":"SECRET-TOKEN"}}},${' '.repeat(40)}}`;
  writeFileSync(mcpConfigPath(root), text);
  for (const run of [() => installMcpConfig(root, '/l/devwiki.mjs'), () => uninstallMcpConfig(root)]) {
    assert.throws(run, (e: Error) => /config\.parseError.*\.mcp\.json/.test(e.message) && !e.message.includes('SECRET'));
  }
  assert.equal(readFileSync(mcpConfigPath(root), 'utf8'), text);
});

/** .codex/config.toml을 이 내용으로 둔 임시 저장소 */
function codexConfig(text?: string) {
  const root = tempDir();
  const file = join(root, CODEX_CONFIG);
  mkdirSync(join(root, '.codex'));
  if (text !== undefined) writeFileSync(file, text);
  return { root, file, read: () => readFileSync(file, 'utf8') };
}
const blockOf = (root: string, cli = '/l/devwiki.mjs') =>
  `# >>> devwiki >>>\n[mcp_servers.devwiki]\ncommand = "/n/node"\nargs = [ "${cli}", "mcp", "--root", "${root.replace(/\\/g, '/')}" ]\n# <<< devwiki <<<`;

test('.codex/config.toml: 주석과 다른 표를 그대로 두고 devwiki 블록만 넣고 바꾸고 뺀다', async () => {
  const mine = '# 내 설정\nmodel = "gpt-5.6" # 줄 끝 주석\n\n[mcp_servers.other]\ncommand = "x"\n';
  const { root, read } = codexConfig(mine);
  assert.deepEqual(await installCodexMcp(root, '/l/devwiki.mjs', '/n/node'), { changed: true });
  assert.equal(read(), `${mine}\n${blockOf(root)}\n`);
  assert.equal(codexMcpInstalled(root), true);
  assert.deepEqual(await installCodexMcp(root, '/l/devwiki.mjs', '/n/node'), { changed: false }, '같으면 쓰지 않는다');
  // 블록 뒤에 사람이 더한 표가 있어도 그 자리에서 바꾼다
  writeFileSync(join(root, CODEX_CONFIG), `${read()}\n[features]\nhooks = true\n`);
  assert.deepEqual(await installCodexMcp(root, '/l2/devwiki.mjs', '/n/node'), { changed: true });
  assert.equal(read(), `${mine}\n${blockOf(root, '/l2/devwiki.mjs')}\n\n[features]\nhooks = true\n`);
  assert.equal(await uninstallCodexMcp(root), true);
  assert.equal(read(), `${mine}\n[features]\nhooks = true\n`);
  assert.equal(await uninstallCodexMcp(root), false);
  assert.equal(codexMcpInstalled(root), false);
});

test('.codex/config.toml: 없으면 만들고, 빼면 파일도 지운다. 사람이 devwiki 서버에 더한 칸은 지우지 않는다', async () => {
  const { root, file, read } = codexConfig();
  await installCodexMcp(root, '/l/devwiki.mjs', '/n/node');
  assert.equal(read(), `${blockOf(root)}\n`);
  assert.equal(await uninstallCodexMcp(root), true);
  assert.equal(existsSync(file), false);

  await installCodexMcp(root, '/l/devwiki.mjs', '/n/node');
  const tuned = read().replace('\n# <<<', '\nstartup_timeout_sec = 30\n# <<<');
  writeFileSync(file, tuned);
  assert.deepEqual(await installCodexMcp(root, '/l/devwiki.mjs', '/n/node'), { changed: false });
  assert.equal(read(), tuned);
});

test('.codex/config.toml: 같은 이름의 서버나 한 줄 표가 있거나 읽지 못하면 파일을 그대로 두고 넣을 글을 준다', async () => {
  for (const text of [
    '[mcp_servers.devwiki]\ncommand = "mine"\n',
    'mcp_servers = { other = { command = "x" } }\n',
    '[mcp_servers]\ndevwiki = { command = "mine" }\n',
    'mcp_servers.devwiki.command = "mine"\n',
    'model = \n',
  ]) {
    const { root, read } = codexConfig(text);
    assert.deepEqual(await installCodexMcp(root, '/l/devwiki.mjs', '/n/node'), { changed: false, paste: blockOf(root) }, text);
    assert.equal(read(), text);
    assert.equal(await uninstallCodexMcp(root), false, '사람이 넣은 devwiki 서버는 빼지 않는다');
  }
  // 블록 바로 뒤에 표 머리 없이 더한 칸은 devwiki 서버의 것이다. 블록만 빼면 위의 표로 넘어가므로 그대로 둔다
  const { root, read } = codexConfig('[features]\nhooks = true\n');
  await installCodexMcp(root, '/l/devwiki.mjs', '/n/node');
  const text = `${read()}startup_timeout_sec = 30\n`;
  writeFileSync(join(root, CODEX_CONFIG), text);
  assert.equal(await uninstallCodexMcp(root), undefined);
  assert.equal(read(), text);
});

test('.mcp.json: 저장소의 하위 폴더에서도 커밋되지 않게 하고, 위쪽 .gitignore가 이미 무시하면 파일을 만들지 않는다', { skip: spawnSync('git', ['--version']).status !== 0 && 'git이 없음' }, () => {
  const top = tempDir();
  spawnSync('git', ['init', '-q'], { cwd: top });
  const pkg = join(top, 'packages', 'app');
  mkdirSync(pkg, { recursive: true });
  installMcpConfig(pkg, '/l/devwiki.mjs');
  assert.equal(readFileSync(join(pkg, '.gitignore'), 'utf8'), '.mcp.json\n');

  writeFileSync(join(top, '.gitignore'), '.mcp.json\n');
  const other = join(top, 'packages', 'other');
  mkdirSync(other);
  installMcpConfig(other, '/l/devwiki.mjs');
  assert.equal(existsSync(join(other, '.gitignore')), false);
});

test('.mcp.json·config.toml이 저장소 밖을 가리키는 링크면, 밖의 설정을 저장소로 옮기지 않고 멈춘다', async t => {
  const root = tempDir();
  const outside = tempDir();
  const global = '{"mcpServers":{"x":{"env":{"KEY":"SECRET"}}}}';
  writeFileSync(join(outside, 'claude.json'), global);
  mkdirSync(join(outside, '.codex'));
  await installCodexMcp(outside, '/l/devwiki.mjs');
  writeFileSync(join(outside, CODEX_CONFIG), `${readFileSync(join(outside, CODEX_CONFIG), 'utf8')}\n[mcp_servers.x]\nkey = "SECRET"\n`);
  mkdirSync(join(root, '.codex'));
  try {
    symlinkSync(join(outside, 'claude.json'), mcpConfigPath(root), 'file');
    symlinkSync(join(outside, CODEX_CONFIG), join(root, CODEX_CONFIG), 'file');
  } catch {
    t.skip('이 환경은 링크를 만들 수 없다');
    return;
  }
  assert.throws(() => installMcpConfig(root, '/l/devwiki.mjs'), /wiki\.linkOutside/);
  assert.equal(uninstallMcpConfig(root), false, 'DevWiki가 넣은 것이 아니므로 뺄 것도 없다. 멈추면 나머지를 빼지 못한다');
  await assert.rejects(installCodexMcp(root, '/l/devwiki.mjs'), /wiki\.linkOutside/);
  assert.equal(await uninstallCodexMcp(root), false);
  assert.ok(lstatSync(mcpConfigPath(root)).isSymbolicLink() && lstatSync(join(root, CODEX_CONFIG)).isSymbolicLink());
  assert.equal(readFileSync(join(outside, 'claude.json'), 'utf8'), global);
});
