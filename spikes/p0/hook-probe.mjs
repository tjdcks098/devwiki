// P0 실측: hook 경량 진입점. stdin JSON을 읽고 디스크 SQLite에서 경로에 연결된 결정을 찾아 JSON을 출력한다.
// tree-sitter·MCP SDK는 불러오지 않는다.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
const path = input.tool_input?.file_path ?? '';
const db = new DatabaseSync(process.env.P0_DB, { readOnly: true });
const rows = db.prepare('SELECT doc_id, summary FROM links WHERE ? GLOB target').all(path);
db.close();
const out = rows.length
  ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: rows.map(r => `${r.doc_id}: ${r.summary}`).join('\n') } }
  : {};
process.stdout.write(JSON.stringify(out));
