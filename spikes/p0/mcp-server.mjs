// P0 실측: MCP v2 stdio 서버 최소 구현. node:sqlite를 함께 열어 실제 구성과 비슷하게 한다.
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const db = new DatabaseSync(':memory:');
db.exec("CREATE VIRTUAL TABLE docs USING fts5(id, body)");
db.exec("INSERT INTO docs VALUES ('DEC-001', '인증은 모든 API 핸들러에서 필수다')");

const server = new McpServer({ name: 'devwiki-spike', version: '0.0.0' });

server.registerTool('wiki_search', {
  description: '위키 키워드 검색',
  inputSchema: z.object({ query: z.string() }),
}, async ({ query }) => {
  const rows = db.prepare('SELECT id, body FROM docs WHERE docs MATCH ?').all(query);
  return { content: [{ type: 'text', text: JSON.stringify(rows) }] };
});

await server.connect(new StdioServerTransport());
