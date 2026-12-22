import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { getSymbolCalls, getSymbolRefs, getSymbolUsages, updateCodeIndex } from '../../../src/core/api.ts';
import { lastSegment } from '../../../src/core/code/usages.ts';
import { setupFixtureWiki as setup } from '../../helpers.ts';

test('쓰인 곳은 정의 줄을 빼고, 주석·문자열 안은 빼며, 그 줄을 품은 심볼을 함께 준다', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src/use.js'), "// hashPassword in a comment\nconst s = 'hashPassword';\nexport function go() {\n  return hashPassword('x');\n}\n");
  await updateCodeIndex(wiki);
  const r = await getSymbolUsages(wiki, 'src/util/helpers.ts', 'hashPassword');
  assert.equal(r.name, 'hashPassword');
  assert.deepEqual(
    r.usages.map(u => [u.path, u.line, u.inside]),
    [
      ['src/auth/service.ts', 1, null],
      ['src/auth/service.ts', 9, 'AuthService.login'],
      ['src/use.js', 4, 'go'],
    ],
    'TS와 JS는 서로 부를 수 있어 함께 찾는다',
  );
  assert.equal(r.total, 3);
  assert.match(r.usages[1]!.text, /^return hashPassword/);
  assert.deepEqual(r.usages.map(u => u.confirmed), [true, true, false], 'service.ts는 helpers를 import하고 use.js는 하지 않는다');
  assert.equal(r.confirmed, 2);
});

test('확인된 파일이 먼저 온다: 경로 순으로 앞인 이름만 같은 파일보다 앞선다', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src/aaa.ts'), "export function hashPassword(x: string) {\n  return x;\n}\nexport const y = hashPassword('a');\n");
  await updateCodeIndex(wiki);
  const r = await getSymbolUsages(wiki, 'src/util/helpers.ts', 'hashPassword');
  assert.deepEqual([...new Set(r.usages.map(u => `${u.path}:${u.confirmed}`))], ['src/auth/service.ts:true', 'src/aaa.ts:false']);
});

test('부르는 것은 같은 파일과 import한 파일의 심볼만 이름으로 맞추고, 자기 자신과 멤버는 뺀다', async () => {
  const { wiki } = setup();
  await updateCodeIndex(wiki);
  const login = await getSymbolCalls(wiki, 'src/auth/service.ts', 'AuthService.login');
  assert.equal(login.supported, true);
  assert.deepEqual(login.calls.map(c => [c.name, c.lines, c.targets.map(x => `${x.path}#${x.symbol}`)]), [['hashPassword', [9], ['src/util/helpers.ts#hashPassword']]]);
  const create = await getSymbolCalls(wiki, 'src/auth/service.ts', 'createAuth');
  assert.deepEqual(create.calls.map(c => [c.name, c.targets.map(x => x.symbol)]), [['AuthService', ['AuthService']]], '같은 파일의 클래스를 부른다');
  const cls = await getSymbolCalls(wiki, 'src/auth/service.ts', 'AuthService');
  assert.ok(!cls.calls.some(c => c.name === 'login' || c.name === 'AuthService'), '자기 이름과 자기 멤버는 부르는 것이 아니다');
});

test('이름이 같은 정의가 여럿이면(오버로드) 부르는 것을 모두 합쳐 찾는다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'shop'), { recursive: true });
  writeFileSync(join(root, 'shop/Cart.java'), 'class Cart {\n    void reserve(int n) {}\n    void log(int n) {}\n    void add(int id) {\n        log(id);\n    }\n    void add(int id, int n) {\n        reserve(n);\n        add(id);\n    }\n}\n');
  await updateCodeIndex(wiki);
  const add = await getSymbolCalls(wiki, 'shop/Cart.java', 'Cart.add');
  assert.deepEqual(add.calls.map(c => [c.name, c.lines]), [['log', [5]], ['reserve', [8]]]);
  // 부르는 대상이 오버로드여도 한 심볼이다. 정의 수만큼 후보로 세면 호출 그래프가 "이름만 같음"으로 숨긴다
  writeFileSync(join(root, 'shop/Desk.java'), 'class Desk {\n    void sell(int n) {}\n    void sell(int n, int m) {}\n    void run() {\n        sell(1);\n    }\n}\n');
  await updateCodeIndex(wiki);
  const run = await getSymbolCalls(wiki, 'shop/Desk.java', 'Desk.run');
  assert.deepEqual(run.calls.map(c => c.targets.map(x => [x.symbol, x.line])), [[['Desk.sell', 2]]]);
});

