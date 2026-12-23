// git이 작업 트리를 바꾸는 중(index.lock)일 때의 동기화
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync, type Dirent } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, acceptLinkProposal, getIntentStatus, getTodo, listLinkProposals, proposeLinkChange, pushAfterEdit, pushAfterShell, pushRead, pushSessionStart, pushStop, refreshWiki, resolveStaleLinks, syncIntentDocs, writeIntentDoc, type Wiki } from '../../src/core/api.ts';
import { gitWriting } from '../../src/core/code/files.ts';
import { setupFixtureWiki, tempDir } from '../helpers.ts';

const hasGit = spawnSync('git', ['--version']).status === 0;
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};

let tick = 0;
function rewrite(file: string, content: string): void {
  writeFileSync(file, content);
  const at = new Date(Date.now() + ++tick * 10_000);
  utimesSync(file, at, at);
}

/** 결정 둘(코드 연결과 AI 해소 메모 포함)이 승인된 위키. .git 폴더만 흉내 내고, 잠금은 시험이 직접 건다 */
async function seeded() {
  const { root, wiki } = setupFixtureWiki();
  mkdirSync(join(root, '.git'));
  await refreshWiki(wiki);
  const accept = (title: string, covers: string[]) =>
    acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title, body: `## Decision\n\n${title}.`, covers, strength: 'must' }).id);
  const auth = accept('Tokens are checked', ['src/auth/service.ts']);
  const types = accept('Types stay small', ['src/types.ts']);
  await refreshWiki(wiki);
  const file = join(root, 'src/types.ts');
  rewrite(file, `${readFileSync(file, 'utf8')}\nexport type Extra = 1;\n`);
  await refreshWiki(wiki);
  assert.equal(resolveStaleLinks(wiki, types.id, { reviewer: 'ai', note: '작은 타입 하나' }), 1);
  return { root, wiki, auth: auth.id, types: types.id, lock: join(root, '.git', 'index.lock') };
}

const stateOf = (wiki: Wiki, id: string) => wiki.db.all<{ state: string }>('SELECT state FROM links WHERE doc_id = ?', id).map(l => l.state);
const records = (wiki: Wiki) => [readFileSync(wiki.paths.approvals, 'utf8'), readFileSync(wiki.paths.reviews, 'utf8')];

test('브랜치를 바꾸는 중에 문서가 잠깐 없어도 승인 기준점·검토 기록·AI 메모를 지우지 않는다', async () => {
  const { wiki, types, lock } = await seeded();
  const before = records(wiki);
  assert.match(before[1]!, /작은 타입 하나/);
  const decisions = join(wiki.paths.docs, 'decisions');
  const later = join(wiki.paths.dir, 'decisions-later');
  writeFileSync(lock, '');
  renameSync(decisions, later);
  await refreshWiki(wiki);
  assert.deepEqual(records(wiki), before, '반쯤 바뀐 모습을 믿고 지우지 않는다');
  assert.deepEqual(stateOf(wiki, types), ['ok'], '그동안은 마지막 색인으로 답한다');
  syncIntentDocs(wiki);
  assert.deepEqual(records(wiki), before, '미루지 않는 동기화(문서를 쓴 뒤)도 기록은 건드리지 않는다');

  renameSync(later, decisions);
  rmSync(lock);
  await refreshWiki(wiki);
  assert.deepEqual(records(wiki), before);
  assert.deepEqual((await getTodo(wiki)).edited, []);
});

test('잠금 중에 코드만 바뀐 편집도 잠금이 풀린 뒤 stale로 뜬다', async () => {
  const { root, wiki, auth, lock } = await seeded();
  writeFileSync(lock, '');
  const file = join(root, 'src/auth/service.ts');
  rewrite(file, `${readFileSync(file, 'utf8')}\nexport const changed = 1;\n`);
  await pushAfterEdit(wiki, 's1', file);
  assert.deepEqual(stateOf(wiki, auth), ['ok'], '미뤘다');
  rmSync(lock);
  await refreshWiki(wiki);
  assert.deepEqual(stateOf(wiki, auth), ['stale'], '문서 지문이 그대로여도 다시 계산한다');
});

