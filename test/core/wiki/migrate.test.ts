import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse, stringify } from 'yaml';
import { applyDocMigration, openWiki, planDocMigration, refreshWiki } from '../../../src/core/api.ts';
import { loadRequests } from '../../../src/core/requests/requests.ts';
import { extractDocRefs } from '../../../src/core/wiki/refs.ts';
import { openChecklistItems } from '../../../src/core/wiki/migrate.ts';
import { setupFixtureWiki, tempDir } from '../../helpers.ts';

const AT = '2026-12-01T10:00:00+09:00';

function commitAll(root: string) {
  const env = { ...process.env, GIT_AUTHOR_DATE: AT, GIT_COMMITTER_DATE: AT };
  for (const args of [['add', '-A'], ['-c', 'user.name=Tester', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--no-verify', '-m', 'docs']]) {
    const r = spawnSync('git', ['-C', root, ...args], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
}

async function project() {
  const { root, wiki } = setupFixtureWiki();
  assert.equal(spawnSync('git', ['-C', root, 'init', '-q']).status, 0);
  writeFileSync(join(root, '.gitignore'), '.devwiki/index.db*\n.devwiki/usage.log\n.devwiki/sessions/\n');
  const docs = join(root, 'docs');
  mkdirSync(join(docs, 'research'), { recursive: true });
  writeFileSync(
    join(docs, 'auth.md'),
    [
      '# 인증 설계',
      '',
      '코드: [`service`](../src/auth/service.ts). 보조: [h](../src/util/helpers.ts#L3).',
      '지식은 [가르침 절](util.md#가르침), 같은 문서 [위](#개요). 그림 ![화면](shot.png).',
      '외부 [x](https://example.com/a.md), 밖 [y](../../outside.md).',
      '',
      '```',
      '[not](util.md)',
      '```',
      '`[inline](util.md)`',
      '',
    ].join('\n'),
  );
  writeFileSync(join(docs, 'util.md'), '# 유틸\n\n## 가르침\n\n[인증](./auth.md), [auth.md](auth.md#개요)\n');
  writeFileSync(join(docs, 'research', 'r1.md'), '자료 본문 [u](../util.md)\n');
  writeFileSync(join(docs, 'checklist.md'), '# 작업\n\n- [x] 끝난 일\n- [ ] 열린 일\n  이어지는 줄\n  - [ ] 하위 일\n- [?] 물어볼 일\n');
  writeFileSync(join(docs, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(root, 'src', 'auth', 'service.ts'), `${readFileSync(join(root, 'src', 'auth', 'service.ts'), 'utf8')}\n// 설계: docs/auth.md\n`);
  writeFileSync(join(root, 'README.md'), '# Sample\n\n[유틸](docs/util.md)\n');
  // 옛 문서 경로를 covers로 적은 결정 (옮긴 뒤 끊긴 연결이 되므로 알려야 한다)
  mkdirSync(join(root, '.devwiki', 'docs', 'decisions'), { recursive: true });
  writeFileSync(join(root, '.devwiki', 'docs', 'decisions', 'DEC-001.md'), '---\nid: DEC-001\ntype: decision\nstatus: accepted\ntitle: 인증\ncovers:\n  - docs/auth.md\n---\n\n# 인증\n');
  await refreshWiki(wiki);
  commitAll(root);
  return { root, wiki };
}

/** 계획 파일의 한 항목을 고친다 (사람이나 AI가 계획을 다듬는 것과 같다) */
function editPlan(root: string, source: string, change: Record<string, unknown>) {
  const file = join(root, '.devwiki', 'migrate-plan.yaml');
  const plan = parse(readFileSync(file, 'utf8')) as { files: Record<string, unknown>[] };
  Object.assign(plan.files.find(f => f['source'] === source)!, change);
  writeFileSync(file, stringify(plan));
}

test('plan은 종류·ID·제목을 짐작해 계획 파일을 만들고, 이미 있으면 --force 없이는 덮어쓰지 않는다', async () => {
  const { wiki } = await project();
  const { plan, path } = planDocMigration(wiki, 'docs');
  assert.equal(path, '.devwiki/migrate-plan.yaml');
  assert.deepEqual(
    plan.files.map(f => [f.source, f.kind, f.id, f.title]),
    [
      ['docs/auth.md', 'topic', 'TOPIC-001', '인증 설계'],
      ['docs/checklist.md', 'checklist', 'REF-001', '작업'],
      ['docs/util.md', 'topic', 'TOPIC-002', '유틸'],
      ['docs/research/r1.md', 'reference', 'REF-002', 'r1'],
    ],
  );
  assert.throws(() => planDocMigration(wiki, 'docs'), /migrate\.planExists/);
  assert.doesNotThrow(() => planDocMigration(wiki, 'docs', true));
  assert.throws(() => planDocMigration(wiki, '.devwiki', true));
});

test('apply: 링크를 새 자리에 맞게 고치고, 체크리스트의 열린 항목을 요청으로 옮기고, 원본을 지우고, 바깥의 옛 경로를 알린다', async () => {
  const { root, wiki } = await project();
  planDocMigration(wiki, 'docs');
  editPlan(root, 'docs/util.md', { parent: 'TOPIC-001' });

  const dry = await applyDocMigration(wiki, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.written.length, 4);
  assert.ok(existsSync(join(root, 'docs', 'auth.md')), '시험 실행은 아무것도 바꾸지 않는다');
  assert.ok(!existsSync(join(root, '.devwiki', 'docs', 'topics', 'TOPIC-001.md')));

  const r = await applyDocMigration(wiki, false);
  const topic = readFileSync(join(root, '.devwiki', 'docs', 'topics', 'TOPIC-001.md'), 'utf8');
  assert.match(topic, /^---\nid: TOPIC-001\ntype: topic\nstatus: accepted\ntitle: 인증 설계\ncreated_at: 2026-12-01\n---\n/);
  for (const expected of [
    '[`service`](/src/auth/service.ts)',
    '[h](/src/util/helpers.ts#L3)',
    '[[TOPIC-002#가르침|가르침 절]]',
    '[[TOPIC-001#개요|위]]',
    '![화면](/docs/shot.png)',
    '[x](https://example.com/a.md)',
    '[y](../../outside.md)',
    '```\n[not](util.md)\n```',
    '`[inline](util.md)`',
  ]) assert.ok(topic.includes(expected), expected);
  assert.match(readFileSync(join(root, '.devwiki', 'docs', 'topics', 'TOPIC-002.md'), 'utf8'), /parent: TOPIC-001[\s\S]*\[\[TOPIC-001\|인증\]\], \[\[TOPIC-001#개요\]\]/);
  assert.match(readFileSync(join(root, '.devwiki', 'docs', 'references', 'REF-002.md'), 'utf8'), /# r1\n\n자료 본문 \[\[TOPIC-002\|u\]\]/);
  assert.deepEqual(r.warnings.map(w => [w.key, w.params['target']]), [['migrate.linkOutside', '../../outside.md']]);

  // 원본 Markdown은 지우고, 이미지는 그 자리에 둔다
  for (const f of ['auth.md', 'util.md', 'checklist.md', 'research/r1.md']) assert.ok(!existsSync(join(root, 'docs', f)), f);
  assert.ok(existsSync(join(root, 'docs', 'shot.png')));

  // 맨 바깥 열린 항목만, 받은 시각은 체크리스트가 생긴 때 (지금으로 두면 Stop이 이번 세션 요청으로 본다)
  const from = wiki.t('migrate.requestFrom', { id: 'REF-001' });
  assert.deepEqual(
    loadRequests(wiki.paths).map(q => [q.text, q.status, q.at]),
    [
      [`열린 일 이어지는 줄 ${from}`, 'open', new Date(AT).toISOString()],
      [`${wiki.t('migrate.question')} 물어볼 일 ${from}`, 'open', new Date(AT).toISOString()],
    ],
  );
  assert.equal(r.requests, 2);

  assert.deepEqual(
    r.outsideRefs.map(o => [o.file, o.source, o.id]).sort(),
    [['.devwiki/docs/decisions/DEC-001.md', 'docs/auth.md', 'TOPIC-001'], ['README.md', 'docs/util.md', 'TOPIC-002'], ['src/auth/service.ts', 'docs/auth.md', 'TOPIC-001']],
  );

  // 옮긴 뒤 인덱스: [[ID#절]]은 문서 부분으로 잇고, 루트 기준 코드 링크는 연결이 된다
  const refs = wiki.db.all<{ target: string; resolved_id: string | null }>("SELECT target, resolved_id FROM doc_refs WHERE from_id = 'TOPIC-001' ORDER BY target");
  assert.deepEqual(refs.map(x => [x.target, x.resolved_id]), [['TOPIC-001', 'TOPIC-001'], ['TOPIC-002', 'TOPIC-002']]);
  const links = wiki.db.all<{ target: string; state: string }>("SELECT target, state FROM links WHERE doc_id = 'TOPIC-001' ORDER BY target");
  assert.deepEqual(links.map(l => [l.target, l.state]), [['src/auth/service.ts', 'ok'], ['src/util/helpers.ts', 'ok']]);
});

test('apply는 계획이 틀리면 아무것도 쓰지 않는다', async () => {
  const { root, wiki } = await project();
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ['docs/util.md', { id: 'TOPIC-001' }, /TOPIC-001/],
    ['docs/util.md', { parent: 'REF-001' }, /REF-001/],
    ['docs/research/r1.md', { parent: 'TOPIC-001' }, /TOPIC-001/],
    ['docs/util.md', { kind: 'page' }, /page/],
    ['docs/util.md', { id: 'REF-009' }, /TOPIC-001|TOPIC/],
  ];
  for (const [source, change, message] of cases) {
    planDocMigration(wiki, 'docs', true);
    editPlan(root, source, change);
    await assert.rejects(applyDocMigration(wiki, false), message, JSON.stringify(change));
    assert.ok(existsSync(join(root, 'docs', 'auth.md')));
    assert.ok(!existsSync(join(root, '.devwiki', 'docs', 'topics')), JSON.stringify(change));
  }
  // 같은 원본을 두 번 적으면 쓰기 전에 막는다 (두 번째 원본 지우기에서 반쯤 옮긴 채 실패하지 않게)
  planDocMigration(wiki, 'docs', true);
  const planFile = join(root, '.devwiki', 'migrate-plan.yaml');
  const plan = parse(readFileSync(planFile, 'utf8')) as { files: Record<string, unknown>[] };
  plan.files.push({ ...plan.files.find(f => f['source'] === 'docs/util.md')!, id: 'TOPIC-099' });
  writeFileSync(planFile, stringify(plan));
  await assert.rejects(applyDocMigration(wiki, false), /docs\/util\.md/);
  assert.ok(!existsSync(join(root, '.devwiki', 'docs', 'topics')));

  planDocMigration(wiki, 'docs', true);
  editPlan(root, 'docs/util.md', { kind: 'skip', id: null });
  await applyDocMigration(wiki, false);
  assert.ok(existsSync(join(root, 'docs', 'util.md')), 'skip은 그 자리에 둔다');
  assert.match(readFileSync(join(root, '.devwiki', 'docs', 'topics', 'TOPIC-001.md'), 'utf8'), /\[가르침 절\]\(\/docs\/util\.md#가르침\)/);
});

test('[[ID#절]]은 문서 부분으로 잇고, 체크리스트는 맨 바깥 열린 항목만 읽는다', () => {
  assert.deepEqual(extractDocRefs('[[DEC-001#배경]] [[DEC-001]] [[제목 #절|글자]]'), ['DEC-001', '제목']);
  assert.deepEqual(openChecklistItems('- [ ] a\n  b\n  - [ ] c\n```\n- [ ] d\n```\n* [?] e\n- [x] f\n'), [
    { text: 'a b', question: false },
    { text: 'e', question: true },
  ]);
});

test('옮길 폴더가 저장소 밖을 가리키는 링크면, 밖의 원본을 지우거나 그 글을 저장소에 넣지 않는다', async t => {
  const { root, wiki } = setupFixtureWiki();
  const outside = tempDir();
  writeFileSync(join(outside, 'diary.md'), '# diary\n\nSECRET\n');
  try {
    symlinkSync(outside, join(root, 'notes'), 'junction');
  } catch {
    t.skip('이 환경은 링크를 만들 수 없다');
    return;
  }
  assert.throws(() => planDocMigration(wiki, 'notes'), /wiki\.linkOutside/);
  // 계획 파일은 커밋되므로 받은 저장소에 이미 들어 있을 수 있다
  writeFileSync(join(root, '.devwiki', 'migrate-plan.yaml'), stringify({ source: 'notes', files: [{ source: 'notes/diary.md', kind: 'topic', id: 'TOPIC-001', title: 'diary', parent: null }] }));
  await assert.rejects(applyDocMigration(wiki, false), /wiki\.linkOutside/);
  assert.ok(existsSync(join(outside, 'diary.md')));
  assert.ok(!existsSync(join(root, '.devwiki', 'docs', 'topics')));
});

test('받은 저장소의 계획 파일이 .git 안을 원본으로 적어도, git 설정을 지우거나 문서로 옮기지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'config'), 'url = https://me:TOKEN@example.test/x.git\n');
  for (const source of ['.git/config', '.devwiki/../.GIT/config', 'docs/../.git/config']) {
    writeFileSync(join(root, '.devwiki', 'migrate-plan.yaml'), stringify({ source: 'docs', files: [{ source, kind: 'topic', id: 'TOPIC-001', title: 't', parent: null }] }));
    await assert.rejects(applyDocMigration(wiki, false), /migrate\.sourceMissing/);
  }
  assert.ok(existsSync(join(root, '.git', 'config')));
});

test('git이 추적하는 폴더 링크가 있어도, 저장소를 링크로 열었어도 옮기기가 끝난다', async t => {
  const { root: real } = setupFixtureWiki();
  const root = join(tempDir(), 'opened');
  try {
    symlinkSync(real, root, 'junction');
  } catch {
    t.skip('이 환경은 링크를 만들 수 없다');
    return;
  }
  const wiki = openWiki(root);
  mkdirSync(join(root, 'old'));
  writeFileSync(join(root, 'old', 'a.md'), '# a\n');
  try {
    symlinkSync(join(root, 'old'), join(root, 'alias'), 'dir');
  } catch {
    t.skip('이 환경은 링크를 만들 수 없다');
    return;
  }
  spawnSync('git', ['init', '-q', root]);
  try {
    planDocMigration(wiki, 'old');
    await applyDocMigration(wiki, false);
  } finally {
    // 색인이 열려 있으면 Windows에서 폴더를 지우지 못한다
    wiki.close();
  }
  assert.ok(existsSync(join(root, '.devwiki', 'docs', 'topics', 'TOPIC-001.md')));
});
