// 사용자 전체 DevWiki 폴더(~/.devwiki-hub)와 그 안의 사용자 설정(settings.json).
// 언어 결정(i18n)도 사용자 설정을 읽으므로, 목록·설정 모듈을 끌어오지 않게 node 기본 모듈만 쓴다.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * 사용자 전체 DevWiki 폴더. DEVWIKI_HOME으로 바꿀 수 있다 (테스트가 실제 목록을 건드리지 않게).
 * 프로젝트의 `.devwiki`와 이름을 다르게 둔다. 같으면 홈 폴더가 프로젝트로 보인다(옛 판 DevWiki에도).
 */
export function devwikiHome(env: NodeJS.ProcessEnv = process.env): string {
  return env['DEVWIKI_HOME'] || join(homedir(), '.devwiki-hub');
}

export type UserLanguage = 'auto' | 'ko' | 'en';

/** 허브 설정 화면에서 바꾸는 사용자 전체 설정 */
export interface UserSettings {
  /** 언어를 auto로 둔 프로젝트와 허브가 따르는 언어. auto면 시스템 로캘 */
  language: UserLanguage;
}

const settingsFile = (home: string) => join(home, 'settings.json');

export function readUserSettings(home = devwikiHome()): UserSettings {
  try {
    const raw = JSON.parse(readFileSync(settingsFile(home), 'utf8')) as Partial<UserSettings>;
    return { language: raw.language === 'ko' || raw.language === 'en' ? raw.language : 'auto' };
  } catch {
    return { language: 'auto' };
  }
}

export function writeUserSettings(settings: UserSettings, home = devwikiHome()): void {
  mkdirSync(home, { recursive: true });
  // 다른 프로세스가 동시에 읽어도 반쯤 쓴 파일을 보지 않게 임시 파일을 옮겨 바꾼다
  const file = settingsFile(home);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}
