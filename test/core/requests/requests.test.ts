import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { addUserRequest, closeUserRequest, getBrief, getIntentStatus, listRequests, pushAfterEdit, pushSessionStart, reopenUserRequest } from '../../../src/core/api.ts';
import { DevWikiError } from '../../../src/core/errors.ts';
import { createTranslator } from '../../../src/core/i18n/index.ts';
import { parseRequests, requestsFile, saveRequests } from '../../../src/core/requests/requests.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const t = createTranslator('en');
const errorKey = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof DevWikiError ? e.key : String(e);
  }
  return 'no error';
};

test('요청을 기록하면 ID가 붙고, 같은 내용의 열린 요청은 중복으로 만들지 않는다', () => {
  const { wiki } = setupFixtureWiki();
  const a = addUserRequest(wiki, '  버튼   색 바꾸기 ');
  const b = addUserRequest(wiki, '로그인 오류 고치기');
  assert.equal(a.id, 'REQ-001');
  assert.equal(a.text, '버튼 색 바꾸기');
  assert.equal(b.id, 'REQ-002');
  assert.equal(addUserRequest(wiki, '버튼 색 바꾸기').id, 'REQ-001');
  assert.equal(listRequests(wiki).length, 2);
  assert.equal(errorKey(() => addUserRequest(wiki, '  ')), 'requests.textRequired');
});

test('여러 줄 메모·본문의 " — "·"-->"가 있어도 한 줄로 저장되고 그대로 다시 읽힌다', () => {
  const { root, wiki } = setupFixtureWiki();
  const a = addUserRequest(wiki, '설정 — 주석 정렬 고치기');
  addUserRequest(wiki, '다른 요청');
  closeUserRequest(wiki, a.id, { status: 'done', by: 'ai', note: '첫 줄\n\n  둘째 줄 --> 끝' });
  const text = readFileSync(join(root, '.devwiki/requests.md'), 'utf8');
  assert.equal(text.split('\n').filter(l => l.startsWith('- [')).length, 2, '가짜 요청 줄이 생기지 않는다');
  const items = listRequests(wiki);
  const closed = items.find(i => i.id === a.id)!;
  assert.equal(closed.text, '설정 — 주석 정렬 고치기', '본문의 " — " 뒤를 자르지 않는다');
  assert.equal(closed.note, '첫 줄\n\n  둘째 줄 --> 끝', '메타의 메모는 원문 그대로다');
  assert.match(text, /— done: 첫 줄 \/ 둘째 줄 --> 끝 <!--/);
  assert.deepEqual(items.filter(i => i.status === 'open').map(i => i.text), ['다른 요청']);
});

