import { existsSync } from 'node:fs';
import { readParsed, writeFileAtomic } from '../fsx.ts';
import { parse, stringify } from 'yaml';
import { DevWikiError } from '../errors.ts';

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
    try {
      const data = parse(text) as unknown;
      return data && typeof data === 'object' ? (data as Reviews) : {};
    } catch (e) {
      throw new DevWikiError('config.parseError', { file, detail: (e as Error).message });
    }
  });
}

/**
 * 키를 정렬해 써서, 바뀐 부분만 diff에 나오게 한다.
 * @param header 파일 머리 주석 (현재 언어). 각 줄에 '# '를 붙여 쓴다
 */
export function saveReviews(file: string, reviews: Reviews, header: string): void {
  const sorted: Reviews = {};
  for (const docId of Object.keys(reviews).sort()) {
    const targets = reviews[docId]!;
    const keys = Object.keys(targets).sort();
    if (keys.length === 0) continue;
    sorted[docId] = Object.fromEntries(keys.map(k => [k, targets[k]!]));
  }
  const comment = header.split('\n').map(line => `# ${line}`).join('\n') + '\n\n';
  writeFileAtomic(file, comment + (Object.keys(sorted).length ? stringify(sorted) : ''));
}
