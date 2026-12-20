import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getDecisionLog, getDocTable, getDocTimeline, getOverview, getRecentFeed, refreshWiki, writeIntentDoc } from '../../../src/core/api.ts';
import { recentPages } from '../../../src/core/wiki/page.ts';
import { activityFeed, type TimelineEvent } from '../../../src/core/wiki/timeline.ts';
import { setupFixtureWiki } from '../../helpers.ts';

function commitAll(root: string, message: string, at: string) {
  const env = { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at };
  for (const args of [['add', '-A'], ['-c', 'user.name=Tester', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--no-verify', '-m', message]]) {
    const r = spawnSync('git', ['-C', root, ...args], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
}

// 처음 연결할 때의 검토 기준점은 오늘 날짜로 잡히므로, 커밋 시각은 오늘을 기준으로 앞뒤에 둔다.
const dayFromToday = (n: number, hour: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10) + `T${String(hour).padStart(2, '0')}:00:00+09:00`;

const commits = (events: TimelineEvent[]) => events.flatMap(e => (e.kind === 'commit' ? [e] : []));

async function history() {
  const { root, wiki } = setupFixtureWiki();
  assert.equal(spawnSync('git', ['-C', root, 'init', '-q']).status, 0);
  writeFileSync(join(root, '.gitignore'), '.devwiki/index.db*\n.devwiki/usage.log\n.devwiki/sessions/\n');
  await refreshWiki(wiki);
  commitAll(root, 'init', dayFromToday(-3, 10));

  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Tokens are checked', body: '## Decision\n\nEvery call.', covers: ['src/auth/**'] }).id;
  acceptIntentDoc(wiki, dec);
  const dir = join(root, '.devwiki', 'docs', 'topics');
  mkdirSync(dir, { recursive: true });
  const topicFile = join(dir, 'TOPIC-001.md');
  writeFileSync(topicFile, `---\nid: TOPIC-001\ntype: topic\ntitle: 인증\n---\n\n- [[${dec}]]\n\n보조 함수는 \`src/util/helpers.ts\`.\n`);
  await refreshWiki(wiki);
  commitAll(root, 'docs', dayFromToday(-2, 9));

  appendFileSync(join(root, 'src/auth/service.ts'), '\n// changed\n');
  commitAll(root, 'auth change', dayFromToday(2, 11));
  appendFileSync(join(root, 'src/util/helpers.ts'), '\n// changed\n');
  commitAll(root, 'helpers change', dayFromToday(2, 15));
  appendFileSync(topicFile, '\n한 줄 더.\n');
  await refreshWiki(wiki);
  return { wiki, dec };
}

test('주제 페이지 타임라인: 링크한 결정의 변화, 연결 코드와 서술의 커밋, 커밋 전 변경을 최신순으로', async () => {
  const { wiki, dec } = await history();
  const tl = await getDocTimeline(wiki, 'TOPIC-001');
  assert.equal(tl.git, true);
  assert.equal(tl.truncated, false);

  assert.deepEqual(commits(tl.events).map(c => [c.subject, c.author, c.files, c.pages.map(p => p.id)]), [
    ['helpers change', 'Tester', ['src/util/helpers.ts'], []],
    ['auth change', 'Tester', ['src/auth/service.ts'], []],
    ['docs', 'Tester', [], [dec, 'TOPIC-001']],
    ['init', 'Tester', ['src/auth/service.ts', 'src/util/helpers.ts'], []],
  ]);
  // 커밋은 +09:00으로 적었지만 파일 수정 시각(UTC)과 같은 기준으로 정렬하도록 UTC ISO로 준다
  const init = commits(tl.events).find(c => c.subject === 'init')!;
  assert.equal(init.at, new Date(dayFromToday(-3, 10)).toISOString());
  const dirty = tl.events.filter(e => e.kind === 'uncommitted');
  assert.deepEqual(dirty.map(e => e.kind === 'uncommitted' && e.pages.map(p => p.id)), [['TOPIC-001']], '커밋 전 서술 변경');
  assert.ok(tl.events.some(e => e.kind === 'doc' && e.doc.id === dec && e.change === 'accepted'));
  assert.deepEqual(commits(tl.events).map(c => [c.subject, c.unreviewed]), [
    ['helpers change', ['src/util/helpers.ts']],
    ['auth change', ['src/auth/service.ts']],
    ['docs', []],
    ['init', []],
  ], '검토(연결 시작) 날보다 뒤에 바뀐 연결 코드만 표시');
  const days = tl.events.map(e => e.day);
  assert.deepEqual(days, [...days].sort().reverse(), '날짜 최신순');
});

test('결정 페이지 타임라인은 그 결정이 다루는 코드만 보고, 결정 로그는 대체를 대체한 날로 기록한다', async () => {
  const { wiki, dec } = await history();
  const tl = await getDocTimeline(wiki, dec);
  assert.deepEqual(commits(tl.events).map(c => c.subject), ['auth change', 'docs', 'init']);

  const newer = writeIntentDoc(wiki, { type: 'decision', title: 'Tokens are checked twice', body: 'Twice.', covers: ['src/auth/**'], supersedes: dec }).id;
  acceptIntentDoc(wiki, newer);
  const log = await getDecisionLog(wiki);
  const superseded = log.find(e => e.kind === 'doc' && e.doc.id === dec && e.change === 'superseded');
  assert.equal(superseded?.kind === 'doc' ? superseded.by : undefined, newer);
  assert.ok(log.every(e => e.kind === 'doc'), '결정 로그는 git을 읽지 않는다');
  await assert.rejects(getDocTimeline(wiki, 'DEC-999'), (e: Error & { key?: string }) => e.key === 'intent.notFound');
});

test('git 저장소가 아니면 문서 기록만 준다', async () => {
  const { wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'A', body: 'B', covers: ['src/auth/**'] }).id;
  const tl = await getDocTimeline(wiki, dec);
  assert.equal(tl.git, false);
  assert.deepEqual(tl.events.map(e => e.kind === 'doc' && e.change), ['proposed']);
});

test('최근 바뀐 페이지: 커밋 시각(작성자 시간대)과 커밋 전 수정 시각(UTC)을 같은 기준으로 정렬한다', async () => {
  const { root, wiki } = setupFixtureWiki();
  assert.equal(spawnSync('git', ['-C', root, 'init', '-q']).status, 0);
  writeFileSync(join(root, '.gitignore'), '.devwiki/index.db*\n.devwiki/usage.log\n.devwiki/sessions/\n');
  const dir = join(root, '.devwiki', 'docs', 'topics');
  mkdirSync(dir, { recursive: true });
  for (const id of ['TOPIC-001', 'TOPIC-002']) writeFileSync(join(dir, `${id}.md`), `---\nid: ${id}\ntype: topic\ntitle: ${id}\n---\n\n본문.\n`);
  await refreshWiki(wiki);
  // 2시간 전 커밋을 +14:00 시간대로 적는다. 문자열로는 지금(UTC)보다 늦어 보여, 시각을 맞추지 않으면 커밋이 위로 간다.
  const before = new Date(Date.now() - 2 * 3_600_000 + 14 * 3_600_000).toISOString().slice(0, 19) + '+14:00';
  commitAll(root, 'docs', before);
  appendFileSync(join(dir, 'TOPIC-002.md'), '\n한 줄 더.\n');
  await refreshWiki(wiki);

  const pages = recentPages(root, wiki.db);
  assert.deepEqual(pages.map(p => [p.id, p.uncommitted]), [['TOPIC-002', true], ['TOPIC-001', false]]);
  assert.ok(pages.every(p => p.changedAt.endsWith('Z')), 'UTC ISO로 맞춘다');
  // 홈·최근 탭·문서 표는 문서 폴더 git status를 먼저 띄워 넘긴다. 직접 읽은 것과 같아야 한다
  assert.deepEqual((await getOverview(wiki)).recent, pages);
  assert.deepEqual(
    (await getRecentFeed(wiki)).flatMap(e => (e.kind === 'page' ? [e.page] : [])),
    pages,
  );
  assert.deepEqual(
    (await getDocTable(wiki)).filter(r => r.type === 'topic').map(r => [r.id, r.uncommitted]).sort(),
    [['TOPIC-001', false], ['TOPIC-002', true]],
  );
});

test('최근 활동 기억: 문서 승인·검토 기록·손으로 고친 머리를 바로 반영하고, 돌려준 값을 고쳐도 다음 결과는 그대로다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Tokens are checked', body: '## Decision\n\nEvery call.', covers: ['src/auth/**'] }).id;
  await refreshWiki(wiki);
  const changes = () => activityFeed(wiki.paths, wiki.db).flatMap(e => (e.kind === 'doc' && e.doc.id === dec ? [e.change] : []));
  assert.deepEqual(changes(), ['proposed']);
  const first = activityFeed(wiki.paths, wiki.db);
  first.length = 0;
  assert.deepEqual(changes(), ['proposed'], '돌려준 값은 사본');
  acceptIntentDoc(wiki, dec);
  assert.deepEqual(changes().sort(), ['accepted', 'proposed']);
  // 색인 동기화 없이 파일 머리만 고쳐도 지문이 바뀌어 다시 읽는다 (같은 크기로 같은 순간에 다시 쓰는 것은 수정 시각 지문의 원래 한계라 크기를 바꾼다)
  const file = join(root, wiki.db.get<{ path: string }>('SELECT path FROM intent_docs WHERE id = ?', dec)!.path);
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^accepted_at: .*$/m, 'accepted_at: "2001-02-03"'));
  assert.ok(activityFeed(wiki.paths, wiki.db).some(e => e.kind === 'doc' && e.doc.id === dec && e.change === 'accepted' && e.day === '2001-02-03'));
});
