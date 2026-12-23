import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, pushAfterEdit, pushAfterShell, pushBeforeEdit, pushBeforeShell, pushRead, pushSessionStart, pushStop, recordReconfirm, refreshWiki, writeIntentDoc } from '../../../src/core/api.ts';
import { directWrites, looksLikeWrite, mentionedPaths, writesDirectly } from '../../../src/core/push/shell.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const paths = (command: string) => mentionedPaths(command).map(p => p.path);
const hasGit = spawnSync('git', ['--version']).status === 0;

test('쓰는 명령 알아보기: 제자리 고치기·넘겨 쓰기·옮기기·git·스크립트 안의 쓰기는 맞고, 읽기와 비교·화살표는 아니다', () => {
  for (const c of [
    "sed -i 's/a/b/' src/a.ts", 'sed -E -i.bak s/a/b/ src/a.ts', 'echo x > src/a.ts', 'cat >> "src/a.ts" <<EOF', 'printf x >src/a.ts', 'x | tee src/a.ts',
    'git checkout -- src/a.ts', 'git -C . restore src/a.ts', 'cd x && mv a b', 'rm -f src/a.ts', "node -e \"writeFileSync('src/a.ts', x)\"",
    "python - <<EOF\nopen('src/a.py', 'w').write(x)\nEOF", 'Set-Content src/a.ts x', "Get-Content a | Out-File src/a.ts", '(Get-Content a) -replace 1,2 | set-content a',
  ]) assert.ok(looksLikeWrite(c), c);
  for (const c of [
    "sed -n '1,20p' src/a.ts", 'grep -rn "a => b" src/a.ts', 'cat src/a.ts 2>/dev/null', 'node x.ts 2>&1 | head', 'git diff src/a.ts', 'git log -- src/a.ts',
    'if [ $n -ge 3 ]; then cat src/a.ts; fi', 'rg "fn x() -> T" src/a.rs', 'npm test', 'Get-Content src/a.ts',
  ]) assert.ok(!looksLikeWrite(c), c);
});

test('바로 고치는 파일: 쓰는 명령의 인자나 넘겨 쓰기의 대상으로 적힌 파일만이다', () => {
  for (const c of [
    "sed -i 's|a;b|c > d|' src/a.ts", "cd src && sed -i '3d' a.ts", 'rm -f D:/work/src/a.ts', 'Remove-Item src\\a.ts', 'git checkout HEAD~1 -- src/a.ts', 'mv src/a.ts src/b.ts', 'cp /tmp/x.ts src/a.ts',
    "cat > src/a.ts <<'E'\nx\nE", 'perl -0pi -e "s/\\"x\\"/y/" "src/a.ts"',
    'cp /tmp/x.ts src/a.ts 2>/dev/null', 'cp /tmp/x.ts src/a.ts -f 2>&1', 'Copy-Item /tmp/x.ts src/a.ts -Force -ErrorAction Stop', 'Copy-Item -Destination src/a.ts -Path /tmp/x.ts',
  ]) assert.ok(writesDirectly(directWrites(c), 'src/a.ts'), c);
  for (const c of [
    'cp src/a.ts /tmp/x.ts', 'cp src/a.ts /tmp/x.ts 2>/dev/null', 'Copy-Item src/a.ts /tmp/x.ts -Force', 'Copy-Item -Path src/a.ts -Destination /tmp/x.ts', 'cat src/a.ts > /tmp/x', 'cat >> src/a.ts <<E', 'node fix.mjs && grep x src/a.ts', "sed -i 's|src/a.ts|x|' b.md", 'sed -i 3d src/ba.ts', "sed -i 3d b.ts; sed -n 3p src/a.ts",
  ]) assert.ok(!writesDirectly(directWrites(c), 'src/a.ts'), c);
  // 통째로 바꾸거나 지우는 명령. cp는 고친 파일을 되돌릴 때 많이 써서 함께 적은 글을 본다
  const how = (c: string) => writesDirectly(directWrites(c), 'src/a.ts');
  for (const c of ['rm src/a.ts', 'git checkout -- src/a.ts', 'node gen.mjs > src/a.ts', 'x | tee src/a.ts', "sed -i 3d src/a.ts; git restore 'src/a.ts'"]) assert.equal(how(c), 'whole', c);
  for (const c of ['sed -i 3d src/a.ts', 'cp /tmp/x.ts src/a.ts', 'Set-Content src/a.ts $s']) assert.equal(how(c), true, c);
});

