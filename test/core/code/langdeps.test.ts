import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { getCallNeighbors, getFileDeps, getPackages, getSymbolCalls, getSymbolRefs, getSymbolUsages, updateCodeIndex } from '../../../src/core/api.ts';
import { goModulePath } from '../../../src/core/code/languages/gomod.ts';
import { setupFixtureWiki as setup } from '../../helpers.ts';

type CallSide = Awaited<ReturnType<typeof getCallNeighbors>>['callers'];
/** 이름과 실선 여부 */
const drawn = (links: CallSide) => links.map(c => [c.node.symbol, c.confirmed]).sort();

function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

test('Go: go.mod 모듈 경로로 import를 그 디렉터리의 파일 전부로 풀고, 같은 디렉터리 파일의 쓰임은 확인된 것이다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'svc/go.mod': '// comment\nmodule "example.com/svc" // trailing\n\ngo 1.22\n',
    'svc/store/store.go': 'package store\n\nfunc Open() int { return helper() }\n',
    'svc/store/util.go': 'package store\n\nfunc helper() int { return 1 }\n',
    'svc/store/store_test.go': 'package store\n\nfunc TestOpen() { Open() }\n',
    'svc/main.go': 'package main\n\nimport (\n\t"fmt"\n\t"example.com/svc/store"\n)\n\nfunc main() { fmt.Println(store.Open()) }\n',
  });
  await updateCodeIndex(wiki);
  const main = await getFileDeps(wiki, 'svc/main.go');
  assert.deepEqual(main.uses, [{ path: 'svc/store/store.go', lines: [5] }, { path: 'svc/store/util.go', lines: [5] }], '_test.go는 import 대상이 아니다');
  assert.deepEqual(main.external, [{ spec: 'fmt', lines: [4] }]);
  const util = await getFileDeps(wiki, 'svc/store/util.go');
  assert.deepEqual(util.usedBy, [{ path: 'svc/main.go', lines: [5] }]);

  const usages = await getSymbolUsages(wiki, 'svc/store/store.go', 'Open');
  assert.deepEqual(usages.usages.map(u => [u.path, u.confirmed]), [['svc/main.go', true], ['svc/store/store_test.go', true]], '같은 디렉터리(같은 패키지)는 import 없이 쓴다');
  const calls = await getSymbolCalls(wiki, 'svc/store/store.go', 'Open');
  assert.deepEqual(calls.calls.map(c => [c.name, c.targets.map(t => t.path)]), [['helper', ['svc/store/util.go']]], '같은 패키지 다른 파일의 함수를 찾는다');

  const pkgs = await getPackages(wiki);
  const svc = pkgs.packages.find(p => p.ecosystem === 'go');
  assert.equal(svc?.name, 'example.com/svc');
  assert.equal(svc?.dir, 'svc');
  assert.equal(goModulePath('module x/y\n'), 'x/y');
  assert.equal(goModulePath('go 1.22\n'), null);
});

test('Java·Kotlin: 선언한 package로 import를 풀고(경로와 달라도), 와일드카드는 package 파일 전부, 서로 import하며 같은 package는 확인된 것이다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'app/src/Main.java': 'package com.ex.app;\n\nimport com.ex.util.Helper;\nimport com.ex.model.*;\nimport static com.ex.util.Helper.run;\nimport java.util.List;\n\npublic class Main { void go() { Helper.run(); new Sibling(); } }\n',
    'app/src/Sibling.java': 'package com.ex.app;\n\nclass Sibling {}\n',
    'lib/Helper.java': 'package com.ex.util;\n\npublic class Helper { public static void run() {} }\n',
    'lib/Other.java': 'package com.ex.util;\n\nclass Other {}\n',
    'model/a/User.kt': 'package com.ex.model\n\nimport com.ex.util.Helper\n\nclass User {\n    fun go() = Helper.run()\n}\n',
    'model/b/Item.kt': 'package com.ex.model\n\nclass Item\n',
  });
  await updateCodeIndex(wiki);
  const main = await getFileDeps(wiki, 'app/src/Main.java');
  assert.deepEqual(
    main.uses,
    [
      { path: 'lib/Helper.java', lines: [3, 5] },
      { path: 'model/a/User.kt', lines: [4] },
      { path: 'model/b/Item.kt', lines: [4] },
    ],
    '타입을 지목한 import는 그 타입을 정의한 파일, 와일드카드는 package 파일 전부(Kotlin 포함)',
  );
  assert.deepEqual(main.external, [{ spec: 'java.util.List', lines: [6] }]);
  const user = await getFileDeps(wiki, 'model/a/User.kt');
  assert.deepEqual(user.uses, [{ path: 'lib/Helper.java', lines: [3] }], 'Kotlin이 Java 클래스를 import한다');

  const usages = await getSymbolUsages(wiki, 'app/src/Sibling.java', 'Sibling');
  assert.deepEqual(usages.usages.map(u => [u.path, u.confirmed]), [['app/src/Main.java', true]], '같은 package는 import 없이 쓴다');
});

