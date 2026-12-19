// 프로젝트의 .mcp.json에 DevWiki MCP 서버를 넣고 뺀다. 다른 서버와 설정은 그대로 둔다.
// .mcp.json은 여러 AI 도구가 읽는 프로젝트 MCP 설정이다. 이 PC의 절대 경로가 들어가므로 .gitignore에 더한다.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureLine, writeFileAtomic } from '../core/api.ts';
import { toPosix } from '../core/paths.ts';

const SERVER = 'devwiki';

interface McpConfig {
  mcpServers?: Record<string, unknown>;
  [key: string]: unknown;
}

export function mcpConfigPath(root: string): string {
  return join(root, '.mcp.json');
}

function read(file: string): McpConfig {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, 'utf8').trim();
  return text ? (JSON.parse(text) as McpConfig) : {};
}

/** .mcp.json의 devwiki 서버를 이 CLI로 넣거나 바꾼다. 이미 같으면 쓰지 않는다. 바꿨으면 true */
export function installMcpConfig(root: string, cli: string, nodePath = process.execPath): boolean {
  const file = mcpConfigPath(root);
  const config = read(file);
  const server = { command: toPosix(nodePath), args: [toPosix(cli), 'mcp', '--root', toPosix(root)] };
  // git 저장소면 개인 경로가 커밋되지 않게 한다. 이미 있으면 그대로다
  if (existsSync(join(root, '.git'))) ensureLine(join(root, '.gitignore'), '.mcp.json');
  if (JSON.stringify(config.mcpServers?.[SERVER]) === JSON.stringify(server)) return false;
  writeFileAtomic(file, `${JSON.stringify({ ...config, mcpServers: { ...config.mcpServers, [SERVER]: server } }, null, 2)}\n`);
  return true;
}

/** .mcp.json에서 devwiki 서버만 뺀다. 뺀 것이 없으면 false */
export function uninstallMcpConfig(root: string): boolean {
  const file = mcpConfigPath(root);
  const config = read(file);
  if (!config.mcpServers || !(SERVER in config.mcpServers)) return false;
  const { [SERVER]: _removed, ...rest } = config.mcpServers;
  writeFileAtomic(file, `${JSON.stringify({ ...config, mcpServers: rest }, null, 2)}\n`);
  return true;
}
