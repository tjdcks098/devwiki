import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  acceptIntentDoc,
  addUserRequest,
  closeUserRequest,
  openWiki,
  pushAfterEdit,
  pushAfterShell,
  pushBeforeEdit,
  pushBeforeShell,
  pushPrompt,
  pushRead,
  pushSessionStart,
  pushStop,
  refreshWiki,
  rejectIntentDoc,
  reopenUserRequest,
  writeIntentDoc,
  writeTerm,
  type Wiki,
  getReport,
} from '../../../src/core/api.ts';
import { LOCK_STALE_MS, LOCK_WAIT_MS } from '../../../src/core/fsx.ts';
import { NOTICE_ITEMS_MAX } from '../../../src/core/push/push.ts';
import { loadSession, pruneSessions, saveSession } from '../../../src/core/push/session.ts';
import { denyCreate, setupFixtureWiki } from '../../helpers.ts';

const S = 'session-1';

async function seeded() {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const w = writeIntentDoc(wiki, {
    type: 'decision',
    title: 'Auth is required',
    body: '## Decision\n\nEvery handler checks the token.',
    covers: ['src/auth/**'],
    strength: 'must',
  });
  acceptIntentDoc(wiki, w.id);
  return { root, wiki, id: w.id };
}

function rewrite(path: string, content: string) {
  writeFileSync(path, content);
  const t = new Date(Date.now() + 10_000);
  utimesSync(path, t, t);
}