test('빈 줄이 수만 개 이어진 명령에서도 옮겨 간 폴더를 금방 찾고, 묶음 안에서 옮긴 것은 묶음에서 그친다', () => {
  const at = performance.now();
  assert.deepEqual(mentionedPaths(`cd src\nrm a.ts${'\n'.repeat(60_000)}rm b.ts`), [{ path: 'a.ts', dir: 'src' }, { path: 'b.ts', dir: 'src' }]);
  assert.ok(performance.now() - at < 1500);
  assert.deepEqual(mentionedPaths('(\n  cd src\n  rm a.ts\n)\nrm b.ts').map(p => `${p.dir}|${p.path}`), ['src|a.ts', '|b.ts']);
});

test('바로 고치는 파일: for 고리의 변수는 바로 앞 고리에 적힌 파일이고, 줄 끝만 LF로 맞추는 것은 치지 않는다', () => {
  const how = (c: string) => writesDirectly(directWrites(c), 'src/a.ts');
  for (const c of ['for f in src/a.ts src/b.ts; do sed -i "s/a/b/" $f; done', "sed -i 's/\\r$//; s/a/b/' src/a.ts", 'for f in src/b.ts \\\n  src/a.ts; do sed -i 3d $f; done', 'for f in src/b.ts src/a.ts\ndo perl -pi -e "s/a/b/" "${f}"; done']) assert.equal(how(c), true, c);
  for (const c of [
    'for f in src/a.ts src/b.ts; do grep x $f; done; sed -i 3d src/c.ts', 'for f in src/b.ts; do sed -i 3d $f; done; for f in src/a.ts; do cat $f; done',
    "sed -i 's/\\r$//' src/a.ts", 'for f in src/a.ts; do sed -i "s/\\r$//g" "$f"; done',
  ]) assert.equal(how(c), false, c);
});

test('명령에 적힌 경로: 불러오거나 실행하기만 하는 자리는 빼고, 드라이브·역슬래시 경로도 받는다', () => {
  assert.deepEqual(paths(`cat > x.mjs <<'E'\nimport { rep } from './rep.mjs';\nconst a = await import('src/only-import.ts');\nrep('src/a.ts', b);\nE\nnode scripts/run.mjs src/arg.ts > src/out.ts`).filter(p => p.startsWith('src/')), ['src/a.ts', 'src/out.ts']);
  assert.ok(paths('Set-Content D:\\work\\src\\a.ts x').includes('D:\\work\\src\\a.ts'));
  assert.ok(paths('sed -i s/a/b/ README.md').includes('README.md'));
});

