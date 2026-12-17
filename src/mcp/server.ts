// MCP 서버 (stdio). 입출력 변환만 하고 동작은 core/api에 맡긴다 (DEC-006).
// stdout은 MCP 프로토콜 전용이므로 여기서 console.log를 쓰면 안 된다.
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import {
  getBrief,
  getFileContext,
  recordUsage,
  resolveStaleLinks,
  searchIntentDocs,
  writeIntentDoc,
  type Wiki,
} from '../core/api.ts';
import { DevWikiError } from '../core/errors.ts';
import { DOC_TYPES } from '../core/intent/model.ts';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

export function createMcpServer(wiki: Wiki, version: string): McpServer {
  const { t } = wiki;
  const server = new McpServer({ name: 'devwiki', version });

  /** 오류를 도구 결과로 돌려준다. 사용자용 오류는 번역하고, 그 밖의 오류는 메시지만 준다. */
  const run = (tool: string, fn: () => Promise<string> | string) => async (): Promise<ToolResult> => {
    try {
      const text = await fn();
      recordUsage(wiki, { type: 'mcp.call', tool, ok: true });
      return { content: [{ type: 'text', text }] };
    } catch (e) {
      recordUsage(wiki, { type: 'mcp.call', tool, ok: false });
      const message = e instanceof DevWikiError ? e.format(t) : (e as Error).message;
      return { content: [{ type: 'text', text: message }], isError: true };
    }
  };

  server.registerTool('wiki_brief', { description: t('mcp.tool.brief') }, () =>
    run('wiki_brief', async () => (await getBrief(wiki, { source: 'mcp' })).text)(),
  );

  server.registerTool(
    'wiki_context_for',
    {
      description: t('mcp.tool.context'),
      inputSchema: z.object({ paths: z.array(z.string()).min(1).describe(t('mcp.arg.paths')) }),
    },
    ({ paths }) => run('wiki_context_for', async () => (await getFileContext(wiki, paths, { source: 'mcp' })).text ?? t('context.none'))(),
  );

  server.registerTool(
    'wiki_search',
    {
      description: t('mcp.tool.search'),
      inputSchema: z.object({ query: z.string().describe(t('mcp.arg.query')), limit: z.number().int().min(1).max(50).optional() }),
    },
    ({ query, limit }) =>
      run('wiki_search', () => {
        const hits = searchIntentDocs(wiki, query, limit);
        return hits.length
          ? hits.map(h => `- ${h.id} [${h.type}/${h.status}] ${h.title} — ${h.snippet}`).join('\n')
          : t('mcp.noResults');
      })(),
  );

  server.registerTool(
    'wiki_propose',
    {
      description: t('mcp.tool.propose'),
      inputSchema: z.object({
        type: z.enum(DOC_TYPES),
        title: z.string(),
        body: z.string().optional().describe(t('mcp.arg.body')),
        covers: z.array(z.string()).optional().describe(t('mcp.arg.covers')),
        supersedes: z.string().optional(),
        strength: z.enum(['must', 'should']).optional(),
      }),
    },
    input =>
      run('wiki_propose', () => {
        const w = writeIntentDoc(wiki, {
          type: input.type,
          title: input.title,
          ...(input.body !== undefined && { body: input.body }),
          ...(input.covers !== undefined && { covers: input.covers }),
          ...(input.supersedes !== undefined && { supersedes: input.supersedes }),
          ...(input.strength !== undefined && { strength: input.strength }),
        });
        return t(w.status === 'proposed' ? 'mcp.proposed' : 'mcp.recorded', { id: w.id, path: w.path });
      })(),
  );

  server.registerTool(
    'wiki_resolve_stale',
    {
      description: t('mcp.tool.resolve'),
      inputSchema: z.object({ id: z.string(), target: z.string().optional().describe(t('mcp.arg.target')) }),
    },
    ({ id, target }) => run('wiki_resolve_stale', () => t('mcp.resolved', { id, count: resolveStaleLinks(wiki, id, target) }))(),
  );

  return server;
}

/** stdio로 서버를 열고, 클라이언트가 연결을 닫을 때까지 기다린다. */
export async function serveStdio(wiki: Wiki, version: string): Promise<void> {
  const server = createMcpServer(wiki, version);
  const transport = new StdioServerTransport();
  const closed = new Promise<void>(resolve => {
    transport.onclose = () => resolve();
  });
  await server.connect(transport);
  await closed;
}
