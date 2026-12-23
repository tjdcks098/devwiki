import { existsSync } from 'node:fs';
import { isMap, parseYaml, readParsed, writeFileAtomic } from '../fsx.ts';
import { stringify } from 'yaml';

export type Reviewer = 'human' | 'ai';

export interface ReviewEntry {
  hash: string;
  reviewed_at: string;
  /** 처음 연결할 때 자동으로 잡은 기준점에는 없다. stale을 해소할 때 기록한다 */
  reviewed_by?: Reviewer;
  /** AI가 해소할 때는 필수다. 무엇을 확인했는지 사람이 사후에 볼 수 있게 남긴다 */
  note?: string;
  /** AI가 해소한 것을 사람이 GUI에서 확인한 날 (DEC-016의 "사람이 나중에 확인"). 확인하면 할 일 목록에서 빠진다 */
  confirmed_at?: string;
}

/** 문서 ID → covers 키 → 마지막으로 검토한 시점의 대상 해시 */
export type Reviews = Record<string, Record<string, ReviewEntry>>;

export function loadReviews(file: string): Reviews {
  if (!existsSync(file)) return {};
  return readParsed(file, 'reviews', text => {
    const data = (parseYaml(file, text, data => isMap(data) && Object.values(data).every(v => v === null || isMap(v))) ?? {}) as Record<string, Record<string, Partial<ReviewEntry> | null> | null>;
    // 충돌을 풀며 줄을 지우면 문서 번호나 연결 이름만 남는다. 문서만 남은 것은 기록이 없는 것이고, 해시가 없는 연결은 무엇을 검토했는지 몰라 다시 보게 한다
    const entries = Object.entries(data).flatMap(([id, targets]) => (targets ? [[id, Object.fromEntries(Object.entries(targets).map(([key, e]) => [key, typeof e?.hash === 'string' ? e : { ...e, hash: '' }]))]] : []));
    return Object.fromEntries(entries) as Reviews;
  });
}

/**
 * 키를 정렬해 써서, 바뀐 부분만 diff에 나오게 한다.
 * @param header 파일 머리 주석 (현재 언어). 각 줄에 '# '를 붙여 쓴다
 * @param outdated 바꿔 끼우기 직전에 부른다. 참이면 쓰지 않는다
 * @returns 썼는지
 */
export function saveReviews(file: string, reviews: Reviews, header: string, outdated?: () => boolean): boolean {
  const sorted: Reviews = {};
  for (const docId of Object.keys(reviews).sort()) {
    const targets = reviews[docId]!;
    const keys = Object.keys(targets).sort();
    if (keys.length === 0) continue;
    sorted[docId] = Object.fromEntries(keys.map(k => [k, targets[k]!]));
  }
  const comment = header.split('\n').map(line => `# ${line}`).join('\n') + '\n\n';
  return writeFileAtomic(file, comment + (Object.keys(sorted).length ? stringify(sorted) : ''), { outdated });
}