test('셸 명령 직전: 고칠 것으로 보이는 파일에 못 본 결정이 있으면 한 번 막고 보이며, 다시 보내면 통과한다. 편집 전 막기와 기록을 같이 쓴다 (DEC-191)', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const id = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: 'Hash only', body: '## Decision\n\nStore hashes only.', covers: ['src/util/helpers.ts'] }).id).id;
  const command = "sed -i 's/a/b/' src/util/helpers.ts";
  assert.deepEqual(pushBeforeShell(wiki, 's', 'cat src/util/helpers.ts'), { kind: 'none' }, '읽는 명령은 막지 않는다');
  assert.deepEqual(pushBeforeShell(wiki, 's', "sed -i 's/a/b/' src/types.ts"), { kind: 'none' }, '결정이 없는 파일');
  const denied = pushBeforeShell(wiki, 's', command);
  assert.equal(denied.kind, 'deny');
  assert.match(denied.text!, new RegExp(`## ${id} .*Hash only[\\s\\S]*Store hashes only`));
  assert.match(denied.text!, /was not run/);
  assert.equal(pushBeforeShell(wiki, 's', command).kind, 'none', '다시 보내면 통과');
  assert.equal(pushBeforeEdit(wiki, 's', join(root, 'src/util/helpers.ts')).kind, 'none', '편집 도구로 고쳐도 다시 막지 않는다');
  // 하위 폴더에서 상대 경로로, 절대 경로로
  assert.equal(pushBeforeShell(wiki, 'rel', 'echo x >> helpers.ts', join(root, 'src/util')).kind, 'deny');
  assert.equal(pushBeforeShell(wiki, 'abs', `echo x >> "${join(root, 'src/util/helpers.ts')}"`).kind, 'deny');
  const log = readFileSync(join(wiki.paths.dir, 'usage.log'), 'utf8');
  assert.match(log, /"event":"before_shell","action":"deny".*"exposed":"now"/);
  assert.match(log, /"event":"before_shell","action":"none".*"exposed":"earlier"/);
});

test('막는 글은 미결과 must의 본문을 모두 싣고, should는 합쳐 길이 안에서만 본문을, 넘으면 제목을 적는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const long = 'This rule matters because of the storage layout. '.repeat(20);
  const make = (i: number, strength: 'must' | 'should') => acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: `Rule ${i}`, strength, body: `## Decision\n\n${long}\n\n## Reason\n\n${long}`, covers: ['src/util/helpers.ts'] }).id).id;
  const should = Array.from({ length: 30 }, (_, i) => make(i, 'should'));
  const must = Array.from({ length: 2 }, (_, i) => make(100 + i, 'must'));
  const command = 'echo x >> src/util/helpers.ts';
  const text = pushBeforeShell(wiki, 's', command).text!;
  for (const id of must) assert.match(text, new RegExp(`## ${id} \\[must`), 'must 본문은 길이를 넘어도 빠지지 않는다');
  for (const [i, id] of should.entries()) assert.match(text, new RegExp(`${id} \\[should[^\\n]*Rule ${i}\\b`), '넘친 결정도 제목은 보인다');
  assert.match(text, /listed by title only[\s\S]*wiki_page\(id\)/);
  const bodies = should.filter(id => text.includes(`## ${id} `)).length;
  assert.ok(bodies > 0 && bodies < 30, String(bodies));
  assert.equal(pushBeforeShell(wiki, 's', command).kind, 'none', '같은 것으로 다시 막지 않는다');
  assert.equal(pushBeforeEdit(wiki, 's', join(root, 'src/util/helpers.ts')).kind, 'none');
  writeFileSync(join(root, 'src/util/helpers.ts'), 'export const changed = 1;\n');
  if (hasGit) {
    await pushAfterShell(wiki, 's');
    assert.match(readFileSync(join(wiki.paths.dir, 'usage.log'), 'utf8'), /"blind":\[\],"seen":\["src\/util\/helpers.ts"\]/, '제목만 보인 것도 보여 준 것으로 센다');
  }
  for (let i = 0; i < 10; i++) must.push(make(200 + i, 'must'));
  const more = pushBeforeShell(wiki, 'more', command).text!;
  for (const id of must) assert.match(more, new RegExp(`## ${id} \\[must`), 'must 본문은 길이를 넘어도 빠지지 않는다');
});

