import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { addUserRequest, getBrief, getFileContext, getGlossary, getSymbolRefs, untermedCodeNames, updateCodeIndex, writeTerm } from '../../../src/core/api.ts';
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