const events = (root: string) =>
  readFileSync(join(root, '.devwiki/usage.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>).filter(e => e['type'] === 'push');

test('세션 시작에 brief를 주입하고, 승인된 문서가 없으면 주입하지 않는다', async () => {
  const empty = setupFixtureWiki();
  assert.equal((await pushSessionStart(empty.wiki, S)).kind, 'none');

  const { wiki } = await seeded();
  const action = await pushSessionStart(wiki, S);
  assert.equal(action.kind, 'inject');
  assert.match(action.text!, /Auth is required/);
});

test('승인된 문서가 하나도 없고 제안만 있으면 세션 시작에 승인 대기 수만 한 줄로 알리고, 하나라도 승인하면 알리지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const a = writeIntentDoc(wiki, { type: 'decision', title: 'Secret plan A', body: 'x', covers: [] });
  writeIntentDoc(wiki, { type: 'decision', title: 'Secret plan B', body: 'x', covers: [] });
  const waiting = await pushSessionStart(wiki, S);
  assert.equal(waiting.kind, 'inject');
  assert.match(waiting.text!, /2 proposal\(s\) are waiting/);
  assert.doesNotMatch(waiting.text!, /Secret plan|\n/, '제안 내용은 효력이 없으니 싣지 않는다');
  assert.deepEqual(events(root).at(-1)!['proposals'], 2);
  acceptIntentDoc(wiki, a.id);
  const after = await pushSessionStart(wiki, 's2');
  assert.match(after.text!, /Secret plan A/);
  assert.doesNotMatch(after.text!, /proposal\(s\) are waiting/);
});

test('읽을 때 걸린 결정을 제목만 세션당 한 번 붙이고, 결정 문서가 바뀌면 다시 붙인다', async () => {
  const { root, wiki, id } = await seeded();
  const file = join(root, 'src/auth/service.ts');
  const first = await pushRead(wiki, S, file);
  assert.equal(first.kind, 'attach');
  assert.match(first.text!, new RegExp(`- ${id} \\[must\\] Auth is required`));
  assert.doesNotMatch(first.text!, /Every handler checks the token\./, '본문은 고치기 전에 보인다');
  assert.equal((await pushRead(wiki, S, file)).kind, 'none', '같은 결정은 다시 붙이지 않는다');
  assert.equal((await pushRead(wiki, 'other-session', file)).kind, 'attach', '세션마다 따로 센다');

  // 코드가 바뀌어 stale이 돼도 결정 자체가 그대로면 다시 붙이지 않는다 (stale은 편집 후 알림이 따로 전한다).
  rewrite(file, 'export class AuthService {}\n');
  assert.equal((await pushRead(wiki, S, file)).kind, 'none');

  // 결정 문서가 바뀌면 다시 붙인다.
  const doc = join(root, `.devwiki/docs/decisions/${id}.md`);
  writeFileSync(doc, readFileSync(doc, 'utf8').replace('Every handler checks the token.', 'Every handler checks a signed token.'));
  const again = await pushRead(wiki, S, file);
  assert.equal(again.kind, 'attach');
  assert.match(again.text!, /Auth is required/);

  assert.equal((await pushRead(wiki, S, join(root, 'README.md'))).kind, 'none', '걸린 결정이 없으면 아무것도 하지 않는다');
});

test('보여주지 않은 결정이 걸린 파일의 첫 편집은 한 번 막고, 이미 본 결정만 걸린 파일은 막지 않는다', async () => {
  const { root, wiki } = await seeded();
  const file = join(root, 'src/auth/service.ts');
  const denied = pushBeforeEdit(wiki, S, file);
  assert.equal(denied.kind, 'deny');
  assert.match(denied.text!, /Every handler checks the token\./);
  assert.match(denied.text!, /retry it unchanged/);
  assert.equal(pushBeforeEdit(wiki, S, file).kind, 'none', '재시도는 통과');
  assert.equal(pushBeforeEdit(wiki, S, join(root, 'src/auth/new-file.ts')).kind, 'none', '같은 결정이 걸린 다른 파일도 다시 막지 않는다');

  // 읽기는 제목만 보였으므로 먼저 읽었어도 첫 편집은 막고 본문을 보인다. 그 뒤 다시 읽어도 제목은 붙지 않는다.
  await pushRead(wiki, 'reader', file);
  const afterRead = pushBeforeEdit(wiki, 'reader', file);
  assert.equal(afterRead.kind, 'deny');
  assert.match(afterRead.text!, /Every handler checks the token\./);
  assert.equal(pushBeforeEdit(wiki, 'reader', file).kind, 'none');
  assert.equal((await pushRead(wiki, 'reader', file)).kind, 'none');

  // 걸린 결정이 있는 새 파일도, 그 결정을 처음 보는 세션이면 첫 생성을 막는다.
  assert.equal(pushBeforeEdit(wiki, 'fresh', join(root, 'src/auth/new-file.ts')).kind, 'deny');
  assert.equal(pushBeforeEdit(wiki, 'fresh', join(root, 'src/types.ts')).kind, 'none');

  const before = events(root).filter(e => e['event'] === 'before_edit' && e['linked']);
  assert.deepEqual(before.map(e => e['exposed']), ['now', 'earlier', 'earlier', 'now', 'earlier', 'now'], '도달률 지표를 위해 노출 시점을 기록한다');
});

test('편집 후 새로 stale이 된 연결을 한 번만 알린다', async () => {
  const { root, wiki, id } = await seeded();
  const file = join(root, 'src/auth/service.ts');
  rewrite(file, 'export class AuthService { changed() {} }\n');
  const notice = await pushAfterEdit(wiki, S, file);
  assert.equal(notice.kind, 'notice');
  assert.match(notice.text!, new RegExp(`${id} \\(Auth is required\\) → src/auth/\\*\\*`));

  rewrite(file, 'export class AuthService { changedAgain() {} }\n');
  assert.equal((await pushAfterEdit(wiki, S, file)).kind, 'none', '같은 stale은 반복해서 알리지 않는다');
});

test('편집으로 연결 대상이 사라지면 이유·후보·고칠 문서와 함께 한 번 알리고, 되살아났다 다시 끊기면 또 알린다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Login checks the password', covers: ['src/auth/service.ts#AuthService.login'] });
  acceptIntentDoc(wiki, dec.id);
  const topic = writeIntentDoc(wiki, { type: 'topic', title: 'Auth', body: 'Login flow.', covers: ['src/auth/service.ts#AuthService.login'] });
  const file = join(root, 'src/auth/service.ts');
  const original = readFileSync(file, 'utf8');
  const renamed = original.replace('login(user', 'loginUser(user');

  rewrite(file, renamed);
  const notice = await pushAfterEdit(wiki, S, file);
  assert.equal(notice.kind, 'notice');
  for (const s of [
    'can no longer be found',
    // 승인된 문서의 covers를 직접 고치면 "승인 뒤 바뀐 문서"가 되어 연결 제안까지 막힌다 (DEC-102)
    'wiki_propose_link',
    'only written in its body, not in covers',
    `${dec.id} (Login checks the password) → src/auth/service.ts#AuthService.login: no symbol with that name in this file`,
    'src/auth/service.ts#AuthService.loginUser',
    '[.devwiki/docs/decisions/',
    'topic pages point to',
    `${topic.id} (Auth) → src/auth/service.ts#AuthService.login`,
  ]) assert.ok(notice.text!.includes(s), s);
  // 승인된 문서의 covers를 파일에서 고치면 '승인 뒤 바뀐 문서'로 올라 사람이 되돌리거나 다시 승인해야 한다 (DEC-102)
  assert.equal(notice.text!.match(/wiki_propose_link/g)?.length, 2, '결정과 주제 알림 모두');
  assert.doesNotMatch(notice.text!, /update covers/);
  // 본문에만 적은 상수는 covers에 없어 wiki_propose_link가 거절한다
  assert.match(notice.text!, /only written in its body, not in covers, tell the user/);
  const after = events(root).filter(e => e['event'] === 'after_edit').at(-1)!;
  assert.deepEqual(after['broken'], [dec.id]);
  assert.deepEqual(after['topicBroken'], [topic.id]);

  rewrite(file, renamed + '\n');
  assert.equal((await pushAfterEdit(wiki, S, file)).kind, 'none', '같은 끊김은 반복해서 알리지 않는다');

  // 다른 세션에서 같은 파일을 고치면 원래 끊겨 있던 것으로 알리고 따로 센다 (이 편집이 끊은 것이 아니다)
  rewrite(file, renamed + '\n\n');
  const other = await pushAfterEdit(wiki, 'other-session', file);
  assert.ok(other.text!.includes('already broken before this edit'), other.text);
  assert.ok(!other.text!.includes('can no longer be found'), other.text);
  assert.match(other.text!, /wiki_propose_link/);
  const later = events(root).filter(e => e['event'] === 'after_edit').at(-1)!;
  assert.equal(later['broken'], undefined);
  assert.deepEqual(later['brokenEarlier'], [dec.id, topic.id]);

  const stop = pushStop(wiki, S, false);
  assert.ok(stop.text!.includes(`Links now broken: ${dec.id} → src/auth/service.ts#AuthService.login`), stop.text);
  assert.ok(stop.text!.includes(`Topic page links now broken: ${topic.id}`), stop.text);

  rewrite(file, original);
  const restored = await pushAfterEdit(wiki, S, file);
  assert.ok(!restored.text?.includes('can no longer be found'), '되살아나면 끊김을 알리지 않는다');
  rewrite(file, renamed);
  assert.match((await pushAfterEdit(wiki, S, file)).text ?? '', /can no longer be found/, '다시 끊기면 또 알린다');
});

