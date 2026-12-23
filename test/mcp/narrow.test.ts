import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { acceptIntentDoc, refreshWiki, resolveStaleByAi, writeIntentDoc } from '../../src/core/api.ts';
import { setupFixtureWiki } from '../helpers.ts';

test('wiki_resolve_stale 응답: 본문 그대로 세 번째 해소면 심볼로 좁히라고 한 번 덧붙인다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const { id } = writeIntentDoc(wiki, { type: 'decision', title: 'Login', body: 'See `AuthService.login`.', covers: ['src/auth/service.ts'] });
  acceptIntentDoc(wiki, id);
  const edit = (n: number) => appendFileSync(join(root, 'src/auth/service.ts'), `export const extra${n} = ${n};\n`);
  for (const hoursAgo of [8, 4]) {
    edit(hoursAgo);
    await refreshWiki(wiki);
    await resolveStaleByAi(wiki, [{ docId: id, note: 'still true' }], new Date(Date.now() - hoursAgo * 3_600_000));
  }
  const client = new Client({ name: 'devwiki-test', version: '0.0.0' });
  const cli = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--root', root], env: { ...process.env, DEVWIKI_LANG: 'en' } as Record<string, string> }));
  const resolve = async (n: number) => {
    edit(n);
    await refreshWiki(wiki);
    return ((await client.callTool({ name: 'wiki_resolve_stale', arguments: { id, note: 'still true' } })) as { content: { text: string }[] }).content.map(c => c.text).join('\n');
  };
  try {
    const third = await resolve(1);
    assert.match(third, /^Resolved 1 stale link\(s\)/);
    assert.match(third, /resolved 3 times with its body unchanged.*wiki_propose_link.*src\/auth\/service\.ts#AuthService\.login/);
    assert.doesNotMatch(await resolve(2), /wiki_propose_link/, '한 번만 알린다');
  } finally {
    await client.close();
  }
});
