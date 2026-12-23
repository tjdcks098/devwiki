// Claude Code hook 입출력 형식. 진입점(main.ts)과 분리해 테스트에서 불러올 수 있게 한다.
import type { Change, PushAction } from '../core/api.ts';

/** 편집 하나의 입력 (Edit의 tool_input, MultiEdit의 edits 항목). 밖에서 온 입력이라 모양을 믿지 않는다 */
interface EditInput {
  old_string?: unknown;
  new_string?: unknown;
}

export interface HookInput {
  session_id?: string;
  /** 하위 에이전트 안에서 부른 도구면 그 번호. session_id는 부모 것이 온다 */
  agent_id?: string;
  hook_event_name?: string;
  tool_name?: string;
  /** NotebookEdit는 file_path 대신 notebook_path를 쓴다. Codex의 apply_patch는 patch 글을 command로 준다 */
  tool_input?: { file_path?: string; notebook_path?: string; command?: string; content?: unknown; edits?: unknown } & EditInput;
  /** 도구가 도는 폴더 */
  cwd?: string;
  /** SessionStart: startup·resume·clear·compact */
  source?: string;
  stop_hook_active?: boolean;
  /** UserPromptSubmit: 사용자가 보낸 메시지 */
  prompt?: string;
  /** Codex: 실제로 실행하지 않는 검토다 */
  review_only?: boolean;
  /** Codex: 도구가 이 PC가 아닌 곳에서 돈다 */
  tool_target_is_remote?: boolean;
}

/** apply_patch는 Codex의 편집 도구다 */
export const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch']);

/** 셸 명령 도구. 실행 전에는 명령 글에서 고칠 파일을 알아보고, 끝난 뒤에는 실제로 바뀐 파일을 찾는다 (DEC-191). */
export const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/** 편집 도구가 고치려는 내용. 모르는 도구(NotebookEdit)나 모양이면 undefined다 */
export function changeOf(input: HookInput['tool_input'] = {}): Change {
  if (typeof input.content === 'string') return [{ old: null, new: input.content }];
  const edits = (Array.isArray(input.edits) ? input.edits : [input]) as (EditInput | null)[];
  const change = edits.flatMap(e => (typeof e?.old_string === 'string' && typeof e.new_string === 'string' ? [{ old: e.old_string, new: e.new_string }] : []));
  return change.length ? change : undefined;
}

/** 사용자가 쓴 글만 남긴다. Claude Code는 뒤에서 돌던 작업이 끝났다는 자동 알림도 사용자 메시지로 보낸다 */
export const userText = (prompt: string): string => prompt.replace(/<task-notification>[\s\S]*?<\/task-notification>/g, '').trim();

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
