// Claude Code와 Codex의 hook 설치·제거. 기존 설정은 보존하고 DevWiki 항목만 넣고 뺀다.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { committable, ensureLine, insideRepo, launcherEntry, leadsOutside, nodeEntry, readJsonFile } from '../core/api.ts';
import { quotePath, toPosix } from '../core/paths.ts';

/** DevWiki가 넣은 hook 명령을 알아보는 표식. 진입점은 이 인자를 무시한다. */
export const MARKER = '--devwiki';

// 소스(.ts)로 실행 중이면 소스 진입점을, 빌드본(.js)이면 빌드 진입점을 가리킨다.
const ENTRY = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './main.ts' : './main.js', import.meta.url));

interface HookCommand {
  type: string;
  /** command 형식만 있다. prompt·agent·http 형식 hook에는 없다 */
  command?: string;
  /** 있으면 Claude Code가 셸 없이 command를 바로 띄운다 */
  args?: string[];
  timeout?: number;
  /** Codex: 넣는 글의 토큰 상한. 0이면 자르지 않는다 */
  additionalContextLimit?: number;
}
interface HookGroup {
  matcher?: string;
  hooks?: HookCommand[];
}
type HookMap = Record<string, HookGroup[]>;

/** 이벤트별 matcher. Read는 붙이기, 편집 도구는 편집 전후 판단에 쓴다 (PLAN.md §5.3). */
const EVENTS: Record<string, string | undefined> = {
  SessionStart: 'startup|resume|clear|compact|fork',
  // 요청 기록 지시 (PLAN.md §12.1)
  UserPromptSubmit: undefined,
  // 셸 명령은 고칠 파일을 명령 글에서 알아본다 (DEC-191)
  PreToolUse: 'Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell',
  // 셸 명령(Bash·PowerShell)은 끝난 뒤 바뀐 파일을 찾는다 (사후 감지).
  PostToolUse: 'Read|Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell',
  Stop: undefined,
};

/**
 * Codex의 이벤트별 matcher (DEC-194). 파일 편집은 모두 apply_patch로 오고, 파일을 읽는 도구가 없어 셸로 읽는다.
 * Codex는 여기 적은 값과 명령 글자를 해시해 승인을 기억한다. 하나라도 바꾸면 사람이 다시 승인해야 한다
 */
const CODEX_EVENTS: Record<string, string | undefined> = {
  SessionStart: 'startup|resume|clear|compact|fork',
  UserPromptSubmit: undefined,
  PreToolUse: 'apply_patch|Bash',
  PostToolUse: 'apply_patch|Bash',
  // 하위 에이전트가 압축되면 SessionStart가 오지 않고 이것만 온다 (0.179.0 실측)
  PostCompact: undefined,
  Stop: undefined,
};

/** 긴 글을 넣는 이벤트. Codex는 정하지 않으면 2,500토큰쯤에서 가운데를 자른다. PreToolUse는 먼 결정의 제목만 알릴 때 넣는다(막는 이유는 자르지 않는다). Stop은 이 칸을 받지 않는다 */
const CODEX_UNCUT = new Set(['SessionStart', 'PreToolUse', 'PostToolUse']);

// hook이 멈춰도 AI 작업이 오래 막히지 않게 짧게 둔다 (기본은 600초).
const TIMEOUT_SECONDS = 15;

const CLAUDE_SETTINGS = '.claude/settings.local.json';

export function claudeSettingsPath(root: string): string {
  return join(root, CLAUDE_SETTINGS);
}

/** 저장소 루트 기준 Codex hook 설정. 이 PC의 절대 경로가 들어가 git에 올리지 않는다 (DEC-195) */
export const CODEX_HOOKS = '.codex/hooks.json';

export function codexHooksPath(root: string): string {
  return join(root, CODEX_HOOKS);
}

/** 실행 파일 뒤에 붙는 인자. 판별 설치의 런처로 실행 중이면 런처를 적는다. 판을 바꿔도 hook을 다시 설치하지 않게 하기 위해서다 */
function hookArgs(root: string, tool?: string): string[] {
  const launcher = launcherEntry();
  return [...(launcher ? [toPosix(launcher), '--hook'] : [toPosix(ENTRY)]), '--root', toPosix(root), ...(tool ? ['--tool', tool] : []), MARKER];
}

/** 셸이 돌릴 명령 한 줄 */
export function hookCommand(root: string, nodePath = nodeEntry(), tool?: string): string {
  // Codex는 Windows에서 PowerShell로, 그 밖에는 모두 sh로 돌린다
  const shell = tool === 'codex' && process.platform === 'win32' ? 'powershell' : 'sh';
  // 표식과 --hook 같은 낱말은 따옴표 없이 적는다. Codex가 명령 글자로 승인을 기억하므로 이 모양을 바꾸면 다시 승인해야 한다
  return [toPosix(nodePath), ...hookArgs(root, tool)].map(x => (/^(?:--[\w-]+|\w+)$/.test(x) ? x : quotePath(x, shell))).join(' ');
}

