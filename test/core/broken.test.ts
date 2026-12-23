import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  acceptIntentDoc,
  addTasks,
  addUserRequest,
  brokenFilesNotice,
  brokenWikiFiles,
  configErrorNotice,
  getIntentStatus,
  getTodo,
  getWikiPage,
  humanReconfirm,
  pushAfterEdit,
  pushAfterShell,
  pushBeforeEdit,
  pushRead,
  pushSessionStart,
  pushStop,
  recordReconfirm,
  refreshWiki,
  reopenAiResolutions,
  resolveStaleByAi,
  revertApprovalEdit,
  setCodeTracked,
  setDocAliases,
  submitTask,
  writeIntentDoc,
  writeTerm,
} from '../../src/core/api.ts';
import { DevWikiError } from '../../src/core/errors.ts';
import { runCli, setupFixtureWiki } from '../helpers.ts';

let tick = 0;
/** 고치고 수정 시각을 늘 앞으로 옮긴다 (크기와 시각으로 바뀐 것을 아는 자리가 놓치지 않게) */
function rewrite(file: string, content: string | Buffer): void {
  writeFileSync(file, content);
  const at = new Date(Date.now() + ++tick * 10_000);
  utimesSync(file, at, at);
}

/** 한 줄을 양쪽이 다르게 고친 병합 충돌로 바꾼다 */
function conflict(file: string, line: RegExp): void {
  const lines = readFileSync(file, 'utf8').split('\n');
  const at = lines.findIndex(l => line.test(l));
  assert.ok(at >= 0, `${file}에 ${line} 줄이 없다`);
  lines.splice(at, 1, '<<<<<<< HEAD', lines[at]!, '=======', `${lines[at]}0`, '>>>>>>> bob');
  rewrite(file, lines.join('\n'));
}

async function seeded() {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const accept = (title: string, covers: string[]) =>
    acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title, body: `## Decision\n\n${title}.`, covers, strength: 'must' }).id);
  const auth = accept('Tokens are checked', ['src/auth/**']);
  const types = accept('Types stay small', ['src/types.ts']);
  await refreshWiki(wiki);
  return { root, wiki, auth: { id: auth.id, file: join(root, auth.path) }, types: { id: types.id, file: join(root, types.path) } };
}

test('머리가 깨진 결정은 어느 파일인지 세션에 한 번만 알리고, 편집 전 막기 글과 wiki_page에서도 알린다', async () => {
  const { root, wiki, auth } = await seeded();
  conflict(auth.file, /^last_confirmed/);
  const start = await pushSessionStart(wiki, 's1');
  assert.match(start.text ?? '', /decisions\/DEC-001\.md \(merge conflict markers left\)/);
  assert.equal(start.kind, 'inject');
  const file = join(root, 'src/types.ts');
  assert.doesNotMatch((await pushRead(wiki, 's1', file)).text ?? '', /DEC-001\.md/, '같은 세션에서는 되풀이하지 않는다');
  assert.doesNotMatch(pushBeforeEdit(wiki, 's1', file).text ?? '', /DEC-001\.md/);

  // 세션 시작을 못 본 세션은 편집 전 막기 글이 처음 알린다. 막을 것이 없으면 알림 때문에 막지는 않는다
  assert.equal(pushBeforeEdit(wiki, 's2', join(root, 'src/util/helpers.ts')).kind, 'none');
  const denied = pushBeforeEdit(wiki, 's2', file);
  assert.equal(denied.kind, 'deny');
  assert.match(denied.text ?? '', /DEC-001\.md[\s\S]*Types stay small/);
});

test('문서 폴더의 README처럼 머리가 없는 파일은 알리지 않고, 문서 ID 이름인데 머리가 사라진 파일은 알린다', async () => {
  const { wiki, types } = await seeded();
  mkdirSync(join(wiki.paths.docs, 'notes'), { recursive: true });
  writeFileSync(join(wiki.paths.docs, 'notes', 'README.md'), '# 이 폴더는\n');
  await refreshWiki(wiki);
  assert.deepEqual(brokenWikiFiles(wiki), []);

  const good = readFileSync(types.file, 'utf8');
  rewrite(types.file, '# 머리를 지웠다\n');
  await refreshWiki(wiki);
  assert.deepEqual(brokenWikiFiles(wiki), [{ path: '.devwiki/docs/decisions/DEC-002.md', conflict: false }]);
  rewrite(types.file, good);
  await refreshWiki(wiki);
  assert.deepEqual(brokenWikiFiles(wiki), [], '고치면 사라진다');
});

