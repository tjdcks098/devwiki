// 구조 탭의 관계 그래프. 의존성 없이 SVG로 그린다.
// 노드는 주제·결정·목표, 선은 목차(parent)·본문 링크·같은 코드. 트리 배치(위에서 아래로)이고, 같은 코드 선은 노드를 골랐을 때만 그린다.
// 노드를 고르면 이웃만 강조하고 옆 칸에 열기 링크를 보여준다.
import { useMemo, useRef, useState } from 'preact/hooks';
import type { WikiGraph } from './api.ts';

interface Pos {
  x: number;
  y: number;
}

const RADIUS: Record<string, number> = { vision: 15, goal: 11, 'non-goal': 9, topic: 11, decision: 6 };

/** 트리 배치의 간격 */
const SLOT = 130;
const ROW = 90;
const LEAF_GAP = 34;
/** 주제 아래 결정 묶음의 열 수 */
const GROUP_COLS = 3;
/** 이름표 글자 수. 한 칸(SLOT) 안에 들어가게 자른다. 전체 제목은 고르면 옆 칸에 보인다 */
const LABEL_MAX = 11;

/**
 * 트리 배치: 맨 위 비전, 그 아래 목표·비목표, 가운데 주제 목차(parent) 트리, 맨 아래 결정과 그 밖의 문서.
 * 주제는 잎마다 칸 하나를 주고 부모를 자식들 가운데에 둔다(깔끔한 트리). 결정은 자기를 링크한 첫 주제 아래쪽 순서로
 * 늘어놓고 폭을 넘으면 다음 줄로 접는다. 같은 그래프면 같은 그림이 나오도록 무작위를 쓰지 않는다.
 */
function layout(graph: WikiGraph): { pos: Map<string, Pos>; primary: Set<string> } {
  const pos = new Map<string, Pos>();
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const isTopic = (id: string) => byId.get(id)?.type === 'topic';
  const children = new Map<string, string[]>();
  const hasParent = new Set<string>();
  for (const e of graph.edges) {
    if (e.kind !== 'parent' || !isTopic(e.from) || !isTopic(e.to)) continue;
    (children.get(e.from) ?? children.set(e.from, []).get(e.from)!).push(e.to);
    hasParent.add(e.to);
  }
  for (const list of children.values()) list.sort();
  const roots = graph.nodes.filter(n => n.type === 'topic' && !hasParent.has(n.id)).map(n => n.id).sort();

  // 주제 트리: 잎은 왼쪽부터 칸을 차지하고, 부모는 첫·끝 자식의 가운데
  let slot = 0;
  let deepest = -1;
  const order: string[] = [];
  const place = (id: string, depth: number, seen: Set<string>): number => {
    seen.add(id);
    order.push(id);
    deepest = Math.max(deepest, depth);
    const kids = (children.get(id) ?? []).filter(k => !seen.has(k));
    const xs = kids.map(k => place(k, depth + 1, seen));
    const x = xs.length ? (xs[0]! + xs[xs.length - 1]!) / 2 : slot++ * SLOT;
    pos.set(id, { x, y: (2 + depth) * ROW });
    return x;
  };
  const seen = new Set<string>();
  for (const r of roots) place(r, 0, seen);
  const width = Math.max(1, slot, graph.nodes.filter(n => n.type === 'goal' || n.type === 'non-goal').length) * SLOT;
  const mid = ((slot - 1) * SLOT) / 2;

  // 위 두 줄: 비전, 목표·비목표 (트리 폭 가운데에 맞춘다)
  const row = (ids: string[], y: number) => ids.forEach((id, i) => pos.set(id, { x: mid + (i - (ids.length - 1) / 2) * SLOT, y }));
  row(graph.nodes.filter(n => n.type === 'vision').map(n => n.id), 0);
  row(graph.nodes.filter(n => n.type === 'goal' || n.type === 'non-goal').map(n => n.id), ROW);

  // 맨 아래: 나머지 문서. 자기를 링크한 첫 주제(트리 순서)의 x로 정렬해 그 주제 아래쪽에 오게 한다
  const rank = new Map(order.map((id, i) => [id, i]));
  // 집: 이 문서를 링크한 주제 중 가장 깊은(구체적인) 것. 최상위 주제는 거의 모든 결정을 링크해 한쪽에 몰리기 때문이다
  const home = (id: string) => {
    const from = graph.edges.filter(e => e.to === id && e.kind === 'ref' && pos.has(e.from) && isTopic(e.from)).map(e => e.from);
    if (from.length === 0) return Infinity;
    from.sort((a, b) => pos.get(b)!.y - pos.get(a)!.y || rank.get(a)! - rank.get(b)!);
    return rank.get(from[0]!)!;
  };
  // 아래 줄 문서마다 기본으로 그리는 선은 첫 주제에서 오는 링크 하나다. 나머지는 노드를 골랐을 때 그린다
  const primary = new Set<string>();
  const rest = graph.nodes.filter(n => !pos.has(n.id)).map(n => ({ id: n.id, h: home(n.id) }));
  const homeX = (h: number) => (h === Infinity ? Infinity : pos.get(order[h]!)!.x);
  rest.sort((a, b) => homeX(a.h) - homeX(b.h) || a.h - b.h || a.id.localeCompare(b.id));
  for (const r of rest) if (r.h !== Infinity) primary.add(`${order[r.h]}|${r.id}`);
  // 주제마다 그 아래에 자기 결정 묶음(최대 3열)을 쌓는다. 묶음이 겹치면 오른쪽으로 민다. 주제가 없는 문서는 맨 오른쪽 묶음
  const top = (2 + deepest + 1) * ROW;
  const groups: { x: number; h: number; ids: string[] }[] = [];
  for (const r of rest) {
    const x = homeX(r.h);
    const g = groups.at(-1);
    if (g && g.x === x && g.h === r.h) g.ids.push(r.id);
    else groups.push({ x, h: r.h, ids: [r.id] });
  }
  let cursor = -Infinity;
  for (const g of groups) {
    const cols = Math.min(GROUP_COLS, g.ids.length);
    const w = cols * LEAF_GAP;
    const want = g.x === Infinity ? cursor + LEAF_GAP : g.x - w / 2;
    const left = Math.max(want, cursor + LEAF_GAP * 0.6);
    g.ids.forEach((id, i) => pos.set(id, { x: left + ((i % cols) + 0.5) * LEAF_GAP, y: top + Math.floor(i / cols) * LEAF_GAP }));
    cursor = left + w;
  }
  return { pos, primary };
}