test('잠금 중에 연결 제안을 승인해도 새 연결로 기준점을 잡아, 승인 뒤 바뀐 문서로 오르지 않는다', async () => {
  const { wiki, auth, lock } = await seeded();
  const { proposalId } = proposeLinkChange(wiki, { doc: auth, add: ['src/util/helpers.ts'], reason: '같은 규칙을 따른다' });
  writeFileSync(lock, '');
  acceptLinkProposal(wiki, proposalId!);
  assert.equal(stateOf(wiki, auth).length, 2, '문서를 쓴 뒤의 동기화는 미루지 않는다');
  rmSync(lock);
  assert.deepEqual((await getTodo(wiki)).edited, []);
  assert.deepEqual(stateOf(wiki, auth), ['ok', 'ok']);
  assert.match(readFileSync(wiki.paths.reviews, 'utf8'), /src\/util\/helpers\.ts/, '미뤄 둔 검토 기준점은 다음 동기화가 적는다');
});

test('git status처럼 잠깐 생긴 잠금은 기다려, 편집 직후의 stale 알림을 놓치지 않는다', async () => {
  const { root, wiki, auth, lock } = await seeded();
  const file = join(root, 'src/auth/service.ts');
  rewrite(file, `${readFileSync(file, 'utf8')}\nexport const changed = 1;\n`);
  writeFileSync(lock, '');
  const timer = setInterval(() => rmSync(lock, { force: true }), 25);
  const action = await pushAfterEdit(wiki, 's1', file);
  clearInterval(timer);
  assert.match(action.text ?? '', new RegExp(auth));
});

test('문서를 읽은 뒤에 git이 끼어들어 파일을 바꿨으면 옛 모습으로 승인 기준점을 정리하지 않는다', async () => {
  const { root, wiki, types } = await seeded();
  const extra = 'DEC-050:\n  hash: abc\n  at: 2026-12-20\n  v: 3\n';
  const db = wiki.db as unknown as { transaction: (fn: () => unknown) => unknown };
  const original = db.transaction;
  // 색인에 쓰는 순간 저쪽 브랜치의 문서와 기준점이 놓인다. git은 그새 끝나 잠금은 없다
  db.transaction = fn => {
    db.transaction = original;
    writeFileSync(join(wiki.paths.docs, 'decisions', 'DEC-050.md'), '---\nid: DEC-050\ntype: decision\nstatus: accepted\ntitle: 저쪽 결정\ncovers: []\n---\n\n본문\n');
    writeFileSync(wiki.paths.approvals, readFileSync(wiki.paths.approvals, 'utf8') + extra);
    return original.call(wiki.db, fn);
  };
  const doc = join(root, '.devwiki/docs/decisions', `${types}.md`);
  rewrite(doc, `${readFileSync(doc, 'utf8')}\n`);
  syncIntentDocs(wiki);
  assert.equal(db.transaction, original, '색인을 쓰는 사이에 끼어들었다');
  assert.match(readFileSync(wiki.paths.approvals, 'utf8'), /DEC-050:\n {2}hash: abc/);
  await refreshWiki(wiki);
  assert.match(readFileSync(wiki.paths.approvals, 'utf8'), /DEC-050:\n {2}hash: abc/);
  assert.deepEqual((await getTodo(wiki)).edited.map(e => e.docId), ['DEC-050'], '기준점과 다른 글은 사람에게 올라간다');
});

test('index.lock은 하위 폴더 위키와 워크트리에서도 찾고, 60초 넘은 것은 죽은 git의 것으로 본다', { skip: !hasGit && 'git이 없음' }, () => {
  const top = tempDir();
  assert.equal(gitWriting(top), false, '저장소가 아님');
  git(top, 'init', '-q');
  writeFileSync(join(top, 'a.txt'), 'a');
  git(top, 'add', '-A');
  git(top, 'commit', '-qm', 'a');
  const sub = join(top, 'packages', 'app');
  mkdirSync(sub, { recursive: true });
  const tree = join(tempDir(), 'tree');
  git(top, 'worktree', 'add', '-q', tree);

  const lock = join(top, '.git', 'index.lock');
  writeFileSync(lock, '');
  assert.equal(gitWriting(top), true);
  assert.equal(gitWriting(sub), true, '모노레포의 하위 폴더');
  assert.equal(gitWriting(tree), false, '워크트리는 제 index를 따로 쓴다');
  const old = new Date(Date.now() - 61_000);
  utimesSync(lock, old, old);
  assert.equal(gitWriting(top), false);
  rmSync(lock);
  // stash pop이 새 파일을 되돌리는 동안 쓰는 임시 색인
  const stash = join(top, '.git', 'index.stash.1234');
  writeFileSync(stash, '');
  assert.equal(gitWriting(top), true);
  utimesSync(stash, old, old);
  assert.equal(gitWriting(top), false);
  rmSync(stash);

  const treeLock = join(top, '.git', 'worktrees', 'tree', 'index.lock');
  assert.ok(existsSync(join(top, '.git', 'worktrees', 'tree')));
  writeFileSync(treeLock, '');
  assert.equal(gitWriting(tree), true);
  assert.equal(gitWriting(top), false);
  rmSync(treeLock);
});

