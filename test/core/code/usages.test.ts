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

test('데코레이터·속성·template·반환 타입 줄이 앞에 와도 정의의 이름 줄은 쓰인 곳이 아니다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'deco'), { recursive: true });
  writeFileSync(join(root, 'deco/a.py'), '@app.get("/x")\ndef run():\n    return 1\n\ndef go():\n    return run()\n');
  writeFileSync(join(root, 'deco/A.java'), 'class A {\n  @Override\n  public void fire() {}\n}\n');
  writeFileSync(join(root, 'deco/b.cpp'), 'template <typename T>\nT pick(T a) {\n  return a;\n}\nstatic int\ngnu(int a)\n{\n  return gnu(pick(a));\n}\n');
  await updateCodeIndex(wiki);
  const lines = async (path: string, symbol: string) => (await getSymbolUsages(wiki, path, symbol)).usages.map(u => [u.line, u.inside]);
  assert.deepEqual(await lines('deco/a.py', 'run'), [[6, 'go']]);
  assert.deepEqual(await lines('deco/A.java', 'A.fire'), []);
  assert.deepEqual(await lines('deco/b.cpp', 'pick'), [[8, 'gnu']]);
  assert.deepEqual(await lines('deco/b.cpp', 'gnu'), [[8, 'gnu']], '재귀 호출은 남는다');
  const gnu = await getSymbolCalls(wiki, 'deco/b.cpp', 'gnu');
  assert.deepEqual(gnu.calls.map(c => c.name), ['pick']);
});

test('정의 앞의 데코레이터·속성에 적힌 같은 이름은 쓰인 곳이 아니다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'head'), { recursive: true });
  writeFileSync(join(root, 'head/a.py'), 'class Box:\n    @property\n    def size(self):\n        return self._s\n\n    @size.setter\n    def size(self, v):\n        self._s = v\n\n    @log.wrap(name="run")\n    @run.register(run)\n    def run(self):\n        return other.run(run=1)\n\ndef go(b):\n    b.run()\n    return b.size\n');
  writeFileSync(join(root, 'head/Q.cs'), 'class Q {\n  [SetUp]\n  public void SetUp() { }\n  [Case(nameof(Run))]\n  public void Run()\n  {\n    this.Run();\n  }\n  void Go() { Run(); }\n}\n');
  await updateCodeIndex(wiki);
  const lines = async (path: string, symbol: string) => (await getSymbolUsages(wiki, path, symbol)).usages.map(u => u.line);
  assert.deepEqual(await lines('head/a.py', 'Box.size'), [17]);
  assert.deepEqual(await lines('head/a.py', 'Box.run'), [13, 16]);
  assert.deepEqual(await lines('head/Q.cs', 'Q.SetUp'), []);
  assert.deepEqual(await lines('head/Q.cs', 'Q.Run'), [7, 9]);
  assert.deepEqual((await getSymbolCalls(wiki, 'head/Q.cs', 'Q.Run')).calls, [], '속성에 적힌 자기 이름은 부르는 것도 아니다');
});

test('C 함수 안의 호출이 부르는 것과 부르는 쪽에 잡힌다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'c'), { recursive: true });
  writeFileSync(join(root, 'c/ring.h'), 'struct ring { int n; };\nint ring_push(struct ring *r, int v);\n');
  writeFileSync(join(root, 'c/ring.c'), '#include "ring.h"\nstatic int advance(int i)\n{\n    return i + 1;\n}\nint ring_push(struct ring *r, int v)\n{\n    r->n = advance(v);\n    return r->n;\n}\n');
  writeFileSync(join(root, 'c/main.c'), '#include "ring.h"\nint main(void)\n{\n    struct ring r;\n    return ring_push(&r, 1);\n}\n');
  await updateCodeIndex(wiki);
  const push = await getSymbolCalls(wiki, 'c/ring.c', 'ring_push');
  assert.deepEqual(push.calls.filter(c => c.called).map(c => [c.name, c.lines]), [['advance', [8]]]);
  const main = await getSymbolCalls(wiki, 'c/main.c', 'main');
  assert.deepEqual(main.calls.filter(c => c.called).map(c => c.targets.map(x => `${x.path}#${x.symbol}`)), [['c/ring.c#ring_push']], '헤더 원형이 아니라 본문이 있는 정의를 가리킨다');
  const used = await getSymbolUsages(wiki, 'c/ring.h', 'ring_push');
  assert.deepEqual(used.usages.map(u => [u.path, u.line, u.inside, u.confirmed]), [['c/main.c', 5, 'main', true]]);

  writeFileSync(join(root, 'c/list.h'), 'typedef struct list\n{\n    struct list *next;\n    void (*visit)(struct list *);\n} list;\nint list_len(const list *l);\n');
  await updateCodeIndex(wiki);
  assert.deepEqual((await getSymbolUsages(wiki, 'c/list.h', 'list')).usages.map(u => u.line), [3, 4, 6], 'typedef가 두 번 적은 이름만 정의이고, 구조체 안에서 자기를 가리킨 줄은 쓰인 곳이다');
});

