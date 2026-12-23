#!/usr/bin/env node
// Claude Code와 Codex(--tool codex)의 hook 진입점. stdin의 hook 입력(JSON)을 core/api의 push 함수로 넘기고, 결과를 Claude Code 형식(Codex도 같음)으로 출력한다.
// CLI 진입점(MCP SDK까지 불러옴)과 분리해 시작 지연을 줄인다.
// 어떤 오류가 나도 AI의 작업을 막지 않도록 빈 출력({})으로 끝낸다. 측정 도구가 개발을 방해하면 안 되기 때문이다.
import '../core/exe-path.ts';
import { appendFileSync, existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { enableCompileCache } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import type { Wiki } from '../core/api.ts';
import { changeOf, EDIT_TOOLS, SHELL_TOOLS, toClaudeOutput, userText, type HookInput } from './claude.ts';
import { patchTargets } from './codex.ts';

type Api = typeof import('../core/api.ts');

async function dispatch(api: Api, wiki: Wiki, input: HookInput, codex: boolean): Promise<Record<string, unknown>> {
  const event = input.hook_event_name ?? '';
  const id = input.session_id ?? 'unknown';
  // 사용 기록에서 도구를 나눠 볼 수 있게 한다 (DEC-194)
  const session = { id: codex ? `codex:${id}` : id, agent: input.agent_id };
  const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  const tool = input.tool_name ?? '';
  const targets = codex && tool === 'apply_patch' ? patchTargets(input.tool_input?.command ?? '', input.cwd ?? wiki.root) : file ? [{ path: file, change: changeOf(input.tool_input) }] : [];
  switch (event) {
    case 'SessionStart':
      return toClaudeOutput(event, await api.pushSessionStart(wiki, session, new Date(), input.source));
    case 'UserPromptSubmit': {
      const prompt = userText(input.prompt ?? '');
      return input.prompt && !prompt ? {} : toClaudeOutput(event, api.pushPrompt(wiki, session, prompt));
    }
    case 'PreToolUse':
      if (SHELL_TOOLS.has(tool)) return toClaudeOutput(event, api.pushBeforeShell(wiki, session, input.tool_input?.command ?? '', input.cwd));
      return EDIT_TOOLS.has(tool) ? toClaudeOutput(event, api.pushBeforeEdit(wiki, session, targets)) : {};
    case 'PostToolUse':
      if (SHELL_TOOLS.has(tool)) return toClaudeOutput(event, await api.pushAfterShell(wiki, session));
      if (file && tool === 'Read') return toClaudeOutput(event, await api.pushRead(wiki, session, file));
      return EDIT_TOOLS.has(tool) ? toClaudeOutput(event, await api.pushAfterEdit(wiki, session, targets.map(t => t.path))) : {};
    case 'PostCompact':
      api.pushAgentCompacted(wiki, session);
      return {};
    case 'Stop':
      return toClaudeOutput(event, api.pushStop(wiki, session, input.stop_hook_active === true));
    default:
      return {};
  }
}

const isLink = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;

/**
 * path가 링크면, folder 안의 보통 자리를 곧바로 가리키는가. core를 못 부르는 자리라 outsideLink(core/fsx.ts)보다 좁게 글자로만 본다:
 * 링크를 실제로 따라가면 네트워크 경로에 접속할 수 있고, 'x/..'나 다른 링크를 지나면 글자와 OS가 여는 자리가 다를 수 있다
 */
function staysIn(folder: string, path: string): boolean {
  if (!isLink(path)) return true;
  const target = readlinkSync(path);
  const rel = relative(folder, resolve(dirname(path), target));
  const parts = rel.split(sep);
  if (/(^|[\\/])\.\.([\\/]|$)/.test(target) || parts[0] === '..' || isAbsolute(rel)) return false;
  return !parts.some((_, i) => isLink(join(folder, ...parts.slice(0, i + 1))));
}

/**
 * core를 불러오지도 못한 오류(문법 오류, 빠진 import 등)도 남긴다. 이때는 core의 기록 함수를 쓸 수 없어 직접 쓴다.
 * 위키가 없는 프로젝트에는 아무것도 만들지 않는다.
 */
function logRawError(root: string, event: string | undefined, error: unknown): void {
  try {
    const dir = join(root, '.devwiki');
    const file = join(dir, 'usage.log');
    // 받은 저장소가 밖으로 가는 링크로 두었으면 쓰지 않는다: 오류 글에는 저장소의 글이 들어 있어, 가리킨 셸 설정 파일에 붙으면 실행될 수 있다
    if (!staysIn(root, dir) || !staysIn(dir, file) || !existsSync(dir)) return;
    const message = error instanceof Error ? error.message : String(error);
    appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), type: 'hook.error', event, message }) + '\n', 'utf8');
  } catch {
    // 기록조차 실패하면 조용히 넘어간다.
  }
}

