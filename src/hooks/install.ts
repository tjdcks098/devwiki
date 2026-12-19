// Claude Code hook 설치·제거. 기존 설정은 보존하고 DevWiki 항목만 넣고 뺀다.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launcherEntry } from '../core/api.ts';
import { toPosix } from '../core/paths.ts';

/** DevWiki가 넣은 hook 명령을 알아보는 표식. 진입점은 이 인자를 무시한다. */
export const MARKER = '--devwiki';

// 소스(.ts)로 실행 중이면 소스 진입점을, 빌드본(.js)이면 빌드 진입점을 가리킨다.
const ENTRY = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './main.ts' : './main.js', import.meta.url));

interface HookCommand {
  type: string;
  /** command 형식만 있다. prompt·agent·http 형식 hook에는 없다 */
  command?: string;
  timeout?: number;
}
interface HookGroup {
  matcher?: string;
  hooks?: HookCommand[];
}
type HookMap = Record<string, HookGroup[]>;

/** 이벤트별 matcher. Read는 붙이기, 편집 도구는 편집 전후 판단에 쓴다 (PLAN.md §5.3). */
const EVENTS: Record<string, string | undefined> = {
  SessionStart: 'startup|resume|clear|compact',
  // 요청 기록 지시 (PLAN.md §12.1)
  UserPromptSubmit: undefined,
  PreToolUse: 'Edit|Write|MultiEdit|NotebookEdit',
  // 셸 명령(Bash·PowerShell)은 끝난 뒤 바뀐 파일을 찾는다 (사후 감지).
  PostToolUse: 'Read|Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell',
  Stop: undefined,
};

// hook이 멈춰도 AI 작업이 오래 막히지 않게 짧게 둔다 (기본은 600초).
const TIMEOUT_SECONDS = 15;

export function claudeSettingsPath(root: string): string {
  return join(root, '.claude', 'settings.local.json');
}

export function hookCommand(root: string, nodePath = process.execPath): string {
  // 판별 설치의 런처로 실행 중이면 런처를 적는다. 판을 바꿔도 hook을 다시 설치하지 않게 하기 위해서다
  const launcher = launcherEntry();
  const entry = launcher ? `"${toPosix(launcher)}" --hook` : `"${toPosix(ENTRY)}"`;
  return `"${toPosix(nodePath)}" ${entry} --root "${toPosix(root)}" ${MARKER}`;
}

function readSettings(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, 'utf8').trim();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

const isDevwikiHook = (h: HookCommand) => typeof h?.command === 'string' && h.command.includes(MARKER);

/** DevWiki 항목을 모두 뺀 hook 설정. 비게 된 그룹과 이벤트는 지운다. */
function withoutDevwiki(hooks: HookMap): HookMap {
  const out: HookMap = {};
  for (const [event, groups] of Object.entries(hooks)) {
    // 형식을 모르는 그룹·hook은 사용자 것이니 손대지 않고 둔다
    const kept = groups
      .map(g => (Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter(h => !isDevwikiHook(h)) } : g))
      .filter(g => !Array.isArray(g.hooks) || g.hooks.length > 0);
    if (kept.length) out[event] = kept;
  }
  return out;
}

export interface InstallResult {
  file: string;
  /** 설치 전에 이미 DevWiki 항목이 있었는지 (있었으면 새 것으로 바꿨다) */
  replaced: boolean;
}

/** settings.local.json에 DevWiki hook을 넣는다. 다른 hook과 설정은 그대로 둔다. */
export function installClaudeHooks(root: string, nodePath?: string): InstallResult {
  const file = claudeSettingsPath(root);
  const settings = readSettings(file);
  const before = (settings['hooks'] ?? {}) as HookMap;
  const hooks = withoutDevwiki(before);
  const replaced = JSON.stringify(hooks) !== JSON.stringify(before);
  const command = hookCommand(root, nodePath);
  for (const [event, matcher] of Object.entries(EVENTS)) {
    (hooks[event] ??= []).push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command, timeout: TIMEOUT_SECONDS }] });
  }
  settings['hooks'] = hooks;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  return { file, replaced };
}

/** DevWiki hook만 뺀다. 지울 것이 없으면 false다. */
export function uninstallClaudeHooks(root: string): boolean {
  const file = claudeSettingsPath(root);
  if (!existsSync(file)) return false;
  const settings = readSettings(file);
  const before = (settings['hooks'] ?? {}) as HookMap;
  const hooks = withoutDevwiki(before);
  if (JSON.stringify(hooks) === JSON.stringify(before)) return false;
  if (Object.keys(hooks).length) settings['hooks'] = hooks;
  else delete settings['hooks'];
  writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  return true;
}
