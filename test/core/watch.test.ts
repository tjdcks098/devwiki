import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { openWiki, refreshWiki, writeWikiReport } from '../../src/core/api.ts';
import { watchWiki } from '../../src/core/watch.ts';
import { setupFixtureWiki } from '../helpers.ts';

test('위키 변경 감시: 다른 프로세스가 색인한 코드 변경과 옮긴 파일, 새 보고서와 연결 제안을 알리고, 바뀐 것이 없으면 조용하다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  let notice: (() => void) | undefined;
  let count = 0;
  const watching = watchWiki(wiki.paths, wiki.db, () => {
    count++;
    notice?.();
  }, 30);
  /** 고친 뒤 알림이 올 때까지. 5초 안에 안 오면 실패 */
  const heard = async (what: string, change: () => unknown) => {
    const before = count;
    const told = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`알림 없음: ${what}`)), 5000);
      notice = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    await change();
    await told;
    assert.ok(count > before);
    // 한 번의 변경이 두 번 나뉘어 알려져도 다음 확인에 섞이지 않게 가라앉기를 기다린다
    await new Promise(r => setTimeout(r, 150));
  };
  try {
    // macOS는 fs.watch가 돌아온 뒤에 감시가 시작된다
    await new Promise(r => setTimeout(r, 200));
    // hook처럼 다른 프로세스가 고친 파일만 색인하고 끝난다. 걸린 문서가 없어 연결 상태는 그대로다
    await heard('코드 변경', async () => {
      const hook = openWiki(root);
      appendFileSync(join(root, 'src/types.ts'), '\nexport type Added = 1;\n');
      await refreshWiki(hook, { paths: ['src/types.ts'] });
      hook.close();
    });
    // MCP처럼 DB를 열어 둔 프로세스가 색인하면 Windows의 폴더 감시는 울리지 않을 수 있다. 주기 확인이 부르는 check가 잡는다
    const mcp = openWiki(root);
    await refreshWiki(mcp);
    await heard('옮긴 파일', async () => {
      renameSync(join(root, 'src/types.ts'), join(root, 'src/kinds.ts'));
      await refreshWiki(mcp, { scanCode: true });
      watching.check();
    });
    await heard('보고서', () => writeWikiReport(wiki, { title: 'Done', html: '<p>ok</p>', verification: 'not_needed' } as never));
    await heard('재확인', () => writeFileSync(join(wiki.paths.dir, 'reconfirm.yaml'), '# reconfirm\n'));
    await heard('연결 제안', () => writeFileSync(wiki.paths.linkProposals, 'LP-1: {}\n'));

    const quiet = count;
    writeFileSync(join(wiki.paths.dir, 'usage.log'), 'x\n');
    await refreshWiki(mcp, { scanCode: true });
    watching.check();
    await new Promise(r => setTimeout(r, 300));
    mcp.close();
    assert.equal(count, quiet, '열람 기록과 바뀐 것 없는 확인에는 알리지 않는다');
  } finally {
    watching.stop();
  }
});

test('git이 파일을 바꾸는 중에는 알리지 않고, 끝난 뒤에 알린다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const lock = join(root, '.git', 'index.lock');
  mkdirSync(join(root, '.git'));
  let count = 0;
  const watching = watchWiki(wiki.paths, wiki.db, () => count++, 30);
  try {
    writeFileSync(lock, '');
    writeFileSync(wiki.paths.linkProposals, 'LP-1: {}\n');
    watching.check();
    await new Promise(r => setTimeout(r, 200));
    assert.equal(count, 0, '지금 알리면 화면이 미룬 동기화의 옛 색인을 읽는다');
    rmSync(lock);
    for (let i = 0; i < 100 && count === 0; i++) await new Promise(r => setTimeout(r, 50));
    assert.equal(count, 1);
  } finally {
    watching.stop();
  }
});
