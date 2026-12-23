// 주제·결정 관계 그래프 (GUI 구조 탭). 노드는 의도 문서, 선은 목차(parent)·본문 링크·같은 코드다.
// 코드 파일은 노드로 넣지 않는다: 수백 개라 그림이 뭉개진다. 대신 "같은 파일을 다루는 주제와 결정"을 선으로 잇는다.
import type { Db } from '../db/adapter.ts';

const GRAPH_TYPES = ['vision', 'goal', 'non-goal', 'topic', 'decision'];
const GRAPH_STATUSES = ['accepted', 'open', 'proposed'];
const inList = (values: readonly string[]) => `(${values.map(v => `'${v}'`).join(', ')})`;

/** 관계 그래프에 나오는 문서인가 */
export const inGraph = (doc: { type: string; status: string }) => GRAPH_TYPES.includes(doc.type) && GRAPH_STATUSES.includes(doc.status);

export interface GraphNode {
  id: string;
  title: string;
  type: string;
  status: string;
  /** 이 문서의 stale 연결 수 */
  stale: number;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: 'parent' | 'ref' | 'code';
  /** 두 문서가 서로 링크한다. 선은 두 문서 사이에 하나만 두므로 방향을 이것으로 남긴다 */
  both?: true;
}

export interface WikiGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export function wikiGraph(db: Db): WikiGraph {
  const nodes = db.all<GraphNode & { parent: string | null }>(
    // stale 수는 문서별로 한 번에 센다. 문서마다 세는 하위 쿼리는 state 색인을 타 stale 연결 전체를 문서 수만큼 훑었다
    `SELECT d.id, d.title, d.type, d.status, d.parent, coalesce(s.n, 0) AS stale
     FROM intent_docs d
     LEFT JOIN (SELECT doc_id, count(*) AS n FROM links WHERE state = 'stale' GROUP BY doc_id) s ON s.doc_id = d.id
     WHERE d.type IN ${inList(GRAPH_TYPES)} AND d.status IN ${inList(GRAPH_STATUSES)}
     ORDER BY d.id`,
  );
  const ids = new Set(nodes.map(n => n.id));
  const edges: GraphEdge[] = [];
  const seen = new Map<string, GraphEdge>();
  const add = (from: string, to: string, kind: GraphEdge['kind']) => {
    if (from === to || !ids.has(from) || !ids.has(to)) return;
    const key = [from, to].sort().join('|');
    const known = seen.get(key);
    if (known) {
      if (kind === 'ref' && known.kind === 'ref' && known.from !== from) known.both = true;
      return;
    }
    const edge: GraphEdge = { from, to, kind };
    seen.set(key, edge);
    edges.push(edge);
  };
  for (const n of nodes) if (n.parent) add(n.parent, n.id, 'parent');
  for (const r of db.all<{ from_id: string; resolved_id: string }>('SELECT from_id, resolved_id FROM doc_refs WHERE resolved_id IS NOT NULL')) {
    add(r.from_id, r.resolved_id, 'ref');
  }
  // glob 연결(src/** 등)은 넓어서 거의 모든 것과 이어지므로 파일·심볼 연결만 본다.
  const byFile = new Map<string, Set<string>>();
  for (const l of db.all<{ doc_id: string; target: string }>("SELECT doc_id, target FROM links WHERE target_kind IN ('file', 'symbol')")) {
    const file = l.target.split('#')[0]!;
    if (!byFile.has(file)) byFile.set(file, new Set());
    byFile.get(file)!.add(l.doc_id);
  }
  const typeOf = new Map(nodes.map(n => [n.id, n.type]));
  for (const docs of byFile.values()) {
    const list = [...docs].filter(id => ids.has(id));
    const topics = list.filter(id => typeOf.get(id) === 'topic');
    const decisions = list.filter(id => typeOf.get(id) === 'decision');
    for (const t of topics) for (const d of decisions) add(t, d, 'code');
  }
  return { nodes: nodes.map(({ parent: _parent, ...n }) => n), edges };
}
