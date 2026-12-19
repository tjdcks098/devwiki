import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { DEFAULT_CONFIG, loadConfig, renderConfigTemplate, writeConfigValue } from '../../src/core/config/index.ts';
import { DevWikiError } from '../../src/core/errors.ts';
import { createTranslator } from '../../src/core/i18n/index.ts';
import { tempDir } from '../helpers.ts';

const write = (content: string) => {
  const file = join(tempDir(), 'config.yaml');
  writeFileSync(file, content);
  return file;
};

test('설정 파일이 없거나 비어 있으면 기본값을 쓴다', () => {
  assert.deepEqual(loadConfig(join(tempDir(), 'none.yaml')).config, DEFAULT_CONFIG);
  assert.deepEqual(loadConfig(write('')).config, DEFAULT_CONFIG);
});

test('일부만 지정하면 나머지는 기본값을 유지한다', () => {
  const { config } = loadConfig(write('brief:\n  tokens: 1500\nexclude: ["vendor/**"]\n'));
  assert.equal(config.brief.tokens, 1500);
  assert.equal(config.brief.staleTop, DEFAULT_CONFIG.brief.staleTop);
  assert.deepEqual(config.exclude, ['vendor/**'], '목록은 합치지 않고 통째로 바꾼다');
});

test('알 수 없는 키는 무시하고 알려준다', () => {
  const { config, unknownKeys } = loadConfig(write('foo: 1\nbrief:\n  bar: 2\n'));
  assert.deepEqual(unknownKeys, ['foo', 'brief.bar']);
  assert.deepEqual(config, DEFAULT_CONFIG);
});

test('잘못된 값은 키와 이유를 담은 오류를 낸다', () => {
  const t = createTranslator('en');
  const cases: [string, string, RegExp][] = [
    ['language: fr\n', 'language', /one of: auto, en, ko/],
    ['brief:\n  tokens: -1\n', 'brief.tokens', /positive integer/],
    ['brief: 3\n', 'brief', /mapping/],
    ['lifecycle:\n  changeRatio: 1.5\n', 'lifecycle.changeRatio', /at most 1/],
    ['exclude: [1, 2]\n', 'exclude', /list of strings/],
  ];
  for (const [yaml, key, reason] of cases) {
    assert.throws(() => loadConfig(write(yaml)), (e: unknown) => {
      assert.ok(e instanceof DevWikiError);
      assert.equal(e.params['key'], key);
      assert.match(e.format(t), reason);
      return true;
    });
  }
});

test('YAML 문법 오류는 parseError로 알린다', () => {
  assert.throws(() => loadConfig(write('brief: [\n')), (e: unknown) => e instanceof DevWikiError && e.key === 'config.parseError');
});

test('init이 쓰는 템플릿은 기본값과 같은 설정으로 읽힌다', () => {
  for (const lang of ['en', 'ko'] as const) {
    const file = write(renderConfigTemplate(createTranslator(lang)));
    assert.deepEqual(loadConfig(file).config, DEFAULT_CONFIG, lang);
    assert.deepEqual(parse(renderConfigTemplate(createTranslator(lang))), DEFAULT_CONFIG, lang);
  }
});

test('writeConfigValue는 값 하나만 바꾸고 주석과 다른 값은 그대로 두며, 파일이 없으면 템플릿으로 만든다', () => {
  const file = write('# 사람이 쓴 주석\nbrief:\n  tokens: 1500   # 줄 주석\n');
  writeConfigValue(file, ['review', 'watch'], ['src/**'], createTranslator('ko'));
  const text = readFileSync(file, 'utf8');
  assert.match(text, /# 사람이 쓴 주석/);
  assert.match(text, /# 줄 주석/);
  assert.deepEqual(loadConfig(file).config.review.watch, ['src/**']);
  assert.equal(loadConfig(file).config.brief.tokens, 1500);

  const fresh = join(tempDir(), 'new.yaml');
  writeConfigValue(fresh, ['review', 'watch'], ['a.ts'], createTranslator('en'));
  assert.deepEqual(loadConfig(fresh).config, { ...DEFAULT_CONFIG, review: { watch: ['a.ts'] } });
  assert.throws(() => loadConfig(write('review:\n  watch: src\n')), /review\.watch/);
});

test('gui.port는 auto나 1~65535 정수만 받는다', () => {
  for (const ok of ['auto', 7811, 65535]) assert.deepEqual(loadConfig(write(`gui:\n  port: ${ok}\n`)).config.gui.port, ok);
  for (const bad of ['"x"', 0, 70000, 7811.5]) assert.throws(() => loadConfig(write(`gui:\n  port: ${bad}\n`)), /gui\.port/);
});
