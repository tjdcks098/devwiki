// 페이지 목차: 본문 왼쪽에 제목마다 짧은 선 하나를 둔다. 마우스를 올리거나 키보드로 초점을 주면 글자 목차가 뜬다.
// 화면마다 따로 만들지 않고, 그려진 본문(main)의 제목(h2·h3)을 읽어 만든다. 그래서 모든 탭과 페이지에 같이 붙는다.
import { useEffect, useRef, useState } from 'preact/hooks';

interface Heading {
  el: HTMLElement;
  level: 2 | 3;
  text: string;
}

/** 목차를 보일 최소 제목 수. 하나뿐이면 갈 곳이 없다 */
const MIN_HEADINGS = 2;

/** 제목 글자. 섹션 머리의 개수 뱃지(.count)는 뺀다 */
function headingText(el: HTMLElement): string {
  const copy = el.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('.count').forEach(c => c.remove());
  return (copy.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/** 지금 보이는 페이지 자체의 제목만. 접힌 details 안이나 숨긴 칸의 제목은 갈 수 없고, 카드(.card) 안에 그린 다른 문서의 본문 제목은 이 페이지의 절이 아니다 */
function collect(root: HTMLElement): Heading[] {
  return [...root.querySelectorAll<HTMLElement>('h2, h3')]
    .filter(el => el.offsetParent !== null && !el.closest('.page-outline, .card'))
    .map(el => ({ el, level: el.tagName === 'H3' ? 3 : 2, text: headingText(el) }) as Heading)
    .filter(h => h.text);
}

const sameHeadings = (a: Heading[], b: Heading[]) => a.length === b.length && a.every((h, k) => h.el === b[k]!.el && h.text === b[k]!.text);

/** 읽고 있는 제목: 화면 위(상단 메뉴 바로 밑)를 지난 마지막 제목 */
function activeIndex(headings: Heading[]): number {
  const navH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--nav-h')) || 0;
  const line = navH + 80;
  let active = 0;
  headings.forEach((h, k) => {
    if (h.el.getBoundingClientRect().top <= line) active = k;
  });
  return active;
}

/**
 * 페이지 본문 위에는 화면 높이의 20%만큼 여유가 있다(style.css의 main.page). 사람이 더 올려 볼 수 있게 둔 것이라,
 * 새 페이지와 "맨 위로"는 그 여유를 건너뛴 자리, 곧 여유가 없을 때와 같은 자리에서 시작한다.
 */
export const PAGE_TOP_GAP = 0.2;

export function scrollToPageTop() {
  window.scrollTo({ top: Math.round(innerHeight * PAGE_TOP_GAP) });
}

export function PageOutline({ root, label, topLabel }: { root: () => HTMLElement | null; label: string; topLabel: string }) {
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [active, setActive] = useState(0);
  // 마우스를 올리면 CSS가 열고, 터치는 선을 눌러, 키보드는 초점을 받아 연다. 초점을 CSS(:focus-within)로 보면
  // Tab으로 안에 들어가는 순간 목차가 숨어 초점을 잃는다
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  // 화면은 늦게 그려지고(데이터를 받은 뒤), 접기·펼치기로도 제목이 바뀐다. 바뀔 때마다 모아 둔다
  useEffect(() => {
    const el = root();
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const next = collect(el);
        setHeadings(prev => (sameHeadings(prev, next) ? prev : next));
      }, 80);
    };
    refresh();
    const mo = new MutationObserver(refresh);
    mo.observe(el, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['open', 'class', 'style'] });
    window.addEventListener('resize', refresh);
    return () => {
      clearTimeout(timer);
      mo.disconnect();
      window.removeEventListener('resize', refresh);
    };
  }, [root]);

  useEffect(() => {
    if (headings.length < MIN_HEADINGS) return;
    const update = () => setActive(activeIndex(headings));
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, [headings]);

  // 바깥을 누르면 (터치로 연) 글자 목차를 닫는다
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);

  if (headings.length < MIN_HEADINGS) return null;
  // 같은 페이지 안의 이동이라 주소와 방문 기록은 바꾸지 않는다 (DEC-052)
  // 초점도 함께 옮긴다. 그러지 않으면 키보드로 갔을 때 다음 Tab이 목차의 다음 항목으로 가고, 글자 목차가 본문을 가린 채 남는다
  const focusOn = (el: HTMLElement | null) => {
    if (el && el.tabIndex < 0) el.tabIndex = -1;
    el?.focus({ preventScroll: true });
  };
  const go = (k: number) => {
    headings[k]!.el.scrollIntoView({ block: 'start' });
    focusOn(headings[k]!.el);
    setActive(k);
    setOpen(false);
  };
  // 페이지 제목·요약은 h1·머리 칸이라 목차 항목이 아니므로, 맨 위로 가는 길을 따로 둔다
  const goTop = () => {
    scrollToPageTop();
    focusOn(root());
    setActive(0);
    setOpen(false);
  };
  return (
    <div
      ref={box}
      class={`page-outline${open ? ' open' : ''}`}
      onFocusIn={e => (e.target as HTMLElement).matches(':focus-visible') && setOpen(true)}
      onFocusOut={e => !box.current?.contains(e.relatedTarget as Node | null) && setOpen(false)}
    >
      <button type="button" class="outline-lines" aria-label={label} aria-expanded={open} onClick={() => setOpen(o => !o)}>
        {headings.map((h, k) => <span key={k} class={`outline-line l${h.level}${k === active ? ' active' : ''}`} />)}
      </button>
      <nav class="outline-panel" aria-label={label}>
        <div class="outline-title">{label}</div>
        <button type="button" class="outline-item outline-top" onClick={goTop}>↑ {topLabel}</button>
        {headings.map((h, k) => (
          <button key={k} type="button" class={`outline-item l${h.level}${k === active ? ' active' : ''}`} onClick={() => go(k)} title={h.text}>
            {h.text}
          </button>
        ))}
      </nav>
    </div>
  );
}
