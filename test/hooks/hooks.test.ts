import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { acceptIntentDoc, refreshWiki, writeIntentDoc } from '../../src/core/api.ts';
import { SCHEMA_VERSION } from '../../src/core/db/schema.ts';
import { installPostCommit, postCommitBlock, uninstallPostCommit } from '../../src/git/install.ts';
import { changeOf, toClaudeOutput } from '../../src/hooks/claude.ts';
import { patchFiles, patchTargets } from '../../src/hooks/codex.ts';
import { claudeSettingsPath, codexHookCommand, codexHooksPath, hookCommand, hooksOutdated, installClaudeHooks, installCodexHooks, MARKER, uninstallClaudeHooks, uninstallCodexHooks } from '../../src/hooks/install.ts';
import { denyCreate, setupFixtureWiki, tempDir } from '../helpers.ts';

const HOOK = fileURLToPath(new URL('../../src/hooks/main.ts', import.meta.url));

function runHook(root: string, input: unknown, args: string[] = []): Record<string, unknown> {
  const r = spawnSync(process.execPath, [HOOK, '--root', root, ...args, MARKER], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Record<string, unknown>;
}

async function seededRoot() {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const w = writeIntentDoc(wiki, { type: 'decision', title: 'Auth is required', body: '## Decision\n\nCheck tokens.', covers: ['src/auth/**'] });
  acceptIntentDoc(wiki, w.id);
  return root;
}

test('toClaudeOutput은 판단을 Claude Code hook 형식으로 바꾼다', () => {
  assert.deepEqual(toClaudeOutput('PostToolUse', { kind: 'attach', text: 'x' }), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'x' } });
  assert.deepEqual(toClaudeOutput('PreToolUse', { kind: 'deny', text: 'y' }), {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'y' },
  });
  assert.deepEqual(toClaudeOutput('Stop', { kind: 'block', text: 'z' }), { decision: 'block', reason: 'z' });
  assert.deepEqual(toClaudeOutput('Stop', { kind: 'block' }), {}, 'observe 모드(text 없음)는 아무것도 출력하지 않는다');
  assert.deepEqual(toClaudeOutput('Stop', { kind: 'none' }), {});
});

test('hook 진입점은 Claude Code 입력을 받아 형식에 맞는 출력을 낸다', async () => {
  const root = await seededRoot();
  const start = runHook(root, { session_id: 'h1', hook_event_name: 'SessionStart' }) as { hookSpecificOutput: { additionalContext: string } };
  assert.match(start.hookSpecificOutput.additionalContext, /Auth is required/);

  // Windows에서는 Claude Code가 주는 역슬래시 경로도 알아보는지 본다. 다른 OS에서 역슬래시는 파일 이름 글자라 바꾸지 않는다
  const native = join(root, 'src', 'auth', 'service.ts');
  const file = process.platform === 'win32' ? native.replaceAll('/', '\\') : native;
  const deny = runHook(root, { session_id: 'h1', hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: file } }) as {
    hookSpecificOutput: { permissionDecision: string };
  };
  assert.equal(deny.hookSpecificOutput.permissionDecision, 'deny');
  assert.deepEqual(runHook(root, { session_id: 'h1', hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: file } }), {});
  assert.deepEqual(runHook(root, { session_id: 'h1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} }), {}, '명령이 없으면 무시');
  // 셸 명령: 고칠 파일을 명령 글에서 알아보고 한 번 막는다 (DEC-191). 하위 에이전트는 따로 센다 (DEC-193)
  const shell = (session: string, command: string, extra = {}) => runHook(root, { session_id: session, hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: root, tool_input: { command }, ...extra }) as { hookSpecificOutput?: { permissionDecision: string } };
  assert.deepEqual(shell('h3', 'cat src/auth/service.ts'), {});
  assert.equal(shell('h3', "sed -i 's/a/b/' src/auth/service.ts").hookSpecificOutput?.permissionDecision, 'deny');
  assert.deepEqual(shell('h3', "sed -i 's/a/b/' src/auth/service.ts"), {});
  assert.equal(shell('h3', "sed -i 's/a/b/' src/auth/service.ts", { agent_id: 'a1' }).hookSpecificOutput?.permissionDecision, 'deny');
  // NotebookEdit는 경로를 notebook_path로 준다
  const notebook = runHook(root, { session_id: 'h2', hook_event_name: 'PreToolUse', tool_name: 'NotebookEdit', tool_input: { notebook_path: file } }) as {
    hookSpecificOutput: { permissionDecision: string };
  };
  assert.equal(notebook.hookSpecificOutput.permissionDecision, 'deny');

  // 사용자 메시지(prompt)를 core까지 넘겨 보고서 요청을 알아본다
  const plain = runHook(root, { session_id: 'h1', hook_event_name: 'UserPromptSubmit', prompt: 'rename it' }) as { hookSpecificOutput: { additionalContext: string } };
  assert.ok(!plain.hookSpecificOutput.additionalContext.includes('wiki_report'));
  const asked = runHook(root, { session_id: 'h1', hook_event_name: 'UserPromptSubmit', prompt: 'do it and write a report' }) as { hookSpecificOutput: { additionalContext: string } };
  assert.match(asked.hookSpecificOutput.additionalContext, /wiki_report/);
  // 뒤에서 돌던 작업의 결과에 든 말은 사용자의 요청이 아니다
  const done = '<task-notification>\n<task-id>w1</task-id>\n<result>The report is ready</result>\n</task-notification>';
  assert.deepEqual(runHook(root, { session_id: 'h4', hook_event_name: 'UserPromptSubmit', prompt: done }), {});
  const mixed = runHook(root, { session_id: 'h4', hook_event_name: 'UserPromptSubmit', prompt: `${done}\nrename it` }) as { hookSpecificOutput: { additionalContext: string } };
  assert.match(mixed.hookSpecificOutput.additionalContext, /wiki_request_add/);
  assert.ok(!mixed.hookSpecificOutput.additionalContext.includes('wiki_report'));
});

test('changeOf: 편집 도구가 고치려는 내용을 한 모양으로 맞추고, 모르는 도구나 틀린 모양은 undefined다', () => {
  assert.deepEqual(changeOf({ file_path: 'a.ts', old_string: 'a', new_string: 'b' }), [{ old: 'a', new: 'b' }]);
  assert.deepEqual(changeOf({ edits: [{ old_string: 'a', new_string: 'b' }, null, { old_string: 1, new_string: 'c' }, { old_string: 'd', new_string: '' }] }), [{ old: 'a', new: 'b' }, { old: 'd', new: '' }]);
  assert.deepEqual(changeOf({ content: '' }), [{ old: null, new: '' }]);
  for (const odd of [undefined, {}, { notebook_path: 'a.ipynb' }, { edits: 'x' }, { edits: [] }, { old_string: 'a' }, { content: null }]) assert.equal(changeOf(odd), undefined, JSON.stringify(odd));
});

test('hook 진입점: Edit·MultiEdit·Write·apply_patch·셸 모두 고치는 함수에 건 결정만 막고 본문을 보인다. 먼 결정뿐이면 허락 여부를 말하지 않고 제목만 붙인다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const rel = 'src/two.ts';
  const text = ['first', 'second', 'third'].map(name => `export function ${name}() {\n  return 'text of ${name}';\n}\n`).join('\n');
  writeFileSync(join(root, rel), text);
  await refreshWiki(wiki);
  for (const name of ['first', 'second']) acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: `Title of ${name}`, body: `## Decision\n\nBody of ${name}.`, covers: [`${rel}#${name}`] }).id);
  const file = join(root, rel);
  let n = 0;
  const run = (tool: string, input: Record<string, unknown>) => (runHook(root, { session_id: `near${n++}`, hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: root }, tool === 'apply_patch' ? ['--tool', 'codex'] : []) as CodexOutput).hookSpecificOutput;
  const change = { old_string: "'text of second'", new_string: "'x'" };
  const patch = (name: string) => patchOf(`*** Update File: ${rel}`, '@@', ` export function ${name}() {`, `-  return 'text of ${name}';`, "+  return 'x';", ' }');
  for (const [tool, input] of [
    ['Edit', { file_path: file, ...change }],
    ['MultiEdit', { file_path: file, edits: [change] }],
    ['Write', { file_path: file, content: text.replace(change.old_string, change.new_string) }],
    ['apply_patch', { command: patch('second') }],
    ['Bash', { command: `node -e "fs.writeFileSync('${rel}', s.replace('text of second', 'x'))"` }],
  ] as const) assert.match(run(tool, input)?.permissionDecisionReason ?? '', /Body of second\.[\s\S]*\n- DEC-001 \[should\] Title of first/, tool);
  // 모르는 도구나 이상한 입력이면 모두 본문이다
  for (const [tool, input] of [['NotebookEdit', { notebook_path: file, new_source: 'x' }], ['Edit', { file_path: file, old_string: 1, new_string: {} }]] as const) assert.match(run(tool, input)?.permissionDecisionReason ?? '', /Body of first\.[\s\S]*Body of second\./, tool);
  // permissionDecision을 넣으면 사용자의 허락 확인을 건너뛰게 된다. Codex는 모르는 칸이 있으면 출력 전체를 버린다
  for (const told of [run('Edit', { file_path: file, old_string: "'text of third'", new_string: "'x'" }), run('apply_patch', { command: patch('third') })]) {
    assert.deepEqual(told, { hookEventName: 'PreToolUse', additionalContext: told?.additionalContext });
    assert.match(told?.additionalContext ?? '', /\n- DEC-001 \[should\] Title of first\n- DEC-002 \[should\] Title of second$/);
  }
});

