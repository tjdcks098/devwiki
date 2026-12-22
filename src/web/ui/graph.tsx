// 구조 탭의 문서 관계. 의존성 없이 HTML 표 모양과 SVG 선으로 그린다.
// 관계 지도는 주제마다 걸린 결정을 한 줄로 보이고, 중심 보기는 문서 하나와 그 이웃만 보인다.
// 결정 수백 개를 선으로 이으면 어디에 무엇이 걸렸는지 읽을 수 없어, 지도에는 선을 긋지 않는다.
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { WikiGraph } from './api.ts';
import { docTone } from './chip.tsx';
import { useViewState } from './table.tsx';

type Node = WikiGraph['nodes'][number];

export const graphHref = (id: string) => `#/structure/graph/${encodeURIComponent(id)}`;
const docHref = (id: string) => `#/docs/${encodeURIComponent(id)}`;
const plain = (title: string) => title.replace(/`/g, '');
/** DEC-082 → 082. 지도에서는 칸이 모두 결정이라 앞부분을 뺀다 */
const shortId = (id: string) => id.replace(/^DEC-/, '');

interface Relations {
  byId: Map<string, Node>;
  /** 목차 순서의 주제와 깊이 */
  topics: { node: Node; depth: number }[];
  /** 주제 → 링크로 이어진 결정, 결정 → 링크로 이어진 주제. 어느 쪽이 링크했든 센다 (목차의 결정 수와 같게) */
  decisionsOf: Map<string, string[]>;
  topicsOf: Map<string, string[]>;
  /** 링크로 이어진 주제가 없는 결정. 같은 코드를 다루는 가장 아래 주제별로 모으고, 그것도 없으면 topic이 null */
  loose: { topic: Node | null; decisions: string[] }[];
}

function relationsOf(graph: WikiGraph): Relations {
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const isTopic = (id: string) => byId.get(id)?.type === 'topic';
  const isDecision = (id: string) => byId.get(id)?.type === 'decision';
  const push = (map: Map<string, string[]>, key: string, value: string) => map.set(key, [...(map.get(key) ?? []), value]);

  const children = new Map<string, string[]>();
  const hasParent = new Set<string>();
  const decisionsOf = new Map<string, string[]>();
  const topicsOf = new Map<string, string[]>();
  const sameCode = new Map<string, string[]>();
  for (const e of graph.edges) {
    if (e.kind === 'parent' && isTopic(e.from) && isTopic(e.to)) {
      push(children, e.from, e.to);
      hasParent.add(e.to);
      continue;
    }
    const [topic, decision] = isTopic(e.from) && isDecision(e.to) ? [e.from, e.to] : isTopic(e.to) && isDecision(e.from) ? [e.to, e.from] : [];
    if (!topic || !decision) continue;
    if (e.kind === 'code') push(sameCode, decision, topic);
    else {
      push(decisionsOf, topic, decision);
      push(topicsOf, decision, topic);
    }
  }
  const topics: Relations['topics'] = [];
  const seen = new Set<string>();
  const walk = (id: string, depth: number) => {
    if (seen.has(id)) return;
    seen.add(id);
    topics.push({ node: byId.get(id)!, depth });
    for (const c of (children.get(id) ?? []).sort()) walk(c, depth + 1);
  };
  const ids = graph.nodes.filter(n => n.type === 'topic').map(n => n.id).sort();
  for (const id of ids) if (!hasParent.has(id)) walk(id, 0);
  // 서로를 상위로 적은 주제들은 뿌리가 없어 위에서 빠진다
  for (const id of ids) walk(id, 0);
  for (const list of [...decisionsOf.values(), ...topicsOf.values()]) list.sort();

  const rank = new Map(topics.map((x, i) => [x.node.id, i]));
  const depth = new Map(topics.map(x => [x.node.id, x.depth]));
  const groups = new Map<string | null, string[]>();
  for (const n of graph.nodes) {
    if (n.type !== 'decision' || topicsOf.has(n.id)) continue;
    const near = (sameCode.get(n.id) ?? []).sort((a, b) => depth.get(b)! - depth.get(a)! || rank.get(a)! - rank.get(b)!)[0] ?? null;
    groups.set(near, [...(groups.get(near) ?? []), n.id]);
  }
  const loose = [...groups]
    .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : rank.get(a)! - rank.get(b)!))
    .map(([topic, decisions]) => ({ topic: topic === null ? null : byId.get(topic)!, decisions: decisions.sort() }));
  return { byId, topics, decisionsOf, topicsOf, loose };
}

export interface MapLabels {
  empty: string;
  hint: string;
  topic: string;
  own: string;
  shared: string;
  loose: string;
  looseHint: string;
  near: (title: string) => string;
  noNear: string;
  stale: (n: number) => string;
  staleShort: (n: number) => string;
  topics: (n: number) => string;
  open: string;
  focus: string;
  close: string;
}

/** 관계 지도: 주제를 목차 순서로 한 줄씩 놓고, 걸린 결정을 이 주제에만 걸린 것과 여러 주제가 함께 쓰는 것으로 나눈다 */
export function RelationMap({ graph, labels }: { graph: WikiGraph; labels: MapLabels }) {
  const rel = useMemo(() => relationsOf(graph), [graph]);
  const [picked, setPicked] = useViewState<string | null>('graph.picked', null);
  const [hovered, setHovered] = useState<string | null>(null);
  const lit = hovered ?? picked;
  const node = picked ? rel.byId.get(picked) : undefined;
  if (rel.topics.length === 0 && rel.loose.length === 0) return <p class="muted">{labels.empty}</p>;
  const chips = (ids: string[]) => ids.map(id => {
    const n = rel.byId.get(id)!;
    const shared = rel.topicsOf.get(id)?.length ?? 0;
    return (
      <button
        key={id}
        type="button"
        class={`map-chip${shared > 1 ? ' shared' : ''}${n.status !== 'accepted' ? ' pending' : ''}${id === lit ? ' lit' : ''}`}
        title={`${id} ${plain(n.title)}${n.stale ? `\n${labels.stale(n.stale)}` : ''}`}
        aria-label={`${id} ${plain(n.title)}`}
        aria-pressed={id === picked}
        onClick={() => setPicked(p => (p === id ? null : id))}
        onMouseEnter={() => setHovered(id)}
        onMouseLeave={() => setHovered(null)}
      >
        {n.stale > 0 && <span class="dot dot-warn" />}{shortId(id)}{shared > 1 && <sup>{shared}</sup>}
      </button>
    );
  });
  return (
    <div class="rel-map">
      <p class="muted small">{labels.hint}</p>
      <div class="map-row map-head muted small" aria-hidden="true"><span>{labels.topic}</span><span>{labels.own}</span><span>{labels.shared}</span></div>
      {rel.topics.map(({ node: topic, depth }) => {
        const ids = rel.decisionsOf.get(topic.id) ?? [];
        return (
          <div key={topic.id} class={`map-row${lit && ids.includes(lit) ? ' lit' : ''}`}>
            <span class="map-topic" style={{ paddingLeft: `${depth * 16}px` }}>
              <a href={graphHref(topic.id)} title={topic.id}>{plain(topic.title)}</a>
              {topic.stale > 0 && <span class="chip chip-warn" title={labels.stale(topic.stale)}>{labels.staleShort(topic.stale)}</span>}
            </span>
            <span>{chips(ids.filter(id => rel.topicsOf.get(id)!.length < 2))}</span>
            <span>{chips(ids.filter(id => rel.topicsOf.get(id)!.length > 1))}</span>
          </div>
        );
      })}
      {rel.loose.length > 0 && (
        <>
          <h3>{labels.loose} <span class="count">{rel.loose.reduce((n, g) => n + g.decisions.length, 0)}</span></h3>
          <p class="muted small">{labels.looseHint}</p>
          {rel.loose.map(g => (
            <div key={g.topic?.id ?? ''} class="map-row map-loose">
              <span class="map-topic">{g.topic ? labels.near(plain(g.topic.title)) : labels.noNear}</span>
              <span>{chips(g.decisions)}</span>
            </div>
          ))}
        </>
      )}
      {node && (
        <div class="map-picked" role="status">
          <span class="map-picked-text">
            <span class="doc-id">{node.id}</span> {plain(node.title)}{' '}
            <span class="muted small">{labels.topics(rel.topicsOf.get(node.id)?.length ?? 0)}</span>
          </span>
          <span class="map-picked-actions">
            <a class="ghost-link" href={graphHref(node.id)}>{labels.focus}</a>
            <a class="ghost-link" href={docHref(node.id)}>{labels.open}</a>
            <button type="button" onClick={() => setPicked(null)}>{labels.close}</button>
          </span>
        </div>
      )}
    </div>
  );
}

export interface FocusLabels {
  hint: string;
  parent: string;
  children: string;
  topicsIn: string;
  decisionsIn: string;
  goalsIn: string;
  topicsOut: string;
  decisionsOut: string;
  goalsOut: string;
  noneIn: string;
  noneOut: string;
  sameCode: string;
  sameCodeHint: string;
  stale: (n: number) => string;
  open: string;
}

/** 중심 보기: 왼쪽은 이 문서를 가리키는 것, 오른쪽은 이 문서가 가리키는 것. 이웃을 누르면 그 문서가 가운데로 온다 */
export function RelationFocus({ graph, id, labels }: { graph: WikiGraph; id: string; labels: FocusLabels }) {
  const byId = useMemo(() => new Map(graph.nodes.map(n => [n.id, n])), [graph]);
  const box = useRef<HTMLDivElement>(null);
  const [lines, setLines] = useState<{ d: string; tree: boolean }[]>([]);
  const node = byId.get(id)!;
  const pick = (kind: string, side: 'in' | 'out') =>
    graph.edges
      .filter(e => e.kind === kind && (side === 'in' ? e.to === id || (e.both && e.from === id) : e.from === id || (e.both && e.to === id)))
      .map(e => byId.get(e.from === id ? e.to : e.from)!)
      .sort((a, b) => a.id.localeCompare(b.id));
  const group = (list: Node[], type: 'topic' | 'decision' | 'goal') => list.filter(n => (type === 'goal' ? n.type !== 'topic' && n.type !== 'decision' : n.type === type));
  const refIn = pick('ref', 'in');
  const refOut = pick('ref', 'out');
  const left = [
    { title: labels.parent, list: pick('parent', 'in'), tree: true },
    { title: labels.topicsIn, list: group(refIn, 'topic'), tree: false },
    { title: labels.decisionsIn, list: group(refIn, 'decision'), tree: false },
    { title: labels.goalsIn, list: group(refIn, 'goal'), tree: false },
  ].filter(s => s.list.length);
  const right = [
    { title: labels.children, list: pick('parent', 'out'), tree: true },
    { title: labels.topicsOut, list: group(refOut, 'topic'), tree: false },
    { title: labels.decisionsOut, list: group(refOut, 'decision'), tree: false },
    { title: labels.goalsOut, list: group(refOut, 'goal'), tree: false },
  ].filter(s => s.list.length);
  // 링크로 이어진 문서에는 같은 코드 선이 없다(서버가 두 문서 사이 선을 하나만 준다)
  const code = [...pick('code', 'in'), ...pick('code', 'out')];

  // 상자 높이는 글자가 접히는 데 따라 달라, 그린 뒤에 재서 선을 잇는다
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => {
      const base = el.getBoundingClientRect();
      const mid = el.querySelector('.ego-mid')!.getBoundingClientRect();
      const y = mid.top + mid.height / 2 - base.top;
      setLines([...el.querySelectorAll<HTMLElement>('.ego-item')].map(item => {
        const r = item.getBoundingClientRect();
        const before = r.left < mid.left;
        const x1 = (before ? r.right : r.left) - base.left;
        const x2 = (before ? mid.left : mid.right) - base.left;
        const y1 = r.top + r.height / 2 - base.top;
        const h = (x1 + x2) / 2;
        return { d: `M${x1},${y1} C${h},${y1} ${h},${y} ${x2},${y}`, tree: item.dataset.tree === 'true' };
      }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [graph, id]);

  const item = (n: Node, tree?: boolean) => (
    <a key={n.id} class={`ego-item${n.status !== 'accepted' ? ' pending' : ''}`} data-tree={tree} href={graphHref(n.id)} title={plain(n.title)}>
      <span class={`dot dot-${docTone(n.id)}`} /> <span class="doc-id">{n.id}</span>{' '}
      {plain(n.title)}
      {n.stale > 0 && <span class="chip chip-warn">{labels.stale(n.stale)}</span>}
    </a>
  );
  const side = (sections: typeof left, none: string) => (
    <div class="ego-side">
      {sections.length === 0 && <p class="muted small">{none}</p>}
      {sections.map(s => (
        <div key={s.title}>
          <h3>{s.title} <span class="count">{s.list.length}</span></h3>
          {s.list.map(n => item(n, s.tree))}
        </div>
      ))}
    </div>
  );
  return (
    <>
      <p class="muted small">{labels.hint}</p>
      <div class="ego" ref={box}>
        <svg aria-hidden="true">{lines.map((l, i) => <path key={i} d={l.d} class={l.tree ? 'tree' : ''} />)}</svg>
        {side(left, labels.noneIn)}
        <div class="ego-mid">
          <span class="doc-id"><span class={`dot dot-${docTone(id)}`} /> {id}</span>
          <strong>{plain(node.title)}</strong>
          {node.stale > 0 && <span class="chip chip-warn">{labels.stale(node.stale)}</span>}
          <a class="ghost-link" href={docHref(id)}>{labels.open}</a>
        </div>
        {side(right, labels.noneOut)}
      </div>
      {code.length > 0 && (
        <div class="ego-code">
          <h3>{labels.sameCode} <span class="count">{code.length}</span></h3>
          <p class="muted small">{labels.sameCodeHint}</p>
          <div class="ego-code-list">{code.sort((a, b) => a.id.localeCompare(b.id)).map(n => item(n))}</div>
        </div>
      )}
    </>
  );
}
