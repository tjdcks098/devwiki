import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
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
  pushPrompt,
  pushRead,
  pushSessionStart,
  pushStop,
  refreshWiki,
  rejectIntentDoc,
  writeIntentDoc,
  writeTerm,
  type Wiki,
} from '../../../src/core/api.ts';
import { NOTICE_ITEMS_MAX } from '../../../src/core/push/push.ts';
import { loadSession, pruneSessions, saveSession } from '../../../src/core/push/session.ts';
import { setupFixtureWiki } from '../../helpers.ts';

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
    `${dec.id} (Login checks the password) → src/auth/service.ts#AuthService.login: no symbol with that name in this file`,
    'src/auth/service.ts#AuthService.loginUser',
    '[.devwiki/docs/decisions/',
    'topic pages point to',
    `${topic.id} (Auth) → src/auth/service.ts#AuthService.login`,
  ]) assert.ok(notice.text!.includes(s), s);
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