/**
 * 셸 없이 띄우는 꼴(args)로 적을 가장 낮은 Claude Code 판. 변경 기록은 2.1.139부터라지만 2.1.229에서 args가 버려졌다는 보고가 있어, 직접 돌려 본 판으로 둔다.
 * args를 모르는 판은 node를 인자 없이 띄워 hook이 말없이 모두 꺼진다
 */
const DIRECT_SINCE = [2, 1, 283] as const;

/**
 * Claude Code hook을 셸 없이 띄울까. 아끼는 것은 Windows가 hook마다 먼저 띄우는 Git Bash(30~60ms)라 다른 OS는 그대로 둔다.
 * 판을 알 수 없으면(데스크톱 앱만 쓰는 PC) 늘 도는 셸 꼴로 둔다
 */
function startsDirectly(): boolean {
  if (process.platform !== 'win32') return false;
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(spawnSync('claude --version', { shell: true, encoding: 'utf8', timeout: 5000, windowsHide: true }).stdout ?? '');
  if (!found) return false;
  const at = DIRECT_SINCE.findIndex((n, i) => Number(found[i + 1]) !== n);
  return at < 0 || Number(found[at + 1]) > DIRECT_SINCE[at]!;
}

/** Codex는 Windows에서 명령을 PowerShell로 돌린다. 따옴표로 시작하는 명령은 앞에 &가 있어야 실행된다 */
export function codexHookCommand(root: string, nodePath?: string): string {
  return `${process.platform === 'win32' ? '& ' : ''}${hookCommand(root, nodePath, 'codex')}`;
}

const isDevwikiHook = (h: HookCommand) => (typeof h?.command === 'string' && h.command.includes(MARKER)) || (Array.isArray(h?.args) && h.args.includes(MARKER));

/** 묶음들에서 DevWiki hook을 뺀다. 비게 된 묶음은 지운다. 형식을 모르는 묶음·hook은 사용자 것이니 손대지 않고 둔다 */
const stripped = (groups: HookGroup[]) =>
  groups
    .map(g => (Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter(h => !isDevwikiHook(h)) } : g))
    .filter(g => !Array.isArray(g.hooks) || g.hooks.length > 0);

/** DevWiki 항목을 모두 뺀 hook 설정. 비게 된 그룹과 이벤트는 지운다. */
function withoutDevwiki(hooks: HookMap): HookMap {
  return Object.fromEntries(Object.entries(hooks).map(([event, groups]) => [event, stripped(groups)] as const).filter(([, groups]) => groups.length > 0));
}

/**
 * DevWiki만 든 첫 묶음을 그 자리에서 새 묶음으로 바꾼다. 없으면 맨 뒤에 넣는다. Codex는 승인을 묶음의 순번으로 기억해서,
 * 뺐다가 뒤에 붙이면 뒤에 있던 남의 hook의 승인까지 풀린다 (DEC-195)
 */
function replacedInPlace(groups: HookGroup[], mine: HookGroup): HookGroup[] {
  const at = groups.findIndex(g => Array.isArray(g.hooks) && g.hooks.length > 0 && g.hooks.every(isDevwikiHook));
  return at < 0 ? [...stripped(groups), mine] : [...stripped(groups.slice(0, at)), mine, ...stripped(groups.slice(at + 1))];
}

export interface InstallResult {
  file: string;
  /** 설치 전에 이미 DevWiki 항목이 있었는지 (있었으면 새 것으로 바꿨다) */
  replaced: boolean;
  /** hook 설정이 달라졌는지 */
  changed: boolean;
  /** 남의 hook의 순번이 달라졌는지. Codex는 승인을 순번으로 기억해 그 hook도 다시 승인해야 돈다 */
  moved: boolean;
}

/** 남의 hook들이 있는 자리 (이벤트, 묶음 순번, 묶음 안 순번) */
const othersAt = (hooks: HookMap) =>
  JSON.stringify(Object.entries(hooks).map(([event, groups]) => [event, groups.flatMap((g, i) => (Array.isArray(g.hooks) ? g.hooks.flatMap((h, j) => (isDevwikiHook(h) ? [] : [[i, j]])) : []))]).filter(([, at]) => at!.length > 0));

/** 받은 저장소가 설정 파일을 사용자 전체 설정으로 가는 링크로 두었으면, 이 저장소의 hook이 모든 프로젝트에서 돌게 된다 */
const hooksInRepo = (root: string, file: string) => insideRepo(root, file, 'hooks.linkOutside');

/** 설정 파일의 hooks만 바꾼다. 다른 설정은 그대로 둔다. onlyChanged면 hooks가 같을 때 파일을 쓰지 않는다 */
function editHooks(file: string, edit: (hooks: HookMap) => HookMap, onlyChanged: boolean): InstallResult {
  const settings = readJsonFile(file);
  const before = (settings['hooks'] ?? {}) as HookMap;
  const replaced = JSON.stringify(withoutDevwiki(before)) !== JSON.stringify(before);
  const hooks = edit(before);
  const changed = JSON.stringify(hooks) !== JSON.stringify(before);
  if (changed || !onlyChanged) {
    if (Object.keys(hooks).length) settings['hooks'] = hooks;
    else delete settings['hooks'];
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  }
  return { file, replaced, changed, moved: othersAt(hooks) !== othersAt(before) };
}