test('묵은 잠금이 남아 있어도 동기화는 돈다', async () => {
  const { root, wiki, auth, lock } = await seeded();
  writeFileSync(lock, '');
  const old = new Date(Date.now() - 61_000);
  utimesSync(lock, old, old);
  const file = join(root, 'src/auth/service.ts');
  rewrite(file, `${readFileSync(file, 'utf8')}\nexport const changed = 1;\n`);
  await refreshWiki(wiki);
  assert.deepEqual(stateOf(wiki, auth), ['stale']);
});

test('처음 여는 위키는 잠금 중이어도 색인을 만든다', async () => {
  const { wiki, lock } = await seeded();
  wiki.db.run("DELETE FROM meta WHERE key = 'intent_cache'");
  writeFileSync(lock, '');
  assert.equal((await refreshWiki(wiki)).intent.docs, 2);
});

/** 동기화가 기다리는 순간(sleep)에 끼어든다. 기다리지 않으면 부르지 않는다 */
function duringSleep(run: () => void): () => boolean {
  const original = Atomics.wait;
  let called = false;
  Atomics.wait = ((...args: Parameters<typeof original>) => {
    if (!called) {
      called = true;
      run();
    }
    return original(...args);
  }) as typeof original;
  return () => {
    Atomics.wait = original;
    return called;
  };
}

test('잠금 없이 잠깐 사라졌다 돌아온 문서(stash -u 뒤의 pop)의 승인 기준점·검토 기록·메모를 지우지 않는다', async () => {
  const { wiki, types } = await seeded();
  const before = records(wiki);
  const doc = join(wiki.paths.docs, 'decisions', `${types}.md`);
  const away = join(wiki.paths.dir, 'away.md');
  renameSync(doc, away);
  const done = duringSleep(() => renameSync(away, doc));
  await refreshWiki(wiki);
  const waited = done();
  if (!waited) renameSync(away, doc);
  await refreshWiki(wiki);
  assert.deepEqual(records(wiki), before);
  assert.ok(waited, '지우기 전에 한 번 더 본다');
  assert.deepEqual(stateOf(wiki, types), ['ok']);
  assert.deepEqual((await getTodo(wiki)).edited, []);

  rmSync(doc);
  await refreshWiki(wiki);
  assert.ok(records(wiki).every(r => !r.includes(types)), '정말 지운 문서의 기록은 지운다');
});

test('문서를 쓴 뒤의 동기화가 읽는 사이에 다른 프로세스가 제안을 승인해 파일을 옮겨도, 쓰기를 실패로 답하지 않는다', async () => {
  const { wiki } = await seeded();
  const waiting = writeIntentDoc(wiki, { type: 'decision', title: 'Waiting', body: 'x', covers: [] });
  const from = join(wiki.paths.proposals, `${waiting.id}.md`);
  const to = join(wiki.paths.docs, 'decisions', `${waiting.id}.md`);
  const { statSync } = fs;
  let moved = false;
  // 새 제안이 써진 뒤, 문서 목록을 읽고 그 파일을 여는 사이에 옮긴다
  const moving = (path: string, options?: fs.StatSyncOptions) => {
    if (path === from && options === undefined && !moved && existsSync(from.replace('003', '004'))) {
      moved = true;
      writeFileSync(to, readFileSync(from, 'utf8').replace('status: proposed', 'status: accepted'));
      rmSync(from);
    }
    return statSync(path, options);
  };
  Object.assign(fs, { statSync: moving });
  syncBuiltinESMExports();
  try {
    assert.equal(writeIntentDoc(wiki, { type: 'decision', title: 'Mine', body: 'y', covers: [] }).id, 'DEC-004');
  } finally {
    Object.assign(fs, { statSync });
    syncBuiltinESMExports();
  }
  assert.ok(moved);
  await refreshWiki(wiki);
  assert.deepEqual(getIntentStatus(wiki).proposals, ['DEC-004']);
});