test('Rust: use로 가져온 파일의 메서드 쓰임은 확인되고, 가져오지 않은 파일은 이름만 같음이다. 부르는 것은 가져온 타입과 메서드를 맞춘다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'rs/src/sim'), { recursive: true });
  writeFileSync(join(root, 'rs/src/main.rs'), 'mod sim;\nmod other;\nfn main() {}\n');
  writeFileSync(join(root, 'rs/src/sim/mod.rs'), 'pub mod food;\npub mod eat;\n');
  writeFileSync(join(root, 'rs/src/sim/food.rs'), 'pub struct Store;\nimpl Store {\n    pub fn rot(&self) {}\n}\n');
  writeFileSync(join(root, 'rs/src/sim/eat.rs'), 'use crate::sim::food::Store;\npub fn eat(s: &Store) {\n    s.rot();\n}\n');
  writeFileSync(join(root, 'rs/src/other.rs'), 'pub fn spoil(x: &Thing) {\n    x.rot();\n}\npub struct Thing;\nimpl Thing {\n    pub fn rot(&self) {}\n}\n');
  await updateCodeIndex(wiki);
  const r = await getSymbolUsages(wiki, 'rs/src/sim/food.rs', 'Store::rot');
  assert.deepEqual(r.usages.map(u => [u.path, u.line, u.inside, u.confirmed]), [
    ['rs/src/sim/eat.rs', 3, 'eat', true],
    ['rs/src/other.rs', 2, 'spoil', false],
  ], '이름이 같은 다른 정의(Thing::rot의 정의 줄)는 쓰인 곳이 아니다');
  const calls = await getSymbolCalls(wiki, 'rs/src/sim/eat.rs', 'eat');
  assert.deepEqual(calls.calls.map(c => [c.name, c.targets.map(x => `${x.path}#${x.symbol}`)]), [
    ['Store', ['rs/src/sim/food.rs#Store']],
    ['rot', ['rs/src/sim/food.rs#Store::rot']],
  ]);
});

test('wiki_refs 글은 확인된 부르는 쪽과 이름만 같은 쪽을 나누고, 이름만 주면 하나일 때 바로, 여럿이면 후보를 준다', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src/use.js'), "export function go() {\n  return hashPassword('x');\n}\n");
  await updateCodeIndex(wiki);
  const text = await getSymbolRefs(wiki, 'hashPassword', { source: 'test' });
  assert.match(text, /src\/util\/helpers\.ts#hashPassword/);
  const sure = text.indexOf('src/auth/service.ts#AuthService.login');
  const loose = text.indexOf('src/use.js#go');
  assert.ok(sure > 0 && loose > sure, '확인된 쪽이 먼저, 이름만 같은 쪽이 뒤');
  assert.doesNotMatch(text, /return hashPassword/, '줄 코드는 싣지 않는다');
  const login = await getSymbolRefs(wiki, 'src/auth/service.ts#AuthService.login', { source: 'test' });
  assert.match(login, /hashPassword → src\/util\/helpers\.ts#hashPassword/);
  writeFileSync(join(root, 'src/other.ts'), "export function hashPassword() {}\n");
  await updateCodeIndex(wiki);
  const many = await getSymbolRefs(wiki, 'hashPassword', { source: 'test' });
  assert.match(many, /src\/other\.ts#hashPassword/);
  assert.match(many, /src\/util\/helpers\.ts#hashPassword/);
  await assert.rejects(getSymbolRefs(wiki, 'src/auth/service.ts', { source: 'test' }), /needSymbol/);
});

test('멤버 심볼은 마지막 이름 조각으로 찾고, 없는 심볼은 찾을 수 없다고 답한다', async () => {
  assert.equal(lastSegment('AuthService.login'), 'login');
  assert.equal(lastSegment('Store::rot'), 'rot');
  const { wiki } = setup();
  await updateCodeIndex(wiki);
  const r = await getSymbolUsages(wiki, 'src/auth/service.ts', 'AuthService.login');
  assert.equal(r.name, 'login');
  await assert.rejects(getSymbolUsages(wiki, 'src/auth/service.ts', 'Nope'), /notFound|Nope/);
});