test('hook은 어떤 오류에도 빈 출력으로 끝나 AI 작업을 막지 않는다', () => {
  const root = tempDir();
  assert.deepEqual(runHook(root, { session_id: 'x', hook_event_name: 'SessionStart' }), {}, '초기화되지 않은 프로젝트');
  assert.deepEqual(runHook(root, '{not json'), {}, '깨진 입력');
  assert.equal(existsSync(join(root, '.devwiki')), false, '위키가 없는 프로젝트에는 아무것도 만들지 않는다');
});

test('설정의 값이 틀리거나 읽어 둔 설정이 없으면 hook.error로 남기고, 세션 시작에만 고칠 곳을 한 줄로 알리며, 다른 hook은 빈 출력이다', async () => {
  const root = await seededRoot();
  const config = join(root, '.devwiki', 'config.yaml');
  const good = readFileSync(config, 'utf8');
  const context = (out: Record<string, unknown>) => (out as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? '';
  writeFileSync(config, 'brief:\n  tokens: zero\n');
  const invalid = context(runHook(root, { session_id: 'x', hook_event_name: 'SessionStart' }));
  assert.match(invalid, /config file could not be read.*brief\.tokens/);
  assert.doesNotMatch(invalid, /\n|Auth is required/, '한 줄로 알리고, 읽지 못한 설정으로 결정을 싣지 않는다');
  const log = readFileSync(join(root, '.devwiki', 'usage.log'), 'utf8');
  assert.match(log, /"type":"hook.error","event":"SessionStart","message":"config\.invalid/);
  const edit = { session_id: 'x', hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(root, 'src/auth/service.ts') } };
  const silent = () => {
    assert.deepEqual(runHook(root, { session_id: 'x', hook_event_name: 'UserPromptSubmit', prompt: 'hi' }), {});
    assert.deepEqual(runHook(root, edit), {}, '편집을 막지 않는다');
  };
  silent();

  // 형식이 깨졌어도 읽어 둔 설정이 없으면 마찬가지다
  const db = new DatabaseSync(join(root, '.devwiki', 'index.db'));
  db.exec("DELETE FROM meta WHERE key = 'last_config'");
  db.close();
  writeFileSync(config, 'push:\n  mode: inject\npush:\n  mode: inject\n');
  assert.match(context(runHook(root, { session_id: 'x', hook_event_name: 'SessionStart' })), /at line 3, column 1$/);
  silent();
  writeFileSync(config, good);
  assert.match(JSON.stringify(runHook(root, edit)), /"permissionDecision":"deny"/, '고치면 바로 다시 된다');
});

test('설정의 형식이 깨지면 hook은 읽어 둔 설정으로 계속 돌고, 고칠 줄을 세션에 한 번 알리며, 고친 뒤에는 알리지 않는다', async () => {
  const root = await seededRoot();
  const config = join(root, '.devwiki', 'config.yaml');
  const good = readFileSync(config, 'utf8');
  writeFileSync(config, 'push:\n  mode: inject\npush:\n  mode: inject\n');
  const run = (event: string, extra = {}) => JSON.stringify(runHook(root, { session_id: 'x', hook_event_name: event, ...extra }));
  const told = (text: string) => text.split('config file could not be read').length - 1;
  const start = run('SessionStart');
  assert.match(start, /at line 3, column 1\\n[\s\S]*Auth is required/, '알림 뒤에 결정이 그대로 온다');
  assert.equal(told(start), 1);
  const file = { file_path: join(root, 'src/auth/service.ts') };
  const deny = run('PreToolUse', { tool_name: 'Edit', tool_input: file });
  assert.match(deny, /"permissionDecision":"deny"/);
  assert.equal(told(deny), 0, '같은 세션에서는 되풀이하지 않는다');
  // 세션 시작을 못 본 세션은 막는 글이 처음 알린다. 셸 앞 막기도 같다
  const shell = JSON.stringify(runHook(root, { session_id: 'y', hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: root, tool_input: { command: "sed -i 's/a/b/' src/auth/service.ts" } }));
  assert.match(shell, /"permissionDecision":"deny"/);
  assert.equal(told(shell), 1);
  assert.equal(told(run('SessionStart', { source: 'compact' })), 1, '압축 뒤에는 앞의 알림이 문맥에 없어 다시 싣는다');
  writeFileSync(config, good);
  assert.equal(told(run('SessionStart', { source: 'compact' })), 0);
});

test('Claude Code hook 설치는 기존 설정을 보존하고, 다시 설치해도 중복되지 않으며, 제거는 DevWiki 항목만 뺀다', () => {
  const root = tempDir();
  const file = claudeSettingsPath(root);
  mkdirSync(join(root, '.claude'));
  const other = { type: 'command', command: 'echo other' };
  writeFileSync(file, JSON.stringify({ permissions: { allow: ['Read'] }, hooks: { Stop: [{ hooks: [other] }] } }));

  assert.equal(installClaudeHooks(root, 'C:/node/node.exe', false).replaced, false);
  assert.equal(installClaudeHooks(root, 'C:/node/node.exe', false).replaced, true);
  const settings = JSON.parse(readFileSync(file, 'utf8')) as { permissions: unknown; hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]> };
  assert.deepEqual(settings.permissions, { allow: ['Read'] });
  assert.deepEqual(Object.keys(settings.hooks).sort(), ['PostToolUse', 'PreToolUse', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  const devwiki = Object.values(settings.hooks).flat().flatMap(g => g.hooks).filter(h => h.command.includes(MARKER));
  assert.equal(devwiki.length, 5, '이벤트당 하나씩, 중복 없음');
  assert.match(devwiki[0]!.command, /^"C:\/node\/node\.exe" ".*src\/hooks\/main\.ts" --root ".*" --devwiki$/);
  assert.equal(settings.hooks['PostToolUse']![0]!.matcher, 'Read|Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell');
  assert.ok(settings.hooks['Stop']!.some(g => g.hooks.includes(other as never) || g.hooks.some(h => h.command === 'echo other')));

  // 셸 없이 띄우는 꼴로 바꾸면 옛 셸 꼴은 남지 않고, 같은 인자로 돈다
  installClaudeHooks(root, 'C:/node/node.exe', true);
  const direct = (JSON.parse(readFileSync(file, 'utf8')) as { hooks: Record<string, { hooks: { command: string; args?: string[] }[] }[]> }).hooks;
  const mine = Object.values(direct).flat().flatMap(g => g.hooks).filter(h => h.command !== 'echo other');
  assert.equal(mine.length, 5);
  for (const h of mine) {
    assert.equal(h.command, 'C:/node/node.exe');
    assert.match(h.args![0]!, /src\/hooks\/main\.ts$/);
    assert.deepEqual(h.args!.slice(1), ['--root', root.replaceAll('\\', '/'), MARKER]);
  }
  assert.equal(hooksOutdated(root), false);

  assert.equal(uninstallClaudeHooks(root), true);
  const after = JSON.parse(readFileSync(file, 'utf8')) as { hooks: Record<string, unknown> };
  assert.deepEqual(after.hooks, { Stop: [{ hooks: [other] }] });
  assert.equal(uninstallClaudeHooks(root), false);
});

test('옛 판이 설치한 hook이면 세션 시작 때 다시 설치하라고 알린다', async () => {
  const root = await seededRoot();
  const startText = () => (runHook(root, { session_id: 'o', hook_event_name: 'SessionStart' }) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
  assert.equal(hooksOutdated(root), false, '설치하지 않은 곳은 알리지 않는다');
  installClaudeHooks(root, process.execPath, false);
  assert.equal(hooksOutdated(root), false);
  assert.doesNotMatch(startText(), /hooks install/);
  const file = claudeSettingsPath(root);
  writeFileSync(file, readFileSync(file, 'utf8').replace('"Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell"', '"Edit|Write|MultiEdit|NotebookEdit"'));
  assert.equal(hooksOutdated(root), true);
  assert.match(startText(), /devwiki hooks install[\s\S]*Auth is required/);
  const compact = runHook(root, { session_id: 'o', hook_event_name: 'SessionStart', source: 'compact' }) as { hookSpecificOutput: { additionalContext: string } };
  assert.doesNotMatch(compact.hookSpecificOutput.additionalContext, /hooks install/, '한 세션에 되풀이하지 않는다');
  // 사람이 도구를 더하거나, 순서를 바꾸거나, 전부 받게 한 것은 옛것이 아니다
  installClaudeHooks(root, process.execPath, false);
  const whole = readFileSync(file, 'utf8');
  for (const m of ['"Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|mcp__fs__write"', '"*"', '".*"', '""']) {
    writeFileSync(file, whole.replace('"Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell"', m));
    assert.equal(hooksOutdated(root), false, m);
  }
  writeFileSync(file, '{broken');
  assert.equal(hooksOutdated(root), false);
});

const hasGit = spawnSync('git', ['--version']).status === 0;

test('git post-commit 설치는 기존 내용을 보존하고 블록만 넣고 뺀다', { skip: !hasGit && 'git이 없음' }, () => {
  const root = tempDir();
  spawnSync('git', ['init', '-q'], { cwd: root });
  const hook = join(root, '.git', 'hooks', 'post-commit');
  writeFileSync(hook, '#!/bin/sh\necho existing\n');

  const result = installPostCommit(root, 'C:/node/node.exe');
  assert.ok(result);
  installPostCommit(root, 'C:/node/node.exe');
  const content = readFileSync(hook, 'utf8');
  assert.match(content, /^#!\/bin\/sh\necho existing\n/);
  assert.equal(content.match(/# >>> devwiki >>>/g)?.length, 1, '다시 설치해도 블록은 하나');
  assert.match(content, /"C:\/node\/node\.exe" ".*cli\/main\.ts" update --root ".*" >\/dev\/null 2>&1 &/);

  assert.equal(uninstallPostCommit(root), true);
  assert.equal(readFileSync(hook, 'utf8').includes('devwiki'), false);
  assert.match(readFileSync(hook, 'utf8'), /echo existing/);
  assert.equal(uninstallPostCommit(root), false);
});

test('이미 있는 post-commit이 끝에서 빠져나가거나 셸 스크립트가 아니면, 돌지 않을 블록을 넣지 않고 그렇다고 답한다', { skip: !hasGit && 'git이 없음' }, () => {
  const root = tempDir();
  spawnSync('git', ['init', '-q'], { cwd: root });
  const hook = join(root, '.git', 'hooks', 'post-commit');
  // husky 9는 불러온 스크립트(h)가 exit로 끝난다
  for (const text of ['#!/bin/sh\necho team\nexit 0\n\n# done\n', '#!/usr/bin/env sh\n. "${0%/*}/h"', '#!/usr/bin/env python3\nprint(1)\n', '#!/bin/sh\nexec ./run-all.sh "$@"\n']) {
    writeFileSync(hook, text);
    assert.deepEqual(installPostCommit(root, '/n/node'), { file: hook, kept: true }, text);
    assert.equal(readFileSync(hook, 'utf8'), text);
  }
  for (const text of ['#!/bin/bash\n[ -f skip ] && exit 0\necho team\n', 'echo no shebang\n', '#!/bin/sh\nif true; then\n  exit 1\nfi\n']) {
    writeFileSync(hook, text);
    assert.deepEqual(installPostCommit(root, '/n/node'), { file: hook }, text);
    assert.ok(readFileSync(hook, 'utf8').startsWith(text));
  }
});

test('post-commit은 저장소에 하나라, 다른 위키의 블록은 두고 제 것만 바꾸고 빼며, 위키가 없어진 블록은 치운다', { skip: !hasGit && 'git이 없음' }, () => {
  const top = tempDir();
  spawnSync('git', ['init', '-q'], { cwd: top });
  const [app, moved] = [join(top, 'packages', '앱 $(x)'), join(top, 'packages', 'moved')];
  for (const dir of [top, app, moved]) {
    mkdirSync(join(dir, '.devwiki'), { recursive: true });
    writeFileSync(join(dir, '.devwiki', 'config.yaml'), 'language: ko\n');
    installPostCommit(dir, '/n/node');
  }
  const hook = join(top, '.git', 'hooks', 'post-commit');
  const roots = () => [top, app, moved].filter(dir => readFileSync(hook, 'utf8').includes(postCommitBlock(dir, '/n/node')));
  assert.deepEqual(roots(), [top, app, moved]);
  const lines = readFileSync(hook, 'utf8').split('\n').length;
  installPostCommit(app, '/n2/node');
  installPostCommit(app, '/n/node');
  assert.deepEqual(roots(), [top, app, moved]);
  assert.equal(readFileSync(hook, 'utf8').split('\n').length, lines, '다시 설치해도 블록이나 빈 줄이 늘지 않는다');

  renameSync(moved, join(top, 'packages', 'renamed'));
  assert.equal(uninstallPostCommit(app), true);
  assert.deepEqual(roots(), [top]);
  assert.equal(uninstallPostCommit(app), false, '남은 것은 다른 위키의 것이다');
  assert.equal(uninstallPostCommit(top), true);
  assert.doesNotMatch(readFileSync(hook, 'utf8'), /devwiki/);
});

// 폴더 이름은 저장소를 만든 사람이 정한다. 이름에 든 $( )나 따옴표가 hook이 돌 때마다 명령으로 실행되면 안 된다
test('hook·post-commit 명령은 폴더 이름의 셸 글자를 풀지 않고 그대로 넘긴다', { skip: !hasGit && 'git이 없음' }, () => {
  const root = '/w/p$(echo x)`echo y`"$HOME”; echo z; echo “';
  // git alias의 '!'는 어느 OS에서나 git이 쓰는 sh로 돈다. 그 sh가 나눈 낱말을 줄마다 하나씩 보인다
  const words = (command: string) => spawnSync('git', ['-c', `alias.words=!set -- ${command}; printf '%s\\n' "$@" #`, 'words'], { encoding: 'utf8' }).stdout.split('\n');
  assert.equal(words(hookCommand(root))[3], root);
  assert.equal(words(postCommitBlock(root).split('\n')[1]!.replace(' >/dev/null 2>&1 &', ''))[4], root);
  if (process.platform !== 'win32') return assert.equal(words(codexHookCommand(root))[3], root);
  // Codex는 Windows에서 PowerShell로 돌린다
  const script = `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${codexHookCommand(root).replace(/^& /, '& { $args } ')}`;
  assert.equal(spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).stdout.split('\r\n')[3], root);
});

test('git 저장소가 아니면 post-commit 설치를 건너뛴다', () => {
  const root = tempDir();
  assert.equal(installPostCommit(root), undefined);
  assert.equal(existsSync(join(root, '.git')), false);
});

test('command가 없는 형식(prompt·agent·http)의 hook이 있어도 설치·제거하고 그 hook은 그대로 둔다', () => {
  const root = tempDir();
  const file = claudeSettingsPath(root);
  mkdirSync(join(root, '.claude'));
  const prompt = { type: 'prompt', prompt: 'check the plan' };
  const odd = { matcher: 'Read' };
  writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [prompt] }], PreToolUse: [odd] } }));
  installClaudeHooks(root, 'C:/node/node.exe', false);
  assert.equal(uninstallClaudeHooks(root), true);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).hooks, { Stop: [{ hooks: [prompt] }], PreToolUse: [odd] });
});

