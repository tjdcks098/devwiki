import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { addUserRequest, getBrief, getFileContext, getGlossary, getSymbolRefs, getTodo, refreshWiki, untermedCodeNames, updateCodeIndex, writeTerm } from '../../../src/core/api.ts';
import { codeForTerm, isCodeName, loadGlossary, removeTerm } from '../../../src/core/glossary/glossary.ts';
import { setupFixtureWiki as setup } from '../../helpers.ts';
import { fixJosa } from '../../../src/web/ui/josa.ts';

test('용어는 코드 이름 순으로 저장되고, 색인에 없는 이름은 적은 대로 저장하되 found=false로 알린다', async () => {
  const { wiki } = setup();
  await updateCodeIndex(wiki);
  assert.equal(writeTerm(wiki, { code: 'hashPassword', term: '비밀번호 해시', def: '비밀번호를 해시한다.' }).found, true);
  assert.equal(writeTerm(wiki, { code: 'AuthService', term: '인증 서비스', def: '로그인과 세션을 맡는다.', aliases: ['인증기'] }).found, true);
  assert.equal(writeTerm(wiki, { code: 'Nope', term: '없음', def: '없는 코드.' }).found, false);
  const text = readFileSync(wiki.paths.glossary, 'utf8');
  assert.ok(text.indexOf('AuthService:') < text.indexOf('hashPassword:') && text.indexOf('hashPassword:') < text.indexOf('Nope:'), '코드 이름 순');
  assert.match(text, /^# /, '머리 주석');
  assert.deepEqual(Object.keys(loadGlossary(wiki.paths.glossary)), ['AuthService', 'hashPassword', 'Nope']);
  writeTerm(wiki, { code: 'Nope', remove: true });
  assert.deepEqual(Object.keys(loadGlossary(wiki.paths.glossary)), ['AuthService', 'hashPassword']);
  assert.throws(() => writeTerm(wiki, { code: 'Nope', remove: true }), /notFound/);
  assert.throws(() => writeTerm(wiki, { code: 'src/a.ts', term: 'x', def: 'y' }), /badCode/);
  assert.throws(() => writeTerm(wiki, { code: 'Foo', term: '', def: 'y' }), /needsTerm/);
  const items = await getGlossary(wiki);
  assert.deepEqual(items.find(i => i.code === 'AuthService')!.locations.map(l => `${l.path}#${l.symbol}`), ['src/auth/service.ts#AuthService']);
});

test('이름이 여러 심볼에 맞으면 자리를 모두 돌려주고, 좁힌 이름은 하나만 맞는다', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src', 'login.ts'), 'export function login(): void {}\n');
  await updateCodeIndex(wiki);
  const wide = writeTerm(wiki, { code: 'login', term: '로그인', def: '들어가기.' });
  assert.deepEqual(wide.locations.map(l => `${l.path}#${l.symbol}`).sort(), ['src/auth/service.ts#AuthService.login', 'src/login.ts#login']);
  const narrow = writeTerm(wiki, { code: 'AuthService.login', term: '로그인', def: '들어가기.' });
  assert.equal(narrow.locations.length, 1);
  writeTerm(wiki, { code: 'Gone', term: '없음', def: '없는 코드.' });
  const counts = Object.fromEntries((await getGlossary(wiki)).map(i => [i.code, i.count]));
  assert.deepEqual(counts, { 'AuthService.login': 1, Gone: 0, login: 2 }, 'GUI 용어집 표가 코드 없음·흔한 이름을 가린다');
  // 점검 판정은 서버 한 곳에서: 좁힌 이름은 경고가 아니고, 검토 탭 "용어 경고"는 걸린 것만 받는다
  const issues = Object.fromEntries((await getGlossary(wiki)).map(i => [i.code, i.issue ?? null]));
  assert.deepEqual(issues, { 'AuthService.login': null, Gone: 'missing', login: 'ambiguous' });
  assert.deepEqual((await getTodo(wiki)).terms.map(g => `${g.code}:${g.issue}`), ['Gone:missing', 'login:ambiguous']);
});

