// 구조 탭의 디렉터리 의존 그래프. 쓰는 쪽을 위, 쓰이는 쪽을 아래에 두는 층 배치를 SVG로 그린다(의존성 없음).
// 순환은 깊이 우선 탐색의 되돌아가는 선으로 끊어 층을 정하고, 그 선은 점선으로 보인다(설계상 눈여겨볼 곳).
import { useMemo, useState } from 'preact/hooks';
import type { DirGraph } from './api.ts';

export interface DirGraphLabels {
  files: (n: number) => string;
  /** 연결 하나의 크기: 쓰는 쪽 파일 수와 파일 쌍 수 */
  count: (files: number, links: number) => string;
  uses: string;
  usedBy: string;
  open: string;
  cycleHint: string;
  root: string;
}

interface Placed {
  x: number;
  y: number;
}

const BOX_W = 168;
const BOX_H = 40;
const COL = 190;
const ROW = 120;
/** 한 줄에 놓는 상자 수. 한 층이 이보다 많으면 여러 줄로 접는다(옆으로 길어져 글자가 작아지지 않게) */
const PER_ROW = 4;
/** 같은 층 안에서 접힌 줄 사이 간격 */
const SUB_ROW = 62;
/** 층마다 순서를 다듬는 횟수 (위→아래, 아래→위 번갈아) */
const SWEEPS = 6;

/** 순환을 만드는 선(깊이 우선 탐색에서 스택 위 노드로 돌아가는 선)을 찾는다 */
function backEdges(ids: string[], out: Map<string, string[]>): Set<string> {
  const state = new Map<string, 1 | 2>();
  const back = new Set<string>();
  const visit = (n: string) => {
    state.set(n, 1);
    for (const m of out.get(n) ?? []) {
      if (state.get(m) === 1) back.add(`${n}>${m}`);
      else if (!state.has(m)) visit(m);
    }
    state.set(n, 2);
  };
  for (const id of ids) if (!state.has(id)) visit(id);
  return back;
}

function layout(graph: Pick<DirGraph, 'nodes' | 'edges'>): { pos: Map<string, Placed>; back: Set<string>; width: number; height: number } {
  const ids = graph.nodes.map(n => n.dir);
  const out = new Map<string, string[]>(ids.map(id => [id, []]));
  for (const e of graph.edges) out.get(e.from)?.push(e.to);
  const back = backEdges(ids, out);
  const forward = graph.edges.filter(e => !back.has(`${e.from}>${e.to}`) && out.has(e.to));
  // 층: 위에서부터 가장 긴 경로. 쓰는 쪽이 항상 쓰이는 쪽보다 위에 온다
  const indeg = new Map(ids.map(id => [id, 0]));
  for (const e of forward) indeg.set(e.to, indeg.get(e.to)! + 1);
  const layer = new Map(ids.map(id => [id, 0]));
  const queue = ids.filter(id => indeg.get(id) === 0);
  while (queue.length) {
    const n = queue.shift()!;
    for (const e of forward.filter(f => f.from === n)) {
      layer.set(e.to, Math.max(layer.get(e.to)!, layer.get(n)! + 1));
      indeg.set(e.to, indeg.get(e.to)! - 1);
      if (indeg.get(e.to) === 0) queue.push(e.to);
    }
  }
  const layers: string[][] = [];
  for (const id of ids) (layers[layer.get(id)!] ??= []).push(id);
  // 층 안 순서: 이웃 층에서의 평균 위치(무게중심)로 정렬해 선이 덜 엇갈리게 한다
  const index = new Map<string, number>();
  const reindex = () => layers.forEach(l => l.forEach((id, i) => index.set(id, i - (l.length - 1) / 2)));
  reindex();
  for (let s = 0; s < SWEEPS; s++) {
    const down = s % 2 === 0;
    for (const l of down ? layers.slice(1) : layers.slice(0, -1).reverse()) {
      const center = (id: string) => {
        const near = forward.filter(e => (down ? e.to === id : e.from === id)).map(e => index.get(down ? e.from : e.to)!);
        return near.length ? near.reduce((a, b) => a + b, 0) / near.length : index.get(id)!;
      };
      l.sort((a, b) => center(a) - center(b) || a.localeCompare(b));
      reindex();
    }
  }
  const pos = new Map<string, Placed>();
  const widest = Math.min(PER_ROW, Math.max(1, ...layers.map(l => l.length)));
  let y = 0;
  for (const l of layers) {
    for (let start = 0; start < l.length; start += PER_ROW) {
      const row = l.slice(start, start + PER_ROW);
      row.forEach((id, i) => pos.set(id, { x: (i - (row.length - 1) / 2) * COL, y }));
      y += start + PER_ROW < l.length ? SUB_ROW : ROW;
    }
  }
  return { pos, back, width: widest * COL, height: y };
}

