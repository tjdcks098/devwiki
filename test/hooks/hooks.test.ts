import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { acceptIntentDoc, refreshWiki, writeIntentDoc } from '../../src/core/api.ts';
import { installPostCommit, uninstallPostCommit } from '../../src/git/install.ts';
import { toClaudeOutput } from '../../src/hooks/claude.ts';
import { claudeSettingsPath, installClaudeHooks, MARKER, uninstallClaudeHooks } from '../../src/hooks/install.ts';
import { setupFixtureWiki, tempDir } from '../helpers.ts';

const HOOK = fileURLToPath(new URL('../../src/hooks/main.ts', import.meta.url));

function runHook(root: string, input: unknown): Record<string, unknown> {
  const r = spawnSync(process.execPath, [HOOK, '--root', root, MARKER], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8' });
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
  assert.deepEqual(runHook(root, { session_id: 'h1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} }), {}, '편집 도구가 아니면 무시');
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
});

test('hook은 어떤 오류에도 빈 출력으로 끝나 AI 작업을 막지 않는다', () => {
  const root = tempDir();
  assert.deepEqual(runHook(root, { session_id: 'x', hook_event_name: 'SessionStart' }), {}, '초기화되지 않은 프로젝트');
  assert.deepEqual(runHook(root, '{not json'), {}, '깨진 입력');
  assert.equal(existsSync(join(root, '.devwiki')), false, '위키가 없는 프로젝트에는 아무것도 만들지 않는다');
});

test('위키를 여는 중의 오류도 hook.error로 남긴다', async () => {
  const root = await seededRoot();
  writeFileSync(join(root, '.devwiki', 'config.yaml'), 'brief:\n  tokens: zero\n');
  assert.deepEqual(runHook(root, { session_id: 'x', hook_event_name: 'SessionStart' }), {});
  const log = readFileSync(join(root, '.devwiki', 'usage.log'), 'utf8');
  assert.match(log, /"type":"hook.error","event":"SessionStart","message":"config\.invalid/);
});

test('Claude Code hook 설치는 기존 설정을 보존하고, 다시 설치해도 중복되지 않으며, 제거는 DevWiki 항목만 뺀다', () => {
  const root = tempDir();
  const file = claudeSettingsPath(root);
  mkdirSync(join(root, '.claude'));
  const other = { type: 'command', command: 'echo other' };
  writeFileSync(file, JSON.stringify({ permissions: { allow: ['Read'] }, hooks: { Stop: [{ hooks: [other] }] } }));

  assert.equal(installClaudeHooks(root, 'C:/node/node.exe').replaced, false);
  assert.equal(installClaudeHooks(root, 'C:/node/node.exe').replaced, true);
  const settings = JSON.parse(readFileSync(file, 'utf8')) as { permissions: unknown; hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]> };
  assert.deepEqual(settings.permissions, { allow: ['Read'] });
  assert.deepEqual(Object.keys(settings.hooks).sort(), ['PostToolUse', 'PreToolUse', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  const devwiki = Object.values(settings.hooks).flat().flatMap(g => g.hooks).filter(h => h.command.includes(MARKER));
  assert.equal(devwiki.length, 5, '이벤트당 하나씩, 중복 없음');
  assert.match(devwiki[0]!.command, /^"C:\/node\/node\.exe" ".*src\/hooks\/main\.ts" --root ".*" --devwiki$/);
  assert.equal(settings.hooks['PostToolUse']![0]!.matcher, 'Read|Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell');
  assert.ok(settings.hooks['Stop']!.some(g => g.hooks.includes(other as never) || g.hooks.some(h => h.command === 'echo other')));

  assert.equal(uninstallClaudeHooks(root), true);
  const after = JSON.parse(readFileSync(file, 'utf8')) as { hooks: Record<string, unknown> };
  assert.deepEqual(after.hooks, { Stop: [{ hooks: [other] }] });
  assert.equal(uninstallClaudeHooks(root), false);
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
  installClaudeHooks(root, 'C:/node/node.exe');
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
