import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { installMcpConfig, mcpConfigPath, uninstallMcpConfig } from '../../src/mcp/install.ts';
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
