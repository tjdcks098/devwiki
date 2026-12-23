// git post-commit hook 설치·제거. 기존 hook 내용은 지우지 않고 표식 사이의 블록만 넣고 뺀다.
// 커밋 후 인덱스를 갱신해 stale을 표시한다 (PLAN.md §6 B). 커밋을 막지 않도록 백그라운드로 실행한다.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsLocal, gitAt, isWikiRoot, launcherEntry, nodeEntry, rootKey } from '../core/api.ts';
import { quotePath, toPosix } from '../core/paths.ts';

const BEGIN = '# >>> devwiki >>>';
const END = '# <<< devwiki <<<';
const BLOCK = new RegExp(`\\n?${BEGIN}[\\s\\S]*?${END}\\n?`, 'g');

const CLI = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../cli/main.ts' : '../cli/main.js', import.meta.url));

/** git이 쓰는 hooks 폴더 (core.hooksPath 설정을 따른다). git 저장소가 아니면 undefined다. */
export function gitHooksDir(root: string): string | undefined {
  const r = spawnSync('git', [...gitAt(root), 'rev-parse', '--git-path', 'hooks'], { encoding: 'utf8', windowsHide: true });
  if (r.error || r.status !== 0) return undefined;
  const dir = r.stdout.trim();
  return isAbsolute(dir) ? dir : join(root, dir);
}

/** 파일들(루트 기준) 중 git이 추적하는 것. git 저장소가 아니면 undefined다. */
export function gitTracked(root: string, files: readonly string[]): string[] | undefined {
  const r = spawnSync('git', [...gitAt(root), 'ls-files', '-z', '--', ...files], { encoding: 'utf8', windowsHide: true });
  return r.error || r.status !== 0 ? undefined : r.stdout.split('\0').filter(Boolean);
}

export function postCommitBlock(root: string, nodePath = nodeEntry()): string {
  // 판별 설치의 런처로 실행 중이면 런처를 적는다 (판을 바꿔도 다시 설치하지 않게)
  return [BEGIN, `${quotePath(toPosix(nodePath))} ${quotePath(toPosix(launcherEntry() ?? CLI))} update --root ${quotePath(toPosix(root))} >/dev/null 2>&1 &`, END].join('\n');
}

/**
 * 이 위키의 블록과, 가리키는 위키가 없어진 블록(폴더를 옮김)만 뺀 글. post-commit은 저장소에 하나뿐이라 하위 폴더 위키(init --nested)와
 * 작업트리의 위키가 함께 쓴다. 모두 빼면 마지막에 설치한 위키만 커밋 뒤에 갱신된다
 */
function withoutBlock(text: string, root: string): string {
  return text.replace(BLOCK, (block: string, start: number) => {
    const at = / update --root "((?:\\.|[^"\\])*)"/.exec(block)?.[1]?.replace(/\\(["$`\\])/g, '$1');
    if (at !== undefined && rootKey(at) !== rootKey(root) && existsLocal(at) && isWikiRoot(at)) return block;
    // 넣을 때 앞에 둔 빈 줄까지 뺀다. 다른 위키의 블록 앞에서는 다시 설치할 때마다 빈 줄이 쌓인다
    return text[start - 1] === '\n' ? '' : '\n';
  });
}

export interface GitInstallResult {
  file: string;
  /** 끝에 붙인 블록이 돌지 않을 스크립트라 그대로 두었다 */
  kept?: true;
}

/**
 * 끝에 붙인 블록이 돌지 않는가: 셸 스크립트가 아니거나, 마지막 줄이 스크립트를 끝낸다 (husky 9가 만드는 파일은 불러온 h가 exit로 끝난다).
 * 넣고 켰다고 알리면 커밋 뒤 갱신이 되는 줄 안다. 앞에 끼워 넣지는 않는다: 사용자의 hook보다 먼저 도는 것은 고르지 않은 일이다
 */
function endsBeforeUs(text: string): boolean {
  const lines = text.split(/\r?\n/);
  if (/^#!/.test(lines[0]!) && !/\b(?:ba|da|z|k|a)?sh\b/.test(lines[0]!)) return true;
  const last = lines.findLast(l => l.trim() && !/^\s*#/.test(l)) ?? '';
  return /^(?:exit|exec)\b|^(?:\.|source)\s.*[/\\]h["']?\s*$/.test(last);
}

/** post-commit에 이 위키의 블록을 넣는다. git 저장소가 아니면 undefined이고, 넣어도 돌지 않을 스크립트면 그대로 둔다 */
export function installPostCommit(root: string, nodePath?: string): GitInstallResult | undefined {
  const dir = gitHooksDir(root);
  if (!dir) return undefined;
  const file = join(dir, 'post-commit');
  const current = existsSync(file) ? withoutBlock(readFileSync(file, 'utf8'), root) : '#!/bin/sh\n';
  if (endsBeforeUs(current)) return { file, kept: true };
  const body = `${current.replace(/\n*$/, '\n')}\n${postCommitBlock(root, nodePath)}\n`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body, 'utf8');
  chmodSync(file, 0o755);
  return { file };
}

/** post-commit에서 이 위키의 블록만 뺀다. 지울 것이 없으면 false다. */
export function uninstallPostCommit(root: string): boolean {
  const dir = gitHooksDir(root);
  if (!dir) return false;
  const file = join(dir, 'post-commit');
  if (!existsSync(file)) return false;
  const current = readFileSync(file, 'utf8');
  const next = withoutBlock(current, root);
  if (next === current) return false;
  writeFileSync(file, next.replace(/\n{3,}/g, '\n\n'), 'utf8');
  return true;
}