/** settings.local.json에 DevWiki hook을 넣는다. 다른 hook과 설정은 그대로 둔다. */
export function installClaudeHooks(root: string, nodePath = nodeEntry(), direct = startsDirectly()): InstallResult {
  const run = direct ? { command: toPosix(nodePath), args: hookArgs(root) } : { command: hookCommand(root, nodePath) };
  const file = hooksInRepo(root, claudeSettingsPath(root));
  // Claude Code는 이 파일을 스스로 만들 때만 git이 무시하게 한다. DevWiki가 먼저 만들었으면 이 PC의 경로가 커밋되어 팀원의 hook이 모두 실패한다
  if (committable(root, CLAUDE_SETTINGS)) ensureLine(join(root, '.gitignore'), CLAUDE_SETTINGS);
  return editHooks(file, before => {
    const hooks = withoutDevwiki(before);
    for (const [event, matcher] of Object.entries(EVENTS)) {
      (hooks[event] ??= []).push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', ...run, timeout: TIMEOUT_SECONDS }] });
    }
    return hooks;
  }, false);
}

/** .codex/hooks.json에 DevWiki hook을 넣는다. 있던 자리에서 바꾸고, 같으면 쓰지 않는다 */
export function installCodexHooks(root: string, nodePath?: string): InstallResult {
  const command = codexHookCommand(root, nodePath);
  return editHooks(hooksInRepo(root, codexHooksPath(root)), before => {
    const hooks: HookMap = {};
    // 지금 판이 걸지 않는 이벤트에 남은 옛 DevWiki hook은 뺀다
    for (const [event, groups] of Object.entries(before)) hooks[event] = Object.hasOwn(CODEX_EVENTS, event) ? groups : stripped(groups);
    for (const [event, matcher] of Object.entries(CODEX_EVENTS)) {
      const uncut = CODEX_UNCUT.has(event) ? { additionalContextLimit: 0 } : {};
      hooks[event] = replacedInPlace(hooks[event] ?? [], { ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command, timeout: TIMEOUT_SECONDS, ...uncut }] });
    }
    return Object.fromEntries(Object.entries(hooks).filter(([, groups]) => groups.length > 0));
  }, true);
}

/** Codex 설정에 DevWiki hook이 있는가. 설정이 깨져 있어도 답한다 */
export function codexHooksInstalled(root: string): boolean {
  const file = codexHooksPath(root);
  return !leadsOutside(root, file) && existsSync(file) && readFileSync(file, 'utf8').includes(MARKER);
}

/**
 * 설치된 DevWiki hook에 이 판이 거는 이벤트나 도구가 빠져 있는가. 판을 올려도 설정 파일은 그대로라, 새로 거는 도구의 hook은 다시 설치해야 켜진다.
 * 사람이 도구를 더하거나 묶음을 나눈 것은 옛것이 아니다. 설정을 읽지 못하면 빠지지 않은 것으로 본다
 */
export function hooksOutdated(root: string, codex = false): boolean {
  try {
    const hooks = (readJsonFile(hooksInRepo(root, codex ? codexHooksPath(root) : claudeSettingsPath(root)))['hooks'] ?? {}) as HookMap;
    const events = codex ? CODEX_EVENTS : EVENTS;
    const mine = (event: string) => (hooks[event] ?? []).filter(g => Array.isArray(g.hooks) && g.hooks.some(isDevwikiHook)).map(g => g.matcher);
    if (!Object.keys(events).some(event => mine(event).length)) return false;
    const fires = (matcher: string | undefined, tool: string) => !matcher || matcher === '*' || new RegExp(`^(?:${matcher})$`).test(tool);
    return Object.entries(events).some(([event, matcher]) => {
      const matchers = mine(event);
      return matcher ? !matcher.split('|').every(tool => matchers.some(m => fires(m, tool))) : matchers.length === 0;
    });
  } catch {
    return false;
  }
}

/** DevWiki hook만 뺀다. 지울 것이 없으면 false다. */
export function uninstallClaudeHooks(root: string): boolean {
  const file = claudeSettingsPath(root);
  return existsSync(file) && editHooks(file, withoutDevwiki, true).changed;
}

/** Codex 설정에서 DevWiki hook만 뺀다. 남는 것이 없으면 파일도 지운다. 지울 것이 없으면 false다 */
export function uninstallCodexHooks(root: string): Pick<InstallResult, 'moved'> | false {
  const file = codexHooksPath(root);
  const result = existsSync(file) && editHooks(file, withoutDevwiki, true);
  if (!result || !result.changed) return false;
  if (Object.keys(readJsonFile(file)).length === 0) rmSync(file);
  return { moved: result.moved };
}
