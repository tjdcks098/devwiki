// OpenAI Codex hook 입력에서 Claude Code와 다른 부분 (DEC-194). 나머지 입력과 출력 형식은 같아 claude.ts를 함께 쓴다.
import { resolve } from 'node:path';
import type { EditTarget, TextEdit } from '../core/api.ts';

/**
 * apply_patch 글의 머리줄에 적힌 파일들 (절대 경로). patch 하나가 파일 여럿을 고친다. 상대 경로는 patch가 도는 폴더(cwd)에 붙인다.
 * 본문 줄은 +·-·공백으로 시작하므로 줄 머리의 ***만 본다.
 * 새로 생기는 파일을 앞에 둔다: 옮긴 함수를 먼저 색인해야 끊긴 연결에 옮긴 곳을 알려 준다
 */
export function patchFiles(patch: string, cwd: string): string[] {
  const heads = [...patch.matchAll(/^\*\*\* (Add File|Move to|Update File|Delete File): (.+?)\s*$/gm)];
  const isNew = (h: RegExpMatchArray) => h[1] === 'Add File' || h[1] === 'Move to';
  return [...new Set([...heads.filter(isNew), ...heads.filter(h => !isNew(h))].map(h => resolve(cwd, h[2]!)))];
}

/** patch가 고칠 파일들과 그 내용. patch에는 줄 번호가 없어, 덩이(@@)마다 앞뒤 줄까지 합친 옛 글을 새 글로 바꾸는 편집으로 옮긴다 */
export function patchTargets(patch: string, cwd: string): EditTarget[] {
  const edits = new Map<string, TextEdit[]>();
  for (const part of patch.replaceAll('\r\n', '\n').split(/^(?=\*\*\* (?:Add|Update|Delete) File: )/m)) {
    const [, kind, name] = /^\*\*\* (\w+) File: (.+?)\s*$/m.exec(part) ?? [];
    if (!name) continue;
    const hunks = part.split(/^@@.*$/m).map(h => h.replace(/^\n|\n$/g, '').split('\n').filter(l => /^[-+ ]|^$/.test(l)));
    const side = (lines: readonly string[], other: string) => lines.filter(l => l[0] !== other).map(l => l.slice(1)).join('\n');
    const change = kind === 'Update' ? hunks.map(h => ({ old: side(h, '+'), new: side(h, '-') })).filter(e => e.old !== e.new) : [{ old: null, new: side(hunks.flat(), '-') }];
    const path = resolve(cwd, name);
    edits.set(path, [...(edits.get(path) ?? []), ...change]);
  }
  return patchFiles(patch, cwd).map(path => ({ path, change: edits.get(path) }));
}
