import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readUserSettings, writeUserSettings } from '../../src/core/home.ts';
import { en } from '../../src/core/i18n/en.ts';
import { createTranslator, resolveLang } from '../../src/core/i18n/index.ts';
import { ko } from '../../src/core/i18n/ko.ts';

test('한국어 카탈로그는 영어와 같은 키를 갖는다', () => {
  assert.deepEqual(Object.keys(ko).sort(), Object.keys(en).sort());
});

test('카탈로그마다 자리표시자 이름이 같다', () => {
  const names = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
  for (const key of Object.keys(en) as (keyof typeof en)[]) {
    assert.deepEqual(names(ko[key]), names(en[key]), key);
  }
});

test('자리표시자를 채우고, 모르는 자리표시자는 그대로 둔다', () => {
  const t = createTranslator('en');
  assert.equal(t('cli.unknownCommand', { name: 'foo' }), 'Unknown command: foo. Run "devwiki --help".');
  assert.equal(t('cli.unknownCommand'), 'Unknown command: {name}. Run "devwiki --help".');
});

test('언어 우선순위는 환경 변수 > 설정 > 시스템이다', () => {
  assert.equal(resolveLang('en', { DEVWIKI_LANG: 'ko' }), 'ko');
  assert.equal(resolveLang('ko', {}), 'ko');
  assert.equal(resolveLang('en', { DEVWIKI_LANG: 'fr' }), 'en');
  assert.ok(['en', 'ko'].includes(resolveLang('auto', {})));
});

test('프로젝트 언어가 auto면 사용자 전체 설정(허브 설정 화면)을 따르고, 그것도 auto면 시스템이다', () => {
  const home = mkdtempSync(join(tmpdir(), 'devwiki-home-'));
  assert.deepEqual(readUserSettings(home), { language: 'auto' }, '파일이 없으면 auto');
  writeUserSettings({ language: 'ko' }, home);
  assert.equal(resolveLang('auto', { DEVWIKI_HOME: home }), 'ko');
  assert.equal(resolveLang('en', { DEVWIKI_HOME: home }), 'en', '프로젝트가 정한 언어가 먼저다');
  assert.equal(resolveLang('auto', { DEVWIKI_HOME: home, DEVWIKI_LANG: 'en' }), 'en', '환경 변수가 가장 먼저다');
  writeUserSettings({ language: 'auto' }, home);
  assert.ok(['en', 'ko'].includes(resolveLang('auto', { DEVWIKI_HOME: home })));
});
