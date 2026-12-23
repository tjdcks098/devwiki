import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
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

test('검토 탭의 절을 부르는 안내는 화면에 적힌 이름 그대로다', () => {
  for (const m of [ko, en]) {
    assert.ok(m['links.pendingEdit'].includes(`"${m['gui.todo.edited']}"`), m['links.pendingEdit']);
    assert.ok(m['approvals.header'].includes(`"${m['gui.todo.edited']}"`), m['approvals.header']);
    assert.ok(m['links.header'].includes(`"${m['gui.todo.links']}"`), m['links.header']);
  }
});

test('쓰지 않는 문구가 남아 있지 않다', () => {
  const src = join(import.meta.dirname, '../../src');
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(f => /\.tsx?$/.test(f) && !/[\\/]i18n[\\/](?:ko|en)\.ts$/.test(f));
  const code = files.map(f => readFileSync(join(src, f), 'utf8')).join('\n');
  // 값으로 이어 만드는 키는 앞부분만 본다. 무엇이든 맞는 `gui.`은 화면의 Badge가 받는 종류로 좁힌다
  const made = [...code.matchAll(/`((?:[a-z]\w*\.){2,})\$\{/gi)].map(m => m[1]!);
  const badges = /function Badge\(\{[^}]*\}: \{ kind: ([^;]*);/.exec(code)![1]!.match(/\w+/g)!.map(k => `gui.${k}.`);
  const unused = Object.keys(en).filter(key => !['\'', '"', '`'].some(q => code.includes(q + key + q)) && ![...made, ...badges].some(p => key.startsWith(p)));
  assert.deepEqual(unused, []);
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
