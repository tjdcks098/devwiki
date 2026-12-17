import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after } from 'node:test';

const CLI = fileURLToPath(new URL('../src/cli/main.ts', import.meta.url));

/** 테스트가 끝나면 지워지는 임시 폴더 */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'devwiki-test-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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
