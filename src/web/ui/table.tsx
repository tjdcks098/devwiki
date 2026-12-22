// 결정·문서 탭의 DB 표 (Notion 표처럼). 열 머리를 누르면 정렬하고, 행을 누르면 그 페이지로 간다.
// 필터와 검색은 표를 쓰는 화면이 행을 걸러서 넘긴다.
import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';

export interface Column<T> {
  key: string;
  label: string;
  cell: (row: T) => ComponentChildren;
  /** 정렬 값. 없으면 이 열로는 정렬하지 않는다. null은 방향과 상관없이 맨 뒤에 둔다 */
  sort?: (row: T) => string | number | null;
  class?: string;
}

/** 한 쪽에 보일 행 수. 첫 값보다 행이 적으면 쪽 나눔을 보이지 않는다 */
export const PAGE_SIZES = [10, 25, 50, 100];
// 스크롤 없이 한 화면에 보이는 정도
const DEFAULT_PAGE_SIZE = 10;

/** 쪽 나눔 문구. 표 모듈은 번역 목록을 모르므로 쓰는 화면이 넘긴다 */
export interface PagerText {
  prev: string;
  next: string;
  range: (from: number, to: number, total: number) => string;
  size: (n: number) => string;
  sizeLabel: string;
}

export interface SortState {
  key: string;
  dir: 'asc' | 'desc';
}

/**
 * useState와 같지만 값을 지금 방문 기록 항목(history.state.dwView)에 적는다. 표에서 문서로 갔다가 뒤로 오면
 * 필터·정렬이 그대로라 보던 행으로 돌아간다 (DEC-052). 탭을 새로 열면 새 항목이라 처음 값에서 시작한다.
 */
export function useViewState<T>(key: string, initial: T): [T, (v: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => {
    const saved = savedView(key);
    return saved === undefined ? initial : (saved as T);
  });
  const current = useRef(value);
  current.current = value;
  // 화면이 다시 만들어지지 않고 다른 항목으로 옮겨 가면(같은 탭의 다른 종류, 같은 문서의 다른 절) 보이는 값과 항목의 값을
  // 맞춘다. 화면은 마이크로태스크로 다시 그려지므로 타이머 뒤에는 떠난 화면이 이미 사라져(alive=false) 남의 항목에 적지 않는다.
  // useEffect의 정리는 Preact 11에서 화면을 그린 뒤로 미뤄져 타이머보다 늦으므로, 커밋 때 바로 정리되는 layout effect를 쓴다.
  useLayoutEffect(() => {
    let alive = true;
    let timer = 0;
    const onHash = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!alive) return;
        const saved = savedView(key);
        if (saved === undefined) writeView(key, current.current);
        else setValue(saved as T);
      }, 0);
    };
    addEventListener('hashchange', onHash);
    return () => { alive = false; clearTimeout(timer); removeEventListener('hashchange', onHash); };
  }, [key]);
  const set = (v: T | ((prev: T) => T)) =>
    setValue(prev => {
      const next = typeof v === 'function' ? (v as (p: T) => T)(prev) : v;
      writeView(key, next);
      return next;
    });
  return [value, set];
}

const savedView = (key: string): unknown => (history.state as { dwView?: Record<string, unknown> } | null)?.dwView?.[key];

function writeView(key: string, value: unknown) {
  const state = (history.state ?? {}) as { dwView?: Record<string, unknown> };
  writeHistoryState({ ...state, dwView: { ...state.dwView, [key]: value } });
}

/**
 * 지금 기록 항목의 state를 바꾼다. 짧은 사이에 너무 많이 부르면 브라우저(Safari 등)가 SecurityError를 던지는데,
 * 기억은 덤이라 실패해도 화면 동작은 이어지게 삼킨다.
 */
export function writeHistoryState(state: object, url?: string): boolean {
  try {
    history.replaceState(state, '', url);
    return true;
  } catch {
    return false;
  }
}

