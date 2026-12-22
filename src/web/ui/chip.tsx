// 문서 링크를 밑줄 글자 대신 칩(노드)으로 보여준다. 목록의 문서 링크와 본문의 [[ID]]가 같이 쓴다.
import type { ComponentChildren } from 'preact';

/** ID 앞부분으로 문서 종류 색을 정한다. 관계 그래프 노드와 같은 색 구분 */
const PREFIX_TONE: [string, string][] = [
  ['VISION', 'dark'],
  ['GOAL-', 'ok'],
  ['NOGO-', 'danger'],
  ['TOPIC-', 'info'],
  ['DEC-', 'muted'],
];

export function docTone(id: string): string {
  return PREFIX_TONE.find(([p]) => id.startsWith(p))?.[1] ?? 'muted';
}

/** 문서 칩: 종류 색 점 + (ID) + 글자. 글자가 길면 한 줄로 자르고 전체는 title로 보인다. 글자가 없으면 ID만 */
export function DocChip({ id, href, label, showId = true, title, missing = false }: {
  id: string;
  href: string | null;
  label?: ComponentChildren;
  showId?: boolean;
  title?: string;
  missing?: boolean;
}) {
  const inner = (
    <>
      <span class={`dot dot-${missing ? 'danger' : docTone(id)}`} />
      {showId && <span class="doc-id">{id}</span>}
      {/* 제목의 백틱은 칩 안에서 기호로만 남으므로 걷어낸다 */}
      {label !== undefined && <span class="doc-chip-text">{typeof label === 'string' ? label.replace(/`/g, '') : label}</span>}
    </>
  );
  return href && !missing
    ? <a class="doc-chip" href={href} title={title}>{inner}</a>
    : <span class="doc-chip missing" title={title}>{inner}</span>;
}