test('편집이 문서 본문의 백틱 코드 이름을 없애면 알린다: 연결 없이 본문으로만 가리킨 이름, 편집·셸 모두, old: 표시와 이미 없던 이름은 빼고', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const dec = writeIntentDoc(wiki, {
    type: 'decision',
    title: 'Login rules',
    body: '## Decision\n\n`AuthService.login` checks the password. `old:AuthService.signIn` was removed earlier.',
    covers: ['README.md'],
  });
  acceptIntentDoc(wiki, dec.id);
  const file = join(root, 'src/auth/service.ts');
  const original = readFileSync(file, 'utf8');
  const renamed = original.replace('login(user', 'loginUser(user');

  rewrite(file, renamed);
  const notice = await pushAfterEdit(wiki, S, file);
  assert.ok(notice.text?.includes('removed code names that document bodies refer to'), notice.text);
  assert.ok(notice.text!.includes(`${dec.id} (Login rules): \`AuthService.login\``), notice.text);
  assert.ok(!notice.text!.includes('signIn'), notice.text);
  assert.deepEqual(events(root).filter(e => e['event'] === 'code_names_removed').at(-1)?.['docs'], [dec.id]);

  rewrite(file, renamed + '\n');
  assert.ok(!(await pushAfterEdit(wiki, S, file)).text?.includes('removed code names'), '이미 없던 이름은 다시 알리지 않는다');

  rewrite(file, original);
  assert.ok(!(await pushAfterEdit(wiki, S, file)).text?.includes('removed code names'), '되살린 편집은 알리지 않는다');
  rewrite(file, renamed);
  const shell = await pushAfterShell(wiki, S);
  assert.ok(shell.text?.includes(`${dec.id} (Login rules): \`AuthService.login\``), shell.text);
});

test('대소문자가 다른 경로로 고쳐도 같은 파일로 보고 편집 전 차단·편집 뒤 알림을 한다 (Windows·macOS)', { skip: process.platform !== 'win32' && process.platform !== 'darwin' }, async () => {
  const { root, wiki } = await seeded();
  const upper = join(root, 'SRC/AUTH/service.ts');
  assert.equal(pushBeforeEdit(wiki, S, upper).kind, 'deny');
  rewrite(join(root, 'src/auth/service.ts'), 'export class AuthService { other() {} }\n');
  const after = await pushAfterEdit(wiki, S, upper);
  assert.match(after.text ?? '', /Auth is required/);
  assert.ok(events(root).filter(e => e['event'] === 'after_edit').at(-1)?.['file'] === 'src/auth/service.ts');
  // 색인에 없는 새 파일은 디스크 표기로 맞춘다
  writeFileSync(join(root, 'src/auth/fresh.ts'), 'export const x = 1;\n');
  assert.equal(pushBeforeEdit(wiki, 'other', join(root, 'Src/Auth/fresh.ts')).kind, 'deny');
});

test('세션 시작의 색인 갱신이 실패해도 시작 시각은 남아, 그 세션의 열린 요청 확인이 꺼지지 않는다', async () => {
  const { wiki } = await seeded();
  const refresh = wiki.db.all.bind(wiki.db);
  // 갱신 중 오류를 흉내 낸다 (큰 저장소의 시간 초과·잠금 실패 등)
  wiki.db.all = (() => { throw new Error('boom'); }) as typeof wiki.db.all;
  await assert.rejects(pushSessionStart(wiki, 'broken'));
  wiki.db.all = refresh;
  assert.ok(loadSession(wiki.paths, 'broken').startedAt);
});

test('응답 끝의 열린 요청 목록은 상한까지만 싣고 긴 요청은 자른다', async () => {
  const { wiki } = await seeded();
  await pushSessionStart(wiki, S);
  for (let i = 0; i < NOTICE_ITEMS_MAX + 5; i++) addUserRequest(wiki, `요청 ${i} ${'가'.repeat(400)}`);
  const text = pushStop(wiki, S, false).text!;
  assert.equal((text.match(/^- REQ-/gm) ?? []).length, NOTICE_ITEMS_MAX);
  assert.ok(!text.includes('가'.repeat(201)), '한 줄은 200자까지');
});

test('세션 상태 칸의 모양이 틀려도 hook이 실패하지 않고 그 칸만 비운다', async () => {
  const { root, wiki } = await seeded();
  mkdirSync(wiki.paths.sessions, { recursive: true });
  writeFileSync(join(wiki.paths.sessions, 'odd.json'), JSON.stringify({ shown: null, changed: 'x', notified: [], edits: {}, startedAt: '2026-01-01T00:00:00.000Z' }));
  assert.equal(pushBeforeEdit(wiki, 'odd', join(root, 'src/auth/service.ts')).kind, 'deny');
  assert.equal(loadSession(wiki.paths, 'odd').startedAt, '2026-01-01T00:00:00.000Z', '맞는 칸은 그대로 둔다');
});

test('응답 끝: 이번 턴에 바꾼 파일이 있으면 한 번 막고 회고를 요청한다', async () => {
  const { root, wiki, id } = await seeded();
  assert.equal(pushStop(wiki, S, false).kind, 'none', '바꾼 파일이 없으면 통과');

  rewrite(join(root, 'src/auth/service.ts'), 'export class AuthService { x() {} }\n');
  await pushAfterEdit(wiki, S, join(root, 'src/auth/service.ts'));
  rewrite(join(root, 'README.md'), '# changed\n');
  await pushAfterEdit(wiki, S, join(root, 'README.md'));

  const block = pushStop(wiki, S, false);
  assert.equal(block.kind, 'block');
  for (const s of ['2 file(s)', 'src/auth/service.ts', 'README.md', `Decisions linked to these files: ${id}`, 'Links now stale', 'wiki_propose', 'nothing to record']) {
    assert.ok(block.text!.includes(s), s);
  }
  assert.equal(pushStop(wiki, S, false).kind, 'none', '회고를 요청한 뒤에는 바뀐 파일 목록을 비운다');

  await pushAfterEdit(wiki, S, join(root, 'README.md'));
  assert.equal(pushStop(wiki, S, true).kind, 'none', 'Stop hook으로 이어진 응답에서는 막지 않는다');
});