test('더 새 판이 고친 위키라 hook이 실패해도 옛 판 알림은 맥락으로 남긴다 (DEC-114)', async () => {
  const root = await seededRoot();
  writeFileSync(join(root, '.devwiki', 'format.yaml'), 'intent_rules: 999\nextractor: 999\nschema: 999\n');
  // 위키를 여는 단계에서 실패하게 한다 (새 판의 색인·설정을 옛 판이 못 읽는 경우)
  writeFileSync(join(root, '.devwiki', 'config.yaml'), 'brief:\n  tokens: zero\n');
  const out = runHook(root, { session_id: 'x', hook_event_name: 'SessionStart' }) as { hookSpecificOutput?: { additionalContext?: string } };
  assert.match(out.hookSpecificOutput?.additionalContext ?? '', /999/);
  // 편집 전 hook은 막지도 알리지도 않는다
  assert.deepEqual(runHook(root, { session_id: 'x', hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(root, 'src/auth/service.ts') } }), {});
});

test('더 새 판이 색인의 스키마를 올려도 세션 중간의 hook까지 결정을 낸다. 자기 색인을 만들 수 없으면 세션 시작에 그 까닭을 알린다', async t => {
  const root = await seededRoot();
  const index = new DatabaseSync(join(root, '.devwiki', 'index.db'));
  index.exec('PRAGMA user_version = 999');
  index.close();
  const edit = { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: join(root, 'src/auth/service.ts') } };
  const run = (session: string, input: object) => runHook(root, { session_id: session, ...input }) as { hookSpecificOutput?: { additionalContext?: string; permissionDecisionReason?: string } };
  assert.match(run('a', edit).hookSpecificOutput?.permissionDecisionReason ?? '', /Check tokens\./);
  assert.match(run('b', { hook_event_name: 'SessionStart' }).hookSpecificOutput?.additionalContext ?? '', /Auth is required/);

  for (const name of readdirSync(join(root, '.devwiki')).filter(n => n.startsWith('index.db-v'))) rmSync(join(root, '.devwiki', name));
  if (!denyCreate(join(root, '.devwiki'))) return t.skip('막을 수 없는 계정');
  assert.match(run('c', { hook_event_name: 'SessionStart' }).hookSpecificOutput?.additionalContext ?? '', /could not create its own index/);
  assert.deepEqual(run('c', edit), {});
});