export interface GraphLabels {
  types: Record<string, string>;
  edges: Record<'parent' | 'ref' | 'code', string>;
  open: string;
  stale: (n: number) => string;
  hint: string;
}

export function GraphView({ graph, labels }: { graph: WikiGraph; labels: GraphLabels }) {
  const { pos, primary } = useMemo(() => layout(graph), [graph]);
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const drag = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null);
  const svg = useRef<SVGSVGElement>(null);

  const bounds = useMemo(() => {
    const xs = [...pos.values()].map(p => p.x);
    const ys = [...pos.values()].map(p => p.y);
    const pad = 60;
    const minX = Math.min(0, ...xs) - pad;
    const minY = Math.min(0, ...ys) - pad;
    return { x: minX, y: minY, w: Math.max(0, ...xs) + pad - minX, h: Math.max(0, ...ys) + pad - minY };
  }, [pos]);
  const vb = view ?? bounds;

  const neighbors = useMemo(() => {
    if (!selected) return null;
    const set = new Set([selected]);
    for (const e of graph.edges) {
      if (e.from === selected) set.add(e.to);
      if (e.to === selected) set.add(e.from);
    }
    return set;
  }, [selected, graph]);

  const toSvg = (clientX: number, clientY: number) => {
    const rect = svg.current!.getBoundingClientRect();
    return { x: vb.x + ((clientX - rect.left) / rect.width) * vb.w, y: vb.y + ((clientY - rect.top) / rect.height) * vb.h };
  };

  const picked = selected ? graph.nodes.find(n => n.id === selected) : undefined;
  const open = (id: string) => { location.hash = `#/docs/${encodeURIComponent(id)}`; };
  const types = [...new Set(graph.nodes.map(n => n.type))];
  const byType = useMemo(() => new Map(graph.nodes.map(n => [n.id, n.type])), [graph]);

  return (
    <div class="graph">
      <div class="graph-legend small">
        {types.map(type => (
          <span key={type}><svg width="14" height="14"><circle cx="7" cy="7" r="5" class={`gnode gnode-${type}`} /></svg> {labels.types[type] ?? type}</span>
        ))}
        <span><svg width="22" height="8"><line x1="0" y1="4" x2="22" y2="4" class="gedge gedge-parent" /></svg> {labels.edges.parent}</span>
        <span><svg width="22" height="8"><line x1="0" y1="4" x2="22" y2="4" class="gedge gedge-ref" /></svg> {labels.edges.ref}</span>
        <span><svg width="22" height="8"><line x1="0" y1="4" x2="22" y2="4" class="gedge gedge-code" /></svg> {labels.edges.code}</span>
        <span class="muted">{labels.hint}</span>
      </div>
      <div class="graph-body">
        <svg
          ref={svg}
          class="graph-canvas"
          viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`}
          onWheel={e => {
            e.preventDefault();
            const p = toSvg(e.clientX, e.clientY);
            const k = e.deltaY > 0 ? 1.15 : 1 / 1.15;
            setView({ x: p.x - (p.x - vb.x) * k, y: p.y - (p.y - vb.y) * k, w: vb.w * k, h: vb.h * k });
          }}
          onPointerDown={e => {
            if ((e.target as Element).closest('.gnode-g')) return;
            drag.current = { x: e.clientX, y: e.clientY, vx: vb.x, vy: vb.y };
            (e.currentTarget as SVGSVGElement).setPointerCapture(e.pointerId);
          }}
          onPointerMove={e => {
            const d = drag.current;
            if (!d) return;
            const rect = svg.current!.getBoundingClientRect();
            setView({ x: d.vx - ((e.clientX - d.x) / rect.width) * vb.w, y: d.vy - ((e.clientY - d.y) / rect.height) * vb.h, w: vb.w, h: vb.h });
          }}
          onPointerUp={e => {
            const d = drag.current;
            drag.current = null;
            // 끌지 않고 빈 곳을 누르면 고른 것을 푼다
            if (d && Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) < 4) setSelected(null);
          }}
        >
          {graph.edges.map(e => {
            const a = pos.get(e.from);
            const b = pos.get(e.to);
            if (!a || !b) return null;
            const dim = neighbors && !(neighbors.has(e.from) && neighbors.has(e.to));
            // 같은 코드 선은 결정끼리 가로로 얽혀 트리를 가린다. 고른 노드의 것만 그린다
            if (e.kind === 'code' && (!neighbors || dim)) return null;
            // 결정으로 가는 링크는 기본으로 첫 주제 것만 (여러 주제가 같은 결정을 끌어와 선이 엉키기 때문)
            if (e.kind === 'ref' && !neighbors && byType.get(e.to) !== 'topic' && byType.get(e.from) === 'topic' && !primary.has(`${e.from}|${e.to}`)) return null;
            return <line key={`${e.from}|${e.to}`} x1={a.x} y1={a.y} x2={b.x} y2={b.y} class={`gedge gedge-${e.kind} ${dim ? 'dim' : ''}`} />;
          })}
          {graph.nodes.map(n => {
            const p = pos.get(n.id)!;
            const r = RADIUS[n.type] ?? 7;
            const dim = neighbors && !neighbors.has(n.id);
            const showLabel = n.type !== 'decision' || (neighbors?.has(n.id) ?? false);
            return (
              <g
                key={n.id}
                class={`gnode-g ${dim ? 'dim' : ''}`}
                transform={`translate(${p.x},${p.y})`}
                // 키보드로도 쓴다: Tab으로 옮기고 Enter·Space로 고르며, 고른 노드에서 한 번 더 누르면 연다.
                // SVG 요소에는 tabIndex prop이 그대로 "tabIndex" 속성으로 붙어 무시되므로 소문자 속성을 직접 단다
                ref={el => el?.setAttribute('tabindex', '0')}
                role="button"
                aria-label={`${n.id} ${n.title}`}
                aria-pressed={n.id === selected}
                onClick={() => setSelected(n.id === selected ? null : n.id)}
                onDblClick={() => open(n.id)}
                onKeyDown={e => {
                  if (e.key !== 'Enter' && e.key !== ' ') return;
                  e.preventDefault();
                  if (n.id === selected) open(n.id);
                  else setSelected(n.id);
                }}
              >
                <title>{`${n.id} ${n.title}`}</title>
                {n.stale > 0 && <circle r={r + 4} class="gnode-stale" />}
                <circle r={r} class={`gnode gnode-${n.type} ${n.status !== 'accepted' ? 'gnode-pending' : ''} ${n.id === selected ? 'gnode-selected' : ''}`} />
                {showLabel && <text y={r + 12} class="glabel">{n.title.length > LABEL_MAX ? `${n.title.slice(0, LABEL_MAX - 1)}…` : n.title}</text>}
              </g>
            );
          })}
        </svg>
        {picked && (
          <aside class="graph-panel card">
            <div class="doc-id">{picked.id}</div>
            <strong>{picked.title}</strong>
            {picked.stale > 0 && <div class="small warn-text">{labels.stale(picked.stale)}</div>}
            <div><a class="ghost-link" href={`#/docs/${encodeURIComponent(picked.id)}`}>{labels.open} →</a></div>
          </aside>
        )}
      </div>
    </div>
  );
}