test('Java·Kotlin: package는 저장소 것이지만 정의한 파일이 없는 import는 저장소 밖이고, 일부만 읽힌 파일이 있으면 그 파일로 둔다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'a/Status.java': 'package com.ex;\n\npublic enum Status { A }\n',
    'a/Other.java': 'package com.ex;\n\nclass Other {}\n',
    'a/string-ext.kt': 'package com.ex\n\nfun String.cut() = this\n',
    'a/Text.kt': '@file:JvmName("StringUtils")\n\npackage com.ex\n\nfun shorten(s: String) = s\n',
    'b/Use.java': 'package com.app;\n\nimport com.ex.Status;\nimport com.ex.R;\nimport com.ex.lib.Tool;\nimport static com.ex.String_extKt.cut;\nimport com.ex.StringUtils;\n\nclass Use { Status s; void go() { StringUtils.shorten("a"); } }\n',
    // 닫지 않은 when이 뒤 선언을 삼킨다
    'c/Broken.kt': 'package com.cut\n\nfun a(x: Any) = when (x) {\n    is A\n\nclass Later {\n    fun go() = 1\n}\n',
    'c/Fine.kt': 'package com.cut\n\nclass Fine\n',
    'b/Late.java': 'package com.app;\n\nimport com.cut.Later;\n\nclass Late {}\n',
  });
  await updateCodeIndex(wiki);
  const use = await getFileDeps(wiki, 'b/Use.java');
  assert.deepEqual(use.uses, [{ path: 'a/Status.java', lines: [3] }, { path: 'a/string-ext.kt', lines: [6] }, { path: 'a/Text.kt', lines: [7] }]);
  assert.deepEqual(use.external.map(e => e.spec), ['com.ex.lib.Tool', 'com.ex.R']);
  assert.deepEqual((await getSymbolUsages(wiki, 'a/Text.kt', 'shorten')).usages.map(u => [u.path, u.confirmed]), [['b/Use.java', true]], '@file:JvmName 이름으로 import한 것도 확인된 것이다');
  assert.deepEqual((await getFileDeps(wiki, 'b/Late.java')).uses, [{ path: 'c/Broken.kt', lines: [3] }]);
});

test('Java·Kotlin: 맨 이름은 자기 타입의 멤버다: 클래스마다 둔 같은 이름의 상수·메서드가 서로 이어지지 않는다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'a/Game.java': 'package a;\n\nclass Game {\n  static final int PORT_NO = 1;\n  void open() { bind(PORT_NO); init(); this.init(); }\n  void init() {}\n  void other() { use(Splash.PORT_NO); }\n  Runnable lazy() { return new Task() { public void run() { init(); use(PORT_NO); } }; }\n}\n',
    'a/Splash.java': 'package a;\n\nclass Splash {\n  static final int PORT_NO = 2;\n  void open() { bind(PORT_NO); init(); }\n  void init() {}\n}\n',
    'a/State.java': 'package a;\n\nenum State {\n  PORT_NO;\n  int code() { return PORT_NO.ordinal(); }\n}\n',
    'k/A.kt': 'package k\n\nprivate const val TAG_NAME = "a"\n\nclass A {\n    fun go() { log(TAG_NAME); start() }\n    fun with(b: B) { b.apply { start() } }\n    fun start() {}\n}\n',
    'k/B.kt': 'package k\n\nprivate const val TAG_NAME = "b"\n\nclass B {\n    fun start() { log(TAG_NAME) }\n}\n',
  });
  await updateCodeIndex(wiki);
  const near = (path: string, symbol: string) => getCallNeighbors(wiki, path, symbol);
  const open = await near('a/Game.java', 'Game.open');
  assert.deepEqual(open.callees.map(c => [c.node.symbol, c.node.path, c.confirmed]).sort(), [['Game.PORT_NO', 'a/Game.java', true], ['Game.init', 'a/Game.java', true]]);
  assert.deepEqual(drawn((await near('a/Splash.java', 'Splash.PORT_NO')).callers), [['Game.lazy', false], ['Game.open', false], ['Game.other', true], ['Splash.open', true], ['State', false], ['State.code', false]], 'Splash.PORT_NO로 적은 것만 남의 상수다');
  assert.deepEqual(drawn((await near('a/Splash.java', 'Splash.init')).callers), [['Game.lazy', true], ['Game.open', false], ['Splash.open', true]], '익명 클래스 안의 호출은 그 부모의 메서드일 수 있어 가리지 않는다');
  assert.deepEqual((await near('a/State.java', 'State.code')).callees, [], '자기 enum 값은 색인에 없어도 남의 상수가 아니다');
  assert.deepEqual(drawn((await near('k/B.kt', 'TAG_NAME')).callers), [['A.go', false], ['B.start', true]], '파일마다 둔 private const');
  assert.deepEqual(drawn((await near('k/B.kt', 'B.start')).callers), [['A.go', false], ['A.with', true]], '람다 안의 호출은 수신 객체의 것일 수 있다');
});

