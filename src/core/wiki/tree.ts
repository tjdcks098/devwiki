// 주제 페이지의 목차 트리. 별도 목차 파일 없이 frontmatter의 parent로 만든다 (PLAN.md §13.3).
import type { IntentDoc } from '../intent/model.ts';
import type { DocWarning } from '../intent/parse.ts';

export interface TreeInput {
  id: string;
  title: string;
  parent: string | null;
}

export interface TreeNode {
  id: string;
  title: string;
  /** 목차에 한 줄로 보일 요약 (GUI 구조 탭). brief는 따로 만든다 */
  summary?: string;
  children: TreeNode[];
}

/** 순환에 든 주제 ID들. 순환이 있으면 그 주제들은 목차 맨 위에 둔다 */
function cycleMembers(topics: ReadonlyMap<string, TreeInput>): Set<string> {
  const inCycle = new Set<string>();
  for (const start of topics.keys()) {
    const seen = new Set<string>();
    let cur: string | null = start;
    while (cur !== null && topics.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = topics.get(cur)!.parent;
    }
    if (cur === start) inCycle.add(start);
  }
  return inCycle;
}

/**
 * 주제 페이지 목차. parent가 없거나, 주제가 아니거나, 순환이면 맨 위에 둔다.
 * 같은 단계는 ID 순(쓴 순서)이다. 제목 가나다순은 읽는 순서와 무관하게 섞인다 (W5에서 DevWiki 페이지를 써 보며 바꿈).
 */
export function topicTree(topics: readonly TreeInput[]): TreeNode[] {
  const byId = new Map(topics.map(t => [t.id, t]));
  const inCycle = cycleMembers(byId);
  const nodes = new Map<string, TreeNode>(topics.map(t => [t.id, { id: t.id, title: t.title, children: [] }]));
  const roots: TreeNode[] = [];
  for (const t of topics) {
    const parent = t.parent !== null && !inCycle.has(t.id) ? nodes.get(t.parent) : undefined;
    (parent ? parent.children : roots).push(nodes.get(t.id)!);
  }
  // TOPIC-9 < TOPIC-10처럼 번호를 수로 견준다. localeCompare(numeric)는 처음 부를 때 ICU 정렬을 띄워 세션 시작 hook이 9ms쯤 늦어진다
  const compareIds = (a: string, b: string) => {
    // 숫자 앞에서만 시작해야 숫자가 길게 이어진 ID에서 되짚지 않는다. 이 정렬은 세션 시작 hook이 부른다
    const na = /(?<!\d)\d+$/.exec(a)?.[0] ?? '';
    const nb = /(?<!\d)\d+$/.exec(b)?.[0] ?? '';
    const pa = a.slice(0, a.length - na.length);
    const pb = b.slice(0, b.length - nb.length);
    if (pa !== pb) return pa < pb ? -1 : 1;
    return Number(na || -1) - Number(nb || -1) || (a < b ? -1 : a > b ? 1 : 0);
  };
  const sort = (list: TreeNode[]) => {
    list.sort((a, b) => compareIds(a.id, b.id));
    for (const n of list) sort(n.children);
  };
  sort(roots);
  return roots;
}

/** parent 필드의 문제: 없는 ID, 주제가 아닌 문서, 순환 */
export function checkTree(docs: readonly IntentDoc[]): DocWarning[] {
  const byId = new Map(docs.map(d => [d.id, d]));
  const topics = new Map(docs.filter(d => d.type === 'topic').map(d => [d.id, d as TreeInput]));
  const inCycle = cycleMembers(topics);
  const warnings: DocWarning[] = [];
  for (const doc of docs) {
    if (!doc.parent) continue;
    const parent = byId.get(doc.parent);
    if (!parent) warnings.push({ path: doc.path, key: 'intent.warn.unknownRef', params: { path: doc.path, field: 'parent', id: doc.parent } });
    else if (parent.type !== 'topic') warnings.push({ path: doc.path, key: 'intent.warn.parentNotTopic', params: { path: doc.path, id: doc.parent } });
    else if (inCycle.has(doc.id)) warnings.push({ path: doc.path, key: 'intent.warn.parentCycle', params: { path: doc.path, id: doc.id } });
  }
  return warnings;
}