test('파일은 사람이 읽는 체크리스트이고, 메타데이터는 주석에 숨긴다', () => {
  const { root, wiki } = setupFixtureWiki();
  addUserRequest(wiki, '첫 요청');
  const text = readFileSync(join(root, '.devwiki/requests.md'), 'utf8');
  assert.match(text, /^# Requests/);
  assert.match(text, /^- \[ \] REQ-001 첫 요청 <!-- devwiki \{"at":"[^"]+"\} -->$/m);
});

test('AI는 근거 없이 요청을 닫을 수 없고, 완료할 때 그 뒤 바뀐 파일이 근거로 붙는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await pushSessionStart(wiki, 's1');
  const req = addUserRequest(wiki, '타입 정리', new Date(Date.now() - 1000));
  assert.equal(errorKey(() => closeUserRequest(wiki, req.id, { status: 'done', by: 'ai' })), 'requests.doneNoteRequired');
  assert.equal(errorKey(() => closeUserRequest(wiki, req.id, { status: 'deferred', note: ' ', by: 'ai' })), 'requests.deferReasonRequired');

  writeFileSync(join(root, 'src/types.ts'), 'export type Tidy = 1;\n');
  await pushAfterEdit(wiki, 's1', join(root, 'src/types.ts'));
  const done = closeUserRequest(wiki, req.id, { status: 'done', note: '타입 하나로 정리', by: 'ai' });
  assert.deepEqual(done.files, ['src/types.ts']);
  assert.equal(done.by, 'ai');
  assert.match(readFileSync(requestsFile(wiki.paths), 'utf8'), /- \[x\] REQ-001 타입 정리 — done: 타입 하나로 정리 \(files: src\/types\.ts\)/);
  assert.equal(errorKey(() => closeUserRequest(wiki, req.id, { status: 'done', note: 'again', by: 'ai' })), 'requests.notOpen');
});

test('사람은 근거 없이 닫을 수 있고, 다시 열 수 있다', () => {
  const { wiki } = setupFixtureWiki();
  const req = addUserRequest(wiki, '문서 고치기');
  closeUserRequest(wiki, req.id, { status: 'deferred', by: 'human' });
  assert.equal(listRequests(wiki)[0]!.status, 'deferred');
  reopenUserRequest(wiki, req.id);
  const item = listRequests(wiki)[0]!;
  assert.equal(item.status, 'open');
  assert.equal(item.note, undefined);
});

test('사람이 직접 적은 줄과 직접 바꾼 체크박스를 받아들인다', () => {
  const { wiki } = setupFixtureWiki();
  addUserRequest(wiki, '기존 요청');
  const file = requestsFile(wiki.paths);
  writeFileSync(file, readFileSync(file, 'utf8').replace('- [ ] REQ-001', '- [x] REQ-001') + '- [ ] 사람이 적은 요청\n');
  const now = new Date();
  const saved = saveRequests(wiki.paths, parseRequests(readFileSync(file, 'utf8')), t, now);
  assert.deepEqual(saved.map(i => [i.id, i.status, i.by ?? null]), [['REQ-002', 'open', null], ['REQ-001', 'done', 'human']]);
});

test('닫힌 지 7일 지난 요청은 보관 파일로 옮긴다', () => {
  const { wiki } = setupFixtureWiki();
  const old = addUserRequest(wiki, '오래된 요청', new Date('2026-01-01T00:00:00Z'));
  closeUserRequest(wiki, old.id, { status: 'done', note: '끝', by: 'human' }, new Date('2026-01-02T00:00:00Z'));
  addUserRequest(wiki, '새 요청', new Date('2026-01-20T00:00:00Z'));
  assert.deepEqual(listRequests(wiki).map(i => i.id), ['REQ-002']);
  const archive = join(wiki.paths.dir, 'requests-archive.md');
  assert.ok(existsSync(archive));
  assert.match(readFileSync(archive, 'utf8'), /REQ-001 오래된 요청/);
  assert.equal(addUserRequest(wiki, '그다음 요청', new Date('2026-01-21T00:00:00Z')).id, 'REQ-003', '보관된 번호도 다시 쓰지 않는다');
});

test('요청 파일에 병합 충돌 표시가 있으면 읽지도 쓰지도 않고 그 파일을 알리며, brief와 상태 조회는 계속된다', async () => {
  const { wiki } = setupFixtureWiki();
  const done = addUserRequest(wiki, '닫은 요청');
  closeUserRequest(wiki, done.id, { status: 'done', note: '끝', by: 'human' });
  addUserRequest(wiki, '우리 요청');
  const file = requestsFile(wiki.paths);
  const lines = readFileSync(file, 'utf8').split('\n');
  const at = lines.findIndex(l => l.includes('REQ-002'));
  lines.splice(at, 1, '<<<<<<< HEAD', lines[at]!, '=======', '- [ ] REQ-001 닫은 요청', '- [ ] REQ-002 저쪽 요청', '>>>>>>> bob');
  const conflicted = lines.join('\n');
  writeFileSync(file, conflicted);

  assert.equal(errorKey(() => addUserRequest(wiki, '새 요청')), 'wiki.conflicted');
  assert.equal(errorKey(() => closeUserRequest(wiki, 'REQ-002', { status: 'done', note: '끝', by: 'ai' })), 'wiki.conflicted');
  assert.equal(errorKey(() => reopenUserRequest(wiki, 'REQ-001')), 'wiki.conflicted');
  assert.equal(readFileSync(file, 'utf8'), conflicted, '표시만 지운 채 양쪽 줄을 남기지 않는다');

  assert.doesNotMatch((await getBrief(wiki, { source: 'mcp' })).text, /REQ-00/);
  assert.deepEqual(getIntentStatus(wiki).warnings.map(w => [w.path, w.key]), [['.devwiki/requests.md', 'wiki.broken.warning']]);
});

test('병합으로 번호가 겹친 요청은 짐작해 닫지 않고 멈추며, 번호를 지우면 새 번호를 받아 닫을 수 있다 (DEC-224)', () => {
  const { wiki } = setupFixtureWiki();
  const file = requestsFile(wiki.paths);
  // 충돌 표시만 지워 두 사람의 줄을 모두 남긴 목록
  const mine = '- [ ] REQ-002 카드 단말기 붙이기 <!-- devwiki {"at":"2026-12-22T01:00:00.000Z"} -->';
  const theirs = '- [ ] REQ-002 취소 화면 만들기 <!-- devwiki {"at":"2026-12-22T00:00:00.000Z"} -->';
  writeFileSync(file, `# Requests\n\n${mine}\n${theirs}\n`);
  const close = (id: string) => closeUserRequest(wiki, id, { status: 'done', note: '취소 화면을 만들었다', by: 'ai' });
  assert.equal(errorKey(() => close('REQ-002')), 'requests.duplicateId');
  assert.equal(readFileSync(file, 'utf8'), `# Requests\n\n${mine}\n${theirs}\n`, '아무것도 바꾸지 않는다');
  assert.equal(errorKey(() => reopenUserRequest(wiki, 'REQ-009')), 'requests.notFound');

  // 안내대로 한 줄의 번호를 지우면 다음 저장 때 새 번호를 받는다
  writeFileSync(file, `# Requests\n\n${mine.replace('REQ-002 ', '')}\n${theirs}\n`);
  assert.equal(close('REQ-002').text, '취소 화면 만들기');
  assert.deepEqual(listRequests(wiki).map(r => [r.id, r.status, r.text]), [['REQ-003', 'open', '카드 단말기 붙이기'], ['REQ-002', 'done', '취소 화면 만들기']]);
});

test('같은 번호 가운데 열린 것이 하나면 그것을 닫고, 닫힌 것이 하나면 그것을 다시 연다', () => {
  const { wiki } = setupFixtureWiki();
  writeFileSync(requestsFile(wiki.paths), '# Requests\n\n- [x] REQ-001 끝난 일 <!-- devwiki {"at":"2026-12-22T00:00:00.000Z","closedAt":"2026-12-22T01:00:00.000Z"} -->\n- [ ] REQ-001 남은 일 <!-- devwiki {"at":"2026-12-22T00:00:00.000Z"} -->\n');
  const now = new Date('2026-12-22T02:00:00.000Z');
  assert.equal(reopenUserRequest(wiki, 'REQ-001', now).text, '끝난 일');
  assert.equal(errorKey(() => closeUserRequest(wiki, 'REQ-001', { status: 'done', by: 'human' }, now)), 'requests.duplicateId');
});
