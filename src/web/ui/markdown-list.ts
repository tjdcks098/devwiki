// Markdown 읽기 중 글자만 다루는 부분: 목록을 들여쓰기로 풀어 트리로 만들고, 잘린 요약의 기호를 닫는다.
// 그리기는 markdown.tsx가 한다 (화면 없이 시험하려고 나눴다)

export interface ListNode {
  ordered: boolean;
  /** 번호 목록이 시작하는 번호 */
  start: number;
  items: { text: string; children: ListNode[] }[];
}

/** …로 잘린 요약은 백틱·굵은 글씨가 반만 남을 수 있다. 기호가 글자로 보이지 않게 닫아 준다 */
export function closeCut(source: string): string {
  if (!source.endsWith('…')) return source;
  if ((source.match(/`/g)?.length ?? 0) % 2) return `${source}\``;
  // 코드 안의 별표(`폴더/**`)는 굵은 글씨 기호가 아니다
  if ((source.replace(/`[^`]*`/g, '').match(/\*\*/g)?.length ?? 0) % 2 === 0) return source;
  return `${source.replace(/\*…$/, '…')}**`;
}

const ITEM = /^(\s*)([-*]|\d+\.)\s+(.*)$/;
export const isListItem = (line: string) => ITEM.test(line);

const indentOf = (space: string) => space.replace(/\t/g, '    ').length;

/**
 * i번째 줄에서 시작하는 목록을 읽는다. next는 목록 다음 줄이다.
 * 들여쓴 이어지는 줄은 앞 항목에 붙이고, 빈 줄 뒤에 같은 목록의 항목이 이어지면 한 목록으로 본다(번호가 1로 돌아가지 않게).
 */
export function parseList(lines: string[], i: number): { list: ListNode; next: number } {
  const open: { indent: number; list: ListNode }[] = [];
  let root: ListNode | undefined;
  while (i < lines.length) {
    let at = i;
    while (at < lines.length && !lines[at]!.trim()) at++;
    const m = at < lines.length ? ITEM.exec(lines[at]!) : null;
    if (!m) {
      // 빈 줄 없이 들여쓴 줄만 앞 항목의 이어지는 글이다
      if (at !== i || !/^\s{2,}\S/.test(lines[i] ?? '') || !open.length) break;
      const item = open.at(-1)!.list.items.at(-1)!;
      item.text += ` ${lines[i]!.trim()}`;
      i++;
      continue;
    }
    const indent = indentOf(m[1]!);
    const ordered = /\d/.test(m[2]!);
    let closed: (typeof open)[number] | undefined;
    while (open.length > 1 && indent < open.at(-1)!.indent) closed = open.pop();
    // 앞 형제보다 덜 들여썼지만 여전히 부모 안이면 같은 목록이다
    if (closed && indent >= open.at(-1)!.indent + 2) open.push({ indent, list: closed.list });
    const top = open.at(-1);
    let list: ListNode;
    if (!top) {
      root = list = { ordered, start: parseInt(m[2]!, 10) || 1, items: [] };
      open.push({ indent, list });
    } else if (indent >= top.indent + 2) {
      list = { ordered, start: parseInt(m[2]!, 10) || 1, items: [] };
      top.list.items.at(-1)!.children.push(list);
      open.push({ indent, list });
    } else if (top.list.ordered !== ordered) {
      // 같은 깊이에서 기호가 바뀌면 다른 목록이다
      if (open.length === 1) break;
      list = { ordered, start: parseInt(m[2]!, 10) || 1, items: [] };
      open.at(-2)!.list.items.at(-1)!.children.push(list);
      open[open.length - 1] = { indent, list };
    } else {
      list = top.list;
    }
    list.items.push({ text: m[3]!, children: [] });
    i = at + 1;
  }
  return { list: root!, next: i };
}
