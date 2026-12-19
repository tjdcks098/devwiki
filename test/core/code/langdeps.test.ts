import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { getFileDeps, getPackages, getSymbolCalls, getSymbolUsages, updateCodeIndex } from '../../../src/core/api.ts';
import { goModulePath } from '../../../src/core/code/languages/gomod.ts';
import { setupFixtureWiki as setup } from '../../helpers.ts';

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
