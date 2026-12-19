// git post-commit hook 설치·제거. 기존 hook 내용은 지우지 않고 표식 사이의 블록만 넣고 뺀다.
// 커밋 후 인덱스를 갱신해 stale을 표시한다 (PLAN.md §6 B). 커밋을 막지 않도록 백그라운드로 실행한다.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launcherEntry } from '../core/api.ts';
import { toPosix } from '../core/paths.ts';

const BEGIN = '# >>> devwiki >>>';
const END = '# <<< devwiki <<<';
const BLOCK = new RegExp(`\\n?${BEGIN}[\\s\\S]*?${END}\\n?`, 'g');

const CLI = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../cli/main.ts' : '../cli/main.js', import.meta.url));

/** git이 쓰는 hooks 폴더 (core.hooksPath 설정을 따른다). git 저장소가 아니면 undefined다. */
export function gitHooksDir(root: string): string | undefined {
  const r = spawnSync('git', ['-C', root, 'rev-parse', '--git-path', 'hooks'], { encoding: 'utf8', windowsHide: true });
  if (r.error || r.status !== 0) return undefined;
  const dir = r.stdout.trim();
  return isAbsolute(dir) ? dir : join(root, dir);
}

export function postCommitBlock(root: string, nodePath = process.execPath): string {
  // 판별 설치의 런처로 실행 중이면 런처를 적는다 (판을 바꿔도 다시 설치하지 않게)
  return [BEGIN, `"${toPosix(nodePath)}" "${toPosix(launcherEntry() ?? CLI)}" update --root "${toPosix(root)}" >/dev/null 2>&1 &`, END].join('\n');
}

export interface GitInstallResult {
  file: string;
}

/** post-commit에 DevWiki 블록을 넣는다. git 저장소가 아니면 undefined다. */
export function installPostCommit(root: string, nodePath?: string): GitInstallResult | undefined {
  const dir = gitHooksDir(root);
  if (!dir) return undefined;
  const file = join(dir, 'post-commit');
  const current = existsSync(file) ? readFileSync(file, 'utf8').replace(BLOCK, '\n') : '#!/bin/sh\n';
  const body = `${current.replace(/\n*$/, '\n')}\n${postCommitBlock(root, nodePath)}\n`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body, 'utf8');
  chmodSync(file, 0o755);
  return { file };
}

/** post-commit에서 DevWiki 블록만 뺀다. 지울 것이 없으면 false다. */
export function uninstallPostCommit(root: string): boolean {
  const dir = gitHooksDir(root);
  if (!dir) return false;
  const file = join(dir, 'post-commit');
  if (!existsSync(file)) return false;
  const current = readFileSync(file, 'utf8');
  if (!current.includes(BEGIN)) return false;
  writeFileSync(file, current.replace(BLOCK, '\n').replace(/\n{3,}/g, '\n\n'), 'utf8');
  return true;
}
