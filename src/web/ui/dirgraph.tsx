// 구조 탭의 의존 보기 둘. 디렉터리 의존은 표(DirMatrix)로, 패키지 의존은 층 배치 그림(DirGraphView)으로 보인다.
// 그림은 쓰는 쪽을 위, 쓰이는 쪽을 아래에 둔다(의존성 없는 SVG). 순환은 깊이 우선 탐색의 되돌아가는 선으로 끊어 층을 정하고, 그 선은 점선으로 보인다(설계상 눈여겨볼 곳).
import type { ComponentChildren } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import type { DirGraph } from './api.ts';
import { keyPress, useViewState } from './table.tsx';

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

/** 고른 것이 쓰는·쓰이는 목록. 목록에서 누르면 그것으로 옮긴다 */
function DepSide({ edges, picked, files, name, labels, href, pick }: {
  edges: DirGraph['edges'];
  picked: string;
  files: number;
  name: (id: string) => string;
  labels: Pick<DirGraphLabels, 'files' | 'count' | 'uses' | 'usedBy' | 'open'> & { mutual?: string };
  href: string;
  pick: (id: string) => void;
}) {
  const lists = [
    { title: labels.uses, list: edges.filter(e => e.from === picked), other: (e: DirGraph['edges'][number]) => e.to },
    { title: labels.usedBy, list: edges.filter(e => e.to === picked), other: (e: DirGraph['edges'][number]) => e.from },
  ];
  const mutual = (e: DirGraph['edges'][number]) => edges.some(x => x.from === e.to && x.to === e.from);
  return (
    <aside class="dir-graph-side">
      <p>
        <strong><code>{name(picked)}</code></strong> <span class="muted small">{labels.files(files)}</span>
      </p>
      <p class="small"><a href={href}>{labels.open}</a></p>
      <div class="dep-sides">
        {lists.map(g => (
          <div key={g.title}>
            <h3>{g.title} <span class="count">{g.list.length}</span></h3>
            <ul class="plain dep-list">
              {g.list.map(e => (
                <li key={g.other(e)}>
                  <button type="button" class="ghost-link" onClick={() => pick(g.other(e))}><code>{name(g.other(e))}</code></button>{' '}
                  <span class="muted small">{labels.count(e.files, e.links)}</span>
                  {labels.mutual && mutual(e) && <span class="small danger-text"> {labels.mutual}</span>}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </aside>
  );
}

/** 시험 코드만 담는 폴더 이름. 시험은 거의 모든 폴더를 써서 표를 채우므로 처음에는 뺀다 */
const TEST_DIR = /(^|\/)(tests?|__tests__|specs?|e2e)(\/|$)/i;
/** 연결이 가장 많은 칸의 배경 진하기(%). 어두운 화면에서도 숫자 대비가 4.5를 넘는 값이다 */
const HEAT_MIN = 10;
const HEAT_SPAN = 32;

/**
 * 줄 순서: 남은 것 가운데 덜 쓰이는 폴더부터 놓는다. 쓰는 쪽이 위, 쓰이는 쪽이 아래로 가서 정상적인 의존은 대각선 위쪽에 모이고,
 * 아래쪽 칸은 거꾸로 거는 의존이 된다. 같으면 더 많이 쓰는 쪽, 이름 순이라 늘 같은 순서가 나온다.
 */
function matrixOrder(dirs: string[], links: (from: string, to: string) => number): string[] {
  const sorted = [...dirs].sort();
  // 남은 폴더들 사이의 연결 수. 하나를 놓을 때마다 그 폴더의 몫만 뺀다 (처음부터 다시 더하면 폴더 수백 개에서 화면이 몇 초 멈춘다)
  const left = sorted.map(d => ({ d, used: sorted.reduce((n, o) => n + links(o, d), 0), uses: sorted.reduce((n, o) => n + links(d, o), 0) }));
  const order: string[] = [];
  while (left.length) {
    const first = left.reduce((x, y) => (y.used < x.used || (y.used === x.used && y.uses > x.uses) ? y : x));
    order.push(first.d);
    left.splice(left.indexOf(first), 1);
    for (const x of left) {
      x.used -= links(first.d, x.d);
      x.uses -= links(x.d, first.d);
    }
  }
  return order;
}

export interface DirMatrixLabels extends Pick<DirGraphLabels, 'files' | 'count' | 'uses' | 'usedBy' | 'open' | 'root'> {
  mutual: string;
  legend: string;
  legendMutual: string;
  tests: (n: number) => string;
  empty: string;
  corner: string;
  /** 하위 폴더도 따로 나온 폴더의 이름. 그 줄은 바로 아래 파일만 센다 */
  direct: (dir: string) => string;
  reverse: string;
}

/** 디렉터리 의존 표: 줄의 폴더가 칸의 폴더를 쓴다. 서로 쓰는 두 폴더의 칸은 붉게 보인다 */
export function DirMatrix({ graph, labels, hrefOf, pairs }: { graph: Pick<DirGraph, 'nodes' | 'edges'>; labels: DirMatrixLabels; hrefOf: (dir: string) => string; /** 고른 칸의 파일 쌍 */ pairs: (from: string, to: string) => ComponentChildren }) {
  const [tests, setTests] = useViewState('structure.depTests', false);
  const [picked, setPicked] = useViewState<string | null>('structure.depPicked', null);
  // 칸을 고르면 폴더 고름을 풀고, 폴더를 고르면 칸을 푼다. 아래에는 한 가지만 보인다
  const [cell, setCell] = useViewState<[string, string] | null>('structure.depCell', null);
  const pickDir = (dir: string | null) => { setCell(null); setPicked(dir); };
  const pickCell = (from: string, to: string) => { setPicked(null); setCell(prev => (prev?.[0] === from && prev[1] === to ? null : [from, to])); };
  const name = (dir: string) => (!dir ? labels.root : graph.nodes.some(n => n.dir.startsWith(`${dir}/`)) ? labels.direct(dir) : dir);
  const testDirs = graph.nodes.filter(n => TEST_DIR.test(n.dir));
  const { order, edges, links, max } = useMemo(() => {
    const shown = new Set(graph.nodes.filter(n => tests || !TEST_DIR.test(n.dir)).map(n => n.dir));
    const edges = graph.edges.filter(e => shown.has(e.from) && shown.has(e.to));
    const by = new Map(edges.map(e => [`${e.from}>${e.to}`, e]));
    const links = (from: string, to: string) => by.get(`${from}>${to}`);
    const dirs = [...new Set(edges.flatMap(e => [e.from, e.to]))];
    return { order: matrixOrder(dirs, (a, b) => links(a, b)?.links ?? 0), edges, links, max: Math.max(1, ...edges.map(e => e.links)) };
  }, [graph, tests]);
  const on = picked !== null && order.includes(picked) ? picked : null;
  const pair = cell && links(cell[0], cell[1]);
  return (
    <div class="dir-matrix">
      <p class="small dep-legend">
        <span class="muted">{labels.legend}</span>
        <span><span class="dep-swatch" /> {labels.legendMutual}</span>
        {testDirs.length > 0 && (
          <label><input type="checkbox" checked={tests} onChange={e => setTests((e.target as HTMLInputElement).checked)} /> {labels.tests(testDirs.length)}</label>
        )}
      </p>
      {order.length === 0 ? <p class="muted">{labels.empty}</p> : (
        <div class="dep-scroll">
          <table class="dep-table">
            <thead>
              <tr>
                <th scope="col" class="muted small">{labels.corner}</th>
                {order.map((d, i) => <th key={d} scope="col" class={d === on ? 'on' : ''} title={name(d)}>{i + 1}</th>)}
              </tr>
            </thead>
            <tbody>
              {order.map((from, i) => (
                <tr key={from} class={from === on ? 'on' : ''}>
                  <th scope="row">
                    <button type="button" aria-pressed={from === on} onClick={() => pickDir(from === on ? null : from)}><span class="muted">{i + 1}</span> {name(from)}</button>
                  </th>
                  {order.map(to => {
                    if (to === from) return <td key={to} class="self" />;
                    const e = links(from, to);
                    if (!e) return <td key={to} class={to === on ? 'on' : ''} />;
                    const heat = `${Math.round(HEAT_MIN + HEAT_SPAN * Math.sqrt(e.links / max))}%`;
                    return (
                      <td
                        key={to}
                        class={`${links(to, from) ? 'mutual' : 'link'}${to === on ? ' on' : ''}`}
                        style={{ '--heat': heat }}
                      >
                        <button type="button" aria-pressed={pair === e} title={`${name(from)} → ${name(to)} · ${labels.count(e.files, e.links)}`} onClick={() => pickCell(from, to)}>{e.links}</button>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {on !== null && (
        <DepSide edges={edges} picked={on} files={graph.nodes.find(n => n.dir === on)?.files ?? 0} name={name} labels={labels} href={hrefOf(on)} pick={pickDir} />
      )}
      {pair && (
        <aside class="dir-graph-side">
          <p>
            <strong><code>{name(pair.from)}</code> → <code>{name(pair.to)}</code></strong> <span class="muted small">{labels.count(pair.files, pair.links)}</span>{' '}
            {links(pair.to, pair.from) && <button type="button" class="ghost-link" onClick={() => pickCell(pair.to, pair.from)}>{labels.reverse}</button>}
          </p>
          {pairs(pair.from, pair.to)}
        </aside>
      )}
    </div>
  );
}

/** 노드 id는 디렉터리 경로다. 패키지 그래프처럼 id가 경로가 아니면 nameOf로 보일 이름을 준다 */
export function DirGraphView({ graph, labels, hrefOf, nameOf }: { graph: Pick<DirGraph, 'nodes' | 'edges'>; labels: DirGraphLabels; hrefOf: (dir: string) => string; nameOf?: (id: string) => string }) {
  const { pos, back, width, height } = useMemo(() => layout(graph), [graph]);
  const name = (id: string) => (nameOf ? nameOf(id) : id || labels.root);
  const [picked, setPicked] = useState<string | null>(null);
  const sizes = new Map(graph.nodes.map(n => [n.dir, n.files]));
  const near = (dir: string) => !picked || dir === picked || graph.edges.some(e => (e.from === picked && e.to === dir) || (e.to === picked && e.from === dir));
  const pad = 20;
  const vb = `${-width / 2 - pad} ${-BOX_H / 2 - pad} ${width + pad * 2} ${height - ROW + BOX_H + pad * 2}`;
  return (
    <div class="dir-graph">
      {back.size > 0 && <p class="muted small">{labels.cycleHint}</p>}
      <div class="dir-graph-body">
        <svg viewBox={vb} style={{ width: `${width + pad * 2}px` }} role="group">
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
                {...keyPress(() => setPicked(v => (v === n.dir ? null : n.dir)))}
                role="button"
                aria-pressed={picked === n.dir}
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
          <DepSide edges={graph.edges} picked={picked} files={sizes.get(picked) ?? 0} name={name} labels={labels} href={hrefOf(picked)} pick={setPicked} />
        )}
      </div>
    </div>
  );
}