test('편집 전에 막을 때 본문을 이미 본 결정은 다시 싣지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const accept = (title: string, path: string) => acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title, body: '## Decision\n\nKeep it.', covers: [path] }).id).id;
  const both = accept('Both files', 'src/**');
  const one = accept('Types only', 'src/types.ts');
  assert.ok(pushBeforeEdit(wiki, 's', join(root, 'src/util/helpers.ts')).text!.includes(both));
  const second = pushBeforeEdit(wiki, 's', join(root, 'src/types.ts')).text!;
  assert.ok(second.includes(one) && !second.includes(both));
});

test('셸 명령 안에서 옮겨 간 폴더를 기준으로 경로를 풀고, 프로젝트 밖 사본은 막지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: 'Rule', body: '## Decision\n\nKeep it.', covers: ['src/util/helpers.ts'] }).id);
  const copy = join(root, '..', `${basename(root)}-copy`);
  mkdirSync(join(copy, 'src/util'), { recursive: true });
  writeFileSync(join(copy, 'src/util/helpers.ts'), 'x\n');
  let n = 0;
  const kind = (command: string, cwd = root) => pushBeforeShell(wiki, `cd${n++}`, command, cwd).kind;
  for (const c of ["cd src/util && sed -i 's/a/b/' helpers.ts", "cd src && cd util && sed -i 's/a/b/' helpers.ts", 'Set-Location src; Set-Content util/helpers.ts x', `cd "${root}" && echo x >> src/util/helpers.ts`]) assert.equal(kind(c), 'deny', c);
  assert.equal(kind(`cd "${copy}" && sed -i 's/a/b/' src/util/helpers.ts`), 'none', '옮겨 간 폴더의 파일이다');
  assert.equal(kind(`echo x >> src/util/helpers.ts && cd "${copy}" && npm test`), 'deny', '뒤에 오는 cd는 앞의 경로와 상관없다');
  assert.equal(kind(`(cd "${copy}" && npm test) && echo x >> src/util/helpers.ts`), 'deny', '괄호 안의 cd는 괄호까지만 듣는다');
  assert.equal(kind("sed -i 's/a/b/' src/util/helpers.ts", copy), 'none');
  assert.equal(kind('W=/tmp/copy; cd "$W" && cd work && echo x >> src/util/helpers.ts'), 'none', '변수로 옮겨 간 폴더의 상대 경로는 어디인지 모른다');
  assert.equal(kind(`cd "$W" && npm test; cd "${root}" && echo x >> src/util/helpers.ts`), 'deny');
  assert.equal(kind(`cd "$W" && echo x >> "${root.replaceAll('\\', '/')}/src/util/helpers.ts"`), 'deny', '절대 경로는 폴더와 상관없다');
  // 임시 폴더에 새로 만드는 파일은 아직 디스크에 없다. 이름이 같은 프로젝트 파일로 보면 안 된다
  const fresh = join(copy, 'fresh');
  mkdirSync(fresh);
  assert.equal(kind(`cd "${fresh}" && mkdir -p src/util && cat > src/util/helpers.ts <<'E'\nx\nE`), 'none', '밖으로 옮겨 가 새로 만드는 파일');
  assert.equal(kind('mkdir -p src/util && echo x > src/util/helpers.ts', fresh), 'none', '밖에서 도는 명령이 새로 만드는 파일');
  assert.equal(kind(`cd "${fresh}" && ls; cd - && echo x >> src/util/helpers.ts`), 'deny', '처음 폴더로 돌아왔다');
});

