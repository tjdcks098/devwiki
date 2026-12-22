// 코드 화면의 소스 보기. 처음에는 접혀 있고, 펼치거나 심볼의 줄을 누르면 소스를 불러온다.
// 강조는 워커가 하고(highlight.ts), 그리기는 줄 묶음 단위로 나눠 화면 밖 묶음은 브라우저가 배치를 건너뛴다.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { enc, get, type FileBlame, type LineChanges, onWikiChange, type SourceFile, dateLocale } from './api.ts';
import { highlightLines, type Segment } from './highlight.ts';
import { useViewState } from './table.tsx';

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** 강조해 보일 줄 범위. seq가 바뀌면 같은 범위라도 다시 그 줄로 간다 (0이면 강조만) */
export interface SourceFocus {
  /** 이 심볼(qualified name)을 짚은 것이면 그 이름. 코드가 바뀌면 새 자리로 옮긴다 */
  symbol?: string;
  start: number;
  end: number;
  seq: number;
}

/** 문서가 걸린 심볼의 줄 범위. 왼쪽 가장자리에 표시하고, 마우스를 올리면 문서 ID가 보인다 */
export interface SourceMark {
  start: number;
  end: number;
  ids: string[];
}

/**
 * 한 묶음의 줄 수. 묶음마다 content-visibility: auto라 화면 밖 묶음은 배치하지 않는다.
 * 14,000줄 파일의 배치가 약 0.9초에서 몇 ms로 줄고, 브라우저 찾기(Ctrl+F)는 그대로 된다.
 */
const BLOCK_LINES = 200;

/**
 * 한 번에 채우는 묶음 수. 13,000줄을 한꺼번에 만들면 화면이 0.2초쯤 멈추므로 몇 묶음씩 나눠 채운다.
 * 아직 안 채운 묶음은 같은 높이의 빈 칸이라 스크롤 길이는 처음부터 맞다. 강조할 줄의 묶음을 먼저 채운다.
 */
const FILL_PER_TICK = 4;

/** 줄 번호 → 바뀐 줄 표시 class. 지운 자리는 그 앞 줄의 아래(첫 줄 앞이면 첫 줄의 위)에 표시한다 */
function lineChangeIndex(changes: LineChanges | null): (n: number) => string {
  if (!changes) return () => '';
  const cls = new Map<number, string>();
  const mark = (ranges: [number, number][], name: string) => {
    for (const [a, b] of ranges) for (let n = a; n <= b; n++) cls.set(n, name);
  };
  mark(changes.added, ' chg-add');
  mark(changes.modified, ' chg-mod');
  for (const n of changes.deletedAfter) cls.set(Math.max(1, n), `${cls.get(Math.max(1, n)) ?? ''}${n === 0 ? ' chg-del-top' : ' chg-del'}`);
  return n => cls.get(n) ?? '';
}

/** 다음 바뀐 묶음으로 간다. 끝이면 처음 것으로 */
function jumpToChange(box: HTMLElement | null) {
  if (!box) return;
  const lines = [...box.querySelectorAll<HTMLElement>('.src-line.chg-add, .src-line.chg-mod, .src-line.chg-del, .src-line.chg-del-top')];
  // 이어진 바뀐 줄은 첫 줄만 멈출 곳으로 친다
  const starts = lines.filter(el => {
    const prev = el.previousElementSibling;
    return !prev || !/\bchg-(add|mod)\b/.test(prev.className) || !/\bchg-(add|mod)\b/.test(el.className);
  });
  if (starts.length === 0) return;
  // 방금 간 곳이 아직 보이면 그다음으로 (맨 위·맨 아래 줄은 가운데로 못 와서 위치로는 판단할 수 없다).
  // 아니면(사람이 스크롤했으면) 지금 보이는 맨 위 아래의 첫 묶음으로
  const view = box.getBoundingClientRect();
  const last = starts.findIndex(el => el.dataset.chgLast !== undefined);
  const lastRect = last >= 0 ? starts[last]!.getBoundingClientRect() : null;
  const visible = lastRect !== null && lastRect.bottom > view.top && lastRect.top < view.bottom;
  const index = visible ? (last + 1) % starts.length : Math.max(0, starts.findIndex(el => el.getBoundingClientRect().top >= view.top - 2));
  if (last >= 0) delete starts[last]!.dataset.chgLast;
  const next = starts[index]!;
  next.dataset.chgLast = '';
  next.scrollIntoView({ block: 'center' });
}

