import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { acceptIntentDoc, refreshWiki, writeIntentDoc } from '../../src/core/api.ts';
import { setupFixtureWiki } from '../helpers.ts';

const CLI = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));

type TextResult = { content: { type: string; text: string }[]; isError?: boolean };
const text = (r: unknown) => (r as TextResult).content.map(c => c.text).join('\n');

/** 실제 `devwiki mcp`를 띄워 v2 클라이언트로 붙는다. */
async function connect(root: string) {
  const client = new Client({ name: 'devwiki-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--root', root], env: { ...process.env, DEVWIKI_LANG: 'en' } as Record<string, string> }));
  return client;
}

test('MCP 서버는 도구 5개를 제공하고 core와 같은 결과를 준다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Auth is required', body: '## Decision\n\nEvery handler checks the token.', covers: ['src/auth/**'], strength: 'must' });
  acceptIntentDoc(wiki, dec.id);

  const client = await connect(root);
  try {
    const tools = (await client.listTools()).tools.map(t => t.name).sort();
    assert.deepEqual(tools, ['wiki_brief', 'wiki_context_for', 'wiki_propose', 'wiki_resolve_stale', 'wiki_search']);

    assert.match(text(await client.callTool({ name: 'wiki_brief', arguments: {} })), /Auth is required/);
    assert.match(text(await client.callTool({ name: 'wiki_context_for', arguments: { paths: ['src/auth/service.ts'] } })), /Every handler checks the token\./);
    assert.match(text(await client.callTool({ name: 'wiki_context_for', arguments: { paths: ['README.md'] } })), /No recorded decisions/);
    assert.match(text(await client.callTool({ name: 'wiki_search', arguments: { query: 'handler' } })), new RegExp(dec.id));

    const proposed = await client.callTool({ name: 'wiki_propose', arguments: { type: 'decision', title: 'Use tokens', covers: ['src/auth/service.ts'] } });
    assert.match(text(proposed), /Proposed DEC-002 .*must accept/);
    assert.match(text(await client.callTool({ name: 'wiki_propose', arguments: { type: 'note', title: 'A note' } })), /Recorded NOTE-001/);

    assert.match(text(await client.callTool({ name: 'wiki_resolve_stale', arguments: { id: dec.id } })), /Resolved 0 stale/);

    const bad = (await client.callTool({ name: 'wiki_resolve_stale', arguments: { id: 'DEC-404' } })) as TextResult;
    assert.equal(bad.isError, true);
    assert.match(text(bad), /No intent document with id DEC-404/);
  } finally {
    await client.close();
  }
});