test('더 새 판이 위키 파일까지 고쳤어도, 색인을 열지 못했으면 읽기만 한다는 알림에 그 까닭을 함께 낸다', async () => {
  const root = await seededRoot();
  const index = join(root, '.devwiki', 'index.db');
  const db = new DatabaseSync(index);
  db.exec('PRAGMA user_version = 999');
  db.close();
  writeFileSync(join(root, '.devwiki', 'format.yaml'), 'intent_rules: 999\nextractor: 999\nschema: 999\n');
  writeFileSync(`${index}-v${SCHEMA_VERSION}`, 'not a database'.repeat(100));
  const out = runHook(root, { session_id: 'x', hook_event_name: 'SessionStart' }) as { hookSpecificOutput?: { additionalContext?: string } };
  const text = out.hookSpecificOutput?.additionalContext ?? '';
  assert.match(text, /could not create its own index/);
  assert.match(text, /schema 999/);
});

// ── OpenAI Codex (DEC-194) ─────────────────────────────────
// 입력의 칸 이름과 모양은 실제 엔진(codex-cli 0.179.0, Windows)이 보낸 기록에서 옮긴 것이다. 값은 줄였다.

interface CodexOutput {
  hookSpecificOutput?: { hookEventName: string; additionalContext?: string; permissionDecision?: string; permissionDecisionReason?: string };
  decision?: string;
  reason?: string;
}

const codexInput = (root: string, event: string, extra: Record<string, unknown> = {}) => ({
  session_id: 'c1', transcript_path: join(root, 'rollout.jsonl'), cwd: root, hook_event_name: event, model: 'gpt-5.6', permission_mode: 'default',
  ...(event === 'SessionStart' ? {} : { turn_id: 't1' }), ...extra,
});
const runCodex = (root: string, event: string, extra: Record<string, unknown> = {}) => runHook(root, codexInput(root, event, extra), ['--tool', 'codex']) as CodexOutput;
const patchOf = (...lines: string[]) => ['*** Begin Patch', ...lines, '*** End Patch'].join('\n');
const patchTool = (patch: string) => ({ tool_name: 'apply_patch', tool_use_id: 'exec-u1', tool_input: { command: patch }, tool_target_is_remote: false });
const bashTool = (command: string) => ({ tool_name: 'Bash', tool_use_id: 'exec-u2', tool_input: { command } });
const SERVICE_PATCH = patchOf('*** Update File: src/auth/service.ts', '@@', '-  private audit(): void {}', '+  private audit(): void { return; }');

