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
