import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { toPosix, toRepoRelative, wikiPaths } from '../../src/core/paths.ts';

test('toPosix는 역슬래시를 슬래시로 바꾼다', () => {
  assert.equal(toPosix('src\\auth\\service.ts'), 'src/auth/service.ts');
  assert.equal(toPosix('src/auth/service.ts'), 'src/auth/service.ts');
});

test('toRepoRelative는 OS와 무관하게 / 표기의 상대 경로를 준다', () => {
  const root = join('repo');
  assert.equal(toRepoRelative(root, join(root, 'src', 'a.ts')), 'src/a.ts');
});

test('wikiPaths는 .devwiki 아래 경로를 만든다', () => {
  const p = wikiPaths('root');
  assert.equal(p.dir, join('root', '.devwiki'));
  assert.equal(p.db, join('root', '.devwiki', 'index.db'));
  assert.equal(p.bootstrap, join('root', '.devwiki', 'proposals', 'bootstrap'));
});
