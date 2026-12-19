// Claude Code hook 입출력 형식. 진입점(main.ts)과 분리해 테스트에서 불러올 수 있게 한다.
import type { PushAction } from '../core/api.ts';

export interface HookInput {
  session_id?: string;
  hook_event_name?: string;
  tool_name?: string;
  /** NotebookEdit는 file_path 대신 notebook_path를 쓴다 */
  tool_input?: { file_path?: string; notebook_path?: string };
  stop_hook_active?: boolean;
  /** UserPromptSubmit: 사용자가 보낸 메시지 */
  prompt?: string;
}

export const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** 셸 명령 도구. 어떤 파일을 바꿀지 미리 알 수 없어, 끝난 뒤에 바뀐 파일을 찾는다 (사후 감지). */
export const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/** core의 판단을 Claude Code hook 출력 형식으로 바꾼다 (P0 실측 형식). 출력할 내용이 없으면 {}다. */
export function toClaudeOutput(event: string, action: PushAction): Record<string, unknown> {
  if (!action.text) return {};
  switch (action.kind) {
    case 'inject':
    case 'attach':
    case 'notice':
      return { hookSpecificOutput: { hookEventName: event, additionalContext: action.text } };
    case 'deny':
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: action.text } };
    case 'block':
      return { decision: 'block', reason: action.text };
    default:
      return {};
  }
}