/** 맥락을 넣을 수 있는 hook이면 알림을 앞에 붙인다. 막기·거부 출력은 그대로 둔다 */
function withNotice(event: string, output: Record<string, unknown>, notice: string): Record<string, unknown> {
  if (!['SessionStart', 'UserPromptSubmit', 'PostToolUse'].includes(event)) return output;
  const current = output['hookSpecificOutput'] as { additionalContext?: string; permissionDecision?: string } | undefined;
  if (current?.permissionDecision) return output;
  const context = current?.additionalContext ? `${notice}\n\n${current.additionalContext}` : notice;
  return { ...output, hookSpecificOutput: { ...current, hookEventName: event, additionalContext: context } };
}

async function main(): Promise<void> {
  let output: Record<string, unknown> = {};
  let wiki: Wiki | undefined;
  let input: HookInput = {};
  const { values } = parseArgs({ options: { root: { type: 'string' }, tool: { type: 'string' } }, strict: false });
  const root = resolve(typeof values.root === 'string' ? values.root : process.cwd());
  const codex = values.tool === 'codex';
  try {
    input = JSON.parse(readFileSync(0, 'utf8') || '{}') as HookInput;
    // Codex가 실제로 실행하지 않는 검토에 '한 번 막기'를 써 버리면 진짜 편집이 막히지 않는다. 다른 PC에서 도는 도구의 경로는 이 PC의 파일이 아니다
    if (codex && (input.review_only || input.tool_target_is_remote)) {
      process.stdout.write('{}');
      return;
    }
    // 셸 명령마다 도는 hook이라, 고치는 명령이 아니면 core를 불러오지 않고 끝낸다
    if (input.hook_event_name === 'PreToolUse' && SHELL_TOOLS.has(input.tool_name ?? '') && !(await import('../core/push/shell.ts')).looksLikeWrite(input.tool_input?.command ?? '')) {
      process.stdout.write('{}');
      return;
    }
    // 컴파일 결과를 사용자 전체 폴더에 남겨 다음 hook이 다시 쓴다. 소스(.ts)로 돌 때는 타입 떼기까지 건너뛴다. 못 켜도 그대로 돈다
    enableCompileCache(join((await import('../core/home.ts')).devwikiHome(), 'compile-cache'));
    // core를 여기서 불러와야 core 쪽 오류도 이 try 안에서 잡힌다 (정적 import면 진입점 자체가 죽는다).
    const api: Api = await import('../core/api.ts');
    // 설정 파일의 형식이 깨져 있어도(병합 충돌 등) 마지막 설정으로 결정을 계속 내보낸다. 값이 틀린 설정은 아래 catch가 세션 시작에 알린다
    wiki = api.openWiki(root, { keepLastConfig: 'unparsable' });
    output = await dispatch(api, wiki, input, codex);
    // 이 hook이 가리키는 DevWiki가 위키보다 옛 판이면 AI에게 알린다 (DEC-114). 실패하면 지금처럼 빈 출력이다 (DEC-023)
    const notice = api.olderVersionNotice(wiki);
    if (notice) output = withNotice(input.hook_event_name ?? '', output, notice);
    // 긴 세션은 수십 번 압축되고, 판은 세션 도중에도 올라간다: 세션마다 한 번만 알린다
    if (input.hook_event_name === 'SessionStart' && (await import('./install.ts')).hooksOutdated(root, codex) && api.firstInSession(wiki, `${codex ? 'codex:' : ''}${input.session_id ?? 'unknown'}`, 'hooksOutdated')) output = withNotice('SessionStart', output, wiki.t('push.hooksOutdated', { command: `devwiki hooks install${codex ? ' codex' : ''}` }));
  } catch (e) {
    logRawError(root, input.hook_event_name, e);
    output = {};
    // 옛 판이라 실패했으면 알림만이라도 남긴다. 설정 파일이 깨졌거나 밖을 가리키는 링크라 실패했으면 세션 시작에 한 번 고칠 곳을 알린다.
    // 알림을 만들다 실패해도 빈 출력이다 (DEC-023)
    try {
      const api: Api = await import('../core/api.ts');
      const older = wiki ? api.olderVersionNotice(wiki) : api.olderVersionNoticeAt(root);
      // 옛 판 알림은 '읽기만 한다'고 한다. 색인을 열지 못해 결정이 하나도 안 나갈 때 그것만 보이면 읽고 있는 줄 안다
      const why = input.hook_event_name === 'SessionStart' ? (api.linkOutsideNotice(e, wiki?.lang) ?? (wiki ? null : api.configErrorNoticeAt(root, e))) : null;
      const notice = [why, older].filter(Boolean).join('\n\n');
      if (notice) output = withNotice(input.hook_event_name ?? '', {}, notice);
    } catch {
      output = {};
    }
  } finally {
    wiki?.close();
  }
  process.stdout.write(JSON.stringify(output));
}

await main();