test('C#: 생성 호출은 생성자가 있어도 클래스 하나로 세고, 생성자·프로퍼티 안의 호출은 그 심볼이 부르는 것이다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'shop'), { recursive: true });
  writeFileSync(join(root, 'shop/Order.cs'), 'namespace Shop;\nclass Order {\n    public Order(int n)\n    {\n        Check(n);\n    }\n    static void Check(int n) {}\n}\nenum State { Draft }\n');
  writeFileSync(join(root, 'shop/Desk.cs'), 'namespace Shop;\nclass Desk {\n    State Now\n    {\n        get { return Read(); }\n    }\n    State Read() => State.Draft;\n    Order Open() => new Order(1);\n}\n');
  await updateCodeIndex(wiki);
  const targets = async (path: string, symbol: string) => (await getSymbolCalls(wiki, path, symbol)).calls.map(c => c.targets.map(t => `${t.path}#${t.symbol}`));
  assert.deepEqual(await targets('shop/Desk.cs', 'Desk.Open'), [['shop/Order.cs#Order']]);
  assert.deepEqual(await targets('shop/Order.cs', 'Order.Order'), [['shop/Order.cs#Order.Check']]);
  assert.deepEqual(await targets('shop/Desk.cs', 'Desk.Now'), [['shop/Order.cs#State'], ['shop/Desk.cs#Desk.Read']]);
  assert.deepEqual((await getSymbolUsages(wiki, 'shop/Order.cs', 'Order.Check')).usages.map(u => u.inside), ['Order.Order']);

  writeFileSync(join(root, 'shop/Cart.cs'), 'namespace Shop;\nclass Cart {\n    public class Line {\n        public Line(int n) {}\n    }\n}\nclass Till {\n    object Make() => new Cart.Line(1);\n}\n');
  await updateCodeIndex(wiki);
  assert.deepEqual((await targets('shop/Cart.cs', 'Till.Make')).flat().sort(), ['shop/Cart.cs#Cart', 'shop/Cart.cs#Cart.Line'], '클래스 안의 클래스도 생성자와 합쳐 하나로 센다');

  writeFileSync(join(root, 'shop/Node.cs'), 'namespace Shop;\nclass Node {\n    Node next;\n    public Node(int n)\n    {\n        if (n > 0) next = new Node(n - 1);\n    }\n}\n');
  await updateCodeIndex(wiki);
  assert.deepEqual((await getSymbolUsages(wiki, 'shop/Node.cs', 'Node')).usages.map(u => u.line), [3, 6], '생성자의 이름은 클래스를 쓰는 것이 아니지만, 생성자 본문의 생성 호출은 그렇다');
  assert.deepEqual(await targets('shop/Node.cs', 'Node.Node'), [['shop/Node.cs#Node']]);

  writeFileSync(join(root, 'shop/Pipe.cs'), 'namespace Shop;\nclass Pipe {\n    public int Line => 3;\n}\n');
  await updateCodeIndex(wiki);
  assert.deepEqual(await targets('shop/Cart.cs', 'Cart.Line'), [], '생성자의 이름은 이름이 같은 남의 멤버를 부르는 것이 아니다');
});

test('심볼을 읽지 못하는 파일(.vue·.svelte·.ipynb)에 이름이 있으면 모두 찾은 것처럼 답하지 않고 알린다', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src/client.ts'), 'export function fetchIt() {\n  return 1;\n}\nexport function again() {\n  return fetchIt();\n}\n');
  writeFileSync(join(root, 'src/App.vue'), "<script setup lang=\"ts\">\nimport { fetchIt } from './client';\n</script>\n<template><button @click=\"fetchIt()\">x</button></template>\n");
  writeFileSync(join(root, 'src/Other.svelte'), '<script>\n  let prefetchIt = 1;\n</script>\n');
  writeFileSync(join(root, 'src/model.py'), 'def fetchIt():\n    return 1\n');
  writeFileSync(join(root, 'src/try.ipynb'), '{"cells": [{"source": ["fetchIt()"]}]}\n');
  writeFileSync(join(root, 'src/notes.md'), 'fetchIt\n');
  await updateCodeIndex(wiki);
  assert.deepEqual((await getSymbolUsages(wiki, 'src/client.ts', 'fetchIt')).unread, ['src/App.vue'], '낱말로 적힌 것만, 이 언어를 부를 수 있는 파일만');
  assert.deepEqual((await getSymbolUsages(wiki, 'src/model.py', 'fetchIt')).unread, ['src/try.ipynb']);
  assert.match(await getSymbolRefs(wiki, 'src/client.ts#fetchIt', { source: 'test' }), /1 file\(s\) whose symbols are not read.*src\/App\.vue/);
  assert.doesNotMatch(await getSymbolRefs(wiki, 'src/client.ts#again', { source: 'test' }), /not read/);
});