function compare(a: string | number | null, b: string | number | null): number {
  if (a === null || a === '') return b === null || b === '' ? 0 : 1;
  if (b === null || b === '') return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  // DEC-2와 DEC-10이 숫자 순으로 서게 한다
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

export function DataTable<T>({ viewKey, rows, columns, rowKey, rowHref, rowClass, initialSort, empty, resetKey, pager }: {
  /** 정렬 상태를 방문 기록에 적을 이름 (화면마다 다르게) */
  viewKey: string;
  rows: T[];
  columns: Column<T>[];
  rowKey: (row: T) => string;
  rowHref: (row: T) => string;
  rowClass?: (row: T) => string;
  initialSort: SortState;
  empty: ComponentChildren;
  /** 필터·검색 값. 바뀌면 1쪽으로 돌아간다 (뒤로 와서 다시 만들어질 때는 보던 쪽 그대로) */
  resetKey: string;
  pager: PagerText;
}) {
  const [sort, setSort] = useViewState<SortState>(`${viewKey}.sort`, initialSort);
  const [page, setPage] = useViewState(`${viewKey}.page`, 1);
  const [size, setSize] = useViewState(`${viewKey}.size`, DEFAULT_PAGE_SIZE);
  const lastReset = useRef(resetKey);
  useEffect(() => {
    if (lastReset.current === resetKey) return;
    lastReset.current = resetKey;
    setPage(1);
  }, [resetKey]);
  const wrap = useRef<HTMLDivElement>(null);
  const col = columns.find(c => c.key === sort.key);
  const sorted = col?.sort
    ? [...rows].sort((a, b) => {
        const va = col.sort!(a);
        const vb = col.sort!(b);
        // 빈 값은 방향과 상관없이 뒤로
        if (va === null || va === '' || vb === null || vb === '') return compare(va, vb);
        return sort.dir === 'asc' ? compare(va, vb) : compare(vb, va);
      })
    : rows;
  const toggle = (key: string) => {
    setSort(s => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));
    setPage(1);
  };
  const pages = Math.max(1, Math.ceil(sorted.length / size));
  const current = Math.min(page, pages);
  const shown = sorted.slice((current - 1) * size, current * size);
  // 쪽을 넘기면 표 머리가 보이게 한다 (쪽 버튼은 표 아래에 있다)
  const go = (p: number) => {
    setPage(p);
    const top = wrap.current?.getBoundingClientRect().top ?? 0;
    if (top < 0) wrap.current?.scrollIntoView({ block: 'start' });
  };
  return (
    // 쪽 도구는 가로로 스크롤되는 표 상자 밖에 둔다: 넓은 표를 옆으로 밀어도 따라 움직이지 않는다
    <div class="db-box" ref={wrap}>
      <div class="db-wrap">
        <table class="db-table">
          <thead>
            <tr>
              {columns.map(c => (
                <th key={c.key} class={c.class} aria-sort={sort.key === c.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
                  {c.sort ? (
                    <button class="db-sort" onClick={() => toggle(c.key)}>
                      {c.label}
                      <span class="db-arrow">{sort.key === c.key ? (sort.dir === 'asc' ? '↑' : '↓') : ''}</span>
                    </button>
                  ) : (
                    c.label
                  )}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map(row => (
              <tr
                key={rowKey(row)}
                class={rowClass?.(row) ?? ''}
                onClick={e => {
                  // 칸 안의 링크·버튼은 그대로 두고, 빈 곳을 누르면 행의 페이지로 간다
                  if ((e.target as HTMLElement).closest('a, button')) return;
                  location.hash = rowHref(row);
                }}
              >
                {columns.map(c => <td key={c.key} class={c.class}>{c.cell(row)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
        {sorted.length === 0 && <p class="muted db-empty">{empty}</p>}
      </div>
      {sorted.length > PAGE_SIZES[0]! && (
        <Pager page={current} pages={pages} size={size} total={sorted.length} go={go} setSize={n => { setSize(n); setPage(1); }} text={pager} />
      )}
    </div>
  );
}

/** 지금 쪽 둘레와 처음·끝 쪽만 번호로 보이고 사이는 …로 줄인다 */
function pageList(page: number, pages: number): (number | null)[] {
  const keep = new Set([1, pages, page - 1, page, page + 1].filter(p => p >= 1 && p <= pages));
  const out: (number | null)[] = [];
  for (const p of [...keep].sort((a, b) => a - b)) {
    if (out.length && p - (out.at(-1) as number) > 1) out.push(null);
    out.push(p);
  }
  return out;
}

function Pager({ page, pages, size, total, go, setSize, text }: {
  page: number;
  pages: number;
  size: number;
  total: number;
  go: (p: number) => void;
  setSize: (n: number) => void;
  text: PagerText;
}) {
  const from = (page - 1) * size + 1;
  const to = Math.min(total, page * size);
  return (
    <nav class="pager" aria-label={text.range(from, to, total)}>
      <span class="muted small">{text.range(from, to, total)}</span>
      {pages > 1 && (
        <span class="pager-pages">
          <button disabled={page === 1} onClick={() => go(page - 1)}>{text.prev}</button>
          {pageList(page, pages).map((p, k) =>
            p === null ? <span key={`gap${k}`} class="muted">…</span> : (
              <button key={p} class={p === page ? 'current' : ''} aria-current={p === page ? 'page' : undefined} onClick={() => go(p)}>{p}</button>
            ),
          )}
          <button disabled={page === pages} onClick={() => go(page + 1)}>{text.next}</button>
        </span>
      )}
      <select aria-label={text.sizeLabel} value={size} onChange={e => setSize(Number((e.target as HTMLSelectElement).value))}>
        {PAGE_SIZES.map(n => <option key={n} value={n}>{text.size(n)}</option>)}
      </select>
    </nav>
  );
}

/**
 * 브라우저에 남겨 다른 페이지·다음 방문에도 쓰는 사람의 고름(보기 방식 등). 기록 항목마다 다른 useViewState와 달리
 * 한 번 고르면 계속 간다. 저장소를 쓸 수 없으면(사생활 모드 등) 이번 화면에서만 기억한다
 */
export function usePreference<T extends string>(key: string, initial: T, allowed: readonly T[]): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const saved = localStorage.getItem(`devwiki.${key}`);
      return allowed.includes(saved as T) ? (saved as T) : initial;
    } catch {
      return initial;
    }
  });
  const set = (v: T) => {
    setValue(v);
    try {
      localStorage.setItem(`devwiki.${key}`, v);
    } catch {
      // 저장하지 못해도 이번 화면의 값은 바뀐다
    }
  };
  return [value, set];
}

/** CSS 미디어 쿼리가 맞는지. 창 너비가 바뀌면 다시 그린다 */
export function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const q = matchMedia(query);
    const on = () => setMatches(q.matches);
    on();
    q.addEventListener('change', on);
    return () => q.removeEventListener('change', on);
  }, [query]);
  return matches;
}

/** 단추로 쓰는 SVG 묶음(g)에 붙인다. button과 달리 브라우저가 키보드로 눌러 주지 않는다 */
export const keyPress = (press: () => void) => ({
  // SVG 요소에는 속성 이름이 적은 대로 들어가 소문자여야 한다
  tabindex: 0,
  onKeyDown: (e: KeyboardEvent) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    press();
  },
});