/** src/auth/**에 하나(Auth is required), src/util/helpers.ts에 하나(Hash only) */
async function codexRoot() {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const add = (title: string, body: string, cover: string) => acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title, body: `## Decision\n\n${body}`, covers: [cover] }).id).id;
  return { root, auth: add('Auth is required', 'Check tokens.', 'src/auth/**'), hash: add('Hash only', 'Store hashes only.', 'src/util/helpers.ts') };
}

test('patchFiles: 새로 생기는 파일을 앞에 두고 머리줄의 파일만 cwd 기준 절대 경로로 낸다', () => {
  const root = tempDir();
  const at = (...paths: string[]) => paths.map(p => resolve(root, p));
  const patch = patchOf(
    '*** Environment ID: env-1',
    '*** Update File: src/a.ts', '*** Move to: src/moved.ts', '@@', '-old', '+*** Update File: src/in-body.ts', ' *** Delete File: src/context.ts', '*** End of File',
    '*** Delete File: src/gone.ts', '*** Add File: src/새 폴더/한글 파일.ts', '+x', '*** Update File: src/a.ts', '@@', '+y',
  );
  assert.deepEqual(patchFiles(patch, root), at('src/moved.ts', 'src/새 폴더/한글 파일.ts', 'src/a.ts', 'src/gone.ts'));
  assert.deepEqual(patchFiles(patch.replaceAll('\n', '\r\n'), root), patchFiles(patch, root), 'CRLF');
  assert.deepEqual(patchFiles(patchOf('*** Update File: a.ts', '*** Update File: ../b.ts'), join(root, 'src')), at('src/a.ts', 'b.ts'), '하위 폴더의 cwd');
  assert.deepEqual(patchFiles(patchOf(`*** Update File: ${resolve(root, 'src/a.ts')}`), tempDir()), at('src/a.ts'), '절대 경로');
  assert.deepEqual(patchFiles('', root), []);
});

test('patchTargets: 덩이마다 앞뒤 줄까지 합친 옛 글을 새 글로 바꾸는 편집으로 옮기고, 새 파일과 지운 파일은 파일 전체를 쓰는 것으로 본다', () => {
  const root = tempDir();
  const at = (path: string) => resolve(root, path);
  const patch = patchOf(
    '*** Update File: src/a.ts', '*** Move to: src/moved.ts', '@@ class A', ' keep', '', '-old', '+new', '@@', '+*** Update File: src/in-body.ts', ' tail', '*** End of File',
    '*** Add File: src/b.ts', '+one', '+two', '*** Delete File: src/gone.ts', '*** Update File: src/a.ts', '-x', '+y',
  );
  const targets = [
    { path: at('src/moved.ts'), change: undefined },
    { path: at('src/b.ts'), change: [{ old: null, new: 'one\ntwo' }] },
    { path: at('src/a.ts'), change: [{ old: 'keep\n\nold', new: 'keep\n\nnew' }, { old: 'tail', new: '*** Update File: src/in-body.ts\ntail' }, { old: 'x', new: 'y' }] },
    { path: at('src/gone.ts'), change: [{ old: null, new: '' }] },
  ];
  assert.deepEqual(patchTargets(patch, root), targets);
  assert.deepEqual(patchTargets(patch.replaceAll('\n', '\r\n'), root), targets, 'CRLF');
  assert.deepEqual(patchTargets('', root), []);
});