test('응답 끝: 이번에 만들었다가 지운 파일은 바꾼 파일로 세지 않는다. 앞선 응답에서 만든 것을 지우면 센다', async () => {
  const { root, wiki } = await seeded();
  await pushSessionStart(wiki, S);
  const temp = join(root, 'src', 'temp.ts');
  writeFileSync(temp, 'export const t = 1;\n');
  writeFileSync(join(root, 'src', 'kept.ts'), 'export const k = 1;\n');
  await pushAfterShell(wiki, S);
  rmSync(temp);
  await pushAfterShell(wiki, S);
  const first = pushStop(wiki, S, false).text ?? '';
  assert.match(first, /src\/kept\.ts/);
  assert.doesNotMatch(first, /temp\.ts/);
  rmSync(join(root, 'src', 'kept.ts'));
  await pushAfterShell(wiki, S);
  assert.match(pushStop(wiki, S, false).text ?? '', /src\/kept\.ts/, '사람이 이미 본 파일이 없어진 것이다');
});

test('응답 끝: 이번 세션에 받은 열린 요청이 있으면 회고와 함께 한 번에 막는다', async () => {
  const { root, wiki } = await seeded();
  addUserRequest(wiki, '이전 세션의 요청', new Date(Date.now() - 60_000));
  await pushSessionStart(wiki, S);
  assert.equal(pushStop(wiki, S, false).kind, 'none', '세션 시작 전의 요청으로는 막지 않는다 (brief에만 보인다)');

  const req = addUserRequest(wiki, '버튼 색 바꾸기');
  const onlyRequests = pushStop(wiki, S, false);
  assert.equal(onlyRequests.kind, 'block');
  assert.match(onlyRequests.text!, new RegExp(`${req.id} 버튼 색 바꾸기`));
  assert.ok(!onlyRequests.text!.includes('이전 세션의 요청'));
  assert.ok(!onlyRequests.text!.includes('wrap-up'), '바꾼 파일이 없으면 회고 부분은 없다');

  rewrite(join(root, 'README.md'), '# changed\n');
  await pushAfterEdit(wiki, S, join(root, 'README.md'));
  const both = pushStop(wiki, S, false);
  assert.ok(both.text!.includes('still open') && both.text!.includes('wrap-up'), '요청과 회고를 메시지 하나에 담는다');
  assert.equal(pushStop(wiki, S, true).kind, 'none');

  closeUserRequest(wiki, req.id, { status: 'deferred', note: '디자인 확정 후', by: 'ai' });
  assert.equal(pushStop(wiki, S, false).kind, 'none', '닫으면 더 막지 않는다');
});

test('응답 끝: 이미 알린 열린 요청만으로는 다시 막지 않고, 새 요청·바뀐 파일이 있거나 대화가 압축되면 함께 싣는다', async () => {
  const { root, wiki } = await seeded();
  await pushSessionStart(wiki, S);
  const first = addUserRequest(wiki, '오래 걸리는 일');
  assert.equal(pushStop(wiki, S, false).kind, 'block');
  assert.equal(pushStop(wiki, S, false).kind, 'none', '같은 요청만으로는 다시 막지 않는다');
  const skipped = events(root).filter(e => e['event'] === 'stop').at(-1)!;
  assert.deepEqual([skipped['reason'], skipped['requests']], ['requests-asked', [first.id]]);
  assert.equal(pushStop(wiki, 'other', false).kind, 'none', '시작 시각이 없는 세션은 요청으로 막지 않는다');

  addUserRequest(wiki, '새로 받은 일');
  const added = pushStop(wiki, S, false).text!;
  assert.ok(added.includes('오래 걸리는 일') && added.includes('새로 받은 일'), '막을 때는 열린 요청을 모두 싣는다');
  assert.equal(pushStop(wiki, S, false).kind, 'none');

  rewrite(join(root, 'README.md'), '# changed\n');
  await pushAfterEdit(wiki, S, join(root, 'README.md'));
  assert.ok(pushStop(wiki, S, false).text!.includes('오래 걸리는 일'), '바꾼 파일로 막을 때도 함께 싣는다');
  assert.equal(pushStop(wiki, S, false).kind, 'none');

  await pushSessionStart(wiki, S, new Date(), 'resume');
  assert.equal(pushStop(wiki, S, false).kind, 'none', '이어 하기로는 잊지 않는다');
  await pushSessionStart(wiki, S, new Date(), 'compact');
  assert.equal(pushStop(wiki, S, false).kind, 'block', '압축으로 잊은 뒤에는 한 번 더 알린다');
  assert.equal(pushStop(wiki, S, false).kind, 'none');

  closeUserRequest(wiki, first.id, { status: 'done', note: '끝냄', by: 'ai' });
  assert.equal(pushStop(wiki, S, false).kind, 'none');
  reopenUserRequest(wiki, first.id);
  assert.match(pushStop(wiki, S, false).text!, new RegExp(first.id), '사람이 다시 연 요청은 새로 알린다');

  // 가장 흔한 흐름: 막힌 뒤 이어진 응답(stop-active)에서 AI가 닫았는데 사람이 덜 됐다고 다시 연다
  closeUserRequest(wiki, first.id, { status: 'done', note: '끝냄', by: 'ai' });
  assert.equal(pushStop(wiki, S, true).kind, 'none');
  reopenUserRequest(wiki, first.id);
  assert.match(pushStop(wiki, S, false).text!, new RegExp(first.id), '이어진 응답에서 닫은 요청도 다시 열면 알린다');
  addUserRequest(wiki, '이어진 응답 중에 받은 일');
  assert.equal(pushStop(wiki, S, true).kind, 'none');
  assert.match(pushStop(wiki, S, false).text!, /이어진 응답 중에 받은 일/, '막지 않고 지나친 요청은 알린 것으로 치지 않는다');
});

