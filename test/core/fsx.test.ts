import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { DevWikiError } from '../../src/core/errors.ts';
import { LOCK_STALE_MS, LOCK_WAIT_MS, readParsed, updateFile, writeFileAtomic } from '../../src/core/fsx.ts';
import { denyCreate, tempDir } from '../helpers.ts';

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

test('readParsed는 크기·수정 시각이 같으면 다시 읽지 않고 사본을 주며, 잠금 안에서는 늘 디스크에서 읽고 글자가 같을 때만 parse를 건너뛴다', () => {
  const dir = tempDir();
  const file = join(dir, 'state.yaml');
  writeFileSync(file, 'a');
  let parsed = 0;
  const read = () => readParsed(file, 'test', text => (parsed++, { text, list: [1] }));
  const first = read();
  first.list.push(2);
  assert.deepEqual(read(), { text: 'a', list: [1] }, '돌려준 값을 고쳐도 기억한 값은 그대로다');
  assert.equal(parsed, 1);
  writeFileSync(file, 'bb');
  assert.equal(read().text, 'bb', '크기가 바뀌면 다시 읽는다');
  const later = new Date(Date.now() + 10_000);
  writeFileSync(file, 'cc');
  utimesSync(file, later, later);
  assert.equal(read().text, 'cc', '크기가 같아도 수정 시각이 바뀌면 다시 읽는다');
  const before = parsed;
  updateFile(file, () => read());
  assert.equal(parsed, before, '잠금 안에서도 디스크에서 읽은 글자가 기억한 것과 같으면 다시 parse하지 않는다');
  writeFileSync(file, 'dd');
  utimesSync(file, later, later);
  assert.equal(read().text, 'cc', '잠금 밖에서는 크기·수정 시각이 같으면 기억을 쓴다');
  assert.equal(updateFile(file, () => read()).text, 'dd', '잠금 안에서는 크기·수정 시각이 같아도 디스크에서 읽는다');
  assert.equal(parsed, before + 1);
  assert.throws(() => readParsed(file, 'bad', () => { throw new Error('boom'); }), /boom/);
  assert.throws(() => readParsed(file, 'bad', () => { throw new Error('again'); }), /again/, '던진 결과는 기억하지 않는다');
});

test('readParsed: 같은 프로세스가 writeFileAtomic으로 쓰면 크기·수정 시각이 같아도 새로 읽는다', () => {
  const dir = tempDir();
  const file = join(dir, 'same.yaml');
  writeFileSync(file, 'aa');
  const fixed = new Date(Date.now() - 60_000);
  utimesSync(file, fixed, fixed);
  assert.equal(readParsed(file, 'test', t => t), 'aa');
  writeFileAtomic(file, 'bb');
  utimesSync(file, fixed, fixed);
  assert.equal(readParsed(file, 'test', t => t), 'bb');
});

test('writeFileAtomic: 근거가 그새 바뀌었으면(outdated) 바꿔 끼우지 않고 임시 파일도 남기지 않으며, 권한과 함께 줄 수 있다', () => {
  const dir = tempDir();
  const file = join(dir, 'state.yaml');
  assert.equal(writeFileAtomic(file, 'a', { mode: 0o600 }), true);
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(writeFileAtomic(file, 'b', { mode: 0o600, outdated: () => true }), false);
  assert.equal(writeFileAtomic(file, 'c', { outdated: () => readFileSync(file, 'utf8') !== 'a' }), true);
  assert.deepEqual([readFileSync(file, 'utf8'), readdirSync(dir)], ['c', ['state.yaml']]);
});

test('새 파일을 만들 수 없는 폴더에서는 끝없이 기다리지 않고 그 오류로 멈춘다', t => {
  const dir = tempDir();
  if (!denyCreate(dir)) return t.skip('막을 수 없는 계정');
  const file = join(dir, 'state.json');
  const started = Date.now();
  // 고치기 전에는 끝나지 않으므로 자식 프로세스에서 시간을 두고 돌린다
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const { updateFile } = await import(process.argv[1]);
try { updateFile(process.argv[2], () => console.log('ran')); } catch (e) { console.log(e.code); }`, FSX, file], { encoding: 'utf8', timeout: 8000 });
  assert.match(r.stdout, /^(EPERM|EACCES)/, '끝나지 않음');
  assert.ok(Date.now() - started < LOCK_WAIT_MS, '잠금 대기 상한보다 먼저 멈춘다');
});

test('버려진 잠금은 회수 표시를 만든 하나만 지우고, 제 것이 아닌 잠금은 풀 때도 지우지 않는다', t => {
  const dir = tempDir();
  const file = join(dir, 'reviews.yaml');
  const lock = `${file}.lock`;
  const old = new Date(Date.now() - LOCK_STALE_MS - 5000);
  writeFileSync(lock, 'dead');
  utimesSync(lock, old, old);
  // 다른 프로세스가 지금 회수하는 중이다. 여기서 지우면 그쪽이 방금 만든 잠금을 지울 수 있다
  writeFileSync(`${lock}.steal.lock`, '');
  assert.throws(() => updateFile(file, () => 'ran'), (e: unknown) => e instanceof DevWikiError && e.key === 'fs.lockTimeout');
  assert.equal(readFileSync(lock, 'utf8'), 'dead');

  utimesSync(`${lock}.steal.lock`, old, old);
  assert.equal(updateFile(file, () => 'ran'), 'ran', '회수하다 죽은 표시도 오래되면 걷어 낸다');
  assert.deepEqual(readdirSync(dir), []);

  const now = Date.now();
  updateFile(file, () => {
    t.mock.method(Date, 'now', () => now + LOCK_STALE_MS + 1000);
    writeFileSync(lock, 'other');
  });
  assert.equal(readFileSync(lock, 'utf8'), 'other', '오래 걸려 남이 회수해 간 잠금은 그쪽 것이다');
});
