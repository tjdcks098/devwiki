import type { MessageKey, MessageParams, Translate } from './i18n/index.ts';

export interface MessageRef {
  key: MessageKey;
  params?: MessageParams;
}

/**
 * 사용자에게 보여줄 오류. 문구 대신 메시지 키를 들고 다니고, 출력 시점에 언어를 정한다.
 * core가 출력 언어를 몰라도 되게 하기 위해서다.
 * detail이 있으면 먼저 번역해 본 메시지의 {detail} 자리에 넣는다.
 */
export class DevWikiError extends Error {
  readonly key: MessageKey;
  readonly params: MessageParams;
  readonly detail: MessageRef | undefined;

  constructor(key: MessageKey, params: MessageParams = {}, detail?: MessageRef) {
    super(`${key} ${JSON.stringify(params)}${detail ? ` (${detail.key})` : ''}`);
    this.name = 'DevWikiError';
    this.key = key;
    this.params = params;
    this.detail = detail;
  }

  format(t: Translate): string {
    const params = this.detail ? { ...this.params, detail: t(this.detail.key, this.detail.params) } : this.params;
    return t(this.key, params);
  }
}

/** 위키 파일의 형식이 깨졌거나, 병합 충돌 표시가 남았거나, 승인 기준점이 통째로 비어 읽지 못했다는 오류인가. 빈 검토 기록은 넣지 않는다: 오류로 멈춰 되살리라고 안내한다 (DEC-093) */
export const isUnreadableFile = (e: unknown): e is DevWikiError => e instanceof DevWikiError && ['config.parseError', 'wiki.conflicted', 'approvals.emptyFile'].includes(e.key);

/**
 * 위키 파일을 읽지 못하면 other로 본다. 결정과 함께 보이는 부가 정보(요청 등)의 파일이 깨졌다고 결정까지 막히지 않게 하는 자리에만 쓴다.
 * 고쳐 쓰려고 읽는 자리에 쓰면 빈 값으로 파일을 덮어쓴다
 * @param note 읽지 못한 오류를 받는다. 조용히 넘어가지 않게 알림 목록에 적는 쪽이 준다
 */
export function orIfUnreadable<T, U = T>(read: () => T, other: U, note?: (e: DevWikiError) => void): T | U {
  try {
    return read();
  } catch (e) {
    if (!isUnreadableFile(e)) throw e;
    note?.(e);
    return other;
  }
}
