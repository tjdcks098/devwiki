import { en, type MessageKey } from './en.ts';
import { ko } from './ko.ts';

export type { MessageKey };
export type Lang = 'en' | 'ko';
export type LangSetting = Lang | 'auto';
export const LANGS: readonly Lang[] = ['en', 'ko'];

export type MessageParams = Record<string, string | number>;
export type Translate = (key: MessageKey, params?: MessageParams) => string;

const catalogs: Record<Lang, Record<MessageKey, string>> = { en, ko };

export function detectSystemLang(): Lang {
  const locale = Intl.DateTimeFormat().resolvedOptions().locale.toLowerCase();
  return locale.startsWith('ko') ? 'ko' : 'en';
}

/**
 * 우선순위: 환경 변수 DEVWIKI_LANG > 설정 > 시스템 로캘.
 * 환경 변수는 테스트와 일회성 실행에서 출력 언어를 고정하기 위해 둔다.
 */
export function resolveLang(setting: LangSetting = 'auto', env: NodeJS.ProcessEnv = process.env): Lang {
  const fromEnv = env['DEVWIKI_LANG'];
  if (fromEnv === 'en' || fromEnv === 'ko') return fromEnv;
  return setting === 'auto' ? detectSystemLang() : setting;
}

export function createTranslator(lang: Lang): Translate {
  const catalog = catalogs[lang];
  return (key, params) => {
    const template = catalog[key];
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
      name in params ? String(params[name]) : whole,
    );
  };
}