test('Kotlin: 자기 멤버여도 인자 수가 맞지 않는 호출은 바깥 함수의 것으로 남긴다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'k/Vm.kt': 'package k\n\nclass Vm {\n    fun load(id: Int): Int {\n        return load(id, 3)\n    }\n\n    fun fmt(s: String, n: Int = 1, end: (Int) -> Int = { it }) {}\n    fun all(vararg n: Int) {}\n\n    fun own() {\n        fmt("a")\n        this.fmt("a", 2) { it }\n        all(1, 2, 3)\n    }\n\n    fun other() {\n        fmt()\n    }\n}\n',
    'k/Top.kt': 'package k\n\nfun load(id: Int, n: Int) = id + n\nfun fmt() {}\nfun all(n: Int) {}\n',
  });
  await updateCodeIndex(wiki);
  const near = (path: string, symbol: string) => getCallNeighbors(wiki, path, symbol);
  assert.deepEqual((await near('k/Vm.kt', 'Vm.load')).callees.map(c => [c.node.path, c.confirmed]), [['k/Top.kt', true]]);
  assert.deepEqual(drawn((await near('k/Top.kt', 'load')).callers), [['Vm.load', true]]);
  assert.deepEqual(drawn((await near('k/Vm.kt', 'Vm.own')).callees), [['Vm.all', true], ['Vm.fmt', true]], '기본값·vararg·끝 람다를 센다');
  assert.deepEqual(drawn((await near('k/Top.kt', 'fmt')).callers), [['Vm.other', true], ['Vm.own', false]]);
});

