// 주제 페이지가 너무 많은 기능을 한 곳에 담았는지. 목록 항목 하나를 기능 하나로 보고 절마다 센다.
import type { IntentDoc } from '../intent/model.ts';
import type { DocWarning } from '../intent/parse.ts';

/** 절 하나의 목록 항목 수 상한. 옛 GUI 페이지(분할 전)는 한 절에 28개, 나눈 뒤 주제들은 최대 5개였다 */
export const SECTION_ITEMS_MAX = 10;
/** 항목 하나의 글자 수 상한. 항목 수만 세면 긴 항목 몇 개로 여러 기능을 몰아넣을 수 있어서다 (분할 전 803자, 뒤 최대 349자) */
export const ITEM_CHARS_MAX = 500;
/** 절 하나에서 목록 밖 문단의 글자 수 상한. 목록은 권장일 뿐이라 문단으로만 쓴 페이지도 걸러야 한다 */
export const SECTION_PROSE_MAX = 2500;

interface Section {
  title: string;
  items: string[];
  prose: number;
}

const chars = (s: string) => [...s.replace(/\s+/g, ' ').trim()].length;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+/;
/** 문서 링크만 있는 항목("- [[DEC-001]]")은 "정한 것" 같은 목차라 기능으로 세지 않는다 */
const LINK_ONLY = /^\s*(?:[-*+]|\d+[.)])\s+\[\[[^\]]+\]\]\s*$/;

/** 제목(#~###)으로 절을 나누고, 절마다 목록 항목(이어지는 들여쓴 줄 포함)과 목록 밖 문단 글자 수를 모은다. 코드 블록과 표는 세지 않는다 */
export function sectionsOf(body: string): Section[] {
  const sections: Section[] = [{ title: '', items: [], prose: 0 }];
  let current = sections[0]!;
  let item: string | null = null;
  let fenced = false;
  const endItem = () => {
    if (item !== null) current.items.push(item);
    item = null;
  };
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      endItem();
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const heading = /^#{1,3}\s+(.*)$/.exec(line);
    if (heading) {
      endItem();
      current = { title: heading[1]!.trim(), items: [], prose: 0 };
      sections.push(current);
      continue;
    }
    if (!line.trim() || /^\s*\|/.test(line)) {
      endItem();
      continue;
    }
    if (LIST_ITEM.test(line)) {
      endItem();
      if (!LINK_ONLY.test(line)) item = line.replace(LIST_ITEM, '');
      continue;
    }
    if (item !== null && /^\s+/.test(line)) item += ` ${line.trim()}`;
    else {
      endItem();
      current.prose += chars(line);
    }
  }
  endItem();
  return sections.filter(s => s.items.length > 0 || s.prose > 0);
}

/** 주제 페이지가 나눌 때가 됐는지. 절마다 따로 보고, 걸린 기준마다 경고 하나씩이다 */
export function checkPageSize(doc: IntentDoc): DocWarning[] {
  if (doc.type !== 'topic') return [];
  const warnings: DocWarning[] = [];
  for (const s of sectionsOf(doc.body)) {
    const section = s.title || doc.title;
    const params = { path: doc.path, section };
    if (s.items.length >= SECTION_ITEMS_MAX) warnings.push({ path: doc.path, key: 'intent.warn.sectionItems', params: { ...params, count: s.items.length, max: SECTION_ITEMS_MAX } });
    // 인자로 펼치면 항목이 십만 개를 넘는 문서에서 스택이 넘쳐 동기화 전체가 실패한다
    const longest = s.items.reduce((max, item) => Math.max(max, chars(item)), 0);
    if (longest >= ITEM_CHARS_MAX) warnings.push({ path: doc.path, key: 'intent.warn.longItem', params: { ...params, count: longest, max: ITEM_CHARS_MAX } });
    if (s.prose >= SECTION_PROSE_MAX) warnings.push({ path: doc.path, key: 'intent.warn.sectionProse', params: { ...params, count: s.prose, max: SECTION_PROSE_MAX } });
  }
  return warnings;
}