test('색인된 적 없는 문서가 깨져 있으면 wiki_page는 없다고 하지 않고 읽지 못한 이유를 알린다', async () => {
  const { wiki } = await seeded();
  writeFileSync(join(wiki.paths.docs, 'decisions', 'DEC-009.md'), '---\n<<<<<<< HEAD\nid: DEC-009\n=======\nid: DEC-009\n>>>>>>> bob\ntype: decision\n---\n\n본문\n');
  const key = (e: unknown) => e instanceof DevWikiError && e.key;
  await assert.rejects(getWikiPage(wiki, 'DEC-009', { source: 'mcp' }), e => key(e) === 'intent.unreadable' && /decisions\/DEC-009\.md/.test((e as DevWikiError).format(wiki.t)));
  await assert.rejects(getWikiPage(wiki, 'DEC-010', { source: 'mcp' }), e => key(e) === 'intent.notFound');
});

test('docs와 번호가 겹쳐 빠진 제안을 할 일 데이터와 세션 시작에 이름과 함께 올린다', async () => {
  const { root, wiki, types } = await seeded();
  assert.deepEqual((await getTodo(wiki)).skipped, []);
  // 다른 브랜치가 같은 번호로 제안만 한 채 합쳐진 상태. git은 충돌 없이 합친다
  const path = `.devwiki/proposals/${types.id}.md`;
  writeFileSync(join(root, path), `---\nid: ${types.id}\ntype: decision\nstatus: proposed\ntitle: Cache per user\ncovers: []\n---\n\n본문\n`);
  const todo = await getTodo(wiki);
  assert.deepEqual(todo.proposals, []);
  assert.deepEqual(todo.skipped, [{ id: types.id, title: 'Cache per user', path, other: `.devwiki/docs/decisions/${types.id}.md` }]);
  const start = await pushSessionStart(wiki, 's1');
  assert.match(start.text ?? '', new RegExp(`${types.id} "Cache per user" \\[${path.replace('.', '\\.')}\\]`));

  // 이미 처리한(거절된) 제안 파일이 겹친 것은 기다리는 사람이 없어 올리지 않는다
  rewrite(join(root, path), readFileSync(join(root, path), 'utf8').replace('status: proposed', 'status: rejected'));
  assert.deepEqual((await getTodo(wiki)).skipped, []);
});

test('hook과 MCP가 없는 도구가 읽는 CLI brief·context도 읽지 못한 파일을 알린다', async () => {
  const { root, auth } = await seeded();
  conflict(auth.file, /^last_confirmed/);
  for (const args of [['brief'], ['context', 'src/types.ts']]) {
    const r = runCli([...args, '--root', root]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /DEC-001\.md \(merge conflict markers left\)[\s\S]*Types stay small/);
  }
});

test('편집 뒤 hook도 새로 깨진 파일을 알린다', async () => {
  const { root, wiki, auth } = await seeded();
  await pushSessionStart(wiki, 's1');
  conflict(auth.file, /^last_confirmed/);
  const file = join(root, 'src/util/helpers.ts');
  rewrite(file, `${readFileSync(file, 'utf8')}\nexport const added = 1;\n`);
  const action = await pushAfterEdit(wiki, 's1', file);
  assert.equal(action.kind, 'notice');
  assert.match(action.text ?? '', /DEC-001\.md/);
});