test('Go: 쓰인 자리의 문법으로 가른다: 다른 패키지 이름이 붙은 것과 _test.go의 것은 잇지 않고, 운영체제별 정의는 하나로 본다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'go.mod': 'module ex.com/m\n',
    's/s.go': 'package s\n\nimport "errors"\n\ntype Store struct{ box int }\n\nfunc New() *Store { return nil }\n\nfunc (s *Store) Read() {}\n\nfunc open(s *Store) error {\n\t_, err := mem()\n\ts.Send()\n\tif err != nil || s.box > 0 {\n\t\treturn errors.New("x")\n\t}\n\tNew().Read()\n\treturn nil\n}\n\nfunc fail() error { return errors.New("y") }\n',
    's/mem_linux.go': 'package s\n\nfunc mem() (int, error) { return 1, nil }\n',
    's/mem_windows.go': 'package s\n\nfunc mem() (int, error) { return 2, nil }\n',
    's/s_test.go': 'package s\n\ntype fake struct{}\n\nfunc (f *fake) Send() {}\n\nfunc check() { open(nil) }\n',
    's/box.go': 'package s\n\nfunc box[K comparable, V any](n int) map[K]V { return nil }\n\nfunc useBox() { box[string, *Store](3) }\n',
  });
  await updateCodeIndex(wiki);
  const graph = await getCallNeighbors(wiki, 's/s.go', 'open');
  assert.deepEqual(graph.callees.filter(c => c.node.callable).map(c => [c.node.symbol, c.node.path, c.confirmed]).sort(), [['New', 's/s.go', true], ['Store.Read', 's/s.go', true], ['mem', 's/mem_linux.go', true], ['mem', 's/mem_windows.go', true]]);
  assert.deepEqual(drawn(graph.callers), [['check', true]], '시험은 시험 아닌 파일의 것을 쓴다');
  assert.deepEqual(drawn((await getCallNeighbors(wiki, 's/box.go', 'box')).callers), [['open', false], ['useBox', true]], '타입 인자를 적은 호출은 부르는 것이고, 필드 s.box는 아니다. 필드를 선언한 자리는 쓴 것이 아니다');
  assert.deepEqual(drawn((await getCallNeighbors(wiki, 's/s.go', 'New')).callers), [['fail', false], ['open', true]], 'errors.New는 이 패키지의 New가 아니다');
  const refs = await getSymbolRefs(wiki, 's/s.go#New', { source: 'test', refresh: false });
  assert.match(await getSymbolRefs(wiki, 's/s.go#open', { source: 'test', refresh: false }), /visible without an import[^]*mem → s\/mem_linux\.go#mem/, '같은 파일도 import한 파일도 아닌 곳의 심볼이다');
  assert.match(refs, /1 confirmed[^]*s\/s\.go#open[^]*Same name only[^]*s\/s\.go#fail/i, '한 함수에 두 꼴이 섞이면 확인된 쪽에 둔다');
  write(root, { 's/many.go': `package s\n\nimport "errors"\n\n${Array.from({ length: 45 }, (_, i) => `func e${i}() error { return errors.New("e") }\n`).join('\n')}\nfunc last() { New() }\n` });
  await updateCodeIndex(wiki);
  assert.match(await getSymbolRefs(wiki, 's/s.go#New', { source: 'test', refresh: false }), /many\.go#last/, '이름만 같은 자리가 많아도 확인된 쪽이 한도에서 밀리지 않는다');
});

test('Go: 디렉터리와 이름이 다른 패키지, 외부 시험 패키지가 쓰는 export_test.go는 그대로 잇고, 시험과 아닌 파일의 같은 이름은 하나로 보지 않는다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'go.mod': 'module ex.com/m\n',
    'app/a.go': 'package app\n\nimport "ex.com/m/store-v2"\n\nfunc Run() { store.New() }\n',
    'store-v2/s.go': 'package store\n\nfunc New() int { return 1 }\n\nfunc reset() {}\n\nfunc work() { help() }\n\nfunc help() {}\n',
    'store-v2/export_test.go': 'package store\n\nfunc ResetForTest() { reset() }\n',
    'store-v2/x_test.go': 'package store_test\n\nimport "ex.com/m/store-v2"\n\nfunc help() {}\n\nfunc check() {\n\tstore.ResetForTest()\n\thelp()\n}\n',
    'store-v2/y_test.go': 'package store_test\n\nfunc other() {\n\thelp()\n\tfake()\n}\n',
    'store-v2/in_test.go': 'package store\n\nfunc fake() {}\n\nfunc inside() { fake() }\n',
    'store-v2/z_test.go': 'package store_test\n\nfunc fake() {}\n',
  });
  await updateCodeIndex(wiki);
  const near = (path: string, symbol: string) => getCallNeighbors(wiki, path, symbol);
  assert.deepEqual(drawn((await near('app/a.go', 'Run')).callees), [['New', true]]);
  assert.deepEqual(drawn((await near('store-v2/s.go', 'New')).callers), [['Run', true]]);
  assert.deepEqual(drawn((await near('store-v2/export_test.go', 'ResetForTest')).callers), [['check', true]]);
  assert.deepEqual((await near('store-v2/x_test.go', 'check')).callees.map(c => [c.node.symbol, c.node.path, c.confirmed]).sort(), [['ResetForTest', 'store-v2/export_test.go', true], ['help', 'store-v2/x_test.go', true]], '스스로 정의한 이름은 그 파일의 것이다');
  assert.deepEqual(drawn((await near('store-v2/y_test.go', 'other')).callees), [['fake', false], ['fake', false], ['help', false], ['help', false]], '어느 help인지 이름만으로는 모른다. p와 p_test의 fake도 한 심볼이 아니다');
  assert.deepEqual((await near('store-v2/in_test.go', 'inside')).callees.map(c => [c.node.path, c.confirmed]), [['store-v2/in_test.go', true]]);
  assert.deepEqual((await near('store-v2/s.go', 'work')).callees.map(c => [c.node.path, c.confirmed]), [['store-v2/s.go', true]]);
});

