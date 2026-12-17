// P0 실측용 Claude Code hook probe. 입력을 기록하고 [P0-PROBE] 표식을 주입한다.
// 차단은 두 경우뿐이다: 'p0-newfile' 새 파일 생성 첫 시도, 표식 파일(.stop-probe)이 있을 때의 Stop 1회.
import { readFileSync, appendFileSync, existsSync, writeFileSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';

const DIR = 'D:/workspace/DevWiki/spikes/p0';
const raw = readFileSync(0, 'utf8');
let input = {};
try { input = JSON.parse(raw); } catch {}
const ev = input.hook_event_name;
const tool = input.tool_name;
const fp = input.tool_input?.file_path;

appendFileSync(join(DIR, 'hook-log.jsonl'), JSON.stringify({
  ts: new Date().toISOString(),
  ev, tool, fp,
  inputKeys: Object.keys(input),
  toolInputKeys: input.tool_input ? Object.keys(input.tool_input) : null,
  toolResponseType: input.tool_response === undefined ? null : typeof input.tool_response,
  toolResponseKeys: input.tool_response && typeof input.tool_response === 'object' ? Object.keys(input.tool_response) : null,
  stop_hook_active: input.stop_hook_active,
  lastMsgLen: typeof input.last_assistant_message === 'string' ? input.last_assistant_message.length : null,
}) + '\n');

let out = {};
if (ev === 'PreToolUse') {
  const denyMarker = join(DIR, '.denied-once');
  if (tool === 'Write' && fp?.includes('p0-newfile') && !existsSync(fp) && !existsSync(denyMarker)) {
    writeFileSync(denyMarker, '1');
    out = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: '[P0-PROBE PreToolUse deny] 이 경로에는 DEC-TEST(must) 결정이 걸려 있다. 확인 후 다시 시도하라.' } };
  } else {
    out = { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `[P0-PROBE PreToolUse ${tool} ${fp ? basename(fp) : ''}]` } };
  }
} else if (ev === 'PostToolUse') {
  out = { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `[P0-PROBE PostToolUse ${tool} ${fp ? basename(fp) : ''}]` } };
} else if (ev === 'Stop') {
  const flag = join(DIR, '.stop-probe');
  if (existsSync(flag) && !input.stop_hook_active) {
    unlinkSync(flag);
    out = { decision: 'block', reason: '[P0-PROBE Stop block] 회고 테스트: 이번 턴에 새 결정이 있었는지 한 줄로 답하라.' };
  }
}
process.stdout.write(JSON.stringify(out));
