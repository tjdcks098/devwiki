import { devwikiHome, readUserSettings } from '../home.ts';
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
  // navigator.language도 ICU 기본 로캘(OS 언어)이지만 거의 공짜다. Intl.DateTimeFormat은 처음 만들 때 10ms쯤 들어
  // 언어가 auto인 프로젝트의 hook 프로세스마다 그만큼 늦어진다. navigator를 끈 실행(--no-experimental-global-navigator)이면 예전 방법을 쓴다
  const locale = (globalThis.navigator?.language ?? Intl.DateTimeFormat().resolvedOptions().locale).toLowerCase();
  return locale.startsWith('ko') ? 'ko' : 'en';
}

/**
 * 우선순위: 환경 변수 DEVWIKI_LANG > 프로젝트 설정 > 사용자 전체 설정(허브 설정 화면, ~/.devwiki-hub/settings.json) > 시스템 로캘.
 * 환경 변수는 테스트와 일회성 실행에서 출력 언어를 고정하기 위해 둔다.
 */
export function resolveLang(setting: LangSetting = 'auto', env: NodeJS.ProcessEnv = process.env): Lang {
  const fromEnv = env['DEVWIKI_LANG'];
  if (fromEnv === 'en' || fromEnv === 'ko') return fromEnv;
  if (setting !== 'auto') return setting;
  const user = readUserSettings(devwikiHome(env)).language;
  return user === 'auto' ? detectSystemLang() : user;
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