test('사용자 메시지마다 요청 기록 지시를 주입한다', async () => {
  const { wiki } = await seeded();
  const action = pushPrompt(wiki, S);
  assert.equal(action.kind, 'inject');
  assert.match(action.text!, /wiki_request_add/);
  assert.match(action.text!, /Do not record small requests/);
});

test('미결 결정이 걸린 파일은 "임의로 정하지 말 것"을 가장 먼저 보여준다', async () => {
  const { root, wiki } = await seeded();
  const open = writeIntentDoc(wiki, {
    type: 'decision',
    open: true,
    title: '세션 저장소를 무엇으로 할까',
    body: '## 질문\n\nRedis와 DB 중 무엇을 쓸까?\n\n## 선택지\n\nRedis / DB\n\n## 미룬 이유\n\n트래픽 예측 후 결정',
    covers: ['src/auth/**'],
  });
  assert.equal(open.status, 'open');
  const denied = pushBeforeEdit(wiki, 'open-session', join(root, 'src/auth/service.ts'));
  assert.equal(denied.kind, 'deny');
  const text = denied.text!;
  assert.ok(text.indexOf(open.id) < text.indexOf('Auth is required'), '미결 결정을 먼저 보여준다');
  for (const s of ['not decided yet', 'Question: Redis와 DB', 'Options: Redis / DB', 'Why deferred: 트래픽']) assert.ok(text.includes(s), s);

  const brief = await pushSessionStart(wiki, 'brief-session');
  assert.match(brief.text!, /Open decisions \(do not decide these on your own/);
  assert.match(brief.text!, new RegExp(`${open.id} 세션 저장소를 무엇으로 할까 — Redis와 DB`));
});

const hasGit = spawnSync('git', ['--version']).status === 0;

test('셸 명령이 바꾼 파일을 사후에 찾아 stale을 알리고, 결정이 걸린 파일은 사각지대로 기록한다', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki, id } = await seeded();
  spawnSync('git', ['init', '-q'], { cwd: root });
  assert.equal((await pushAfterShell(wiki, S)).kind, 'none', '아무것도 바뀌지 않았으면 할 일이 없다');

  // 셸 명령(여기서는 테스트가 직접)으로 결정이 걸린 파일과 걸리지 않은 파일을 바꾼다.
  rewrite(join(root, 'src/auth/service.ts'), 'export class AuthService { shell() {} }\n');
  rewrite(join(root, 'README.md'), '# by shell\n');
  const notice = await pushAfterShell(wiki, S);
  assert.equal(notice.kind, 'notice');
  assert.match(notice.text!, new RegExp(`${id} .*src/auth/\\*\\*`));
  assert.equal((await pushAfterShell(wiki, S)).kind, 'none', '이미 반영한 변경은 다시 잡지 않는다');

  const shell = events(root).filter(e => e['via'] === 'shell');
  assert.equal(shell.length, 1, '변경이 없던 셸 명령은 기록하지 않는다');
  assert.deepEqual((shell[0]!['files'] as string[]).sort(), ['README.md', 'src/auth/service.ts']);
  assert.deepEqual(shell[0]!['blind'], ['src/auth/service.ts']);
  // 결정을 이미 보여 준 뒤 셸로 고친 것은 보고 고친 것이다 (DEC-191)
  assert.equal(pushBeforeEdit(wiki, S, join(root, 'src/auth/service.ts')).kind, 'deny');
  rewrite(join(root, 'src/auth/service.ts'), 'export class AuthService { again() {} }\n');
  await pushAfterShell(wiki, S);
  const again = events(root).filter(e => e['via'] === 'shell').at(-1)!;
  assert.deepEqual([again['blind'], again['seen']], [[], ['src/auth/service.ts']]);

  const stop = pushStop(wiki, S, false);
  assert.equal(stop.kind, 'block', '셸로 바꾼 파일도 응답 끝 회고 대상이다');
  assert.match(stop.text!, /src\/auth\/service\.ts/);
});

test('같은 셸 명령에서 고치고 커밋한 파일도 바뀐 파일로 잡는다: post-commit이 색인을 먼저 갱신해도 stale을 알리고 회고에 넣는다', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki, id } = await seeded();
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  await refreshWiki(wiki);
  await pushSessionStart(wiki, S);

  rewrite(join(root, 'src/auth/service.ts'), 'export class AuthService { committed() {} }\n');
  git('commit', '-qam', 'change auth');
  // post-commit hook의 devwiki update가 셸 hook보다 먼저 색인을 갱신한 경우
  await refreshWiki(wiki);
  const notice = await pushAfterShell(wiki, S);
  assert.equal(notice.kind, 'notice');
  assert.match(notice.text!, new RegExp(`${id} .*src/auth/\\*\\*`));
  assert.equal((await pushAfterShell(wiki, S)).kind, 'none', '본 커밋은 다시 잡지 않는다');

  const stop = pushStop(wiki, S, false);
  assert.equal(stop.kind, 'block');
  assert.match(stop.text!, /src\/auth\/service\.ts/);
  assert.match(stop.text!, new RegExp(`${id} → src/auth/\\*\\*`));
});

test('프로젝트 밖이나 제외된 경로는 다루지 않는다', async () => {
  const { root, wiki } = await seeded();
  assert.equal(pushBeforeEdit(wiki, S, 'C:/elsewhere/a.ts').kind, 'none');
  assert.equal(pushBeforeEdit(wiki, S, join(root, '..', 'outside.ts')).kind, 'none');
  assert.equal(pushBeforeEdit(wiki, S, join(root, 'node_modules/x/index.js')).kind, 'none');
});