test('대화가 압축되면 결정 본문을 다시 보인다. 읽을 때의 제목은 다시 붙이지 않는다 (DEC-192)', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const accept = (title: string, strength: 'must' | 'should', path: string) => acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title, strength, body: '## Decision\n\nKeep it.', covers: [path] }).id);
  accept('Must rule', 'must', 'src/util/helpers.ts');
  accept('Should rule', 'should', 'src/types.ts');
  const edit = (path: string) => pushBeforeEdit(wiki, 's', join(root, path)).kind;
  const both = () => [edit('src/util/helpers.ts'), edit('src/types.ts')];
  const now = new Date();
  await pushSessionStart(wiki, 's', now, 'startup');
  assert.equal((await pushRead(wiki, 's', join(root, 'src/types.ts'))).kind, 'attach');
  assert.deepEqual(both(), ['deny', 'deny']);
  await pushSessionStart(wiki, 's', now, 'resume');
  assert.deepEqual(both(), ['none', 'none'], '이어 열기는 문맥이 남아 있다');
  await pushSessionStart(wiki, 's', now, 'compact');
  assert.equal((await pushRead(wiki, 's', join(root, 'src/types.ts'))).kind, 'none');
  assert.deepEqual(both(), ['deny', 'deny']);
  assert.deepEqual(both(), ['none', 'none']);
  // 하위 에이전트가 압축돼도 부모의 세션 ID로 불린다: 누가 잊었는지 몰라 모두 지운다
  assert.equal(pushBeforeEdit(wiki, { id: 's', agent: 'a1' }, join(root, 'src/types.ts')).kind, 'deny');
  await pushSessionStart(wiki, 's', now, 'compact');
  assert.equal(pushBeforeEdit(wiki, { id: 's', agent: 'a1' }, join(root, 'src/types.ts')).kind, 'deny');
});

test('하위 에이전트는 "이미 보여 줌"을 따로 세고, 바꾼 파일은 부모의 응답 끝 회고에 모인다 (DEC-193)', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: 'Rule', body: '## Decision\n\nKeep it.', covers: ['src/types.ts'] }).id);
  const file = join(root, 'src/types.ts');
  const agent = { id: 's', agent: 'a1' };
  assert.equal(pushBeforeEdit(wiki, 's', file).kind, 'deny');
  assert.equal(pushBeforeEdit(wiki, agent, file).kind, 'deny', '부모가 본 것은 하위 에이전트가 본 것이 아니다');
  assert.equal(pushBeforeEdit(wiki, agent, file).kind, 'none');
  assert.equal(pushBeforeShell(wiki, { id: 's', agent: 'a2' }, 'echo x >> src/types.ts').kind, 'deny', '에이전트끼리도 따로');
  assert.equal(pushBeforeEdit(wiki, 's', file).kind, 'none', '부모의 기록은 그대로');
  writeFileSync(file, 'export type Changed = 1;\n');
  await pushAfterEdit(wiki, agent, file);
  const stop = pushStop(wiki, 's', false);
  assert.equal(stop.kind, 'block');
  assert.match(stop.text!, /src\/types\.ts/);
  assert.match(readFileSync(join(wiki.paths.dir, 'usage.log'), 'utf8'), /"session":"s","agent":"a1"/);
});

test('한 줄 스크립트, sed의 옵션 자리, 공백·괄호가 든 경로, PowerShell 별칭을 알아보고, 읽기만 하는 흔한 명령은 지나친다', () => {
  const writes = (command: string, path: string) => looksLikeWrite(command) && paths(command).includes(path);
  for (const [command, path] of [
    ["node -e \"require('fs').writeFileSync('src/a.ts', 'x')\"", 'src/a.ts'],
    ["python -c \"open('src/a.ts','w').write('x')\"", 'src/a.ts'],
    ["python - <<'E'\nwith open(str(p), 'w') as f: f.write(open('src/a.ts').read())\nE", 'src/a.ts'],
    ["sed -i 's/run node app/run bun app/' src/a.ts", 'src/a.ts'],
    ["sed 's/a;b/c/' -i src/a.ts", 'src/a.ts'],
    ["sed -i'' -e 's/a/b/' src/a.ts", 'src/a.ts'],
    ["grep -q \"import\" src/a.ts || echo x >> src/a.ts", 'src/a.ts'],
    ["echo x >> 'src/app/(auth)/page.tsx'", 'src/app/(auth)/page.tsx'],
    ['Set-Content -Path "src\\my file.ts" x', 'src\\my file.ts'],
    ["sed -i 's/a/b/' Dockerfile", 'Dockerfile'],
    ["(gc src/a.ts) -replace 'a','b' | sc src/a.ts", 'src/a.ts'],
    ["[IO.File]::AppendAllText(\"$PWD\\src\\a.ts\", 'x')", 'src\\a.ts'],
  ] as const) assert.ok(writes(command, path), command);
  for (const command of ['cat src/a.ts > /dev/null', 'Get-Content src/a.ts > $null', 'grep -n "Promise<void>" src/a.ts', 'npm install && cat src/a.ts', "sed -E 's/x -i /y/' src/a.ts", "print(open('src/a.ts').read().replace('b', 'a'))", 'git commit -m "fix\n\nCo-Authored-By: A <a@b.c>\nEOF"']) assert.equal(looksLikeWrite(command), false, command);
});