test('다른 결정을 해소하는 순간 잠깐 사라진 문서의 메모도 지우지 않는다', async () => {
  const { root, wiki, auth, types } = await seeded();
  const file = join(root, 'src/auth/service.ts');
  rewrite(file, `${readFileSync(file, 'utf8')}\nexport const changed = 1;\n`);
  await refreshWiki(wiki);
  const doc = join(wiki.paths.docs, 'decisions', `${types}.md`);
  const away = join(wiki.paths.dir, 'away.md');
  renameSync(doc, away);
  const done = duringSleep(() => renameSync(away, doc));
  assert.equal(resolveStaleLinks(wiki, auth, { reviewer: 'ai', note: '상수 하나' }), 1);
  if (!done()) renameSync(away, doc);
  await refreshWiki(wiki);
  const reviews = readFileSync(wiki.paths.reviews, 'utf8');
  assert.match(reviews, /작은 타입 하나/);
  assert.match(reviews, /상수 하나/);
});

test('승인 기준점 쓰기를 미뤘으면 되돌리기에 쓸 옛 본문도 지우지 않고, 문서가 돌아온 뒤에도 바뀐 글을 옛 글과 함께 올린다', async () => {
  const { wiki, types } = await seeded();
  const doc = join(wiki.paths.docs, 'decisions', `${types}.md`);
  rewrite(doc, readFileSync(doc, 'utf8').replace('Types stay small.', 'Types may grow.'));
  await refreshWiki(wiki);
  assert.match((await getTodo(wiki)).edited[0]?.before?.body ?? '', /Types stay small\./);
  // 문서가 사라져 보이는 동안 동기화가 색인을 쓰고, 기준점을 쓰기 직전에 문서가 돌아온다
  const away = join(wiki.paths.dir, 'away.md');
  const db = wiki.db as unknown as { transaction: (fn: () => unknown) => unknown };
  const original = db.transaction;
  db.transaction = fn => {
    db.transaction = original;
    const result = original.call(wiki.db, fn);
    renameSync(away, doc);
    return result;
  };
  renameSync(doc, away);
  syncIntentDocs(wiki);
  assert.equal(db.transaction, original, '색인을 쓴 뒤에 돌아왔다');
  assert.ok(existsSync(doc));
  await refreshWiki(wiki);
  assert.match((await getTodo(wiki)).edited[0]?.before?.body ?? '', /Types stay small\./);
});

test('편집 뒤의 동기화를 미뤘으면 응답 끝에서 그 편집의 stale을 알린다', async () => {
  const { root, wiki, auth, lock } = await seeded();
  await pushSessionStart(wiki, 's1');
  writeFileSync(lock, '');
  const file = join(root, 'src/auth/service.ts');
  rewrite(file, `${readFileSync(file, 'utf8')}\nexport const changed = 1;\n`);
  assert.equal((await pushAfterEdit(wiki, 's1', file)).kind, 'none', '커밋처럼 오래 걸리는 git이 도는 중');
  rmSync(lock);
  assert.match(pushStop(wiki, 's1', false).text ?? '', new RegExp(`${auth} → src/auth/service\\.ts`));
});

test('다른 프로세스가 검토 기록 잠금을 놓지 않아도 hook은 마지막 색인으로 결정을 내고, 풀리면 stale로 뜬다', async () => {
  const { root, wiki, auth } = await seeded();
  const lock = `${wiki.paths.reviews}.lock`;
  const file = join(root, 'src/auth/service.ts');
  rewrite(file, `${readFileSync(file, 'utf8')}\nexport const changed = 1;\n`);
  writeFileSync(lock, '');
  assert.match((await pushRead(wiki, 's1', file)).text ?? '', new RegExp(auth));
  await assert.rejects(async () => {
    rewrite(file, `${readFileSync(file, 'utf8')}\nexport const again = 1;\n`);
    await refreshWiki(wiki, { paths: ['src/auth/service.ts'] });
  }, { key: 'fs.lockTimeout' }, 'hook이 아니면 전처럼 알린다');
  rmSync(lock);
  await refreshWiki(wiki);
  assert.deepEqual(stateOf(wiki, auth), ['stale']);
});

