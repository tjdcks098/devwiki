#!/usr/bin/env node
// Claude Code hook 진입점. stdin의 hook 입력(JSON)을 core/api의 push 함수로 넘기고, 결과를 Claude Code 형식으로 출력한다.
// CLI 진입점(MCP SDK까지 불러옴)과 분리해 시작 지연을 줄인다.
// 어떤 오류가 나도 AI의 작업을 막지 않도록 빈 출력({})으로 끝낸다. 측정 도구가 개발을 방해하면 안 되기 때문이다.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { Wiki } from '../core/api.ts';
import { EDIT_TOOLS, SHELL_TOOLS, toClaudeOutput, type HookInput } from './claude.ts';

type Api = typeof import('../core/api.ts');

async function dispatch(api: Api, wiki: Wiki, input: HookInput): Promise<Record<string, unknown>> {
  const event = input.hook_event_name ?? '';
  const session = input.session_id ?? 'unknown';
  const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  const tool = input.tool_name ?? '';
  switch (event) {
    case 'SessionStart':
      return toClaudeOutput(event, await api.pushSessionStart(wiki, session));
    case 'UserPromptSubmit':
      return toClaudeOutput(event, api.pushPrompt(wiki, session, input.prompt ?? ''));
    case 'PreToolUse':
      return file && EDIT_TOOLS.has(tool) ? toClaudeOutput(event, api.pushBeforeEdit(wiki, session, file)) : {};
    case 'PostToolUse':
      if (SHELL_TOOLS.has(tool)) return toClaudeOutput(event, await api.pushAfterShell(wiki, session));
      if (!file) return {};
      if (tool === 'Read') return toClaudeOutput(event, await api.pushRead(wiki, session, file));
      if (EDIT_TOOLS.has(tool)) return toClaudeOutput(event, await api.pushAfterEdit(wiki, session, file));
      return {};
    case 'Stop':
      return toClaudeOutput(event, api.pushStop(wiki, session, input.stop_hook_active === true));
    default:
      return {};
  }
}

/**
 * core를 불러오지도 못한 오류(문법 오류, 빠진 import 등)도 남긴다. 이때는 core의 기록 함수를 쓸 수 없어 직접 쓴다.
 * 위키가 없는 프로젝트에는 아무것도 만들지 않는다.
 */
function logRawError(root: string, event: string | undefined, error: unknown): void {
  try {
    const dir = join(root, '.devwiki');
    if (!existsSync(dir)) return;
    const message = error instanceof Error ? error.message : String(error);
    appendFileSync(join(dir, 'usage.log'), JSON.stringify({ ts: new Date().toISOString(), type: 'hook.error', event, message }) + '\n', 'utf8');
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
  const { values } = parseArgs({ options: { root: { type: 'string' } }, strict: false });
  const root = resolve(typeof values.root === 'string' ? values.root : process.cwd());
  try {
    input = JSON.parse(readFileSync(0, 'utf8') || '{}') as HookInput;
    // core를 여기서 불러와야 core 쪽 오류도 이 try 안에서 잡힌다 (정적 import면 진입점 자체가 죽는다).
    const api: Api = await import('../core/api.ts');
    wiki = api.openWiki(root);
    output = await dispatch(api, wiki, input);
    // 이 hook이 가리키는 DevWiki가 위키보다 옛 판이면 AI에게 알린다 (DEC-114). 실패하면 지금처럼 빈 출력이다 (DEC-023)
    const notice = api.olderVersionNotice(wiki);
    if (notice) output = withNotice(input.hook_event_name ?? '', output, notice);
  } catch (e) {
    logRawError(root, input.hook_event_name, e);
    output = {};
    // 옛 판이라 실패했으면 알림만이라도 남긴다. 알림을 만들다 실패해도 빈 출력이다 (DEC-023)
    try {
      const api: Api = await import('../core/api.ts');
      const notice = wiki ? api.olderVersionNotice(wiki) : api.olderVersionNoticeAt(root);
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