test('같은 명령에서 읽기만 하는 파일은 고칠 파일로 보지 않고, 스크립트나 패치를 돌린 뒤에 읽는 파일은 남긴다', () => {
  const paths = (command: string) => mentionedPaths(command).map(p => p.path).filter(p => p.startsWith('src/'));
  assert.deepEqual(paths(`sed -n '1,20p; 30p' src/a.ts; echo x > src/b.ts`), ['src/b.ts']);
  assert.deepEqual(paths(`git -C . diff --stat src/a.ts && grep -n "x|y" src/b.ts | tee src/c.ts`), ['src/c.ts']);
  assert.deepEqual(paths(`cat src/a.ts > src/b.ts`), ['src/b.ts']);
  // 적힌 순서와 상관없이 고치는 명령의 파일은 그대로 본다
  assert.deepEqual(paths(`sed -i s/a/b/ src/a.ts; head src/b.ts`), ['src/a.ts']);
  assert.deepEqual(paths(`sed -n -i s/a/b/p src/a.ts`), ['src/a.ts']);
  assert.deepEqual(paths(`grep -l x src/a.ts | xargs sed -i s/a/b/`), ['src/a.ts']);
  assert.deepEqual(paths(`node /tmp/edit.mjs && git diff src/a.ts`), ['src/a.ts']);
  assert.deepEqual(paths(`git apply /tmp/x.patch; git diff --stat src/a.ts`), ['src/a.ts']);
  // 베끼는 원본, 옛 판 보기, 모듈을 찾는 기준은 고치는 파일이 아니다
  assert.deepEqual(paths(`cp src/a.ts "src/b.ts" /tmp/out/ && node /tmp/x.mjs`), []);
  assert.deepEqual(paths(`cp -r src/a.ts src/b.ts`), ['src/b.ts']);
  assert.deepEqual(paths(`cp /tmp/new.ts src/a.ts 2>/dev/null`), ['src/a.ts']);
  assert.deepEqual(paths(`mv src/a.ts src/b.ts`), ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(paths(`node /tmp/x.mjs; git show HEAD:src/a.ts > /tmp/a.ts`), []);
  assert.deepEqual(paths(`echo "createRequire('src/a.ts')" > /tmp/a.ts`), []);
  // 문서 글 속의 백틱 경로는 고칠 파일이 아니고, 템플릿 글로 적은 경로는 맞다
  assert.deepEqual(paths("cat > /tmp/x.md <<'E'\n- 목록은 `src/a.ts`가 만든다. See `src/b.ts` for more\nE"), []);
  assert.deepEqual(paths("node -e 'edit(`src/a.ts`, 1); fs.writeFileSync(`src/b.ts`)'"), ['src/a.ts', 'src/b.ts']);
});

test('읽기만 하는 흔한 명령은 다른 곳에 쓰는 것이 함께 있어도 그 파일을 고칠 파일로 보지 않는다', () => {
  const found = (command: string) => [...new Set(looksLikeWrite(command) ? paths(command).filter(p => p.startsWith('src/')) : [])];
  for (const command of [
    "awk 'NR>10' src/a.ts", "sed 's/a/b/' src/a.ts > /tmp/x", 'if grep -q x src/a.ts; then rm /tmp/x; fi', 'for k in a b; do grep -q "$k" src/a.ts; done > /tmp/x', 'md5sum src/a.ts > /tmp/x',
    'git --no-pager diff src/a.ts > /tmp/x.patch', 'git archive HEAD src src/a.ts > /tmp/x.tar', '(cd /w && tar cf - src/a.ts src/b.ts) | tar xf - -C /tmp/x; rm /tmp/y', 'git reset -q src/a.ts && rm /tmp/x', 'git restore --staged src/a.ts && rm /tmp/x',
    'grep -n "src/a.ts\\|x" docs/x.md > /tmp/x', 'Copy-Item -Path src/a.ts -Destination C:/tmp/x.ts',
    `grep -n "some pattern long enough to push the last file out" ${Array.from({ length: 9 }, (_, i) => `lib/other/file-number-${i}.ts`).join(' ')} src/a.ts > /tmp/x`,
    "cat > /tmp/t.mjs <<'E'\nconsole.log(readFileSync('src/a.ts', 'utf8').length > 3);\nE\nnode /tmp/t.mjs", "python - <<'E'\nt = open('src/a.ts', encoding='utf-8').read()\nprint(len(t) > 3)\nE",
  ]) assert.deepEqual(found(command), [], command);
  // 모양이 비슷해도 고치거나 고칠 수 있는 것은 그대로 알아본다
  for (const command of [
    "sed 's/a;b/c/' src/a.ts -i", "sed -E 's/a/b/' src/a.ts --in-place", "awk -i inplace '{print}' src/a.ts; rm /tmp/x", "awk '{print}' src/b.txt > src/a.ts", 'git diff src/a.ts | git apply -R', 'git restore --staged --worktree src/a.ts',
    "printf '%s\\n' src/a.ts | while read -r f; do sed -i 's/a/b/' \"$f\"; done", 'for f in src/a.ts; do bash /tmp/fix.sh "$f"; done > /tmp/log', 'npm version patch --no-git-tag-version >/dev/null; rm /tmp/x; git add src/a.ts',
    "cat > /tmp/t.py <<'E'\nfrom rep import rep\nrep('src/a.ts', 'x', 'y')\nE\npython /tmp/t.py", "node -e \"const f = 'src/a.ts'; writeFileSync(f, readFileSync('src/a.ts', 'utf8').trim())\"",
  ]) assert.deepEqual(found(command), ['src/a.ts'], command);
});

test('결정의 글은 그대로인데 문서 파일만 바뀌었으면(재확인 기록, 연결 고치기) 이미 본 본문으로 다시 막지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const doc = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: 'Rule', body: '## Decision\n\nKeep it.', covers: ['src/types.ts'] }).id);
  const file = join(root, 'src/types.ts');
  const page = join(root, wiki.db.get<{ path: string }>('SELECT path FROM intent_docs WHERE id = ?', doc.id)!.path);
  const rewrite = async (from: string, to: string) => {
    writeFileSync(page, readFileSync(page, 'utf8').replace(from, to));
    await pushAfterEdit(wiki, 's', page);
  };
  await pushRead(wiki, 's', file);
  assert.equal(pushBeforeEdit(wiki, 's', file).kind, 'deny');
  recordReconfirm(wiki, doc.id, 'keep', 'the user said it still holds');
  assert.equal(pushBeforeEdit(wiki, 's', file).kind, 'none', '막는 글이 시킨 대로 재확인을 적고 다시 보낸 편집');
  await rewrite('  - src/types.ts', '  - src/types.ts\n  - src/util/helpers.ts');
  assert.equal(pushBeforeEdit(wiki, 's', file).kind, 'none', '연결만 고쳤다');
  assert.equal((await pushRead(wiki, 's', file)).kind, 'none');
  await rewrite('Keep it.', 'Drop it.');
  assert.match(pushBeforeEdit(wiki, 's', file).text!, /Drop it/, '결정이 바뀌면 다시 보인다');
  await rewrite('strength: should', 'strength: must');
  assert.equal(pushBeforeEdit(wiki, 's', file).kind, 'deny', '강도가 바뀌어도 다시 보인다');
});