test('observe 모드는 판단을 기록만 하고 출력할 내용을 돌려주지 않는다', async () => {
  const { root, wiki } = await seeded();
  writeFileSync(join(root, '.devwiki/config.yaml'), 'push:\n  mode: observe\n');
  const observing: Wiki = openWiki(root);
  try {
    const start = await pushSessionStart(observing, S);
    assert.deepEqual(start, { kind: 'inject' }, '종류는 남기되 text는 없다');
    const deny = pushBeforeEdit(observing, S, join(root, 'src/auth/service.ts'));
    assert.deepEqual(deny, { kind: 'deny' });
    const logged = events(root).filter(e => e['mode'] === 'observe').map(e => `${e['event']}:${e['action']}`);
    assert.deepEqual(logged, ['session_start:inject', 'before_edit:deny']);
  } finally {
    observing.close();
  }
  void wiki;
});

test('편집 알림의 목록은 NOTICE_ITEMS_MAX개로 자르고 남은 수를 적는다', async () => {
  const { root, wiki } = await seeded();
  for (let i = 0; i < NOTICE_ITEMS_MAX + 4; i++) {
    const w = writeIntentDoc(wiki, { type: 'decision', title: `Rule ${i}`, body: '## Decision\n\nKeep it.', covers: ['src/auth/**'] });
    acceptIntentDoc(wiki, w.id);
  }
  const file = join(root, 'src/auth/service.ts');
  rewrite(file, 'export class AuthService { changed() {} }\n');
test('편집 알림은 한 문서의 대상이 여럿이면 한 줄로 묶고, 상한은 연결 수로 센다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const covers = ['src/auth/service.ts#AuthService', 'src/auth/service.ts'];
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Login checks the password', covers });
  acceptIntentDoc(wiki, dec.id);
  for (let i = 0; i < NOTICE_ITEMS_MAX / 2; i++) acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: `Rule ${i}`, covers }).id);
  const topic = writeIntentDoc(wiki, { type: 'topic', title: 'Auth', body: 'Login flow.', covers });
  const file = join(root, 'src/auth/service.ts');
  rewrite(file, readFileSync(file, 'utf8').replace('login(user', 'login(_first: string, user'));
  const text = (await pushAfterEdit(wiki, S, file)).text!;
  assert.ok(text.includes(`\n${dec.id} (Login checks the password) → src/auth/service.ts, src/auth/service.ts#AuthService\n`), text);
  assert.ok(text.includes(`\n${topic.id} (Auth) → src/auth/service.ts, src/auth/service.ts#AuthService\n`), text);
  assert.equal(text.match(/Login checks the password/g)!.length, 1, '제목은 한 번만 적는다');
  assert.equal(text.match(/\(Rule \d+\)/g)!.length, NOTICE_ITEMS_MAX / 2 - 1);
  assert.match(text, /and 2 more/, '문서 11개의 연결 22개 중 20개만 싣는다');
});

  const notice = await pushAfterEdit(wiki, S, file);
  const listed = notice.text!.split('\n').filter(l => / → src\/auth\/\*\*$/.test(l));
  assert.equal(listed.length, NOTICE_ITEMS_MAX);
  assert.match(notice.text!, /and 5 more/, '처음 결정까지 25개 중 20개만 싣는다');
});

test('observe 모드에서는 문서 직접 편집의 경고도 기록만 한다', async () => {
  const { root, wiki } = await seeded();
  const w = writeIntentDoc(wiki, { type: 'decision', title: 'Limit', body: '## Decision\n\nUse `NO_SUCH_LIMIT`.' });
  const doc = join(root, w.path);
  const inject = await pushAfterEdit(wiki, S, doc);
  assert.equal(inject.kind, 'notice');
  assert.match(inject.text!, /NO_SUCH_LIMIT/);

  writeFileSync(join(root, '.devwiki/config.yaml'), 'push:\n  mode: observe\n');
  const observing: Wiki = openWiki(root);
  try {
    assert.deepEqual(await pushAfterEdit(observing, S, doc), { kind: 'notice' });
    const logged = events(root).filter(e => e['event'] === 'doc_edit').map(e => `${e['mode']}:${e['action']}`);
    assert.deepEqual(logged, ['inject:notice', 'observe:notice']);
  } finally {
    observing.close();
  }
});

test('셸 명령으로 고친 의도 문서도 용어가 없는 코드 이름과 경고를 알리고, 이미 본 문서는 다시 알리지 않는다', async () => {
  const { root, wiki } = await seeded();
  const w = writeIntentDoc(wiki, { type: 'topic', title: 'Auth', body: 'Login goes through the service.' });
  const doc = join(root, w.path);
  await pushAfterShell(wiki, S);

  // sed나 스크립트로 주제 파일을 고친 경우: Edit hook이 불리지 않는다
  rewrite(doc, readFileSync(doc, 'utf8').replace('Login goes through the service.', 'Login goes through `AuthService` with `NO_SUCH_LIMIT`.'));
  const notice = await pushAfterShell(wiki, S);
  assert.equal(notice.kind, 'notice');
  assert.match(notice.text!, new RegExp(`you just wrote \\(${w.path.replace(/\./g, '\\.')}\\) uses code names without a term: \`AuthService\``));
  assert.match(notice.text!, /NO_SUCH_LIMIT/, '문서 경고도 함께 알린다');
  assert.equal((await pushAfterShell(wiki, S)).kind, 'none', '바뀌지 않은 문서는 다시 알리지 않는다');
});