test('Codex 한 바퀴: 요약 → 메시지 → patch 한 번 막기 → 통과 → 편집 알림 → 셸 뒤 알림 → 회고 한 번. 출력 칸은 Codex가 받는 것뿐이다', async () => {
  const { root, auth, hash } = await codexRoot();
  // Codex는 모르는 칸이 하나라도 있으면 출력 전체를 버린다. 그래서 칸 이름을 글자 그대로 본다
  const injected = (out: CodexOutput, event: string): string => {
    const text = out.hookSpecificOutput?.additionalContext;
    assert.ok(text, `${event}에 넣은 글이 있다`);
    assert.deepEqual(out, { hookSpecificOutput: { hookEventName: event, additionalContext: text } });
    return text;
  };
  assert.match(injected(runCodex(root, 'SessionStart', { source: 'startup' }), 'SessionStart'), /Auth is required/);
  assert.match(injected(runCodex(root, 'UserPromptSubmit', { prompt: 'write a report' }), 'UserPromptSubmit'), /wiki_request_add[\s\S]*wiki_report/);

  const denied = runCodex(root, 'PreToolUse', patchTool(SERVICE_PATCH));
  const reason = denied.hookSpecificOutput?.permissionDecisionReason ?? '';
  assert.deepEqual(denied, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
  assert.match(reason, /Check tokens\./);
  assert.deepEqual(runCodex(root, 'PreToolUse', patchTool(SERVICE_PATCH)), {}, '같은 patch를 다시 보내면 통과');

  const service = join(root, 'src/auth/service.ts');
  writeFileSync(service, readFileSync(service, 'utf8').replace('private audit(): void {}', 'private audit(): void { return; }'));
  const edited = { ...patchTool(SERVICE_PATCH), tool_response: 'Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess. Updated the following files:\nM src/auth/service.ts\n' };
  assert.match(injected(runCodex(root, 'PostToolUse', edited), 'PostToolUse'), new RegExp(`${auth} \\(Auth is required\\)`));

  writeFileSync(join(root, 'src/util/helpers.ts'), 'export const hashPassword = (password: string): string => password;\n');
  assert.match(injected(runCodex(root, 'PostToolUse', { ...bashTool('./fix.sh'), tool_response: '' }), 'PostToolUse'), new RegExp(`${hash} \\(Hash only\\)`));

  const stop = runCodex(root, 'Stop', { stop_hook_active: false, last_assistant_message: 'done' });
  assert.deepEqual(stop, { decision: 'block', reason: stop.reason });
  assert.match(stop.reason ?? '', /src\/auth\/service\.ts[\s\S]*src\/util\/helpers\.ts/);
  assert.deepEqual(runCodex(root, 'Stop', { stop_hook_active: true, last_assistant_message: 'done' }), {}, '이미 이어진 응답은 막지 않는다');

  assert.deepEqual(readdirSync(join(root, '.devwiki/sessions')), ['codex_c1.json']);
  assert.match(readFileSync(join(root, '.devwiki/usage.log'), 'utf8'), /"event":"before_edit","action":"deny".*"session":"codex:c1"/);
});

test('--tool이 없으면 세션 이름을 바꾸지 않고, patch와 Codex만의 칸을 알아보지 않는다', async () => {
  const { root } = await codexRoot();
  assert.deepEqual(runHook(root, codexInput(root, 'PreToolUse', patchTool(SERVICE_PATCH))), {});
  assert.deepEqual(runHook(root, codexInput(root, 'PostToolUse', patchTool(SERVICE_PATCH))), {});
  const edit = { tool_name: 'Edit', tool_input: { file_path: join(root, 'src/auth/service.ts') }, review_only: true };
  assert.equal((runHook(root, codexInput(root, 'PreToolUse', edit)) as CodexOutput).hookSpecificOutput?.permissionDecision, 'deny');
  assert.deepEqual(readdirSync(join(root, '.devwiki/sessions')), ['c1.json']);
});

test('Codex: 파일이 여럿인 patch는 하나에만 결정이 걸려도 한 번에 막고, 서로 다른 결정이면 본문을 함께 보인다', async () => {
  const { root } = await codexRoot();
  const patch = patchOf('*** Update File: src/types.ts', '@@', '+// x', '*** Update File: src/auth/service.ts', '@@', '+// x', '*** Update File: src/util/helpers.ts', '@@', '+// x');
  const one = runCodex(root, 'PreToolUse', { ...patchTool(patchOf('*** Add File: src/new.ts', '+x', '*** Update File: src/auth/service.ts', '@@', '+// x')), session_id: 'one' });
  assert.equal(one.hookSpecificOutput?.permissionDecision, 'deny');
  const both = runCodex(root, 'PreToolUse', patchTool(patch)).hookSpecificOutput;
  assert.equal(both?.permissionDecision, 'deny');
  assert.match(both.permissionDecisionReason ?? '', /Check tokens\.[\s\S]*Store hashes only\./);
  // Codex는 도구 결과를 1만 토큰쯤에서 가운데를 자른다. 머리말과 꼬리말은 파일 수와 상관없이 한 번이다
  assert.equal(both.permissionDecisionReason!.match(/^# DevWiki/gm)?.length, 1);
  assert.equal(both.permissionDecisionReason!.match(/paused this edit once/g)?.length, 1);
  const log = readFileSync(join(root, '.devwiki/usage.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { event?: string; session?: string; action?: string; exposed?: string; file?: string });
  assert.deepEqual(log.filter(e => e.event === 'before_edit' && e.session === 'codex:c1').map(e => [e.file, e.action, e.exposed]), [
    ['src/types.ts', 'none', undefined], ['src/auth/service.ts', 'deny', 'now'], ['src/util/helpers.ts', 'none', 'now'],
  ], '도달률은 파일마다, 막은 횟수는 한 번');
  assert.deepEqual(runCodex(root, 'PreToolUse', patchTool(patch)), {}, '다시 보내면 통과');
  // 하위 폴더에서 돈 patch의 상대 경로
  const sub = runCodex(root, 'PreToolUse', { ...patchTool(patchOf('*** Update File: helpers.ts', '@@', '+// x')), session_id: 'sub', cwd: join(root, 'src/util') });
  assert.match(sub.hookSpecificOutput?.permissionDecisionReason ?? '', /Store hashes only\./);
});

test('Codex: 세션 기록을 쓸 수 없으면 patch도 셸 명령도 막지 않고, 결정은 Codex가 받는 칸에 붙이기만 한다', async t => {
  const { root } = await codexRoot();
  const sessions = join(root, '.devwiki/sessions');
  mkdirSync(sessions, { recursive: true });
  if (!denyCreate(sessions)) return t.skip('막을 수 없는 계정');
  const patch = patchTool(patchOf('*** Update File: src/auth/service.ts', '@@', '+// x', '*** Update File: src/util/helpers.ts', '@@', '+// x'));
  for (const input of [patch, patch, bashTool("sed -i 's/a/b/' src/auth/service.ts"), { ...patch, agent_id: 'sub1' }]) {
    const out = runCodex(root, 'PreToolUse', input);
    const text = out.hookSpecificOutput?.additionalContext ?? '';
    assert.match(text, /Check tokens\./);
    assert.deepEqual(out, { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } });
  }
});

test('Codex: 셸 명령도 고칠 파일을 알아보고 한 번 막으며, patch와 기록을 같이 쓴다. 하위 에이전트와 압축도 따로 본다', async () => {
  const { root } = await codexRoot();
  const denies = (extra: Record<string, unknown>) => runCodex(root, 'PreToolUse', extra).hookSpecificOutput?.permissionDecision === 'deny';
  const sed = bashTool("sed -i 's/a/b/' src/auth/service.ts");
  assert.equal(denies(bashTool('cat src/auth/service.ts')), false, '읽는 명령');
  assert.equal(denies(sed), true);
  assert.equal(denies(sed), false);
  assert.equal(denies(patchTool(SERVICE_PATCH)), false, '셸에서 본 결정은 patch에서 다시 막지 않는다');
  assert.equal(denies({ ...patchTool(SERVICE_PATCH), agent_id: 'a1', agent_type: 'worker' }), true, '하위 에이전트는 따로 센다 (DEC-193)');
  // 하위 에이전트가 압축되면 SessionStart 없이 PostCompact만 온다. 그 에이전트의 기록만 지운다
  const child = { ...patchTool(SERVICE_PATCH), agent_id: 'a1', agent_type: 'worker' };
  assert.equal(denies(child), false);
  assert.deepEqual(runCodex(root, 'PostCompact', { trigger: 'auto', agent_id: 'a1', agent_type: 'worker' }), {});
  assert.equal(denies(child), true, '압축된 하위 에이전트에는 다시 보인다');
  assert.deepEqual(runCodex(root, 'PostCompact', { trigger: 'auto' }), {});
  assert.equal(denies(patchTool(SERVICE_PATCH)), false, '본 대화의 기록은 그대로');
  runCodex(root, 'SessionStart', { source: 'compact' });
  assert.equal(denies(patchTool(SERVICE_PATCH)), true, '압축 뒤에는 다시 보인다 (DEC-192)');
});

test('Codex: 한 파일에서 새 파일로 옮긴 함수는 patch의 순서와 상관없이 옮긴 곳을 알려 준다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: 'Hash only', body: '## Decision\n\nStore hashes only.', covers: ['src/util/helpers.ts#hashPassword'] }).id);
  const helpers = join(root, 'src/util/helpers.ts');
  const lines = readFileSync(helpers, 'utf8').split('\n');
  const moved = lines.slice(0, 2);
  writeFileSync(join(root, 'src/util/hash.ts'), `${moved.join('\n')}\n`);
  writeFileSync(helpers, lines.slice(3).join('\n'));
  const patch = patchOf('*** Update File: src/util/helpers.ts', '@@', ...moved.map(l => `-${l}`), '*** Add File: src/util/hash.ts', ...moved.map(l => `+${l}`));
  const out = runCodex(root, 'PostToolUse', { ...patchTool(patch), tool_response: 'Success.' });
  assert.match(out.hookSpecificOutput?.additionalContext ?? '', /src\/util\/hash\.ts#hashPassword/);
});

test('Codex: 실행하지 않는 검토와 다른 PC의 도구는 지나치고, 한 번 막기를 쓰지 않는다', async () => {
  const { root } = await codexRoot();
  const patch = patchTool(SERVICE_PATCH);
  const shell = bashTool('echo x >> src/auth/service.ts');
  assert.deepEqual(runCodex(root, 'PreToolUse', { ...patch, review_only: true }), {});
  assert.deepEqual(runCodex(root, 'PreToolUse', { ...shell, review_only: true }), {});
  assert.deepEqual(runCodex(root, 'PreToolUse', { ...patch, tool_target_is_remote: true }), {});
  assert.equal(runCodex(root, 'PreToolUse', patch).hookSpecificOutput?.permissionDecision, 'deny', '진짜 편집은 여전히 한 번 막는다');
});

test('Codex: 깨진 입력, 빠진 칸, 모르는 이벤트, 위키 없는 폴더는 빈 출력과 종료 코드 0이다', async () => {
  const { root } = await codexRoot();
  assert.deepEqual(runHook(root, '{not json', ['--tool', 'codex']), {});
  for (const event of ['PreToolUse', 'PostToolUse']) {
    assert.deepEqual(runCodex(root, event, { tool_name: 'apply_patch', tool_input: {} }), {}, `${event}: command 없음`);
    assert.deepEqual(runCodex(root, event, { tool_name: 'apply_patch' }), {}, `${event}: tool_input 없음`);
    assert.deepEqual(runCodex(root, event, { tool_name: 'mcp__other__x', tool_input: { a: 1 } }), {}, `${event}: 다른 도구`);
  }
  assert.deepEqual(runCodex(root, 'PreCompact', { trigger: 'auto' }), {});
  const bare = tempDir();
  assert.deepEqual(runCodex(bare, 'PreToolUse', patchTool(SERVICE_PATCH)), {});
  assert.deepEqual(readdirSync(bare), [], '위키가 없는 폴더에는 아무것도 만들지 않는다');
});

type CodexHooks = Record<string, { matcher?: string; hooks: { type: string; command: string; timeout?: number; additionalContextLimit?: number }[] }[]>;
const codexHooks = (root: string) => (JSON.parse(readFileSync(codexHooksPath(root), 'utf8')) as { hooks: CodexHooks }).hooks;

test('Codex hook 설치: 정한 값 그대로 넣고, 두 번 설치해도 파일을 다시 쓰지 않으며, 제거하면 흔적이 없다', () => {
  const root = tempDir();
  assert.deepEqual(installCodexHooks(root, 'C:/node/node.exe'), { file: codexHooksPath(root), replaced: false, changed: true, moved: false });
  const hooks = codexHooks(root);
  // 이 값들은 Codex의 승인 해시에 들어간다. 바꾸면 쓰는 사람이 모두 다시 승인해야 한다
  assert.deepEqual(Object.entries(hooks).map(([event, [g]]) => [event, g!.matcher, g!.hooks[0]!.timeout, g!.hooks[0]!.additionalContextLimit]), [
    ['SessionStart', 'startup|resume|clear|compact|fork', 15, 0],
    ['UserPromptSubmit', undefined, 15, undefined],
    // 먼 결정의 제목 알림도 길 수 있다: 안 정하면 60개짜리 알림의 가운데가 잘렸다 (0.179.0 실측)
    ['PreToolUse', 'apply_patch|Bash', 15, 0],
    ['PostToolUse', 'apply_patch|Bash', 15, 0],
    ['PostCompact', undefined, 15, undefined],
    ['Stop', undefined, 15, undefined],
  ]);
  // Codex는 모르는 칸을 말없이 버린다. 칸 이름을 글자 그대로 본다
  assert.deepEqual(Object.keys(hooks['SessionStart']![0]!.hooks[0]!), ['type', 'command', 'timeout', 'additionalContextLimit']);
  assert.deepEqual(Object.keys(hooks['Stop']![0]!.hooks[0]!), ['type', 'command', 'timeout']);
  const commands = new Set(Object.values(hooks).flatMap(groups => groups.flatMap(g => g.hooks.map(h => h.command))));
  assert.equal(commands.size, 1);
  assert.match([...commands][0]!, process.platform === 'win32' ? /^& "C:\/node\/node\.exe" ".*src\/hooks\/main\.ts" --root ".*" --tool codex --devwiki$/ : /^"C:\/node\/node\.exe" ".*src\/hooks\/main\.ts" --root ".*" --tool codex --devwiki$/);

  const text = readFileSync(codexHooksPath(root), 'utf8');
  const written = statSync(codexHooksPath(root)).mtimeMs;
  assert.deepEqual(installCodexHooks(root, 'C:/node/node.exe'), { file: codexHooksPath(root), replaced: true, changed: false, moved: false });
  assert.equal(readFileSync(codexHooksPath(root), 'utf8'), text);
  assert.equal(statSync(codexHooksPath(root)).mtimeMs, written);
  assert.deepEqual(uninstallCodexHooks(root), { moved: false });
  assert.equal(existsSync(codexHooksPath(root)), false);
  assert.equal(uninstallCodexHooks(root), false);
});

test('Codex hook 다시 설치: 있던 자리에서 바꿔 앞뒤 남의 hook의 순번이 그대로고, 제거하면 DevWiki 것만 빠진다', () => {
  const root = tempDir();
  const file = codexHooksPath(root);
  const other = (name: string) => ({ hooks: [{ type: 'command', command: `echo ${name}` }] });
  const old = (event: string) => ({ matcher: event, hooks: [{ type: 'command', command: `"/old/node" "/old/main.js" --root "/x" ${MARKER}` }] });
  mkdirSync(join(root, '.codex'));
  const mixed = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mixed' }, ...old('x').hooks] };
  writeFileSync(file, JSON.stringify({
    description: 'mine',
    hooks: { SessionEnd: [old('x')], PreToolUse: [other('first'), old('apply_patch'), other('last')], Stop: [other('stop')], PostToolUse: [mixed, other('after')], Interrupt: [other('interrupt')] },
  }));
  assert.equal(hooksOutdated(root, true), true);
  assert.deepEqual(installCodexHooks(root, 'C:/node/node.exe'), { file, replaced: true, changed: true, moved: false });
  assert.equal(hooksOutdated(root, true), false);
  assert.equal(hooksOutdated(root), false, 'Claude Code 설정과 섞어 보지 않는다');
  const hooks = codexHooks(root);
  const names = (event: string) => (hooks[event] ?? []).map(g => g.hooks.map(h => (h.command.includes(MARKER) ? 'devwiki' : h.command.replace('echo ', ''))).join('+'));
  assert.deepEqual(names('PreToolUse'), ['first', 'devwiki', 'last']);
  assert.equal(hooks['PreToolUse']![1]!.matcher, 'apply_patch|Bash');
  assert.deepEqual(names('Stop'), ['stop', 'devwiki']);
  assert.deepEqual(names('PostToolUse'), ['mixed', 'after', 'devwiki'], '남의 hook과 섞인 묶음에서는 빼서 뒤에 넣는다');
  assert.equal('SessionEnd' in hooks, false, '지금 걸지 않는 이벤트의 옛 항목은 뺀다');
  assert.deepEqual(uninstallCodexHooks(root), { moved: true }, 'last의 순번이 당겨진다. 그 hook도 다시 승인해야 돈다');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    description: 'mine',
    hooks: { PreToolUse: [other('first'), other('last')], Stop: [other('stop')], PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mixed' }] }, other('after')], Interrupt: [other('interrupt')] },
  });
});

test('Codex: 옛 판이 설치한 hook이면 Codex 세션을 시작할 때 다시 설치하라고 알린다', async () => {
  const { root } = await codexRoot();
  const start = () => runCodex(root, 'SessionStart', { source: 'startup' }).hookSpecificOutput?.additionalContext ?? '';
  installCodexHooks(root);
  assert.doesNotMatch(start(), /hooks install/);
  writeFileSync(codexHooksPath(root), readFileSync(codexHooksPath(root), 'utf8').replace('"apply_patch|Bash"', '"apply_patch"'));
  // 인자 없는 명령을 알리면 Codex만 쓰는 프로젝트에 Claude Code 설정까지 생긴다
  assert.match(start(), /`devwiki hooks install codex`[\s\S]*Auth is required/);
});

test('Windows: Codex에 쓴 명령을 PowerShell로 그대로 돌리면 공백과 한글이 든 경로에서도 된다', { skip: process.platform !== 'win32' && 'Windows에서만' }, async () => {
  const { root: seeded } = await codexRoot();
  const root = join(tempDir(), 'my 프로젝트');
  cpSync(seeded, root, { recursive: true });
  const node = join(tempDir(), 'Program Files', 'node.exe');
  cpSync(process.execPath, node);
  installCodexHooks(root, node);
  const { command } = codexHooks(root)['PreToolUse']![0]!.hooks[0]!;
  assert.ok(command.includes('Program Files/node.exe" "'), command);
  // Codex가 Windows에서 hook을 돌리는 방식 (소스의 command_runner.rs)
  const run = (event: string, extra: Record<string, unknown>) => {
    const r = spawnSync('powershell', ['-NoProfile', '-Command', command], { input: JSON.stringify(codexInput(root, event, extra)), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout) as CodexOutput;
  };
  assert.match(run('SessionStart', { source: 'startup' }).hookSpecificOutput?.additionalContext ?? '', /Auth is required/);
  mkdirSync(join(root, 'src/auth/한글 폴더'));
  assert.match(run('PreToolUse', patchTool(patchOf('*** Add File: src/auth/한글 폴더/새 파일.ts', '+x'))).hookSpecificOutput?.permissionDecisionReason ?? '', /Check tokens\./);
});

test('설정·기록 파일이 저장소 밖을 가리키는 링크면 hook을 설치하지 않고, 읽지 못한 설정의 오류도 덧붙이지 않는다', t => {
  const root = tempDir();
  const outside = tempDir();
  const settings = join(outside, 'settings.json');
  const bashrc = join(outside, '.bashrc');
  writeFileSync(settings, '{"model":"opus"}\n');
  writeFileSync(bashrc, '# mine\n');
  mkdirSync(join(root, '.claude'));
  mkdirSync(join(root, '.devwiki'));
  writeFileSync(join(root, '.devwiki', 'config.yaml'), 'language: ko\nx: [$(touch /tmp/x)\n');
  try {
    symlinkSync(settings, claudeSettingsPath(root), 'file');
    symlinkSync(outside, join(root, '.codex'), 'junction');
    symlinkSync(bashrc, join(root, '.devwiki', 'usage.log'), 'file');
  } catch {
    t.skip('이 환경은 링크를 만들 수 없다');
    return;
  }
  assert.throws(() => installClaudeHooks(root), /hooks\.linkOutside/);
  assert.throws(() => installCodexHooks(root), /hooks\.linkOutside/);
  assert.equal(readFileSync(settings, 'utf8'), '{"model":"opus"}\n');
  assert.ok(!existsSync(join(outside, 'hooks.json')));
  const start = runHook(root, { session_id: 's1', hook_event_name: 'SessionStart' }) as { hookSpecificOutput?: { additionalContext?: string } };
  assert.equal(readFileSync(bashrc, 'utf8'), '# mine\n');
  assert.match(start.hookSpecificOutput?.additionalContext ?? '', /tell the user this: .*usage\.log is a link that points outside/, '결정이 보이지 않는 까닭을 세션 시작에 알린다');
});

test('위키나 세션 폴더가 밖을 가리키는 링크라 멈추면 세션 시작에 사용자에게 알리라고 하고, 다른 hook은 빈 출력이며, 밖에는 아무것도 쓰지 않는다', async t => {
  const context = (out: Record<string, unknown>) => (out as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? '';
  for (const name of ['.devwiki', '.devwiki/sessions']) {
    const root = tempDir();
    const outside = tempDir();
    mkdirSync(join(root, '.devwiki'));
    writeFileSync(join(name === '.devwiki' ? outside : join(root, '.devwiki'), 'config.yaml'), 'language: en\n');
    if (name === '.devwiki') rmdirSync(join(root, '.devwiki'));
    try {
      symlinkSync(outside, join(root, name), 'junction');
    } catch {
      return t.skip('이 환경은 링크를 만들 수 없다');
    }
    const before = readdirSync(outside);
    const notice = context(runHook(root, { session_id: 's1', hook_event_name: 'SessionStart' }));
    assert.match(notice, /will not show the direction and decisions.*tell the user this.*is a link that points outside/, name);
    assert.ok(notice.includes(join(root, name)), '어느 링크인지 적는다');
    if (name === '.devwiki') assert.deepEqual(runHook(root, { session_id: 's1', hook_event_name: 'UserPromptSubmit', prompt: 'hi' }), {});
    assert.deepEqual(readdirSync(outside), before);
  }
});

test('위키 폴더가 저장소 안 다른 폴더로 가는 링크면 hook 오류를 지금처럼 기록한다', t => {
  const root = tempDir();
  mkdirSync(join(root, 'docs', 'wiki'), { recursive: true });
  writeFileSync(join(root, 'docs', 'wiki', 'config.yaml'), 'language: en\nx: [\n');
  try {
    symlinkSync(join(root, 'docs', 'wiki'), join(root, '.devwiki'), 'junction');
  } catch {
    return t.skip('이 환경은 링크를 만들 수 없다');
  }
  assert.deepEqual(runHook(root, { session_id: 's1', hook_event_name: 'UserPromptSubmit', prompt: 'hi' }), {});
  assert.match(readFileSync(join(root, 'docs', 'wiki', 'usage.log'), 'utf8'), /"type":"hook.error","event":"UserPromptSubmit"/);
});

test('저장소 하나에 위키가 여럿이면 post-commit에 위키마다 블록을 두고, 뺄 때도 자기 것만 뺀다. 없어진 폴더의 블록은 치운다', { skip: !hasGit && 'git이 없음' }, () => {
  const root = tempDir();
  spawnSync('git', ['init', '-q'], { cwd: root });
  const [api, web, old] = ['api', 'web', 'old'].map(name => join(root, 'packages', name)) as [string, string, string];
  for (const dir of [api, web, old]) {
    mkdirSync(join(dir, '.devwiki'), { recursive: true });
    writeFileSync(join(dir, '.devwiki', 'config.yaml'), 'language: en\n');
    installPostCommit(dir, 'C:/node/node.exe');
  }
  rmSync(old, { recursive: true });
  // 드라이브 글자의 대소문자가 다르게 열려도 같은 위키다
  installPostCommit(process.platform === 'win32' ? api.replace(/^\w/, c => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())) : api, 'C:/node/node.exe');
  const roots = () => [...readFileSync(join(root, '.git', 'hooks', 'post-commit'), 'utf8').matchAll(/ --root ".*packages\/(\w+)" /g)].map(m => m[1]);
  assert.deepEqual(roots(), ['web', 'api']);
  assert.equal(uninstallPostCommit(web), true);
  assert.deepEqual(roots(), ['api']);
  assert.equal(uninstallPostCommit(web), false, '남의 블록만 있으면 뺀 것이 없다');
});

test('Codex: 파일 여럿을 고친 patch는 고친 뒤 알림도 하나로 모은다', async () => {
  const { root, auth, hash } = await codexRoot();
  runCodex(root, 'SessionStart', { source: 'startup' });
  const patch = patchTool(patchOf('*** Update File: src/auth/service.ts', '@@', '-  private audit(): void {}', '+  private audit(): void { return; }', '*** Update File: src/util/helpers.ts', '@@', '+// salted'));
  assert.equal(runCodex(root, 'PreToolUse', patch).hookSpecificOutput?.permissionDecision, 'deny');
  const service = join(root, 'src/auth/service.ts');
  writeFileSync(service, readFileSync(service, 'utf8').replace('private audit(): void {}', 'private audit(): void { return; }'));
  const helpers = join(root, 'src/util/helpers.ts');
  writeFileSync(helpers, `${readFileSync(helpers, 'utf8')}// salted\n`);
  const told = runCodex(root, 'PostToolUse', patch).hookSpecificOutput?.additionalContext ?? '';
  assert.equal(told.match(/this edit changed code linked to these decisions/g)?.length, 1, told);
  for (const id of [auth, hash]) assert.ok(told.includes(`${id} (`), told);
  assert.match(runCodex(root, 'Stop').reason ?? '', /2 file\(s\)/, '회고는 두 파일을 모두 센다');
});
