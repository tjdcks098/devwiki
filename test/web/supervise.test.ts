import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { RESTART_EXIT_CODE, superviseSelf, takeSupervised } from '../../src/web/supervise.ts';
import { tempDir } from '../helpers.ts';

test('감독: 자식이 RESTART_EXIT_CODE로 끝나면 런처로 다시 띄우고, 그 밖의 종료 코드로 끝나면 그 코드로 끝난다', async () => {
  const dir = tempDir();
  const log = join(dir, 'runs.txt');
  writeFileSync(log, '');
  // 가짜 런처: 실행마다 인자와 감독 표시를 적고, 첫 실행은 다시 띄워 달라며, 두 번째는 3으로 끝난다
  const launcher = join(dir, 'launcher.mjs');
  writeFileSync(
    launcher,
    `import { appendFileSync, readFileSync } from 'node:fs';
const log = ${JSON.stringify(log)};
const runs = readFileSync(log, 'utf8').split('\\n').filter(Boolean).length;
appendFileSync(log, JSON.stringify({ args: process.argv.slice(2), supervised: process.env.DEVWIKI_SUPERVISED }) + '\\n');
process.exit(runs === 0 ? ${RESTART_EXIT_CODE} : 3);
`,
  );
  const code = await superviseSelf(launcher, ['serve', '--port', '7900']);
  assert.equal(code, 3);
  const runs = readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { args: string[]; supervised?: string });
  assert.equal(runs.length, 2);
  for (const r of runs) assert.deepEqual(r, { args: ['serve', '--port', '7900'], supervised: '1' });
});

test('감독 표시는 한 번 읽으면 환경에서 지운다 (이 서버가 띄우는 다른 서버는 스스로 감독을 둔다)', () => {
  process.env['DEVWIKI_SUPERVISED'] = '1';
  assert.equal(takeSupervised(), true);
  assert.equal(process.env['DEVWIKI_SUPERVISED'], undefined);
  assert.equal(takeSupervised(), false);
});