test('주제 페이지를 직접 고치면 용어가 없는 코드 이름을 알리고, 용어를 등록하거나 효력이 끝난 문서면 알리지 않는다', async () => {
  const { root, wiki } = await seeded();
  const w = writeIntentDoc(wiki, { type: 'topic', title: 'Auth', body: 'Login goes through the service.' });
  const doc = join(root, w.path);
  assert.equal((await pushAfterEdit(wiki, S, doc)).kind, 'none', '코드 이름이 없으면 알릴 것이 없다');

  // AI가 wiki_propose 없이 주제 파일을 바로 고쳐 코드 이름을 더한 경우
  rewrite(doc, readFileSync(doc, 'utf8').replace('Login goes through the service.', 'Login goes through `AuthService`.'));
  const notice = await pushAfterEdit(wiki, S, doc);
  assert.equal(notice.kind, 'notice');
  assert.match(notice.text!, /without a term: `AuthService`/);
  assert.match(notice.text!, /wiki_term/);
  assert.equal(events(root).filter(e => e['event'] === 'doc_edit').at(-1)!['untermed'], 1);

  writeTerm(wiki, { code: 'AuthService', term: 'auth service', def: 'Checks tokens.' });
  assert.equal((await pushAfterEdit(wiki, S, doc)).kind, 'none', '용어를 등록하면 다시 알리지 않는다');

  const old = writeIntentDoc(wiki, { type: 'decision', title: 'Old auth', body: '## Decision\n\nUse `AuthService` and `createAuth`.' });
  rejectIntentDoc(wiki, old.id, 'not needed');
  assert.equal((await pushAfterEdit(wiki, S, join(root, old.path))).kind, 'none', '효력이 끝난 문서는 용어를 알리지 않는다');
});

test('7일 지난 세션 상태 파일은 정리한다', async () => {
  const { root, wiki } = await seeded();
  saveSession(wiki.paths, 'old', { shown: {}, changed: [], notified: {}, edits: [] });
  saveSession(wiki.paths, 'new', { shown: {}, changed: [], notified: {}, edits: [] });
  const old = join(root, '.devwiki/sessions/old.json');
  const past = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  utimesSync(old, past, past);
  pruneSessions(wiki.paths, new Date());
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(join(root, '.devwiki/sessions/new.json')), true);
});

test('읽기 첨부의 제목 줄은 미결 표시와 검토 뒤 바뀐 연결 수를 함께 보인다', async () => {
  const { root, wiki, id } = await seeded();
  const open = writeIntentDoc(wiki, { type: 'decision', title: 'Token storage', open: true, body: '## Question\n\nCookie or header?', covers: ['src/auth/**'] });
  const file = join(root, 'src/auth/service.ts');
  rewrite(file, 'export class AuthService { changed = true }\n');
  await refreshWiki(wiki);
  const text = (await pushRead(wiki, 'titles', file)).text!;
  assert.match(text, new RegExp(`- ${open.id} \\[open\\] Token storage`));
  assert.match(text, new RegExp(`- ${id} \\[must\\] Auth is required ⚠ 1 linked targets changed since review`));
  assert.match(text, /shown before you edit this file/);
});

test('세션 기록을 쓸 수 없으면 결정은 그대로 내보내되 막지 않고 붙이기만 한다', async t => {
  const { root, wiki } = await seeded();
  mkdirSync(wiki.paths.sessions, { recursive: true });
  if (!denyCreate(wiki.paths.sessions)) return t.skip('막을 수 없는 계정');
  const file = join(root, 'src/auth/service.ts');
  assert.match((await pushSessionStart(wiki, S)).text ?? '', /Auth is required/);
  assert.match((await pushRead(wiki, S, file)).text ?? '', /Auth is required/);
  for (const nth of ['처음', '다시']) {
    const action = pushBeforeEdit(wiki, S, file);
    assert.equal(action.kind, 'attach', `${nth}: 기록이 없어 막으면 그 파일을 끝내 고칠 수 없다`);
    assert.match(action.text ?? '', /Every handler checks the token\./);
  }
  assert.equal(pushStop(wiki, S, false).kind, 'none');
});

test('세션 도중 기록을 쓸 수 없게 되면, 막을 까닭이 있어도 응답 끝에서 막지 않는다: 막았다고 남지 않아 응답마다 또 막게 된다', async t => {
  const { root, wiki } = await seeded();
  await pushSessionStart(wiki, S);
  await pushAfterEdit(wiki, S, join(root, 'src/auth/service.ts'));
  const read = readFileSync(join(wiki.paths.sessions, `${S}.json`), 'utf8');
  assert.match(read, /"changed":\["src\/auth\/service\.ts"\]/);
  if (!denyCreate(wiki.paths.sessions)) return t.skip('막을 수 없는 계정');
  assert.equal(pushStop(wiki, S, false).kind, 'none');
  assert.equal(pushStop(wiki, S, false).kind, 'none');
});

test('세션 기록을 쓸 수 없으면 셸 앞, 파일 여럿을 고치는 편집, 하위 에이전트도 막지 않고 붙이며, 고친 뒤에 보인 것은 도달률의 노출로 세지 않는다', async t => {
  const { root, wiki } = await seeded();
  acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: 'Hash only', body: '## Decision\n\nStore hashes only.', covers: ['src/util/helpers.ts'] }).id);
  await refreshWiki(wiki);
  mkdirSync(wiki.paths.sessions, { recursive: true });
  if (!denyCreate(wiki.paths.sessions)) return t.skip('막을 수 없는 계정');
  const files = ['src/auth/service.ts', 'src/util/helpers.ts'].map(f => ({ path: join(root, f) }));
  for (const session of [S, S, { id: S, agent: 'sub' }]) {
    const edit = pushBeforeEdit(wiki, session, files);
    assert.equal(edit.kind, 'attach');
    assert.match(edit.text ?? '', /Every handler checks the token\.[\s\S]*Store hashes only\./, '글은 하나로 모은다');
    const shell = pushBeforeShell(wiki, session, "sed -i 's/a/b/' src/auth/service.ts");
    assert.equal(shell.kind, 'attach', '막으면 같은 명령이 끝없이 막힌다');
    assert.match(shell.text ?? '', /Every handler checks the token\./);
    assert.doesNotMatch(`${edit.text}${shell.text}`, /paused this edit once|was not run/, '막지 않았으니 다시 보내라고 하지 않는다');
  }
  const edits = events(root).filter(e => e['event'] === 'before_edit');
  assert.deepEqual(edits.slice(0, 2).map(e => [e['file'], e['action'], e['exposed']]), [['src/auth/service.ts', 'attach', 'after'], ['src/util/helpers.ts', 'none', 'after']]);
  const report = (await getReport(wiki)).modes.inject!;
  assert.deepEqual([report.linkedEdits, report.exposed, report.denies], [6, 0, 0]);
});