test('명령이 잠금에 걸려 실패해도 그 코드의 stale은 잠금이 풀린 뒤에 뜬다', async () => {
  const { root, wiki, auth } = await seeded();
  const lock = `${wiki.paths.reviews}.lock`;
  const file = join(root, 'src/auth/service.ts');
  rewrite(file, `${readFileSync(file, 'utf8')}\nexport const changed = 1;\n`);
  writeFileSync(lock, '');
  await assert.rejects(refreshWiki(wiki), { key: 'fs.lockTimeout' });
  rmSync(lock);
  await refreshWiki(wiki);
  assert.deepEqual(stateOf(wiki, auth), ['stale']);
});

test('뒤에서 도는 git status는 색인 파일을 고쳐 쓰지 않는다: 잠금을 쥐면 그 순간 부른 git 명령이 실패한다', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = setupFixtureWiki();
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'a');
  await refreshWiki(wiki);
  // 내용은 그대로인데 시각만 다르면 git status가 색인을 새로 적는다
  const later = new Date(Date.now() + 5000);
  utimesSync(join(root, 'src/types.ts'), later, later);
  const index = join(root, '.git', 'index');
  const before = readFileSync(index);
  await pushAfterShell(wiki, 's1');
  assert.ok(before.equals(readFileSync(index)));
});

test('다른 프로세스가 옛 브랜치의 색인을 덮어써도, 지금 문서의 승인 기준점을 지우지 않는다', async () => {
  const { root, wiki, types } = await seeded();
  const before = records(wiki);
  const db = wiki.db as unknown as { transaction: (fn: () => unknown) => unknown };
  const original = db.transaction;
  // 옛 브랜치에서 문서를 읽고 기다리던 프로세스가, 이 동기화가 색인을 쓴 바로 뒤에 제 것을 쓴다
  db.transaction = fn => {
    db.transaction = original;
    const result = original.call(wiki.db, fn);
    wiki.db.run('DELETE FROM intent_docs WHERE id = ?', types);
    return result;
  };
  const doc = join(root, '.devwiki/docs/decisions', `${types}.md`);
  rewrite(doc, readFileSync(doc, 'utf8'));
  syncIntentDocs(wiki);
  assert.equal(db.transaction, original, '색인을 쓴 뒤에 끼어들었다');
  assert.equal(records(wiki)[0], before[0]);
});

test('캐시를 읽은 뒤 다른 프로세스가 색인을 옛 브랜치로 바꿔도, 지금 문서로 되돌려 쓰고 승인 기준점을 지우지 않는다', async () => {
  const { wiki, types } = await seeded();
  const before = records(wiki);
  const db = wiki.db as unknown as { transaction: (fn: () => unknown) => unknown };
  const original = db.transaction;
  db.transaction = fn => {
    db.transaction = original;
    wiki.db.run('DELETE FROM intent_docs WHERE id = ?', types);
    wiki.db.run("UPDATE meta SET value = json_set(value, '$.fingerprint', 'old') WHERE key = 'intent_cache'");
    return original.call(wiki.db, fn);
  };
  syncIntentDocs(wiki);
  assert.equal(db.transaction, original, '색인을 쓰기 바로 앞에 끼어들었다');
  assert.equal(records(wiki)[0], before[0]);
  await refreshWiki(wiki);
  assert.ok(wiki.db.get('SELECT 1 FROM intent_docs WHERE id = ?', types), '색인에도 남아 있다');
});

test('문서 목록을 읽은 뒤 git이 지운 파일이 있어도 상태 조회는 실패하지 않고 마지막 경고로 답한다', async t => {
  const { wiki } = await seeded();
  rewrite(join(wiki.paths.docs, 'decisions', 'DEC-009.md'), '---\nid: [\n---\n');
  await refreshWiki(wiki);
  const real = fs.readdirSync as (dir: string, options?: object) => unknown[];
  const listed = t.mock.method(fs, 'readdirSync', ((dir: string, options?: { withFileTypes?: boolean }) => {
    const out = real(dir, options);
    const gone = options?.withFileTypes && dir === join(wiki.paths.docs, 'decisions') ? [Object.create(out[0] as Dirent, { name: { value: 'DEC-008.md' } })] : [];
    return [...out, ...gone];
  }) as never);
  syncBuiltinESMExports();
  try {
    assert.ok(getIntentStatus(wiki).warnings.some(w => w.path.endsWith('DEC-009.md')));
    assert.deepEqual(listLinkProposals(wiki), []);
    assert.ok(listed.mock.callCount() > 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