test('모듈로 좁힌 이름(파일이 모듈인 언어)은 그 모듈 파일의 심볼 하나에 맞고, 본문 검사와 같은 판정을 쓴다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'app', 'alarms'), { recursive: true });
  mkdirSync(join(root, 'app', 'site_http'), { recursive: true });
  writeFileSync(join(root, 'app', 'alarms', 'cert_expiry.py'), 'def sync():\n    pass\n');
  writeFileSync(join(root, 'app', 'schedule.py'), 'def sync():\n    pass\n\nclass Client:\n    def get(self):\n        pass\n');
  writeFileSync(join(root, 'app', 'site_http', '__init__.py'), 'def each():\n    pass\n');
  await updateCodeIndex(wiki);
  const where = (code: string) => writeTerm(wiki, { code, term: code, def: '시험.' }).locations.map(l => `${l.path}#${l.symbol}`);
  assert.deepEqual(where('cert_expiry::sync'), ['app/alarms/cert_expiry.py#sync'], '같은 이름이 다른 모듈에 있어도 그 모듈 것만');
  assert.deepEqual(where('alarms.cert_expiry.sync'), ['app/alarms/cert_expiry.py#sync'], '점으로 이은 모듈 경로');
  assert.deepEqual(where('schedule::Client.get'), ['app/schedule.py#Client.get'], '모듈 안 타입의 멤버');
  assert.deepEqual(where('site_http::each'), ['app/site_http/__init__.py#each'], '__init__.py는 폴더가 모듈');
  assert.deepEqual(where('cert_expiry::nope'), [], '모듈은 있어도 이름이 없으면 코드 없음');
  assert.deepEqual(where('other::sync'), [], '없는 모듈');
  const issues = Object.fromEntries((await getGlossary(wiki)).map(i => [i.code, i.issue ?? null]));
  assert.equal(issues['cert_expiry::sync'], null);
  assert.equal(issues['other::sync'], 'missing');
  assert.deepEqual((await getTodo(wiki)).terms.map(g => g.code).sort(), ['cert_expiry::nope', 'other::sync']);
});

test('같은 뜻으로 묶은 흔한 이름은 경고하지 않고, 곳 수가 늘면 다시 경고한다', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src', 'login.ts'), 'export function login(): void {}\n');
  await updateCodeIndex(wiki);
  assert.equal(writeTerm(wiki, { code: 'login', term: '로그인', def: '들어가기.' }).ambiguous, true);
  const shared = writeTerm(wiki, { code: 'login', shared: true });
  assert.equal(shared.ambiguous, false, '묶은 뒤에는 wiki_term도 흔한 이름으로 경고하지 않는다');
  assert.equal(loadGlossary(wiki.paths.glossary).login!.shared, 2, '묶을 때의 곳 수를 기록한다');
  assert.equal(loadGlossary(wiki.paths.glossary).login!.term, '로그인', '말·정의는 그대로');
  const item = () => getGlossary(wiki).find(g => g.code === 'login')!;
  assert.equal(item().issue, undefined);
  assert.deepEqual((await getTodo(wiki)).terms.map(g => g.code), []);
  // 생략한 칸은 지금 값을 둔다: 말만 고쳐도 묶음 표시가 남는다
  writeTerm(wiki, { code: 'login', def: '들어간다.' });
  assert.equal(loadGlossary(wiki.paths.glossary).login!.shared, 2);
  // 같은 이름의 심볼이 하나 더 생기면 새 자리가 다른 뜻일 수 있어 다시 경고한다
  writeFileSync(join(root, 'src', 'login2.ts'), 'export function login(): void {}\n');
  await updateCodeIndex(wiki);
  assert.equal(item().issue, 'ambiguous');
  assert.deepEqual((await getTodo(wiki)).terms.map(g => `${g.code}:${g.shared}`), ['login:2']);
  writeTerm(wiki, { code: 'login', shared: true });
  assert.equal(loadGlossary(wiki.paths.glossary).login!.shared, 3, '다시 묶으면 새 곳 수로 기록한다');
  writeTerm(wiki, { code: 'login', shared: false });
  assert.equal(loadGlossary(wiki.paths.glossary).login!.shared, undefined, 'false면 묶음 표시를 뗀다');
  // 한 곳에만 맞는 이름은 묶을 것이 없다
  writeTerm(wiki, { code: 'AuthService', term: '인증 서비스', def: '로그인을 맡는다.' });
  assert.throws(() => writeTerm(wiki, { code: 'AuthService', shared: true }), /sharedSingle/);
  // 손으로 넣은 틀린 값은 읽을 때 버린다
  writeFileSync(wiki.paths.glossary, 'Depot:\n  term: 창고\n  def: 쌓는 곳\n  shared: 1\n');
  assert.equal(loadGlossary(wiki.paths.glossary).Depot!.shared, undefined);
});

test('틀린 항목은 빼고 읽고, 말·다른 말로 코드 이름을 찾는다', () => {
  const { wiki } = setup();
  writeFileSync(wiki.paths.glossary, 'Depot:\n  term: 창고\n  def: 쌓는 곳\n  aliases: [곳간]\nbad:\n  def: 말 없음\n"src/x.ts":\n  term: 파일\n  def: 경로는 코드 이름이 아니다\n');
  const g = loadGlossary(wiki.paths.glossary);
  assert.deepEqual(Object.keys(g), ['Depot']);
  assert.equal(codeForTerm(g, '창고'), 'Depot');
  assert.equal(codeForTerm(g, ' 곳간 '), 'Depot');
  assert.equal(codeForTerm(g, '없음'), null);
  assert.ok(isCodeName('Store::rot') && isCodeName('AuthService.login') && !isCodeName('a b') && !isCodeName('f()'));
});

