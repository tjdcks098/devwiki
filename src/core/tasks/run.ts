// 실행기(MS-003)의 부품: 설명 작업을 제공자에 보낼 글로 바꾸고, 실행이 한 번에 하나만 돌게 잠근다.
// 흐름(묶음 거두기 → 낡은 설명 담기 → 보내기 → 저장)은 api.ts의 runTasks가 맡는다.
import { openSync, closeSync, readFileSync, rmSync, writeSync } from 'node:fs';
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { guardWikiLinks } from '../fsx.ts';
import { renderTerms, type Glossary } from '../glossary/glossary.ts';
import { estimateTokens } from '../render/text.ts';
import type { Translate } from '../i18n/index.ts';
import type { ExplainRequest } from '../llm/provider.ts';
import { renderExplainTask } from './explain.ts';
import type { Task } from './queue.ts';

/** 용어집은 통째로 참고 자료에 넣는다. 모든 작업이 같은 글이라 캐시가 맞고, 코드에 이름이 안 나온 용어도 말을 고르는 데 쓴다 */
export function explainRequest(db: Db, root: string, t: Translate, task: Task, glossary: Glossary = {}): ExplainRequest {
  const terms = renderTerms(glossary);
  return {
    id: task.id,
    system: t('llm.explain.system'),
    ...(terms && { reference: t('llm.explain.glossary', { terms }) }),
    prompt: renderExplainTask(db, root, t, task, false),
  };
}

/** 요청마다 글 밖에 붙는 몫(구조화 출력 형식·메시지 틀). Claude에서 잰 값은 약 290토큰이다 */
const REQUEST_OVERHEAD = 300;

/** 요청 하나의 입력 토큰 어림 (시스템·참고 자료·작업 글과 요청 틀) */
export const requestTokens = (req: ExplainRequest) => REQUEST_OVERHEAD + estimateTokens(req.system + (req.reference ?? '') + req.prompt);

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
  guardWikiLinks(file);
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
