// 구조 탭의 관계 그래프. 의존성 없이 SVG와 간단한 힘 배치로 그린다.
// 노드는 주제·결정·목표, 선은 목차(parent)·본문 링크·같은 코드. 노드를 고르면 이웃만 강조하고 옆 칸에 열기 링크를 보여준다.
import { useMemo, useRef, useState } from 'preact/hooks';
import type { WikiGraph } from './api.ts';

interface Pos {
  x: number;
  y: number;
}

const RADIUS: Record<string, number> = { vision: 15, goal: 11, 'non-goal': 9, topic: 11, decision: 6 };
/** 처음 놓는 원의 반지름: 비전은 가운데, 목표·주제는 안쪽, 결정은 바깥 */
const RING: Record<string, number> = { vision: 0, goal: 90, 'non-goal': 120, topic: 170, decision: 300 };

/**
 * 힘 배치. 노드가 100개 안팎이라 매번 모든 쌍을 계산해도(O(n²)) 충분히 빠르다.
 * 같은 그래프면 같은 그림이 나오도록 무작위를 쓰지 않고 종류별 원 위에서 시작한다.
 */
function layout(graph: WikiGraph): Map<string, Pos> {
  const nodes = graph.nodes;
  const pos = new Map<string, Pos>();
  const byType = new Map<string, string[]>();
  for (const n of nodes) {
    if (!byType.has(n.type)) byType.set(n.type, []);
    byType.get(n.type)!.push(n.id);
  }
  for (const [type, ids] of byType) {
    const r = RING[type] ?? 240;
    ids.forEach((id, i) => {
      const a = (2 * Math.PI * i) / ids.length + (type === 'decision' ? 0.3 : 0);
      pos.set(id, { x: r * Math.cos(a), y: r * Math.sin(a) });
    });
  }
  const edges = graph.edges.filter(e => pos.has(e.from) && pos.has(e.to));
  const ids = nodes.map(n => n.id);
  const STEPS = 300;
  for (let step = 0; step < STEPS; step++) {
    const cool = 1 - step / STEPS;
    const force = new Map<string, Pos>(ids.map(id => [id, { x: 0, y: 0 }]));
    // 밀어내기는 가까운 쌍에만 건다. 멀리까지 걸면 선이 없는 노드(비전·목표)가 화면 밖으로 밀려나 그림이 작아진다.
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = pos.get(ids[i]!)!;
        const b = pos.get(ids[j]!)!;
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        let d = Math.sqrt(dx * dx + dy * dy);
        if (d > 260) continue;
        if (d < 0.5) {
          dx = (i % 7) - 3 || 1;
          dy = (j % 5) - 2 || 1;
          d = Math.sqrt(dx * dx + dy * dy);
        }
        const f = 1600 / (d * d);
        const fa = force.get(ids[i]!)!;
        const fb = force.get(ids[j]!)!;
        fa.x += (dx / d) * f * 10;
        fa.y += (dy / d) * f * 10;
        fb.x -= (dx / d) * f * 10;
        fb.y -= (dy / d) * f * 10;
      }
    }
    for (const e of edges) {
      const a = pos.get(e.from)!;
      const b = pos.get(e.to)!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const want = e.kind === 'parent' ? 70 : 100;
      const k = (e.kind === 'parent' ? 0.12 : e.kind === 'ref' ? 0.06 : 0.02) * (d - want);
      const fa = force.get(e.from)!;
      const fb = force.get(e.to)!;
      fa.x += (dx / d) * k;
      fa.y += (dy / d) * k;
      fb.x -= (dx / d) * k;
      fb.y -= (dy / d) * k;
    }
    for (const id of ids) {
      const p = pos.get(id)!;
      const f = force.get(id)!;
      // 가운데로 당겨 흩어지지 않게 한다
      f.x -= p.x * 0.03;
      f.y -= p.y * 0.03;
      const len = Math.sqrt(f.x * f.x + f.y * f.y) || 1;
      const max = 10 * cool + 0.3;
      p.x += (f.x / len) * Math.min(len, max);
      p.y += (f.y / len) * Math.min(len, max);
    }
  }
  return pos;
}

export interface GraphLabels {
  types: Record<string, string>;
  edges: Record<'parent' | 'ref' | 'code', string>;
  open: string;
  stale: (n: number) => string;
  hint: string;
}

export function GraphView({ graph, labels }: { graph: WikiGraph; labels: GraphLabels }) {
  const pos = useMemo(() => layout(graph), [graph]);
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
                {showLabel && <text y={r + 12} class="glabel">{n.title.length > 18 ? `${n.title.slice(0, 17)}…` : n.title}</text>}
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