test('손으로 적다 틀린 항목은 용어를 쓸 때 지우지 않고 남겨, 고치면 읽힌다', () => {
  const { wiki } = setup();
  writeTerm(wiki, { code: 'one', term: '하나', def: '첫째.' });
  writeFileSync(wiki.paths.glossary, `${readFileSync(wiki.paths.glossary, 'utf8')}three:\n  term: 셋\ntwo: 둘\n`);
  writeTerm(wiki, { code: 'one', def: '첫 번째.' });
  assert.match(readFileSync(wiki.paths.glossary, 'utf8'), /def: 첫 번째\.\nthree:\n {2}term: 셋\ntwo: 둘\n/);
  writeTerm(wiki, { code: 'two', term: '둘', def: '둘째.' });
  assert.deepEqual(Object.keys(loadGlossary(wiki.paths.glossary)), ['one', 'two']);
  assert.equal(readFileSync(wiki.paths.glossary, 'utf8').match(/^two:/gm)?.length, 1);
});

test('객체가 물려받은 이름(toString·__proto__)을 용어로 착각하지 않는다', () => {
  const { wiki } = setup();
  writeFileSync(wiki.paths.glossary, '__proto__:\n  term: 원형\n  def: 물려받는 곳\n');
  const g = loadGlossary(wiki.paths.glossary);
  assert.deepEqual(Object.keys(g), ['__proto__']);
  assert.equal(Object.getPrototypeOf(g), Object.prototype, 'prototype은 그대로다');
  assert.equal(g['__proto__']!.term, '원형');
  assert.throws(() => removeTerm(g, 'toString'), /toString/);
  assert.deepEqual(removeTerm(g, '__proto__'), {});
});

