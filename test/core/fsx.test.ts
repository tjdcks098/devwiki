import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { DevWikiError } from '../../src/core/errors.ts';
import { LOCK_STALE_MS, LOCK_WAIT_MS, updateFile, writeFileAtomic } from '../../src/core/fsx.ts';
import { tempDir } from '../helpers.ts';

const FSX = pathToFileURL(join(import.meta.dirname, '../../src/core/fsx.ts')).href;

test('원자적 쓰기는 내용을 바꿔 끼우고 임시 파일을 남기지 않는다', () => {
  const dir = tempDir();
  const file = join(dir, 'state.yaml');
  writeFileAtomic(file, 'a: 1\n');
  writeFileAtomic(file, 'a: 2\n');
  assert.equal(readFileSync(file, 'utf8'), 'a: 2\n');
  assert.deepEqual(readdirSync(dir), ['state.yaml']);
});

test('여러 프로세스가 동시에 같은 파일을 고쳐도 변경이 하나도 사라지지 않는다', async () => {
  const dir = tempDir();
  const file = join(dir, 'count.txt');
  writeFileSync(file, '0');
  const PROCS = 4;
  const EACH = 40;
  const child = `const { updateFile, writeFileAtomic } = await import(process.argv[1]);
const { readFileSync } = await import('node:fs');
const file = process.argv[2];
for (let i = 0; i < ${EACH}; i++) updateFile(file, () => writeFileAtomic(file, String(Number(readFileSync(file, 'utf8')) + 1)));`;
  const codes = await Promise.all(
    Array.from({ length: PROCS }, () => new Promise<number | null>(done => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', child, FSX, file], { stdio: 'inherit' });
      p.on('exit', done);
    })),
  );
  assert.deepEqual(codes, Array(PROCS).fill(0));
  assert.equal(readFileSync(file, 'utf8'), String(PROCS * EACH));
  assert.ok(!existsSync(`${file}.lock`), '잠금을 남기지 않는다');
});

test('죽은 프로세스가 남긴 오래된 잠금은 회수하고, 살아 있는 잠금은 기다리다 오류로 멈춘다', () => {
  const dir = tempDir();
  const file = join(dir, 'reviews.yaml');
  writeFileSync(`${file}.lock`, '');
  const old = new Date(Date.now() - LOCK_STALE_MS - 5000);
  utimesSync(`${file}.lock`, old, old);
  assert.equal(updateFile(file, () => 'ran'), 'ran');
  assert.ok(!existsSync(`${file}.lock`));

  writeFileSync(`${file}.lock`, '');
  const started = Date.now();
  assert.throws(() => updateFile(file, () => 'ran'), (e: unknown) => e instanceof DevWikiError && e.key === 'fs.lockTimeout');
  const waited = Date.now() - started;
  assert.ok(waited >= LOCK_WAIT_MS - 50 && waited < LOCK_WAIT_MS + 1500, `${waited}ms`);
  assert.ok(existsSync(`${file}.lock`), '남의 잠금은 지우지 않는다');
});

test('같은 프로세스에서 겹쳐 부르면 다시 잡지 않고, 오류가 나도 잠금을 푼다', () => {
  const dir = tempDir();
  const file = join(dir, 'state.yaml');
  assert.equal(updateFile(file, () => updateFile(file, () => 'inner')), 'inner');
  assert.throws(() => updateFile(file, () => {
    throw new Error('boom');
  }), /boom/);
  assert.ok(!existsSync(`${file}.lock`));
});