test('도달률: 고치기 전에 보일 수 없는 연결(본문에 값만 인용, 예전부터 끊김)은 못 보고 고친 것으로 세지 않는다', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = setupFixtureWiki();
  const file = join(root, 'src/limits.ts');
  const code = 'export const MAX_ROWS = 40;\n\nexport function rows(n: number): number {\n  return Math.min(n, MAX_ROWS);\n}\n';
  writeFileSync(file, code + '\nexport function gone() {}\n');
  await refreshWiki(wiki);
  const add = (title: string, body: string, cover: string) => acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title, body: '## Decision\n\n' + body, covers: [cover] }).id).id;
  add('Rows rule', 'Keep it.', 'src/limits.ts');
  const quoting = add('Quotes a value', 'At most 40 rows (\`MAX_ROWS\`).', 'src/types.ts');
  const broken = add('Gone', 'Keep it.', 'src/limits.ts#gone');
  writeFileSync(file, code);
  await refreshWiki(wiki);
  const link = (id: string) => wiki.db.get<{ source: string; state: string }>("SELECT source, state FROM links WHERE doc_id = ? AND target LIKE 'src/limits.ts#%'", id);
  assert.equal(link(quoting)?.source, 'value');
  assert.equal(link(broken)?.state, 'broken');
  const counted = () => readFileSync(wiki.paths.usageLog, 'utf8').match(/"blind":\[.*?\],"seen":\[.*?\]/g)?.at(-1);
  assert.equal(pushBeforeShell(wiki, 's', "sed -i 's/n, MAX/MAX/' src/limits.ts").kind, 'deny');
  writeFileSync(file, code.replace('n, MAX_ROWS', 'MAX_ROWS, n'));
  await pushAfterShell(wiki, 's');
  assert.equal(counted(), '"blind":[],"seen":["src/limits.ts"]');
  // 못 본 결정이 걸린 심볼을 이 명령이 지워 끊긴 것은 그대로 못 본 것이다
  add('Rows fn', 'Keep it.', 'src/limits.ts#rows');
  writeFileSync(file, 'export const MAX_ROWS = 40;\n');
  await pushAfterShell(wiki, 's');
  assert.equal(counted(), '"blind":["src/limits.ts"],"seen":[]');
});

test('이번 차례에 고쳤다가 git으로 되돌린 파일은 색인도 따라가, 회고가 되돌린 코드를 stale이라고 하지 않는다', { skip: !hasGit && 'git이 없음' }, async () => {
  const { root, wiki } = setupFixtureWiki();
  const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...args], { cwd: root });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  await refreshWiki(wiki);
  const id = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: 'Rule', body: '## Decision\n\nKeep it.', covers: ['src/types.ts'] }).id).id;
  await pushSessionStart(wiki, 's');
  const file = join(root, 'src/types.ts');
  writeFileSync(file, readFileSync(file, 'utf8') + 'export type Extra = 1;\n');
  assert.match((await pushAfterShell(wiki, 's')).text!, new RegExp(id));
  const state = () => wiki.db.get<{ state: string }>('SELECT state FROM links WHERE doc_id = ?', id)?.state;
  assert.equal(state(), 'stale');
  git('checkout', '--', 'src/types.ts');
  await pushAfterShell(wiki, 's');
  assert.equal(state(), 'ok');
  assert.doesNotMatch(pushStop(wiki, 's', false).text!, /stale: /);
});