test('파일 문맥에 그 파일에 정의된 코드의 용어가 붙고, wiki_refs는 말로도 찾는다', async () => {
  const { wiki } = setup();
  await updateCodeIndex(wiki);
  writeTerm(wiki, { code: 'AuthService', term: '인증 서비스', def: '로그인과 세션을 맡는다.' });
  writeTerm(wiki, { code: 'hashPassword', term: '비밀번호 해시', def: '비밀번호를 해시한다.' });
  const ctx = await getFileContext(wiki, ['src/auth/service.ts'], { source: 'test' });
  assert.match(ctx.text ?? '', /`AuthService` = 인증 서비스: 로그인과 세션을 맡는다\./);
  assert.doesNotMatch(ctx.text ?? '', /비밀번호 해시/, '다른 파일에 정의된 코드의 용어는 붙이지 않는다');
  assert.deepEqual(ctx.terms.map(x => x.id), ['term:AuthService']);
  const refs = await getSymbolRefs(wiki, '비밀번호 해시', { source: 'test' });
  assert.match(refs, /^src\/util\/helpers\.ts#hashPassword/);
});

test('본문의 코드 이름 중 색인에 있고 용어가 없는 것만 알린다 (상수·경로·없는 이름 제외)', async () => {
  const { wiki } = setup();
  await updateCodeIndex(wiki);
  writeTerm(wiki, { code: 'AuthService', term: '인증 서비스', def: '로그인과 세션.' });
  const body = '`AuthService`가 `hashPassword`를 부르고 `VERSION`과 `src/auth/service.ts`, `Nope`, `AuthService.login`을 쓴다.';
  assert.deepEqual(untermedCodeNames(wiki, body), ['hashPassword', 'AuthService.login']);
});

test('brief는 코드에서 찾지 못한 용어를 알린다', async () => {
  const { wiki } = setup();
  await updateCodeIndex(wiki);
  writeTerm(wiki, { code: 'GoneThing', term: '사라진 것', def: '코드가 없어졌다.' });
  writeTerm(wiki, { code: 'AuthService', term: '인증 서비스', def: '로그인과 세션.' });
  addUserRequest(wiki, '빈 brief가 아니게 하는 요청');
  const brief = await getBrief(wiki, { source: 'test' });
  assert.match(brief.text, /GoneThing/);
  assert.doesNotMatch(brief.text, /`AuthService`/, '코드에 있는 용어는 알리지 않는다');
  assert.ok(existsSync(wiki.paths.glossary));
});

test('조사는 바꾼 말의 받침에 맞춘다', () => {
  assert.equal(fixJosa('창고', '이 비었다'), '가 비었다');
  assert.equal(fixJosa('곡식창', '가 비었다'), '이 비었다');
  assert.equal(fixJosa('창고', '을 채운다'), '를 채운다');
  assert.equal(fixJosa('창고', '은'), '는');
  assert.equal(fixJosa('창고', '과 길'), '와 길');
  assert.equal(fixJosa('창고', '이나 밭'), '나 밭');
  assert.equal(fixJosa('곡식창', '로 간다'), '으로 간다');
  assert.equal(fixJosa('창고', '으로부터'), '로부터');
  assert.equal(fixJosa('물', '으로 씻는다'), '로 씻는다', 'ㄹ 받침은 로');
  assert.equal(fixJosa('창고', '이다'), '이다', '서술격 조사는 건드리지 않는다');
  assert.equal(fixJosa('창고', '에서'), '에서');
  assert.equal(fixJosa('API', '가'), '가', '끝이 한글이 아니면 그대로');
  assert.equal(fixJosa('창고', ' 이'), ' 이', '띄어 쓴 뒤는 조사가 아니다');
});

test('용어집 읽기 기억: 돌려준 값을 고쳐도 다음 읽기는 파일 그대로이고, 파일을 손으로 고치면 새 내용을 읽는다', () => {
  const { wiki } = setup();
  const file = wiki.paths.glossary;
  writeFileSync(file, 'Depot:\n  term: 창고\n  def: 물건을 둔다.\n');
  const first = loadGlossary(file);
  first['Depot']!.term = '바뀜';
  delete first['Depot'];
  assert.equal(loadGlossary(file)['Depot']?.term, '창고');
  writeFileSync(file, 'Depot:\n  term: 큰 창고\n  def: 물건을 많이 둔다.\n');
  assert.equal(loadGlossary(file)['Depot']?.term, '큰 창고');
});

test('용어집 색인 사본: 색인 갱신이 내용 해시와 함께 적고, 읽기는 해시가 맞을 때만 쓰며, 틀린 YAML이면 지운다', async () => {
  const { wiki } = setup();
  const file = wiki.paths.glossary;
  const cached = () => {
    const value = wiki.db.get<{ value: string }>("SELECT value FROM meta WHERE key = 'glossary_cache'")?.value;
    return value === undefined ? undefined : { hash: value.slice(0, value.indexOf('\n')), json: value.slice(value.indexOf('\n') + 1) };
  };
  writeFileSync(file, 'Depot:\n  term: 창고\n  def: 물건을 둔다.\n');
  await refreshWiki(wiki);
  const first = cached()!;
  assert.deepEqual(JSON.parse(first.json), { Depot: { term: '창고', def: '물건을 둔다.' } });
  // 해시가 맞으면 YAML 대신 사본을 읽는다 (사본만 바꿔 확인)
  wiki.db.run("UPDATE meta SET value = ? WHERE key = 'glossary_cache'", `${first.hash}\n${JSON.stringify({ Depot: { term: '사본', def: '사본.' } })}`);
  assert.equal(loadGlossary(file, wiki.db)['Depot']?.term, '사본');
  // 파일이 바뀌었는데 사본이 그대로면 사본을 쓰지 않는다
  writeFileSync(file, 'Depot:\n  term: 큰 창고\n  def: 물건을 많이 둔다.\n');
  assert.equal(loadGlossary(file, wiki.db)['Depot']?.term, '큰 창고');
  await refreshWiki(wiki);
  assert.notEqual(cached()!.hash, first.hash);
  assert.equal(JSON.parse(cached()!.json)['Depot'].term, '큰 창고');
  writeFileSync(file, 'Depot: [\n');
  await refreshWiki(wiki);
  assert.equal(cached(), undefined, '틀린 YAML이면 사본을 지우고 갱신은 계속한다');
  assert.throws(() => loadGlossary(file, wiki.db), /glossary\.yaml/);
  // 다른 판이 둔 사본(머리 판이 다름)은 내용이 같아도 쓰지 않는다
  writeFileSync(file, 'Depot:\n  term: 창고\n  def: 물건을 둔다.\n');
  await refreshWiki(wiki);
  const sha = cached()!.hash.slice(cached()!.hash.indexOf(':') + 1);
  wiki.db.run("UPDATE meta SET value = ? WHERE key = 'glossary_cache'", `0:${sha}\n${JSON.stringify({ Depot: { term: '옛 판', def: '옛 판.' } })}`);
  writeFileSync(file, 'Depot:\n  term: 창고\n  def: 물건을 둔다.\n\n');
  writeFileSync(file, 'Depot:\n  term: 창고\n  def: 물건을 둔다.\n');
  assert.equal(loadGlossary(file, wiki.db)['Depot']?.term, '창고');
  // 용어집을 못 읽어도(같은 이름의 폴더) 색인 갱신은 실패하지 않고 사본만 지운다
  rmSync(file);
  mkdirSync(file);
  await refreshWiki(wiki);
  assert.equal(cached(), undefined);
});
