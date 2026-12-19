// 실행기(MS-003)의 부품: 설명 작업을 제공자에 보낼 글로 바꾸고, 실행이 한 번에 하나만 돌게 잠근다.
// 흐름(묶음 거두기 → 낡은 설명 담기 → 보내기 → 저장)은 api.ts의 runTasks가 맡는다.
import { openSync, closeSync, readFileSync, rmSync, writeSync } from 'node:fs';
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import type { Translate } from '../i18n/index.ts';
import type { ExplainRequest } from '../llm/provider.ts';
import { renderExplainTask } from './explain.ts';
import type { Task } from './queue.ts';

export function explainRequest(db: Db, root: string, t: Translate, task: Task): ExplainRequest {
  return { id: task.id, system: t('llm.explain.system'), prompt: renderExplainTask(db, root, t, task, false) };
}

/** 보낼 글 길이로 어림한 입력 토큰. 코드와 한글이 섞인 글은 글자 3개에 1토큰 남짓이다 */
export const estimateTokens = (text: string) => Math.ceil(text.length / 3);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: 있는데 신호를 보낼 권한이 없을 뿐이다
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 실행 잠금. CLI와 GUI가 같은 작업을 동시에 보내 비용을 두 번 쓰지 않게 한다.
 * 실행은 몇 분 걸릴 수 있어 짧은 파일 잠금(updateFile)과 따로 둔다. 잠근 프로세스가 죽었으면 넘겨받는다.
 */
export function acquireRunLock(file: string): () => void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const pid = Number(readFileSync(file, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) throw new DevWikiError('llm.busy', { pid: String(pid) });
      rmSync(file, { force: true });
    }
  }
  throw new DevWikiError('llm.busy', { pid: '?' });
}
