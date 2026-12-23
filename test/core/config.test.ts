import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { DEFAULT_CONFIG, loadConfig, renderConfigTemplate, writeConfigSection } from '../../src/core/config/index.ts';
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

test('LLM 실행기는 기본으로 꺼져 있고, 켜면 나머지는 기본값을 쓴다', () => {
  assert.equal(DEFAULT_CONFIG.llm.provider, 'none');
  const { config } = loadConfig(write('llm:\n  provider: claude\n'));
  assert.deepEqual(config.llm, { provider: 'claude', model: '', effort: 'medium' });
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
    ['llm:\n  provider: openai\n', 'llm.provider', /one of: none, claude/],
    ['llm:\n  effort: max\n', 'llm.effort', /one of: low, medium, high/],
    ['llm:\n  model: 3\n', 'llm.model', /string/],
    ["fallback:\n  files: ['.git/config']\n", 'fallback.files', /relative to the root/],
    ["fallback:\n  files: ['GIT~1/hooks/post-commit']\n", 'fallback.files', /relative to the root/],
    ["fallback:\n  files: ['.git::$INDEX_ALLOCATION/config']\n", 'fallback.files', /relative to the root/],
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

test('writeConfigSection은 그 절의 글자만 바꿔 다른 절의 주석 정렬·빈 줄을 그대로 두고, 절이 없으면 설명 주석과 함께 끝에 더한다', () => {
  const ko = createTranslator('ko');
  const head = '# 사람이 쓴 주석\nbrief:\n  tokens: 1500        # 줄 주석\n  staleTop: 5        # 정렬\n';
  const file = write(head);
  writeConfigSection(file, 'review', { watch: ['src/**'] }, ko);
  assert.equal(readFileSync(file, 'utf8'), `${head}\n# ${ko('config.template.review')}\nreview:\n  watch:\n    - src/**\n`);
  assert.deepEqual(loadConfig(file).config.review.watch, ['src/**']);

  const tail = '\n# 다음 절\ngui:\n  port: auto    # 포트\n';
  const mid = write(`${head}\n# 검토\nreview:\n  watch:\n    - a   # 지울 항목\n    - b\n${tail}`);
  writeConfigSection(mid, 'review', { watch: [] }, ko);
  assert.equal(readFileSync(mid, 'utf8'), `${head}\n# 검토\nreview:\n  watch: []\n${tail}`, '가운데 절도 그 절만 바뀐다');
  writeConfigSection(mid, 'review', { watch: ['x.ts'] }, ko);
  assert.equal(readFileSync(mid, 'utf8'), `${head}\n# 검토\nreview:\n  watch:\n    - x.ts\n${tail}`);

  const crlf = write('brief:\r\n  tokens: 1500   # 주석\r\n');
  writeConfigSection(crlf, 'review', { watch: ['a'] }, ko);
  assert.equal(readFileSync(crlf, 'utf8'), `brief:\r\n  tokens: 1500   # 주석\r\n\r\n# ${ko('config.template.review')}\r\nreview:\r\n  watch:\r\n    - a\r\n`, 'CRLF 파일은 CRLF로 남는다');

  const template = renderConfigTemplate(createTranslator('en'));
  const fresh = join(tempDir(), 'new.yaml');
  writeConfigSection(fresh, 'review', { watch: ['a.ts'] }, createTranslator('en'));
  assert.equal(readFileSync(fresh, 'utf8'), template.replace('review:\n  watch: []\n', 'review:\n  watch:\n    - a.ts\n'), '파일이 없으면 템플릿에서 그 절만 바꾼다');
  assert.deepEqual(loadConfig(fresh).config, { ...DEFAULT_CONFIG, review: { watch: ['a.ts'] } });
  assert.throws(() => loadConfig(write('review:\n  watch: src\n')), /review\.watch/);
});

test('gui.port는 auto나 1~65535 정수만 받는다', () => {
  for (const ok of ['auto', 7811, 65535]) assert.deepEqual(loadConfig(write(`gui:\n  port: ${ok}\n`)).config.gui.port, ok);
  for (const bad of ['"x"', 0, 70000, 7811.5]) assert.throws(() => loadConfig(write(`gui:\n  port: ${bad}\n`)), /gui\.port/);
});

test('설정에 __proto__가 있어도 모르는 키로 알릴 뿐, 이 프로세스의 다른 객체를 바꾸지 않는다', () => {
  const before = Object.prototype.toString;
  try {
    assert.deepEqual(loadConfig(write('__proto__:\n  toString: x\n')).unknownKeys, ['__proto__']);
    assert.equal(Object.prototype.toString, before);
  } finally {
    Object.defineProperty(Object.prototype, 'toString', { value: before, writable: true, configurable: true, enumerable: false });
  }
});
