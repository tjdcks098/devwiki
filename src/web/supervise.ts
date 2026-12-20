// 감독 프로세스 (MS-006): 런처로 띄운 serve·hub는 얇은 부모로 남고, 실제 서버는 자식으로 돈다.
// 업데이트 버튼이 새 판으로 바꾼 뒤 자식이 RESTART_EXIT_CODE로 끝나면, 부모가 런처로 자식을 다시 띄워 새 판(current)을 쓴다.
// 부모가 그대로 남으니 터미널의 요청 로그와 Ctrl+C가 이어진다. 새 프로세스로 갈아 끼우고 부모가 끝나면 터미널이 자식을 놓친다.
import { spawn } from 'node:child_process';
import { currentVersion } from '../core/api.ts';

/** 자식이 "새 판으로 다시 띄워 달라"며 끝낼 때의 종료 코드 (sysexits의 EX_TEMPFAIL) */
export const RESTART_EXIT_CODE = 75;
const SUPERVISED_ENV = 'DEVWIKI_SUPERVISED';

/** 지금 쓰는 판(current)을 다시 읽는 간격. 몇 바이트짜리 파일 하나를 읽는다 */
export const VERSION_WATCH_MS = 5000;

/**
 * 지금 쓰는 판이 바뀌면 onChange를 한 번 부른다. devwiki upgrade나 다른 서버의 화면이 판을 바꿔도 감독 아래 서버가 따라가게 한다.
 * 이 프로세스의 판이 아니라 시작할 때 읽은 값과 견준다: 둘이 어긋난 설치에서 끝없이 다시 뜨지 않게.
 * 돌려준 함수로 멈춘다
 */
export function watchActiveVersion(onChange: (version: string) => void, intervalMs = VERSION_WATCH_MS, home?: string): () => void {
  const start = currentVersion(home);
  const timer = setInterval(() => {
    const now = currentVersion(home);
    if (now === undefined || now === start) return;
    clearInterval(timer);
    onChange(now);
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * 이 프로세스가 감독 아래의 자식인지. 한 번 읽고 환경에서 지운다:
 * 이 서버가 띄우는 다른 서버(허브가 띄우는 프로젝트 서버 등)는 스스로 감독을 둬야 한다
 */
export function takeSupervised(): boolean {
  const on = process.env[SUPERVISED_ENV] === '1';
  delete process.env[SUPERVISED_ENV];
  return on;
}

/**
 * 런처로 같은 인자의 자식을 띄우고, 자식이 RESTART_EXIT_CODE로 끝나면 다시 띄운다. 그 밖에는 자식의 종료 코드로 끝난다.
 * Ctrl+C는 터미널이 부모와 자식에 함께 보내므로 부모는 자식이 끝나기를 기다린다. 부모에게만 온 종료 신호는 자식에 넘긴다
 */
export function superviseSelf(launcher: string, args: string[]): Promise<number> {
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn> | undefined;
    const forward = (signal: NodeJS.Signals) => () => {
      child?.kill(signal);
    };
    const onInt = () => {};
    const onTerm = forward('SIGTERM');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    const start = () => {
      const c = spawn(process.execPath, [launcher, ...args], { stdio: 'inherit', windowsHide: true, env: { ...process.env, [SUPERVISED_ENV]: '1' } });
      child = c;
      c.on('error', () => finish(1));
      c.on('exit', code => (code === RESTART_EXIT_CODE ? start() : finish(code ?? 1)));
    };
    const finish = (code: number) => {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      resolve(code);
    };
    start();
  });
}
