// dev 감시: 소스(src/*.ts)로 실행한 런처가 띄우는 GUI 서버·허브를 자식으로 돌리고,
// 서버 코드나 빌드한 화면(web-dist)이 바뀌면 다시 띄운다. 페이지는 서버가 바뀐 것을 알고 스스로 새로 고친다.
// node --watch를 쓰지 않는 이유: 서버가 유휴 종료해도 감시가 남아, 5분 유휴 종료가 무너진다.
// 사용: node devwatch.ts [--vite] -- <cli> <인자...>   (--vite: 화면 코드를 vite build --watch로 함께 빌드한다)
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, watch } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IDLE_EXIT_SECONDS, probe } from './launch.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SRC = join(ROOT, 'src');
const UI = join(SRC, 'web', 'ui') + sep;
const DIST = join(ROOT, 'web-dist');
const DEBOUNCE_MS = 300;

const dashes = process.argv.indexOf('--');
const withVite = dashes > 0 && process.argv.slice(2, dashes).includes('--vite');
const command = process.argv.slice(dashes + 1);
const portArg = command.indexOf('--port');
const port = portArg >= 0 ? Number(command[portArg + 1]) : undefined;

let child: ChildProcess | undefined;
let vite: ChildProcess | undefined;
let crashTimer: NodeJS.Timeout | undefined;

function shutdown(code: number): never {
  child?.kill();
  vite?.kill();
  process.exit(code);
}

function start(): void {
  clearTimeout(crashTimer);
  // 떼어 놓지 않고 창을 숨기면 숨은 콘솔을 받는다. 그 아래 git도 창을 만들지 않는다
  const c = spawn(process.execPath, command, { stdio: 'ignore', windowsHide: true, env: { ...process.env, DEVWIKI_DEV: '1' } });
  child = c;
  c.on('exit', code => {
    if (child !== c) return; // 다시 띄우려고 끈 것
    child = undefined;
    // 유휴 종료처럼 스스로 정상 종료했으면 감시도 끝낸다
    if (code === 0) shutdown(0);
    // 오류로 끝났다(고치는 중인 코드 등). 다음 변경을 기다리되, 그동안 고치지 않으면 끝낸다
    crashTimer = setTimeout(() => shutdown(1), IDLE_EXIT_SECONDS * 1000);
  });
}

async function restart(): Promise<void> {
  const old = child;
  child = undefined;
  if (old && old.exitCode === null && old.signalCode === null) {
    await new Promise(resolve => {
      old.once('exit', resolve);
      old.kill();
    });
  }
  // 서버가 죽어 있던 사이 다른 서버가 이 포트를 잡았으면(허브가 새로 띄운 것 등) 물러난다
  if (port !== undefined && (await probe(port, 500)).kind !== 'free') shutdown(0);
  start();
}

let queue = Promise.resolve();
let timer: NodeJS.Timeout | undefined;
const schedule = () => {
  clearTimeout(timer);
  timer = setTimeout(() => (queue = queue.then(restart)), DEBOUNCE_MS);
};

// 서버 코드: 화면 코드(src/web/ui)는 빌드 결과(web-dist)로 따로 본다
watch(SRC, { recursive: true }, (_event, name) => {
  if (name && name.endsWith('.ts') && !join(SRC, name).startsWith(UI)) schedule();
});

// 빌드한 화면: vite는 바뀌지 않은 파일도 다시 쓰므로, 내용 해시가 붙은 assets 이름이 바뀌었을 때만 다시 띄운다
const distSignature = () => {
  try {
    return readdirSync(join(DIST, 'assets')).sort().join('|');
  } catch {
    return '';
  }
};
let lastDist = distSignature();
let distTimer: NodeJS.Timeout | undefined;
if (existsSync(DIST)) {
  watch(DIST, { recursive: true }, () => {
    clearTimeout(distTimer);
    distTimer = setTimeout(() => {
      const now = distSignature();
      if (now === '' || now === lastDist) return;
      lastDist = now;
      schedule();
    }, 500);
  });
}

if (withVite) {
  const bin = join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  if (existsSync(bin)) vite = spawn(process.execPath, [bin, 'build', '--watch'], { cwd: ROOT, stdio: 'ignore', windowsHide: true });
}

start();
