// P0 실측: v2 client로 stdio 서버를 띄워 도구 목록·호출·지연을 잰다.
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const t0 = performance.now();
const client = new Client({ name: 'p0-test', version: '0.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ['mcp-server.mjs'] }));
const connectMs = performance.now() - t0;

const tools = await client.listTools();
const t1 = performance.now();
const r = await client.callTool({ name: 'wiki_search', arguments: { query: '인증은' } });
const callMs = performance.now() - t1;

console.log(JSON.stringify({
  connectMs: Math.round(connectMs),
  tools: tools.tools.map(t => ({ name: t.name, schema: t.inputSchema })),
  result: r.content?.[0]?.text,
  isError: r.isError ?? false,
  callMs: Math.round(callMs),
}, null, 1));
await client.close();