test('요청 목록이 깨진 동안 끝난 응답은 이미 알린 요청을 잊지 않는다: 고친 뒤 같은 요청으로 또 막지 않는다', async () => {
  const { wiki } = await seeded();
  await pushSessionStart(wiki, S);
  addUserRequest(wiki, '오래 걸리는 일');
  assert.equal(pushStop(wiki, S, false).kind, 'block');
  const file = join(wiki.paths.dir, 'requests.md');
  const good = readFileSync(file, 'utf8');
  writeFileSync(file, `<<<<<<< HEAD\n${good}=======\n${good}>>>>>>> bob\n`);
  assert.equal(pushStop(wiki, S, false).kind, 'none');
  writeFileSync(file, good);
  assert.equal(pushStop(wiki, S, false).kind, 'none');
});

test('죽은 hook이 남긴 세션 잠금은 hook 하나에서 한 번만 기다리고, 회수할 때가 지나면 다시 적는다', async t => {
  const { root, wiki } = await seeded();
  mkdirSync(wiki.paths.sessions, { recursive: true });
  const lock = join(wiki.paths.sessions, `${S}.json.lock`);
  writeFileSync(lock, '');
  const started = Date.now();
  assert.match((await pushSessionStart(wiki, S)).text ?? '', /Auth is required/);
  assert.ok(Date.now() - started < 2 * LOCK_WAIT_MS, '세션 시작은 여러 번 적는다. 적을 때마다 기다리면 hook의 시간 한도(15초)에 걸린다');
  rmSync(lock);

  // MCP 서버처럼 오래 떠 있는 프로세스는 다시 적을 수 있어야 한다
  const at = Date.now() + LOCK_STALE_MS + 1000;
  t.mock.method(Date, 'now', () => at);
  await pushRead(wiki, S, join(root, 'src/auth/service.ts'));
  t.mock.restoreAll();
  assert.ok(Object.keys(loadSession(wiki.paths, S).shown).length > 0);
});

test('읽은 파일에 처음 보는 결정이 하나 있어도, 이미 붙인 제목·주제 요약·용어는 다시 붙이지 않는다', async () => {
  const { root, wiki } = await seeded();
  const add = (title: string, cover: string) => acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title, body: '## Decision\n\nKeep it.', covers: [cover] }).id).id;
  const shared = add('Whole source', 'src/**');
  const own = add('Types only', 'src/types.ts');
  const topic = writeIntentDoc(wiki, { type: 'topic', title: 'Source', body: 'What the source does.', covers: ['src/**'] }).id;
  await refreshWiki(wiki);
  writeTerm(wiki, { code: 'UserId', term: 'user number', def: 'The key of a user.' });
  const has = (text: string | undefined) => [shared, own, topic, 'user number'].map(id => text?.includes(id) ?? false);
  const read = async (path: string, session = S) => has((await pushRead(wiki, session, join(root, path))).text);
  assert.deepEqual(await read('src/util/helpers.ts'), [true, false, true, false]);
  assert.deepEqual(await read('src/types.ts'), [false, true, false, true]);
  assert.deepEqual(await read('src/types.ts'), [false, false, false, false]);
  // 읽기에서 뺀 제목도 본문은 아직 안 보인 것이다
  assert.deepEqual(has(pushBeforeEdit(wiki, S, join(root, 'src/types.ts')).text).slice(0, 2), [true, true]);
  // 고치기 전에 먼저 본 본문·요약·용어는 읽을 때 붙이지 않고, 압축으로 잊은 본문은 제목을 붙인다
  assert.deepEqual(has(pushBeforeEdit(wiki, 'edited', join(root, 'src/types.ts')).text), [true, true, true, true]);
  assert.deepEqual(await read('src/types.ts', 'edited'), [false, false, false, false]);
  await pushSessionStart(wiki, 'edited', new Date(), 'compact');
  assert.deepEqual(await read('src/types.ts', 'edited'), [true, true, false, false]);
});

test('이미 알리고 회고까지 한 변경을 나중 차례에 커밋만 하면, 같은 회고로 또 막지 않고 편집으로 세지 않는다', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = await seeded();
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  await refreshWiki(wiki);
  await pushSessionStart(wiki, S, new Date(Date.now() - 60_000));
  const file = join(root, 'src/auth/service.ts');
  assert.equal(pushBeforeEdit(wiki, S, file).kind, 'deny');
  rewrite(file, 'export class AuthService { later() {} }\n');
  await pushAfterEdit(wiki, S, file);
  assert.equal(pushStop(wiki, S, false).kind, 'block');

  // 대화가 압축되면 보여 준 기록이 지워진다. 커밋을 편집으로 세면 못 보고 고친 것이 된다
  await pushSessionStart(wiki, S, new Date(Date.now() - 30_000), 'compact');
  git('commit', '-qam', 'change auth');
  await pushAfterShell(wiki, S);
  assert.equal(pushStop(wiki, S, false).kind, 'none');
  assert.deepEqual(events(root).filter(e => e['via'] === 'shell'), []);

  // 커밋하면서 글이 또 바뀌었으면(포매터) 새 변경이다
  rewrite(file, 'export class AuthService { later() {} } // formatted\n');
  git('commit', '-qam', 'format');
  await refreshWiki(wiki);
  await pushAfterShell(wiki, S);
  assert.match(pushStop(wiki, S, false).text ?? '', /src\/auth\/service\.ts/);
});
