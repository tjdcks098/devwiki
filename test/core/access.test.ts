import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ACCESS_LOG_MAX_BYTES, appendAccessLog, formatAccessLine, readAccessLog } from '../../src/core/api.ts';
import { tempDir } from '../helpers.ts';

test('요청 한 줄은 이 PC 시간·상태·method·경로·걸린 시간·Host와 있으면 출처·이유를 담는다', () => {
  const ts = new Date(2026, 11, 20, 9, 5, 7).toISOString();
  assert.equal(formatAccessLine({ ts, method: 'GET', path: '/api/recent', status: 200, host: 'localhost:7900', ms: 4935 }), '2026-12-20 09:05:07  200 GET /api/recent 4935ms  host=localhost:7900');
  assert.equal(
    formatAccessLine({ ts, method: 'POST', path: '/api/x', status: 403, host: 'evil.test', ms: 1, origin: 'http://evil.test', site: 'cross-site', reason: 'forbidden host' }),
    '2026-12-20 09:05:07  403 POST /api/x 1ms  host=evil.test origin=http://evil.test site=cross-site (forbidden host)',
  );
  // 머리글로 온 제어 문자(\x9b는 한 글자짜리 ESC [, \x85는 줄바꿈)로 터미널을 조작하거나 줄을 지어내지 못한다
  assert.equal(
    formatAccessLine({ ts, method: 'GET', path: '/api/x', status: 403, host: 'a\x9b2J', ms: 1, origin: 'http://b\x85 200 POST', site: '\x1b[31m' }),
    '2026-12-20 09:05:07  403 GET /api/x 1ms  host=a?2J origin=http://b? 200 POST site=?[31m',
  );
});

test('접근 기록은 1MiB를 넘으면 .1로 넘기고, 읽을 때는 .1과 지금 파일을 이어 최근 줄만 준다', () => {
  const file = join(tempDir(), 'access.log');
  appendAccessLog(file, 'a');
  assert.deepEqual(readAccessLog(file, 10), ['a']);

  writeFileSync(file, 'x'.repeat(ACCESS_LOG_MAX_BYTES) + '\nold\n');
  appendAccessLog(file, 'new');
  assert.ok(existsSync(`${file}.1`), '넘긴 파일');
  assert.deepEqual(readAccessLog(file, 2), ['old', 'new'], '.1 다음에 지금 파일');
  assert.deepEqual(readAccessLog(file, 1), ['new']);

  appendAccessLog(join(tempDir(), 'no-such-dir', 'access.log'), 'x');
  assert.deepEqual(readAccessLog(join(tempDir(), 'none.log'), 5), [], '없는 파일은 빈 목록');
});