const HOOK = fileURLToPath(new URL('../../src/hooks/main.ts', import.meta.url));
const runHook = (root: string, session: string, input: Record<string, unknown>): string => {
  const r = spawnSync(process.execPath, [HOOK, '--root', root], { input: JSON.stringify({ session_id: session, ...input }), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

test('검토 기록·승인 기준점·용어집에 충돌 표시가 남아도 모든 hook이 마지막 색인으로 결정을 내보내고, 상태 조회가 파일 이름을 보인다', async () => {
  for (const name of ['reviews.yaml', 'approvals.yaml', 'glossary.yaml']) {
    const { root, wiki } = await seeded();
    writeTerm(wiki, { code: 'AuthService', term: '인증', def: '로그인을 맡는다' });
    await refreshWiki(wiki);
    const broken = join(wiki.paths.dir, name);
    conflict(broken, /^ {2,}(hash|term):/);
    const before = readFileSync(broken, 'utf8');
    const named = new RegExp(`\\.devwiki/${name} \\(merge conflict`);

    const start = await pushSessionStart(wiki, 's1');
    assert.match(start.text ?? '', /Tokens are checked/, `${name}: 세션 시작`);
    assert.match(start.text ?? '', named);
    const file = join(root, 'src/types.ts');
    const read = await pushRead(wiki, 's1', file);
    assert.match(read.text ?? '', /Types stay small/, `${name}: 읽기`);
    assert.doesNotMatch(read.text ?? '', named, '세션에 한 번만');
    const fresh = pushBeforeEdit(wiki, 's2', file);
    assert.equal(fresh.kind, 'deny', `${name}: 편집 전`);
    assert.match(fresh.text ?? '', named);
    rewrite(file, `${readFileSync(file, 'utf8')}\nexport type Extra = 1;\n`);
    await pushAfterEdit(wiki, 's1', file);
    assert.match(pushStop(wiki, 's1', false).text ?? '', /src\/types\.ts/, `${name}: 응답 끝`);
    assert.equal(readFileSync(broken, 'utf8'), before, '깨진 파일은 고치지 않는다');

    assert.deepEqual(getIntentStatus(wiki).warnings.slice(0, 1).map(w => w.path), [`.devwiki/${name}`]);
    const status = runCli(['status', '--root', root]);
    assert.equal(status.code, 0, status.stderr);
    assert.match(status.stdout, new RegExp(`\\.devwiki/${name}: git merge conflict`));
  }
});

test('깨진 검토 기록을 고치면 그동안 바뀐 코드가 stale로 뜬다', async () => {
  const { root, wiki, types } = await seeded();
  const good = readFileSync(wiki.paths.reviews, 'utf8');
  conflict(wiki.paths.reviews, /^ {2,}hash:/);
  const file = join(root, 'src/types.ts');
  rewrite(file, `${readFileSync(file, 'utf8')}\nexport type Extra = 1;\n`);
  await refreshWiki(wiki);
  rewrite(wiki.paths.reviews, good);
  await refreshWiki(wiki);
  assert.deepEqual(getIntentStatus(wiki).stale, [{ docId: types.id, target: 'src/types.ts' }]);
  assert.deepEqual(brokenWikiFiles(wiki), []);
});

test('승인 기준점이 깨진 동안 승인한 문서도 고친 뒤 기준점이 생긴다', async () => {
  const { wiki } = await seeded();
  const good = readFileSync(wiki.paths.approvals, 'utf8');
  conflict(wiki.paths.approvals, /^ {2,}hash:/);
  writeFileSync(join(wiki.paths.docs, 'decisions', 'DEC-009.md'), '---\nid: DEC-009\ntype: decision\nstatus: accepted\ntitle: 합쳐진 결정\ncovers: []\n---\n\n본문\n');
  await refreshWiki(wiki);
  await refreshWiki(wiki);
  writeFileSync(wiki.paths.approvals, good);
  await refreshWiki(wiki);
  assert.match(readFileSync(wiki.paths.approvals, 'utf8'), /^DEC-009:/m);
});

test('머리가 깨진 결정은 지난번에 읽은 내용으로 계속 나가고, 고치면 새 내용으로, 지우면 사라진다', async () => {
  const { root, wiki, auth } = await seeded();
  const good = readFileSync(auth.file, 'utf8');
  conflict(auth.file, /^last_confirmed/);
  const file = join(root, 'src/auth/service.ts');
  assert.match((await pushSessionStart(wiki, 's1')).text ?? '', /DEC-001 .*Tokens are checked|DEC-001 \[.*\] Tokens are checked/);
  assert.match(pushBeforeEdit(wiki, 's1', file).text ?? '', /Tokens are checked\./);
  assert.match(await getWikiPage(wiki, auth.id, { source: 'mcp' }), /Tokens are checked/);
  await refreshWiki(wiki);
  await refreshWiki(wiki);
  assert.match(await getWikiPage(wiki, auth.id, { source: 'mcp' }), /Tokens are checked/, '여러 번 갱신해도 남는다');

  rewrite(auth.file, good.replaceAll('Tokens are checked', 'Tokens are signed'));
  await refreshWiki(wiki);
  assert.match(await getWikiPage(wiki, auth.id, { source: 'mcp' }), /Tokens are signed/);
  assert.deepEqual((await getTodo(wiki)).edited.map(e => e.docId), [auth.id], '충돌을 풀며 바뀐 글은 사람에게 올라간다');
  rmSync(auth.file);
  await refreshWiki(wiki);
  await assert.rejects(getWikiPage(wiki, auth.id, { source: 'mcp' }));
});

test('설정 파일에 충돌 표시가 남아도 hook은 마지막 설정으로 돌고, 추적 해제와 observe를 지킨다', async () => {
  const { root, wiki } = await seeded();
  const config = readFileSync(wiki.paths.config, 'utf8');
  mkdirSync(join(root, 'data'));
  writeFileSync(join(root, 'data', 'big.ts'), 'export const x = 1;\n');
  const settings = (mode: string) => `language: en\nexclude:\n  - "**/node_modules/**"\n  - ".devwiki/**"\n  - "data/**"\npush:\n  mode: ${mode}\n`;
  rewrite(wiki.paths.config, settings('inject'));
  await refreshWiki(wiki);
  conflict(wiki.paths.config, /mode:/);
  const start = runHook(root, 's1', { hook_event_name: 'SessionStart' });
  assert.match(start, /Tokens are checked/);
  assert.match(start, /config\.yaml: [^\\]*\(merge conflict markers left\)/);
  assert.equal(start.match(/config\.yaml/g)?.length, 1, '설정이 깨진 것은 한 번만 알린다');
  const file = join(root, 'src/types.ts');
  assert.doesNotMatch(runHook(root, 's1', { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: file } }), /config\.yaml/, '같은 세션에서는 되풀이하지 않는다');
  assert.match(runHook(root, 's1', { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path: file } }), /"permissionDecision":"deny"/);
  assert.equal(wiki.db.get("SELECT 1 FROM files WHERE path = 'data/big.ts'"), undefined, '기본값으로 돌아가 추적 해제를 되돌리지 않는다');

  rewrite(wiki.paths.config, settings('observe'));
  await refreshWiki(wiki);
  conflict(wiki.paths.config, /mode:/);
  assert.equal(runHook(root, 's2', { hook_event_name: 'SessionStart' }), '{}', '꺼 둔 push를 켜지 않는다');
  assert.ok(config.length > 0);
});

test('떠 있는 서버에서 설정이 깨지면 상태 경고 맨 앞에 까닭과 함께 한 번 보이고, 고친 파일을 설정 화면이 고쳐 써도 알림이 남지 않는다', async () => {
  const { wiki } = await seeded();
  const good = readFileSync(wiki.paths.config, 'utf8');
  const told = () => getIntentStatus(wiki).warnings.filter(w => w.path === '.devwiki/config.yaml').map(w => wiki.t(w.key, w.params));
  rewrite(wiki.paths.config, 'brief:\n  tokens: many\n');
  assert.equal(told().length, 1);
  assert.match(told()[0]!, /could not be read.*brief\.tokens/, '값이 틀린 것을 형식이 깨졌다고 하지 않는다');
  assert.equal(getIntentStatus(wiki).warnings[0]?.path, '.devwiki/config.yaml');
  rewrite(wiki.paths.config, good);
  setCodeTracked(wiki, 'src/util', false);
  assert.deepEqual(told(), []);
});

test('승인 기준점만 깨졌으면 새로 합친 결정과 연결은 색인에 들어온다', async () => {
  const { root, wiki } = await seeded();
  conflict(wiki.paths.approvals, /^ {2,}hash:/);
  writeFileSync(join(wiki.paths.docs, 'decisions', 'DEC-050.md'), '---\nid: DEC-050\ntype: decision\nstatus: accepted\ntitle: 저쪽 결정\ncovers:\n  - src/util/helpers.ts\n---\n\n본문\n');
  assert.match((await pushRead(wiki, 's1', join(root, 'src/util/helpers.ts'))).text ?? '', /approvals\.yaml[\s\S]*저쪽 결정/);
});

test('devwiki update는 깨진 파일이 있으면 파일을 알리고 실패로 끝난다', async () => {
  const { root, wiki } = await seeded();
  conflict(wiki.paths.reviews, /^ {2,}hash:/);
  const r = runCli(['update', '--root', root]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /\.devwiki\/reviews\.yaml/);
});

test('충돌 표시 없이 형식만 깨진 파일도 알린다', async () => {
  const { wiki } = await seeded();
  addUserRequest(wiki, '요청 하나');
  rewrite(wiki.paths.glossary, 'AuthService: [\n');
  rewrite(join(wiki.paths.dir, 'reviews.yaml'), `${readFileSync(wiki.paths.reviews, 'utf8')}\n  - bad: [\n`);
  const start = await pushSessionStart(wiki, 's1');
  assert.match(start.text ?? '', /glossary\.yaml \(cannot be parsed\)/);
  assert.match(start.text ?? '', /reviews\.yaml \(cannot be parsed\)/);
  assert.match(start.text ?? '', /Tokens are checked[\s\S]*/);
});

const errorKey = (key: string) => (e: unknown) => e instanceof DevWikiError && e.key === key;
/** PowerShell 5.1의 `>`가 쓰는 꼴. 충돌을 풀려고 `git show :2:파일 > 파일`을 하면 이렇게 된다 */
const utf16 = (file: string) => Buffer.from(`\uFEFF${readFileSync(file, 'utf8')}`, 'utf16le');

test('검토 기록이 비었거나 키 가운데서 잘려도 hook은 마지막 색인으로 결정을 내보내고 파일을 알린다', async () => {
  const { root, wiki } = await seeded();
  const good = readFileSync(wiki.paths.reviews, 'utf8');
  const cut = good.slice(0, good.indexOf('src/types.ts') + 7);
  for (const [i, [text, label]] of ([['', /reviews\.yaml \(empty/], [good.replace(/^[^#].*$/gm, ''), /reviews\.yaml \(empty/], [cut, /reviews\.yaml \(cannot be parsed/]] as const).entries()) {
    rewrite(wiki.paths.reviews, text);
    const start = await pushSessionStart(wiki, `s${i}`);
    assert.match(start.text ?? '', /Tokens are checked/);
    assert.match(start.text ?? '', label);
    assert.match((await pushRead(wiki, `s${i}`, join(root, 'src/types.ts'))).text ?? '', /Types stay small/);
    assert.equal(readFileSync(wiki.paths.reviews, 'utf8'), text, '깨진 파일은 고치지 않는다');
  }
  rewrite(wiki.paths.reviews, good);
  await refreshWiki(wiki);
  assert.deepEqual(brokenWikiFiles(wiki), []);
});

test('검토 기록이 비어도 편집 뒤, 문서 편집 뒤, 셸 명령 뒤 hook이 실패하지 않고 그 파일을 알린다', async () => {
  const { root, wiki, auth } = await seeded();
  rewrite(wiki.paths.reviews, '');
  const file = join(root, 'src/util/helpers.ts');
  const edit = (n: number) => rewrite(file, `${readFileSync(file, 'utf8')}\nexport const added${n} = 1;\n`);
  const hooks: Record<string, () => ReturnType<typeof pushAfterShell>> = {
    '편집 뒤': () => (edit(1), pushAfterEdit(wiki, 'edit', file)),
    '문서 편집 뒤': () => (rewrite(auth.file, `${readFileSync(auth.file, 'utf8')}\n덧붙임\n`), pushAfterEdit(wiki, 'doc', auth.file)),
    '셸 뒤': () => (edit(2), pushAfterShell(wiki, 'shell')),
  };
  for (const [name, run] of Object.entries(hooks)) assert.match((await run()).text ?? '', /reviews\.yaml \(empty/, name);
  assert.equal(readFileSync(wiki.paths.reviews, 'utf8'), '');
});

test('검토 기록이나 승인 기준점이 깨졌으면 문서를 쓰기 전에 멈춰, 다시 시도해도 같은 문서와 기록이 늘지 않는다', async () => {
  for (const name of ['reviews.yaml', 'approvals.yaml']) {
    const { wiki, auth } = await seeded();
    const pending = writeIntentDoc(wiki, { type: 'decision', title: 'Waiting', body: '## Decision\n\nx', covers: [] });
    conflict(join(wiki.paths.dir, name), /^ {2,}hash:/);
    await refreshWiki(wiki);
    const before = readFileSync(auth.file, 'utf8');
    for (let i = 0; i < 2; i++) {
      assert.throws(() => writeIntentDoc(wiki, { type: 'decision', title: 'Again', body: '## Decision\n\nx', covers: [] }), errorKey('config.parseError'), name);
      assert.throws(() => recordReconfirm(wiki, auth.id, 'keep', '그대로 둔다'), errorKey('config.parseError'), name);
      assert.throws(() => acceptIntentDoc(wiki, pending.id), errorKey('config.parseError'), name);
    }
    assert.deepEqual(readdirSync(wiki.paths.proposals).filter(f => f.endsWith('.md')), [`${pending.id}.md`], name);
    assert.equal(readFileSync(auth.file, 'utf8'), before, name);
  }
});

test('승인 기준점이 비워져도 지금 글을 승인된 것으로 바꾸지 않고, 되살리면 바뀐 문서가 그대로 남는다', async () => {
  const { root, wiki, auth } = await seeded();
  rewrite(auth.file, readFileSync(auth.file, 'utf8').replaceAll('Tokens are checked', 'Tokens are optional'));
  await refreshWiki(wiki);
  const good = readFileSync(wiki.paths.approvals, 'utf8');
  rewrite(wiki.paths.approvals, '');
  assert.match((await pushSessionStart(wiki, 's1')).text ?? '', /approvals\.yaml \(empty/);
  const file = join(root, 'src/types.ts');
  rewrite(file, `${readFileSync(file, 'utf8')}\nexport type Extra = 1;\n`);
  assert.doesNotMatch((await pushAfterEdit(wiki, 's1', file)).text ?? '', /approvals\.yaml/, '되풀이하지 않는다');
  assert.equal(readFileSync(wiki.paths.approvals, 'utf8'), '');
  assert.equal(getIntentStatus(wiki).warnings[0]?.key, 'wiki.broken.emptyWarning');
  rewrite(wiki.paths.approvals, good);
  assert.deepEqual((await getTodo(wiki)).edited.map(e => e.docId), [auth.id]);
});

test('승인 문서가 비전 하나뿐일 때 개정하느라 기준점 파일이 잠깐 비는 것은 깨진 것으로 보지 않는다', async () => {
  const { wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  for (const body of ['처음', '바꾼 글']) {
    acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'vision', title: '비전', body }).id);
    await refreshWiki(wiki);
    assert.deepEqual([brokenWikiFiles(wiki), getIntentStatus(wiki).warnings.filter(w => w.key.startsWith('wiki.broken'))], [[], []]);
    assert.match(readFileSync(wiki.paths.approvals, 'utf8'), /^VISION:/m);
  }
});

test('UTF-16으로 다시 쓴 상태 파일은 빈 것으로 보지 않는다: 알리고, 쓰기를 멈춰 나머지 기록을 지키고, hook은 계속 돈다', async () => {
  const { root, wiki } = await seeded();
  writeTerm(wiki, { code: 'AuthService', term: '인증', def: '로그인을 맡는다' });
  addUserRequest(wiki, '요청 하나');
  await refreshWiki(wiki);
  const listed = ['glossary.yaml', 'requests.md', 'approvals.yaml'];
  const names = [...listed, 'config.yaml'];
  for (const name of names) rewrite(join(wiki.paths.dir, name), utf16(join(wiki.paths.dir, name)));
  const broken = names.map(name => readFileSync(join(wiki.paths.dir, name)));
  const start = runHook(root, 's1', { hook_event_name: 'SessionStart' });
  assert.match(start, /Tokens are checked/);
  for (const name of listed) assert.match(start, new RegExp(`${name.replace('.', '\\.')} \\(cannot be parsed`));
  assert.match(start, /Cannot parse [^ ]*config\.yaml/);
  for (const name of names) assert.equal(start.split(name).length - 1, 1, `${name}은 한 번만 알린다`);
  assert.throws(() => writeTerm(wiki, { code: 'hashPassword', term: '암호 해시', def: '암호를 섞는다' }), errorKey('config.parseError'));
  assert.throws(() => addUserRequest(wiki, '요청 둘'), errorKey('config.parseError'));
  assert.deepEqual(names.map(name => readFileSync(join(wiki.paths.dir, name))), broken);
});

test('작업 큐나 재확인 기록의 형식이 깨져도 세션 시작이 비지 않고 그 파일을 알린다', async () => {
  const { wiki } = await seeded();
  await addTasks(wiki, { kind: 'explain', path: 'src/util/helpers.ts', source: 'ai' });
  rewrite(wiki.paths.tasks, 'a: [\n');
  rewrite(join(wiki.paths.dir, 'reconfirm.yaml'), 'queue: []\nai:\n  -\n');
  const start = await pushSessionStart(wiki, 's1');
  assert.match(start.text ?? '', /Tokens are checked/);
  assert.match(start.text ?? '', /tasks\.yaml \(cannot/);
  assert.match(start.text ?? '', /reconfirm\.yaml \(cannot/);
});

test('판 기록의 충돌과, 번호 없는 이름의 머리 없는 글은 알리지 않는다', async () => {
  const { wiki } = await seeded();
  writeFileSync(join(wiki.paths.dir, 'format.yaml'), '<<<<<<< HEAD\nintent_rules: 1\n=======\nintent_rules: 2\n>>>>>>> bob\n');
  for (const name of ['goal.md', 'spec.md', 'note.md']) writeFileSync(join(wiki.paths.docs, name), '# 그냥 글\n');
  await refreshWiki(wiki);
  assert.deepEqual(brokenWikiFiles(wiki), []);
});

test('고친 파일이 또 깨지면 다시 알리고, 세션 시작이 다시 불리면(압축) brief와 함께 다시 알린다', async () => {
  const { root, wiki } = await seeded();
  const good = readFileSync(wiki.paths.reviews, 'utf8');
  const read = async () => /reviews\.yaml/.test((await pushRead(wiki, 's1', join(root, 'src/util/helpers.ts'))).text ?? '');
  const mcp = async () => { await refreshWiki(wiki); return brokenFilesNotice(wiki) !== null; };
  conflict(wiki.paths.reviews, /^ {2,}hash:/);
  assert.deepEqual([await read(), await read(), await mcp(), await mcp()], [true, false, true, false]);
  assert.match((await pushSessionStart(wiki, 's1')).text ?? '', /reviews\.yaml/);
  rewrite(wiki.paths.reviews, good);
  assert.deepEqual([await read(), await mcp()], [false, false]);
  conflict(wiki.paths.reviews, /^ {2,}hash:/);
  assert.deepEqual([await read(), await read(), await mcp()], [true, false, true]);
});

test('머리가 깨진 결정을 고치는 요청에는 없다고 하지 않고 이유를 알리며, 그 결정을 대체하는 승인은 쓰기 전에 멈춘다', async () => {
  const { wiki, auth } = await seeded();
  const next = writeIntentDoc(wiki, { type: 'decision', title: 'Tokens are signed', body: '## Decision\n\nx', covers: ['src/auth/**'], supersedes: auth.id });
  const good = readFileSync(auth.file, 'utf8');
  conflict(auth.file, /^last_confirmed/);
  await refreshWiki(wiki);
  assert.equal((await resolveStaleByAi(wiki, [{ docId: auth.id, note: '봤다' }]))[0]?.error?.key, 'intent.unreadable');
  assert.throws(() => recordReconfirm(wiki, auth.id, 'keep', '그대로'), errorKey('intent.unreadable'));
  assert.throws(() => acceptIntentDoc(wiki, next.id), errorKey('intent.unreadable'));
  rewrite(auth.file, good);
  acceptIntentDoc(wiki, next.id);
  assert.match(readFileSync(auth.file, 'utf8'), /^status: superseded$/m);
});

test('devwiki update는 결정 문서나 요청 목록이 깨졌을 때도 실패로 끝나고, status는 연결 제안이 깨져도 나머지를 보인다', async () => {
  const { root, wiki, auth } = await seeded();
  conflict(auth.file, /^last_confirmed/);
  const update = runCli(['update', '--root', root]);
  assert.equal(update.code, 1);
  assert.match(update.stderr, /DEC-001\.md/);
  writeFileSync(wiki.paths.linkProposals, 'a: [\n');
  const status = runCli(['status', '--root', root]);
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /link-proposals\.yaml: cannot be parsed/);
});

test('검토 기록이나 승인 기준점이 깨졌으면 해소·별칭·되돌리기도 쓰기 전에 멈춘다: 써 놓고 실패로 답하지 않는다', async () => {
  const { root, wiki, auth, types } = await seeded();
  const topic = writeIntentDoc(wiki, { type: 'topic', title: 'Auth', body: 'About auth.', covers: ['src/auth/**'] });
  await addTasks(wiki, { kind: 'alias', path: topic.id, source: 'ai' });
  const task = JSON.stringify(readFileSync(wiki.paths.tasks, 'utf8')).match(/TASK-\d+/)![0];
  rewrite(auth.file, readFileSync(auth.file, 'utf8').replace('Tokens are checked.', 'Tokens may be skipped.'));
  const file = join(root, 'src/types.ts');
  rewrite(file, `${readFileSync(file, 'utf8')}\nexport type Extra = 1;\n`);
  await refreshWiki(wiki);
  const written = () => [wiki.paths.reviews, wiki.paths.approvals, auth.file, join(root, topic.path)].map(f => readFileSync(f, 'utf8'));
  for (const state of [wiki.paths.reviews, wiki.paths.approvals]) {
    const good = readFileSync(state, 'utf8');
    conflict(state, /^ +hash:/);
    const before = written();
    await assert.rejects(resolveStaleByAi(wiki, [{ docId: types.id, note: '봤다' }]), errorKey('config.parseError'));
    await assert.rejects(submitTask(wiki, task, { aliases: { [`doc:${topic.id}`]: ['login'] } }), errorKey('config.parseError'));
    assert.throws(() => setDocAliases(wiki, topic.id, ['login']), errorKey('config.parseError'));
    assert.throws(() => revertApprovalEdit(wiki, auth.id), errorKey('config.parseError'));
    assert.deepEqual(written(), before);
    rewrite(state, good);
  }
  assert.equal((await resolveStaleByAi(wiki, [{ docId: types.id, note: '봤다' }]))[0]?.targets.length, 1);
  conflict(wiki.paths.approvals, /^ +hash:/);
  const resolved = written();
  assert.throws(() => reopenAiResolutions(wiki, [{ docId: types.id, target: 'src/types.ts' }]), errorKey('config.parseError'));
  assert.deepEqual(written(), resolved);
});

test('깨졌던 설정을 수정 시각까지 같은 백업으로 되돌려도(mv) 알림이 사라진다', async () => {
  const { wiki } = await seeded();
  const backup = `${wiki.paths.config}.bak`;
  renameSync(wiki.paths.config, backup);
  writeFileSync(wiki.paths.config, 'a: [\n');
  assert.match(configErrorNotice(wiki) ?? '', /config\.yaml/);
  renameSync(backup, wiki.paths.config);
  assert.equal(configErrorNotice(wiki), null);
});

test('머리가 깨진 문서는 되돌리기도 쓰기 전에 멈춘다: 그 위에 쓰면 번호와 종류까지 사라진다', async () => {
  const { wiki, types } = await seeded();
  const edited = readFileSync(types.file, 'utf8').replace('Types stay small.', 'Types may grow.');
  rewrite(types.file, edited);
  await refreshWiki(wiki);
  for (const bad of [`<<<<<<< HEAD\n${edited}=======\n${edited}>>>>>>> bob\n`, edited.replace('status:', '<<<<<<< HEAD\nstatus:'), '']) {
    rewrite(types.file, bad);
    assert.deepEqual((await getTodo(wiki)).edited.map(e => e.docId), [types.id]);
    assert.throws(() => revertApprovalEdit(wiki, types.id), { key: 'intent.unreadable' });
    assert.equal(readFileSync(types.file, 'utf8'), bad);
  }
  rewrite(types.file, edited);
  await refreshWiki(wiki);
  revertApprovalEdit(wiki, types.id);
  assert.match(readFileSync(types.file, 'utf8'), /id: DEC-002[\s\S]*Types stay small\./);
});

test('검토 기록에 문서 번호만 남아도(충돌을 풀며 항목을 모두 지움) 갱신과 hook이 돈다', async () => {
  const { root, wiki, types } = await seeded();
  rewrite(wiki.paths.reviews, `${readFileSync(wiki.paths.reviews, 'utf8')}DEC-900:\n`);
  const file = join(root, 'src/types.ts');
  rewrite(file, `${readFileSync(file, 'utf8')}export type Extra = 1;\n`);
  assert.match((await pushAfterEdit(wiki, 's1', file)).text ?? '', new RegExp(types.id));
  assert.equal((await refreshWiki(wiki)).intent.stale, 1);
});

test('검토 기록에서 해시 줄이나 항목의 속만 지워졌으면(충돌을 풀며 양쪽을 다 지움) 검토한 것으로 치지 않고, 해소하면 다시 맞는다', async () => {
  for (const lose of [/^ {4}hash: .*\n/m, /^ {4}.*\n/gm]) {
    const { wiki, types } = await seeded();
    const stateOf = () => wiki.db.get<{ state: string }>('SELECT state FROM links WHERE doc_id = ?', types.id)?.state;
    const [before, mine] = readFileSync(wiki.paths.reviews, 'utf8').split(`${types.id}:\n`);
    rewrite(wiki.paths.reviews, `${before}${types.id}:\n${mine!.replace(lose, '')}`);
    await refreshWiki(wiki);
    assert.equal(stateOf(), 'stale');
    await getTodo(wiki);
    const [r] = await resolveStaleByAi(wiki, [{ docId: types.id, note: '타입 하나' }]);
    assert.deepEqual([r!.error, r!.targets, stateOf()], [undefined, ['src/types.ts'], 'ok']);
  }
});

test('재확인 기록이 깨졌으면 폐기도 쓰기 전에 멈춘다: 실패로 답하고 문서만 폐기하지 않는다', async () => {
  const { wiki, types } = await seeded();
  recordReconfirm(wiki, types.id, 'raise', '흐름과 다르다');
  const file = join(wiki.paths.dir, 'reconfirm.yaml');
  const good = readFileSync(file, 'utf8');
  conflict(file, /reason:/);
  const before = readFileSync(types.file, 'utf8');
  assert.throws(() => humanReconfirm(wiki, types.id, { action: 'retire', reason: '안 쓴다' }), { key: 'config.parseError' });
  assert.equal(readFileSync(types.file, 'utf8'), before);
  rewrite(file, good);
  humanReconfirm(wiki, types.id, { action: 'retire', reason: '안 쓴다' });
  assert.match(readFileSync(types.file, 'utf8'), /^status: retired$/m);
  assert.doesNotMatch(readFileSync(file, 'utf8'), new RegExp(types.id));
});

test('비전의 머리가 깨졌으면 비전이 없는 줄 알고 같은 번호의 제안을 만들지 않는다', async () => {
  const { root, wiki } = await seeded();
  const vision = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'vision', title: 'Vision', body: 'One place.' }).id);
  const file = join(root, vision.path);
  const good = readFileSync(file, 'utf8');
  conflict(file, /^title/);
  await refreshWiki(wiki);
  assert.throws(() => writeIntentDoc(wiki, { type: 'vision', title: 'New vision', body: 'Two places.' }), { key: 'intent.unreadable' });
  assert.deepEqual(readdirSync(wiki.paths.proposals).filter(f => f.startsWith('VISION')), []);
  rewrite(file, good);
  assert.equal(writeIntentDoc(wiki, { type: 'vision', title: 'New vision', body: 'Two places.' }).id, 'VISION-001');
});

test('요청 목록이나 용어집만 깨졌으면 결정이 옛것일 수 있다고 하지 않고, 그 내용이 비어 보인다고 알린다', async () => {
  const { root, wiki } = await seeded();
  addUserRequest(wiki, 'Later');
  conflict(join(root, '.devwiki/requests.md'), /REQ-001/);
  await refreshWiki(wiki);
  assert.match(brokenFilesNotice(wiki) ?? '', /requests\.md[\s\S]*looks missing[\s\S]*No decision is missing/);
  conflict(join(root, '.devwiki/reviews.yaml'), /hash:/);
  await refreshWiki(wiki);
  assert.match(brokenFilesNotice(wiki) ?? '', /reviews\.yaml[\s\S]*as they were last read/);
});