test('Go: 타입과 이름이 같은 메서드(Error.Error)는 생성자가 아니다: 어느 쪽인지 모르는 자리에서 타입 하나로 합치지 않는다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'go.mod': 'module ex.com/m\n',
    'er/err.go': 'package er\n\ntype Error struct{ msg string }\n\nfunc (e *Error) Error() string { return e.msg }\n\nfunc New(m string) *Error { return &Error{m} }\n',
    'er/last.go': 'package er\n\nvar last = New("x")\n',
    'er/show.go': 'package er\n\nfunc show() string { return last.Error() }\n\nfunc chain() string { return New("a").Error() }\n',
  });
  await updateCodeIndex(wiki);
  const callees = async (symbol: string) => drawn((await getCallNeighbors(wiki, 'er/show.go', symbol)).callees.filter(c => c.node.callable));
  assert.deepEqual(await callees('show'), [['Error.Error', false]], 'last가 다른 파일의 변수인지 패키지인지는 파일만 보고 모른다. 그래도 메서드는 남는다');
  assert.deepEqual(await callees('chain'), [['Error.Error', true], ['New', true]]);
});

test('C#: using을 선언한 namespace의 파일로 풀고, using static·별칭은 그 타입을 정의한 파일이다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'Core/Models.cs': 'namespace Shop.Core\n{\n    public class Order {}\n    public class Line {}\n}\n',
    'Core/Util.cs': 'namespace Shop.Core;\n\npublic static class Util {}\n',
    'Web/Api.cs': 'using System;\nusing Shop.Core;\nusing static Shop.Core.Util;\nusing L = Shop.Core.Line;\n\nnamespace Shop.Web;\n\nclass Api {}\n',
  });
  await updateCodeIndex(wiki);
  const api = await getFileDeps(wiki, 'Web/Api.cs');
  assert.deepEqual(api.uses, [
    { path: 'Core/Models.cs', lines: [2, 4] },
    { path: 'Core/Util.cs', lines: [2, 3] },
  ]);
  assert.deepEqual(api.external, [{ spec: 'System', lines: [1] }]);
});

test('C#: 바깥 namespace의 타입은 using 없이 쓴다. 안쪽 namespace의 것은 바깥에서 확인되지 않는다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'Core/Cart.cs': 'namespace Shop.Core;\npublic class Cart {\n    public void Add() {}\n    void Peek() { Probe.Look(); }\n}\n',
    'Tests/CartTests.cs': 'namespace Shop.Core.Tests;\npublic class CartTests {\n    public void Adds() {\n        new Cart().Add();\n    }\n}\npublic static class Probe {\n    public static void Look() {}\n}\n',
    'Other/Desk.cs': 'namespace Other;\nclass Desk {\n    void Open() { new Cart().Add(); }\n}\n',
  });
  await updateCodeIndex(wiki);
  const add = await getSymbolUsages(wiki, 'Core/Cart.cs', 'Cart.Add');
  assert.deepEqual(add.usages.map(u => [u.path, u.inside, u.confirmed]), [['Tests/CartTests.cs', 'CartTests.Adds', true], ['Other/Desk.cs', 'Desk.Open', false]]);
  const adds = await getSymbolCalls(wiki, 'Tests/CartTests.cs', 'CartTests.Adds');
  assert.deepEqual(adds.calls.map(c => c.targets.map(t => `${t.path}#${t.symbol}`)), [['Core/Cart.cs#Cart.Add'], ['Core/Cart.cs#Cart']]);
  assert.deepEqual((await getSymbolUsages(wiki, 'Tests/CartTests.cs', 'Probe.Look')).usages.map(u => u.confirmed), [false]);
});

