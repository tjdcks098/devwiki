// 프로젝트의 .mcp.json에 DevWiki MCP 서버를 넣고 뺀다. 다른 서버와 설정은 그대로 둔다.
// .mcp.json은 여러 AI 도구가 읽는 프로젝트 MCP 설정이다. 이 PC의 절대 경로가 들어가므로 .gitignore에 더한다.
// Codex는 .mcp.json을 읽지 않아 .codex/config.toml에 따로 넣는다 (DEC-195).
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { committable, ensureLine, insideRepo, leadsOutside, nodeEntry, readJsonFile, writeFileAtomic } from '../core/api.ts';
import { toPosix } from '../core/paths.ts';

const SERVER = 'devwiki';

interface McpConfig {
  mcpServers?: Record<string, unknown>;
  [key: string]: unknown;
}

export function mcpConfigPath(root: string): string {
  return join(root, '.mcp.json');
}

const serverEntry = (root: string, cli: string, nodePath: string) => ({ command: toPosix(nodePath), args: [toPosix(cli), 'mcp', '--root', toPosix(root)] });

/** .mcp.json의 devwiki 서버를 이 CLI로 넣거나 바꾼다. 이미 같으면 쓰지 않는다. 바꿨으면 true */
export function installMcpConfig(root: string, cli: string, nodePath = nodeEntry()): boolean {
  // 밖을 가리키는 링크면, 밖의 설정(다른 MCP 서버의 토큰 등)이 저장소의 보통 파일로 옮겨져 커밋될 수 있다
  const file = insideRepo(root, mcpConfigPath(root));
  const config: McpConfig = readJsonFile(file);
  const server = serverEntry(root, cli, nodePath);
  // git 저장소면 개인 경로가 커밋되지 않게 한다. 이미 있으면 그대로다
  if (existsSync(join(root, '.git')) || committable(root, '.mcp.json')) ensureLine(join(root, '.gitignore'), '.mcp.json');
  if (JSON.stringify(config.mcpServers?.[SERVER]) === JSON.stringify(server)) return false;
  writeFileAtomic(file, `${JSON.stringify({ ...config, mcpServers: { ...config.mcpServers, [SERVER]: server } }, null, 2)}\n`);
  return true;
}

/** .mcp.json에서 devwiki 서버만 뺀다. 뺀 것이 없으면 false */
export function uninstallMcpConfig(root: string): boolean {
  const file = mcpConfigPath(root);
  // 밖을 가리키는 링크면 DevWiki가 넣은 것이 아니다. 멈추면 나머지(Codex)를 빼지 못한다
  if (leadsOutside(root, file)) return false;
  const config: McpConfig = readJsonFile(file);
  if (!config.mcpServers || !(SERVER in config.mcpServers)) return false;
  const { [SERVER]: _removed, ...rest } = config.mcpServers;
  writeFileAtomic(file, `${JSON.stringify({ ...config, mcpServers: rest }, null, 2)}\n`);
  return true;
}

/** 저장소 루트 기준 Codex 설정. 이 PC의 절대 경로가 들어가 git에 올리지 않는다 (DEC-195) */
export const CODEX_CONFIG = '.codex/config.toml';

const BEGIN = '# >>> devwiki >>>';
const END = '# <<< devwiki <<<';
const BLOCK = new RegExp(`${BEGIN}[\\s\\S]*?${END}`);
/** 뺄 때는 넣으면서 더한 앞의 빈 줄과 끝 줄바꿈까지 뺀다 */
const BLOCK_LINES = new RegExp(`(?:(?<=\\n)\\r?\\n)?${BLOCK.source}\\r?\\n?`);

type Toml = typeof import('smol-toml');

/** TOML에서 devwiki 서버와 그 나머지를 나눠 읽는다. 읽지 못하면 undefined */
function splitServer(toml: Toml, text: string): { server: Record<string, unknown> | undefined; rest: string } | undefined {
  try {
    const { mcp_servers, ...top } = toml.parse(text) as { mcp_servers?: Record<string, unknown> };
    const { [SERVER]: server, ...servers } = mcp_servers ?? {};
    return { server: server as Record<string, unknown> | undefined, rest: JSON.stringify([top, servers]) };
  } catch {
    return undefined;
  }
}

const codexConfigPath = (root: string) => join(root, CODEX_CONFIG);
const readText = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : '');

/** Codex 설정에 DevWiki가 넣은 MCP 서버가 있는가. 설정이 깨져 있어도 답한다 */
export function codexMcpInstalled(root: string): boolean {
  const file = codexConfigPath(root);
  return !leadsOutside(root, file) && readText(file).includes(BEGIN);
}

/**
 * .codex/config.toml에 devwiki 서버를 표식 블록으로 넣거나 그 자리에서 바꾼다. 주석과 순서를 지키려고 글자로 고치고, 쓰기 전에
 * 읽어 보아 devwiki 말고는 그대로인지 확인한다. 같은 이름의 서버나 한 줄 표가 있어 넣을 수 없으면 파일을 두고 넣을 글을 돌려준다
 */
export async function installCodexMcp(root: string, cli: string, nodePath = nodeEntry()): Promise<{ changed: boolean; paste?: string }> {
  // 불러오는 데 드는 시간을 다른 명령에 지우지 않으려고 여기서 불러온다
  const toml = await import('smol-toml');
  const file = insideRepo(root, codexConfigPath(root));
  const current = readText(file);
  const server = serverEntry(root, cli, nodePath);
  const isMine = (s: Record<string, unknown> | undefined) => s?.['command'] === server.command && JSON.stringify(s['args']) === JSON.stringify(server.args);
  const before = splitServer(toml, current);
  // 명령이 같으면 사람이 더한 칸(startup_timeout_sec 등)을 지우지 않게 그대로 둔다
  if (isMine(before?.server)) return { changed: false };
  const block = `${BEGIN}\n${toml.stringify({ mcp_servers: { [SERVER]: server } })}${END}`;
  const gap = !current ? '' : current.endsWith('\n') ? '\n' : '\n\n';
  const next = BLOCK.test(current) ? current.replace(BLOCK, () => block) : `${current}${gap}${block}\n`;
  const after = splitServer(toml, next);
  if (!before || !isMine(after?.server) || after?.rest !== before.rest) return { changed: false, paste: block };
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, next);
  return { changed: true };
}

/** .codex/config.toml에서 DevWiki 블록만 뺀다. 뺀 것이 없으면 false, 빼면 다른 설정이 달라져 그대로 뒀으면 undefined. 남는 것이 없으면 파일도 지운다 */
export async function uninstallCodexMcp(root: string): Promise<boolean | undefined> {
  const file = codexConfigPath(root);
  // DevWiki는 넣을 때 보통 파일로 쓰므로 링크면 넣은 것이 아니다. 고쳐 쓰면 가리킨 설정의 글(다른 서버의 토큰 등)이 저장소로 옮겨진다
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  const current = readText(file);
  if (!BLOCK.test(current)) return false;
  const toml = await import('smol-toml');
  const next = current.replace(BLOCK_LINES, '');
  const rest = splitServer(toml, current)?.rest;
  if (rest === undefined || splitServer(toml, next)?.rest !== rest) return undefined;
  if (next.trim()) writeFileAtomic(file, next);
  else rmSync(file);
  return true;
}
