// 결정·문서 탭의 DB 표 (Notion 표처럼). 열 머리를 누르면 정렬하고, 행을 누르면 그 페이지로 간다.
// 필터와 검색은 표를 쓰는 화면이 행을 걸러서 넘긴다.
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';

export interface Column<T> {
  key: string;
  label: string;
  cell: (row: T) => ComponentChildren;
  /** 정렬 값. 없으면 이 열로는 정렬하지 않는다. null은 방향과 상관없이 맨 뒤에 둔다 */
  sort?: (row: T) => string | number | null;
  class?: string;
}

export interface SortState {
  key: string;
  dir: 'asc' | 'desc';
}

function compare(a: string | number | null, b: string | number | null): number {
  if (a === null || a === '') return b === null || b === '' ? 0 : 1;
  if (b === null || b === '') return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  // DEC-2와 DEC-10이 숫자 순으로 서게 한다
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

export function DataTable<T>({ rows, columns, rowKey, rowHref, rowClass, initialSort, empty }: {
  rows: T[];
  columns: Column<T>[];
  rowKey: (row: T) => string;
  rowHref: (row: T) => string;
  rowClass?: (row: T) => string;
  initialSort: SortState;
  empty: ComponentChildren;
}) {
  const [sort, setSort] = useState<SortState>(initialSort);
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
  const toggle = (key: string) => setSort(s => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));
  return (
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
          {sorted.map(row => (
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
  );
}
