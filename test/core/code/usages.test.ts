import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { getSymbolUsages, updateCodeIndex } from '../../../src/core/api.ts';
import { lastSegment } from '../../../src/core/code/usages.ts';
import { setupFixtureWiki as setup } from '../../helpers.ts';

test('쓰인 곳은 정의 줄을 빼고, 주석·문자열 안은 빼며, 그 줄을 품은 심볼을 함께 준다', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src/use.js'), "// hashPassword in a comment\nconst s = 'hashPassword';\nexport function go() {\n  return hashPassword('x');\n}\n");
  await updateCodeIndex(wiki);
  const r = await getSymbolUsages(wiki, 'src/util/helpers.ts', 'hashPassword');
  assert.equal(r.name, 'hashPassword');
  assert.deepEqual(
    r.usages.map(u => [u.path, u.line, u.inside]),
    [
      ['src/auth/service.ts', 1, null],
      ['src/auth/service.ts', 9, 'AuthService.login'],
      ['src/use.js', 4, 'go'],
    ],
    'TS와 JS는 서로 부를 수 있어 함께 찾는다',
  );
  assert.equal(r.total, 3);
  assert.match(r.usages[1]!.text, /^return hashPassword/);
});

test('멤버 심볼은 마지막 이름 조각으로 찾고, 없는 심볼은 찾을 수 없다고 답한다', async () => {
  assert.equal(lastSegment('AuthService.login'), 'login');
  assert.equal(lastSegment('Store::rot'), 'rot');
  const { wiki } = setup();
  await updateCodeIndex(wiki);
  const r = await getSymbolUsages(wiki, 'src/auth/service.ts', 'AuthService.login');
  assert.equal(r.name, 'login');
  await assert.rejects(getSymbolUsages(wiki, 'src/auth/service.ts', 'Nope'), /notFound|Nope/);
});