test('C·C++: 한 다리 건너 include한 헤더의 이름도 확인되고, 바로 include한 헤더에 같은 이름이 있으면 그것만 본다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'c/base.h': 'int base_open(void);\nint reset(int hard);\n',
    'c/base.c': '#include "base.h"\nint base_open(void)\n{\n    return 1;\n}\n',
    'c/all.h': '#include "base.h"\nint all_init(void);\nint reset(void);\n',
    'c/main.c': '#include "all.h"\nint main(void)\n{\n    reset();\n    return base_open();\n}\n',
  });
  await updateCodeIndex(wiki);
  const main = await getSymbolCalls(wiki, 'c/main.c', 'main');
  assert.deepEqual(main.calls.map(c => c.targets.map(t => `${t.path}#${t.symbol}`)), [['c/all.h#reset'], ['c/base.c#base_open']]);
  assert.deepEqual((await getSymbolUsages(wiki, 'c/base.c', 'base_open')).usages.filter(u => u.path === 'c/main.c').map(u => u.confirmed), [true]);
});

test('건너 보이는 클래스의 멤버는 그 클래스 이름이 쓰는 파일에 있을 때만 확인된다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'c/bag.hpp': '#pragma once\nclass Bag {\npublic:\n  int size() const;\n  int size_;\n};\n',
    'c/all.hpp': '#pragma once\n#include "bag.hpp"\n#include <vector>\n',
    'c/list.cpp': '#include "all.hpp"\nint list(const std::vector<int> &v) {\n  return v.size();\n}\n',
    'c/shop.cpp': '#include "all.hpp"\nint shop(const Bag &b) {\n  return b.size();\n}\n',
    'Core/Cart.cs': 'namespace Shop.Core;\npublic class Cart {\n    public int Count() => 1;\n}\n',
    'Tests/A.cs': 'namespace Shop.Core.Tests;\nclass A {\n    int Run(Cart c) => c.Count();\n    int List(string s) => s.Length;\n}\n',
    'Tests/B.cs': 'namespace Shop.Core.Tests;\nclass B {\n    int Run(int[] c) => c.Count();\n}\n',
  });
  await updateCodeIndex(wiki);
  const usages = async (path: string, symbol: string) => (await getSymbolUsages(wiki, path, symbol)).usages.map(u => [u.path, u.confirmed]);
  assert.deepEqual(await usages('c/bag.hpp', 'Bag.size'), [['c/shop.cpp', true], ['c/list.cpp', false]]);
  assert.deepEqual(await usages('Core/Cart.cs', 'Cart.Count'), [['Tests/A.cs', true], ['Tests/B.cs', false]]);
  const calls = async (path: string, symbol: string) => (await getSymbolCalls(wiki, path, symbol)).calls.flatMap(c => c.targets.map(t => t.symbol));
  assert.deepEqual(await calls('c/list.cpp', 'list'), []);
  assert.deepEqual(await calls('c/shop.cpp', 'shop'), ['Bag', 'Bag.size']);
  assert.deepEqual(await calls('Tests/B.cs', 'B.Run'), []);
});

test('C·C++: #include를 이 파일 기준 경로, 그다음 경로 꼬리가 맞는 파일로 풀고, 여럿이면 가까운 것을 고른다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'native/src/main.c': '#include "util.h"\n#include <stdio.h>\n#include <core/api.hpp>\n#include "config.h"\n#include "../include/shared.h"\nint main(void) { return 0; }\n',
    'native/src/util.h': 'int util(void);\n',
    'native/include/core/api.hpp': 'class Api {};\n',
    'native/include/shared.h': 'int shared;\n',
    'native/src/config.h': 'int a;\n',
    'other/config.h': 'int b;\n',
    'x/dup.h': '',
    'y/dup.h': '',
    'z/uses.cpp': '#include "dup.h"\n',
  });
  await updateCodeIndex(wiki);
  const main = await getFileDeps(wiki, 'native/src/main.c');
  assert.deepEqual(main.uses, [
    { path: 'native/include/core/api.hpp', lines: [3] },
    { path: 'native/include/shared.h', lines: [5] },
    { path: 'native/src/config.h', lines: [4] },
    { path: 'native/src/util.h', lines: [1] },
  ]);
  assert.deepEqual(main.external, [{ spec: '<stdio.h>', lines: [2] }]);
  const uses = await getFileDeps(wiki, 'z/uses.cpp');
  assert.deepEqual(uses.external, [{ spec: 'dup.h', lines: [1] }], '똑같이 먼 후보가 둘이면 고르지 않는다');
  const util = await getFileDeps(wiki, 'native/src/util.h');
  assert.deepEqual(util.usedBy, [{ path: 'native/src/main.c', lines: [1] }], 'C 파일이 C++로 읽는 헤더를 include한다 (같은 묶음)');
});
