import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { retargetLaunch, retargetMcp } from '../../scripts/freeze.ts';
import { tempDir } from '../helpers.ts';

test('.mcp.json은 devwiki 서버의 CLI 경로만 바꾸고 다른 서버와 인자는 그대로 둔다', () => {
  const dir = tempDir();
  const file = join(dir, '.mcp.json');
  assert.equal(retargetMcp(file, '/new/main.js'), false, '파일 없음');
  writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: 'x', args: ['a'] }, devwiki: { command: 'node', args: ['/old/main.js', 'mcp', '--root', 'R'] } } }));
  assert.equal(retargetMcp(file, '/new/main.js'), true);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { mcpServers: { other: { command: 'x', args: ['a'] }, devwiki: { command: 'node', args: ['/new/main.js', 'mcp', '--root', 'R'] } } });
  writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: 'x' } } }));
  assert.equal(retargetMcp(file, '/new/main.js'), false, 'devwiki 서버 없음');
});

test('launch.json은 --root가 대상인 serve 설정만 바꾼다', () => {
  const dir = tempDir();
  const file = join(dir, 'launch.json');
  const target = join(dir, 'Target');
  writeFileSync(
    file,
    JSON.stringify({
      configurations: [
        { name: 'gui-target', runtimeArgs: ['/dev/main.ts', 'serve', '--port', '1', '--root', target] },
        { name: 'gui-other', runtimeArgs: ['/dev/main.ts', 'serve', '--root', join(dir, 'Other')] },
        { name: 'docs', runtimeArgs: ['-m', 'http.server', '--root', target] },
      ],
    }),
  );
  assert.deepEqual(retargetLaunch(file, target, '/frozen/main.js'), ['gui-target']);
  const args = (JSON.parse(readFileSync(file, 'utf8')) as { configurations: { runtimeArgs: string[] }[] }).configurations.map(c => c.runtimeArgs[0]);
  assert.deepEqual(args, ['/frozen/main.js', '/dev/main.ts', '-m']);
});