/** 긴 경로는 앞을 줄여 끝(가장 구체적인 부분)이 보이게 한다 */
const shorten = (dir: string, max = 22) => (dir.length > max ? `…${dir.slice(dir.length - max + 1)}` : dir);

/** 노드 id는 디렉터리 경로다. 패키지 그래프처럼 id가 경로가 아니면 nameOf로 보일 이름을 준다 */
export function DirGraphView({ graph, labels, hrefOf, nameOf }: { graph: Pick<DirGraph, 'nodes' | 'edges'>; labels: DirGraphLabels; hrefOf: (dir: string) => string; nameOf?: (id: string) => string }) {
  const { pos, back, width, height } = useMemo(() => layout(graph), [graph]);
  const name = (id: string) => (nameOf ? nameOf(id) : id || labels.root);
  const [picked, setPicked] = useState<string | null>(null);
  const sizes = new Map(graph.nodes.map(n => [n.dir, n.files]));
  const near = (dir: string) => !picked || dir === picked || graph.edges.some(e => (e.from === picked && e.to === dir) || (e.to === picked && e.from === dir));
  const pad = 20;
  const vb = `${-width / 2 - pad} ${-BOX_H / 2 - pad} ${width + pad * 2} ${height - ROW + BOX_H + pad * 2}`;
  const uses = picked ? graph.edges.filter(e => e.from === picked) : [];
  const usedBy = picked ? graph.edges.filter(e => e.to === picked) : [];
  return (
    <div class="dir-graph">
      {back.size > 0 && <p class="muted small">{labels.cycleHint}</p>}
      <div class="dir-graph-body">
        <svg viewBox={vb} style={{ width: `${width + pad * 2}px` }} role="img">
          <defs>
            <marker id="dg-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" class="dg-arrowhead" />
            </marker>
          </defs>
          {graph.edges.map(e => {
            const a = pos.get(e.from);
            const b = pos.get(e.to);
            if (!a || !b) return null;
            const cyc = back.has(`${e.from}>${e.to}`);
            const lit = picked !== null && (e.from === picked || e.to === picked);
            const y1 = a.y + (cyc ? -BOX_H / 2 : BOX_H / 2);
            const y2 = b.y + (cyc ? BOX_H / 2 : -BOX_H / 2);
            const bend = cyc ? -60 : 50;
            return (
              <path
                key={`${e.from}>${e.to}`}
                d={`M${a.x},${y1} C${a.x},${y1 + bend} ${b.x},${y2 - bend} ${b.x},${y2}`}
                class={`dg-edge${cyc ? ' cycle' : ''}${lit ? ' lit' : ''}${picked && !lit ? ' faded' : ''}`}
                stroke-width={Math.min(6, 1 + Math.log2(e.links))}
                marker-end="url(#dg-arrow)"
              >
                <title>{`${name(e.from)} → ${name(e.to)} · ${labels.count(e.files, e.links)}`}</title>
              </path>
            );
          })}
          {graph.nodes.map(n => {
            const p = pos.get(n.dir)!;
            return (
              <g
                key={n.dir}
                class={`dg-node${picked === n.dir ? ' on' : ''}${near(n.dir) ? '' : ' faded'}`}
                transform={`translate(${p.x},${p.y})`}
                onClick={() => setPicked(v => (v === n.dir ? null : n.dir))}
              >
                <title>{name(n.dir)}</title>
                <rect x={-BOX_W / 2} y={-BOX_H / 2} width={BOX_W} height={BOX_H} rx="6" />
                <text y="-3" text-anchor="middle" class="dg-name">{shorten(name(n.dir))}</text>
                <text y="13" text-anchor="middle" class="dg-files">{labels.files(n.files)}</text>
              </g>
            );
          })}
        </svg>
        {picked !== null && (
          <aside class="dir-graph-side">
            <p>
              <strong><code>{name(picked)}</code></strong> <span class="muted small">{labels.files(sizes.get(picked) ?? 0)}</span>
            </p>
            <p class="small"><a href={hrefOf(picked)}>{labels.open}</a></p>
            {[{ title: labels.uses, list: uses, other: (e: DirGraph['edges'][number]) => e.to }, { title: labels.usedBy, list: usedBy, other: (e: DirGraph['edges'][number]) => e.from }].map(g => (
              <div key={g.title}>
                <h3>{g.title} <span class="count">{g.list.length}</span></h3>
                <ul class="plain dep-list">
                  {g.list.map(e => (
                    <li key={g.other(e)}>
                      <button type="button" class="ghost-link" onClick={() => setPicked(g.other(e))}><code>{name(g.other(e))}</code></button>{' '}
                      <span class="muted small">{labels.count(e.files, e.links)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </aside>
        )}
      </div>
    </div>
  );
}