export function SourceView({ path, focus, marks, t }: { path: string; focus: SourceFocus | null; marks: SourceMark[]; t: Translate }) {
  const [state, setState] = useState<{ phase: 'fetch' | 'highlight'; lines?: undefined; error?: string } | { lines: Segment[][]; error?: undefined }>({ phase: 'fetch' });
  const box = useRef<HTMLDivElement>(null);
  const [filled, setFilled] = useState<ReadonlySet<number>>(new Set());
  const [blameOn, setBlameOn] = useState(false);
  const [blame, setBlame] = useState<FileBlame | { error: string } | null>(null);
  // 커밋 전에 바뀐 줄. 못 받으면 표시만 없다
  const [changes, setChanges] = useState<LineChanges | null>(null);
  // 상자 안에서 보던 자리. 다른 화면에 갔다가 뒤로 오면 되돌린다 (DEC-052)
  const [top, setTop] = useViewState(`code.sourceTop.${path}`, 0);
  const topTimer = useRef(0);
  const restored = useRef(false);
  // 이미 데려간 강조(seq). 보는 동안 글이 새로 와도 읽던 자리를 다시 끌고 가지 않는다
  const went = useRef(0);
  useEffect(() => {
    if (!blameOn || blame) return;
    get<FileBlame>(`blame?path=${enc(path)}`).then(setBlame, (e: Error) => setBlame({ error: e.message }));
  }, [blameOn, path, blame]);
  const blockOf = (line: number) => Math.floor((line - 1) / BLOCK_LINES);
  useEffect(() => {
    let alive = true;
    // 화면에 있는 글. 같은 글이 다시 오면 강조와 그리기를 되풀이하지 않는다
    let text: string | undefined;
    setState({ phase: 'fetch' });
    setFilled(new Set());
    setBlame(null);
    setChanges(null);
    get<LineChanges>(`line-changes?path=${enc(path)}`).then(c => alive && setChanges(c), () => undefined);
    get<SourceFile>(`source?path=${enc(path)}`)
      .then(file => {
        text ??= file.text;
        if (alive) setState({ phase: 'highlight' });
        return highlightLines(file.text, file.lang);
      })
      .then(
        lines => alive && setState({ lines }),
        (e: Error) => alive && setState({ phase: 'fetch', error: e.message }),
      );
    // 보는 동안 코드가 바뀌면 글과 바뀐 줄 표시를 다시 받는다. 위쪽 심볼 목록만 새것이 되면 줄 번호가 엉뚱한 곳을 가리킨다.
    // 비우지 않고 바꿔 끼워, 보던 자리와 펼친 것이 그대로 남는다
    const stop = onWikiChange(() => {
      get<SourceFile>(`source?path=${enc(path)}`)
        .then(async file => {
          if (!alive || file.text === text) return;
          text = file.text;
          const [lines, marks] = await Promise.all([highlightLines(file.text, file.lang), get<LineChanges>(`line-changes?path=${enc(path)}`).catch(() => null)]);
          if (!alive) return;
          setState({ lines });
          setChanges(marks);
          setBlame(null);
        })
        .catch(() => undefined);
    });
    return () => {
      alive = false;
      stop();
    };
  }, [path]);
  // 묶음을 조금씩 채운다. 강조할 줄이 든 묶음이 비어 있으면 그것부터
  useEffect(() => {
    const lines = state.lines;
    if (!lines) return;
    const total = Math.ceil(lines.length / BLOCK_LINES);
    if (filled.size >= total) return;
    const timer = setTimeout(() => {
      const next = new Set(filled);
      if (focus) next.add(Math.min(total - 1, blockOf(focus.start)));
      for (let b = 0; b < total && next.size < filled.size + FILL_PER_TICK; b++) next.add(b);
      setFilled(next);
    }, filled.size === 0 ? 0 : 16);
    return () => clearTimeout(timer);
  }, [state.lines, filled, focus?.seq]);
  useLayoutEffect(() => {
    if (!focus?.seq || went.current === focus.seq || !state.lines || !filled.has(blockOf(focus.start))) return;
    went.current = focus.seq;
    box.current?.querySelector(`[data-line="${focus.start}"]`)?.scrollIntoView({ block: 'center' });
  }, [focus?.seq, state.lines, filled.has(focus ? blockOf(focus.start) : -1)]);
  useLayoutEffect(() => {
    if (!state.lines || restored.current) return;
    restored.current = true;
    // 새로 짚어 온 자리가 있으면 그쪽이 먼저다
    if (top > 0 && !focus?.seq && box.current) box.current.scrollTop = top;
  }, [state.lines]);
  if (state.error) return <p class="error">{state.error}</p>;
  if (!state.lines) return <p class="muted loading-line">{t(state.phase === 'fetch' ? 'gui.code.sourceLoading' : 'gui.code.sourceHighlighting')}</p>;
  const lines = state.lines;
  const markOf = (n: number) => marks.filter(m => n >= m.start && n <= m.end).flatMap(m => m.ids);
  const changeOf = lineChangeIndex(changes);
  const beforeAt = new Map((changes?.before ?? []).map(b => [b.line, b.text]));
  const lineTitle = (n: number, ids: string[]) => {
    const parts = [ids.length ? t('gui.code.linkedLine', { ids: `\n${[...new Set(ids)].join('\n')}` }) : '', beforeAt.has(n) ? `${t('gui.code.lineBefore')}\n${beforeAt.get(n)}` : ''].filter(Boolean);
    return parts.length ? parts.join('\n\n') : undefined;
  };
  const changedLines = changes ? changes.added.length + changes.modified.length + changes.deletedAfter.length : 0;
  const blocks: number[] = [];
  for (let i = 0; i < lines.length; i += BLOCK_LINES) blocks.push(i);
  // 줄 번호 → 그 줄이 시작하는 묶음 (묶음 첫 줄에만 커밋을 적는다)
  const runAt = new Map<number, FileBlame['runs'][number]>();
  const shown = blameOn && blame && 'runs' in blame && blame.available && !blame.untracked ? blame : null;
  if (shown) for (const r of shown.runs) runAt.set(r.start, r);
  const blameNote = !blameOn || !blame ? null
    : 'error' in blame ? blame.error
    : !blame.available ? t('gui.code.historyNoGit')
    : blame.untracked ? t('gui.code.blameUntracked')
    : null;
  const blameCell = (n: number) => {
    if (!shown) return null;
    const r = runAt.get(n);
    if (!r) return <span class="bl" />;
    if (r.hash === null) return <span class="bl bl-start bl-draft">{t('gui.code.blameDraft')}</span>;
    const c = shown.commits[r.hash]!;
    return (
      <span class="bl bl-start" title={`${r.hash.slice(0, 8)} · ${c.author} · ${new Date(c.date).toLocaleString(dateLocale())}\n${c.subject}`}>
        {new Date(c.date).toLocaleDateString('sv-SE')} {c.subject}
      </span>
    );
  };
  return (
    <>
      <p class="muted small">
        {t('gui.code.sourceLines', { count: lines.length })}{' '}
        <button class={`usage-toggle inline${blameOn ? ' on' : ''}`} aria-pressed={blameOn} onClick={() => setBlameOn(v => !v)}>{t('gui.code.blame')}</button>
        {blameOn && !blame && <> {t('gui.code.blameLoading')}</>}
        {blameNote && <> {blameNote}</>}
        {changedLines > 0 && (
          <span class="chg-legend">
            {' · '}{t('gui.code.lineChanges')}{changes?.before.length ? ` (${t('gui.code.lineBeforeHint')})` : ''} <span class="chg-key chg-add" /> {t('gui.code.lineAdded')} <span class="chg-key chg-mod" /> {t('gui.code.lineModified')} <span class="chg-key chg-del" /> {t('gui.code.lineDeleted')}{' '}
            <button class="usage-toggle inline" onClick={() => jumpToChange(box.current)}>{t('gui.code.nextChange')}</button>
          </span>
        )}
      </p>
      <div
        class={`source${shown ? ' with-blame' : ''}`}
        ref={box}
        onScroll={e => {
          const at = e.currentTarget.scrollTop;
          clearTimeout(topTimer.current);
          topTimer.current = window.setTimeout(() => setTop(at), 150);
        }}
      >
        {blocks.map(from => {
          const size = Math.min(BLOCK_LINES, lines.length - from);
          if (!filled.has(from / BLOCK_LINES)) return <div key={from} class="src-block src-pending" style={{ height: `calc(${size} * 1.5em)` }} />;
          return (
            <div key={from} class="src-block" style={{ containIntrinsicSize: `auto calc(${size} * 1.5em)` }}>
              {lines.slice(from, from + size).map((segs, k) => {
                const n = from + k + 1;
                const ids = markOf(n);
                const focused = focus && n >= focus.start && n <= focus.end;
                return (
                  <div key={n} data-line={n} class={`src-line${focused ? ' focused' : ''}${ids.length ? ' linked' : ''}${shown && runAt.has(n) && n > 1 ? ' run-start' : ''}${changeOf(n)}`} title={lineTitle(n, ids)}>
                    {blameCell(n)}
                    <span class="ln">{n}</span>
                    <span class="lc">{segs.length ? segs.map((s, i) => (s.cls ? <span key={i} class={s.cls}>{s.text}</span> : s.text)) : ' '}</span>
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
    </>
  );
}
