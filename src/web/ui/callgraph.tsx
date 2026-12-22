// 코드 화면의 호출 그래프: 가운데 심볼에서 왼쪽은 부르는 쪽, 오른쪽은 불리는 쪽. 노드를 펼치면 그 방향으로 한 단계씩 더한다.
// 그래프는 (펼친 노드, 받아 둔 이웃, 스위치)에서 매번 다시 만든다. 그래서 접으면 그 노드로만 닿던 노드가 함께 빠진다.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { get, type CallNeighbors, type CallNode } from './api.ts';
import { keyPress, useViewState } from './table.tsx';

export interface CallGraphLabels {
  expand: string;
  collapse: string;
  loading: string;
  failed: string;
  docs: (n: number) => string;
  more: (n: number) => string;
  edge: (from: string, to: string, lines: string, confirmed: boolean) => string;
}

export interface CallGraphFilters {
  /** 이름만 같은 연결(import로 확인되지 않음, 후보가 여럿)도 그린다 */
  unconfirmed: boolean;
  /** 함수가 아닌 심볼(타입 선언·상수·모듈)도 그린다 */
  other: boolean;
}

const BOX_W = 220;
const BOX_H = 56;
const COL = 300;
const ROW = 72;
const PAD = 24;

const idOf = (n: { path: string; symbol: string }) => `${n.path}#${n.symbol}`;
const enc = encodeURIComponent;
const codeHref = (n: CallNode) => `#/code/${n.path.split('/').map(enc).join('/')}#${enc(n.symbol)}`;
const shorten = (s: string, max = 28) => (s.length > max ? `…${s.slice(-(max - 1))}` : s);

interface GNode {
  node: CallNode;
  col: number;
  /** -1 부르는 쪽, 1 불리는 쪽, 0 가운데 */
  side: -1 | 0 | 1;
  /** 이 노드를 처음 그래프에 넣은 노드 (가운데는 null). 배치가 부모 높이에 맞춘다 */
  parent: string | null;
  /** 한도에 걸려 그리지 않은 이웃 수 (펼친 노드만) */
  more: number;
}

interface GEdge {
  /** 부르는 심볼 */
  from: string;
  /** 불리는 심볼 */
  to: string;
  lines: number[];
  confirmed: boolean;
}

function derive(center: string, cache: ReadonlyMap<string, CallNeighbors>, expanded: ReadonlySet<string>, f: CallGraphFilters) {
  const nodes = new Map<string, GNode>();
  const edges = new Map<string, GEdge>();
  const first = cache.get(center);
  if (!first) return { nodes: [], edges: [] };
  nodes.set(center, { node: first.center, col: 0, side: 0, parent: null, more: 0 });
  const queue = [center];
  while (queue.length) {
    const id = queue.shift()!;
    const g = nodes.get(id)!;
    const data = cache.get(id);
    if (!data || (id !== center && !expanded.has(id))) continue;
    for (const side of [-1, 1] as const) {
      if (g.side !== 0 && g.side !== side) continue;
      const links = side < 0 ? data.callers : data.callees;
      const more = side < 0 ? data.callersMore : data.calleesMore;
      // 확인된 것이 먼저 오므로, 받은 목록에 점선이 하나라도 있으면 한도로 빠진 것도 모두 점선이다. 점선을 숨긴 동안은 세지 않는다
      const left = (callable: boolean) => f.unconfirmed || !links.some(l => l.node.callable === callable && !l.confirmed);
      g.more += (left(true) ? more.callable : 0) + (f.other && left(false) ? more.other : 0);
      for (const l of links) {
        if ((!l.confirmed && !f.unconfirmed) || (!l.node.callable && !f.other)) continue;
        const other = idOf(l.node);
        const [from, to] = side < 0 ? [other, id] : [id, other];
        if (!edges.has(`${from}>${to}`)) edges.set(`${from}>${to}`, { from, to, lines: l.lines, confirmed: l.confirmed });
        if (nodes.has(other)) continue;
        nodes.set(other, { node: l.node, col: g.col + side, side, parent: id, more: 0 });
        queue.push(other);
      }
    }
  }
  return { nodes: [...nodes.values()], edges: [...edges.values()] };
}

/**
 * 가운데를 맨 위에 두고, 각 열은 넣은 순서(너비 우선이라 같은 부모의 이웃이 붙어 있다)대로 부모 높이부터 아래로 쌓는다.
 * 이웃이 많아도 가운데가 첫 화면에 보이고, 펼친 이웃은 펼친 노드 옆에서 시작한다
 */
