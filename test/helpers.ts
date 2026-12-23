import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after } from 'node:test';
import { createWikiSkeleton, openWiki, type Wiki } from '../src/core/api.ts';

// 테스트 결과가 실행하는 PC의 언어에 따라 달라지지 않게, 프로세스 안에서 여는 위키도 영어로 고정한다.
process.env['DEVWIKI_LANG'] = 'en';
// 사용자 전체 프로젝트 목록(~/.devwiki-hub)을 건드리지 않게 임시 폴더로 돌린다. CLI 자식 프로세스도 물려받는다.
const HOME = mkdtempSync(join(tmpdir(), 'devwiki-home-'));
process.env['DEVWIKI_HOME'] = HOME;
// Windows에서는 방금 끝난 자식 프로세스(서버·git)가 파일을 잠깐 더 잡고 있어 지우기가 EPERM으로 실패할 수 있다. 잠깐씩 다시 시도한다
const RM = { recursive: true, force: true, maxRetries: 10, retryDelay: 100 } as const;
process.on('exit', () => rmSync(HOME, RM));
// 런처가 띄운 서버를 dev 감시로 돌리지 않는다. 감시는 서버를 꺼도 고칠 때까지 남는다
process.env['DEVWIKI_DEVWATCH'] = '0';

/** denyCreate로 막은 폴더를 되돌리는 일. after는 건 순서대로 돌아 따로 걸면 폴더를 지운 뒤에 되돌리게 되고, POSIX에서는 막힌 폴더를 지우지 못한다 */
const denied: (() => void)[] = [];

function removeDir(dir: string): void {
  for (const undo of denied.splice(0)) undo();
  rmSync(dir, RM);
}

const CLI = fileURLToPath(new URL('../src/cli/main.ts', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/sample-ts/', import.meta.url));

/**
 * fixture를 임시 폴더로 복사하고 .devwiki 골격을 만들어 연다 (스캔은 하지 않음).
 * Windows는 열린 DB 파일을 지울 수 없으므로, 닫기와 지우기를 한 hook에서 순서대로 한다.
 */
export function setupFixtureWiki(): { root: string; wiki: Wiki } {
  const root = mkdtempSync(join(tmpdir(), 'devwiki-test-'));
  cpSync(FIXTURE, root, { recursive: true });
  createWikiSkeleton(root);
  const wiki = openWiki(root);
  after(() => {
    wiki.close();
    removeDir(root);
  });
  return { root, wiki };
}

/** 테스트가 끝나면 지워지는 임시 폴더 */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'devwiki-test-'));
  after(() => removeDir(dir));
  return dir;
}

/** 임시 폴더(tempDir, setupFixtureWiki)나 그 안의 폴더에 새 파일을 만들지 못하게 막는다. 테스트가 끝나면 되돌린다. 막을 수 없는 계정(root)이면 false */
export function denyCreate(dir: string): boolean {
  if (process.platform === 'win32') {
    const icacls = (...args: string[]) => spawnSync('icacls', [dir, ...args], { windowsHide: true }).status === 0;
    denied.push(() => icacls('/remove:d', '*S-1-1-0'));
    return icacls('/deny', '*S-1-1-0:(WD,AD)');
  }
  if (process.getuid?.() === 0) return false;
  chmodSync(dir, 0o555);
  denied.push(() => chmodSync(dir, 0o755));
  return true;
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** 출력 언어를 고정하기 위해 DEVWIKI_LANG을 항상 지정한다. */
export function runCli(args: string[], lang: 'en' | 'ko' = 'en'): CliResult {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DEVWIKI_LANG: lang },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
