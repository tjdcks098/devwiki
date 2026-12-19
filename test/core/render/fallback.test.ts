import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, refreshWiki, syncFallbackFiles, writeIntentDoc } from '../../../src/core/api.ts';
import { FALLBACK_BEGIN, FALLBACK_END } from '../../../src/core/render/fallback.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const NOW = new Date(2026, 11, 19, 10, 0, 0);

test('AGENTS.md의 관리 구역에 지시문과 must 결정 제목을 쓰고, 구역 밖 글과 줄바꿈은 그대로 둔다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const file = join(root, 'AGENTS.md');
  writeFileSync(file, '# 우리 규칙\r\n\r\n손으로 쓴 글\r\n');
  await refreshWiki(wiki, { now: NOW });
  const dec = writeIntentDoc(wiki, { type: 'decision', title: '토큰을 검증한다', strength: 'must' }, NOW);
  acceptIntentDoc(wiki, dec.id, NOW);

  const text = readFileSync(file, 'utf8');
  assert.match(text, /^# 우리 규칙\r\n\r\n손으로 쓴 글\r\n/);
  assert.ok(text.includes(FALLBACK_BEGIN) && text.includes(FALLBACK_END));
  assert.match(text, new RegExp(`- ${dec.id} 토큰을 검증한다`));
  assert.match(text, /wiki_context_for/);
  assert.doesNotMatch(text.replace(/\r\n/g, ''), /\n/, 'CRLF 파일은 CRLF로 둔다');

  const before = statSync(file).mtimeMs;
  assert.deepEqual(syncFallbackFiles(wiki), [], '내용이 같으면 쓰지 않는다');
  assert.equal(statSync(file).mtimeMs, before);
  assert.equal(text.split(FALLBACK_BEGIN).length, 2, '구역은 하나만 둔다');
});

test('설정에서 파일 목록을 비우면 쓰지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, '.devwiki', 'config.yaml'), 'fallback:\n  files: []\n');
  wiki.close();
  const { openWiki } = await import('../../../src/core/api.ts');
  const reopened = openWiki(root);
  try {
    await refreshWiki(reopened, { now: NOW });
    writeIntentDoc(reopened, { type: 'topic', title: '주제', body: '설명' }, NOW);
    assert.deepEqual(syncFallbackFiles(reopened), []);
    assert.equal(existsSync(join(root, 'AGENTS.md')), false);
  } finally {
    reopened.close();
  }
});