function layout(nodes: readonly GNode[]) {
  const cols = new Map<number, GNode[]>();
  for (const n of nodes) cols.set(n.col, [...(cols.get(n.col) ?? []), n]);
  const minCol = Math.min(0, ...cols.keys());
  const maxCol = Math.max(0, ...cols.keys());
  const y = new Map<string, number>();
  // 부모가 먼저 놓이도록 가운데에서 가까운 열부터
  for (const col of [...cols.keys()].sort((a, b) => Math.abs(a) - Math.abs(b))) {
    let next = 0;
    for (const n of cols.get(col)!) {
      const at = Math.max(next, n.parent ? (y.get(n.parent) ?? 0) : 0);
      y.set(idOf(n.node), at);
      next = at + ROW;
    }
  }
  const pos = new Map<string, { x: number; y: number }>();
  for (const n of nodes) pos.set(idOf(n.node), { x: (n.col - minCol) * COL + BOX_W / 2 + PAD, y: y.get(idOf(n.node))! + BOX_H / 2 + PAD });
  const bottom = Math.max(0, ...y.values());
  return { pos, minCol, width: (maxCol - minCol) * COL + BOX_W + PAD * 2, height: bottom + BOX_H + PAD * 2 };
}

export function CallGraphView({ initial, filters, labels }: { initial: CallNeighbors; filters: CallGraphFilters; labels: CallGraphLabels }) {
  const center = idOf(initial.center);
  const [cache, setCache] = useState<ReadonlyMap<string, CallNeighbors>>(() => new Map([[center, initial]]));
  // 펼친 노드는 방문 기록에 적어, 노드를 눌러 코드를 보고 뒤로 와도 그대로다 (DEC-052)
  const [opened, setOpened] = useViewState<string[]>(`calls.expanded.${center}`, []);
  const expanded = useMemo<ReadonlySet<string>>(() => new Set(opened), [opened]);
  const setExpanded = (f: (s: ReadonlySet<string>) => ReadonlySet<string>) => setOpened(prev => [...f(new Set(prev))]);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const [picked, setPicked] = useState<string | null>(null);
  const { nodes, edges } = useMemo(() => derive(center, cache, expanded, filters), [center, cache, expanded, filters]);
  const { pos, minCol, width, height } = useMemo(() => layout(nodes), [nodes]);
  // 왼쪽(부르는 쪽)에 열이 늘거나 줄면 그림 전체가 옆으로 밀린다. 보던 자리가 그대로 보이게 가로 스크롤을 같은 만큼 옮긴다
  const box = useRef<HTMLDivElement>(null);
  const lastMinCol = useRef(minCol);
  // 상자가 그림보다 좁으면(심볼 옆 상세 칸 등) 처음에 가운데 심볼이 상자 가운데에 오게 가로로 옮겨 둔다
  useLayoutEffect(() => {
    const el = box.current;
    const mid = pos.get(center);
    if (el && mid && el.clientWidth < width) el.scrollLeft = Math.max(0, mid.x - el.clientWidth / 2);
  }, []);
  useLayoutEffect(() => {
    if (box.current && lastMinCol.current !== minCol) box.current.scrollLeft += (lastMinCol.current - minCol) * COL;
    lastMinCol.current = minCol;
  }, [minCol]);
  // 코드가 바뀌어 가운데가 새로 왔거나 뒤로 와서 다시 만들어졌으면, 펼쳐 둔 노드의 이웃도 다시 받는다
  useEffect(() => {
    setCache(c => new Map([...[...c].filter(([id]) => expanded.has(id)), [center, initial]]));
    for (const id of expanded) if (id !== center) fetchNode(id);
  }, [initial]);
  const byId = new Map(nodes.map(n => [idOf(n.node), n]));

  const toggle = (n: CallNode) => {
    const id = idOf(n);
    if (expanded.has(id)) {
      setExpanded(s => new Set([...s].filter(x => x !== id)));
      return;
    }
    setExpanded(s => new Set([...s, id]));
    if (cache.has(id) || pending.has(id)) return;
    fetchNode(id);
  };
  const fetchNode = (id: string) => {
    const at = id.indexOf('#');
    setPending(s => new Set([...s, id]));
    setFailed(s => new Set([...s].filter(x => x !== id)));
    get<CallNeighbors>(`call-graph?path=${enc(id.slice(0, at))}&symbol=${enc(id.slice(at + 1))}`)
      .then(data => setCache(c => new Map([...c, [id, data]])))
      .catch(() => {
        setFailed(s => new Set([...s, id]));
        setExpanded(s => new Set([...s].filter(x => x !== id)));
      })
      .finally(() => setPending(s => new Set([...s].filter(x => x !== id))));
  };

  const near = (id: string) => !picked || id === picked || edges.some(e => (e.from === picked && e.to === id) || (e.to === picked && e.from === id));
  const name = (n: CallNode) => n.term ?? n.symbol;
  // 보이는 이름이 겹치면(다른 파일의 같은 이름) 아랫줄에 파일 이름을 붙여 구분한다
  const seen = new Map<string, number>();
  for (const g of nodes) seen.set(name(g.node), (seen.get(name(g.node)) ?? 0) + 1);
  const sub = (n: CallNode) => {
    const file = (seen.get(name(n)) ?? 0) > 1 ? n.path.slice(n.path.lastIndexOf('/') + 1) : '';
    return [n.term ? n.symbol : '', file].filter(Boolean).join(' · ');
  };
  return (
    <div class="call-graph" ref={box}>
      <svg viewBox={`0 0 ${width} ${height}`} style={{ width: `${width}px`, height: `${height}px` }} role="group">
        <defs>
          <marker id="cg-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" class="dg-arrowhead" />
          </marker>
        </defs>
        {edges.map(e => {
          const a = pos.get(e.from);
          const b = pos.get(e.to);
          if (!a || !b) return null;
          const x1 = a.x + BOX_W / 2;
          const x2 = b.x - BOX_W / 2;
          const bend = Math.max(40, Math.abs(x2 - x1) / 2);
          const lit = picked !== null && (e.from === picked || e.to === picked);
          return (
            <path
              key={`${e.from}>${e.to}`}
              d={`M${x1},${a.y} C${x1 + bend},${a.y} ${x2 - bend},${b.y} ${x2},${b.y}`}
              class={`cg-edge${e.confirmed ? '' : ' unconfirmed'}${lit ? ' lit' : ''}${picked && !lit ? ' faded' : ''}`}
              marker-end="url(#cg-arrow)"
            >
              <title>{labels.edge(name(byId.get(e.from)!.node), name(byId.get(e.to)!.node), e.lines.join(', '), e.confirmed)}</title>
            </path>
          );
        })}
        {nodes.map(g => {
          const n = g.node;
          const id = idOf(n);
          const p = pos.get(id)!;
          const open = expanded.has(id);
          const busy = pending.has(id);
          // 펼치기 단추는 그 노드가 뻗는 쪽(부르는 쪽은 왼쪽, 불리는 쪽은 오른쪽)에 둔다. 가운데는 늘 펼쳐져 있다
          // 아래에 결정 줄이 없는 상자는 글자를 가운데로 내린다
          const drop = n.docs.length > 0 || g.more > 0 ? 0 : 6;
          const knobX = g.side < 0 ? -BOX_W / 2 : BOX_W / 2;
          return (
            <g key={id} class={`cg-node${g.side === 0 ? ' center' : ''}${n.callable ? '' : ' other'}${picked === id ? ' on' : ''}${near(id) ? '' : ' faded'}`} transform={`translate(${p.x},${p.y})`}>
              <title>{`${n.path}#${n.symbol} (${n.kind})${n.docs.length ? `\n${n.docs.join(', ')}` : ''}`}</title>
              <rect x={-BOX_W / 2} y={-BOX_H / 2} width={BOX_W} height={BOX_H} rx="6" onClick={() => setPicked(v => (v === id ? null : id))} />
              <a href={codeHref(n)}>
                <text y={(sub(n) ? -9 : -2) + drop} text-anchor="middle" class={n.term ? 'cg-term' : 'cg-code'}>{shorten(name(n), n.term ? 20 : 28)}</text>
              </a>
              {sub(n) && <text y={7 + drop} text-anchor="middle" class="cg-sub">{shorten(sub(n), 34)}</text>}
              {n.docs.length > 0 && <text y="21" text-anchor="middle" class="cg-docs">{labels.docs(n.docs.length)}{g.more ? ` · ${labels.more(g.more)}` : ''}</text>}
              {!n.docs.length && g.more > 0 && <text y="21" text-anchor="middle" class="cg-docs">{labels.more(g.more)}</text>}
              {g.side !== 0 && (
                <g class={`cg-knob${failed.has(id) ? ' failed' : ''}`} transform={`translate(${knobX},0)`} onClick={() => toggle(n)} {...keyPress(() => toggle(n))} role="button" aria-expanded={open}>
                  <title>{busy ? labels.loading : failed.has(id) ? labels.failed : open ? labels.collapse : labels.expand}</title>
                  <circle r="13" class="cg-hit" />
                  <circle r="9" />
                  <text y="4" text-anchor="middle">{busy ? '…' : open ? '−' : '+'}</text>
                </g>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}
