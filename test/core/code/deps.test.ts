import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { getDirDeps, getDirGraph, getDirGraphFiles, getFileDeps, updateCodeIndex, writeIntentDoc } from '../../../src/core/api.ts';
import { dirAtDepth } from '../../../src/core/code/deps.ts';
import { expandUseTree, resolveRustPath } from '../../../src/core/code/languages/rust.ts';
import { resolvePythonModule } from '../../../src/core/code/languages/python.ts';
import { setupFixtureWiki as setup } from '../../helpers.ts';

test('TS: 상대 경로 import를 파일로 풀고, 패키지는 외부로, 이 파일을 쓰는 파일을 줄과 함께 준다', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src/use.js'), "const h = require('./util/helpers');\nexport { hashPassword } from './util/helpers.js';\n");
  await updateCodeIndex(wiki);
  const service = await getFileDeps(wiki, 'src/auth/service.ts');
  assert.ok(service.supported);
  assert.deepEqual(service.uses, [{ path: 'src/util/helpers.ts', lines: [1] }]);
  const helpers = await getFileDeps(wiki, 'src/util/helpers.ts');
  assert.deepEqual(helpers.usedBy, [{ path: 'src/auth/service.ts', lines: [1] }, { path: 'src/use.js', lines: [1, 2] }], 'require와 .js로 적은 ESM 경로도 푼다');
  await assert.rejects(getFileDeps(wiki, 'src/nope.ts'), /notFound|nope/);
});

test('파일 의존은 상대 파일을 설명하는 주제의 제목을 함께 준다: 결정만 걸린 파일은 빠진다', async () => {
  const { wiki } = setup();
  writeIntentDoc(wiki, { type: 'topic', title: '비밀번호 도구', body: '본문.', covers: ['src/util/helpers.ts'] });
  writeIntentDoc(wiki, { type: 'decision', title: '로그인 규칙', body: '## 결정\n\n본문.', covers: ['src/auth/service.ts'] });
  await updateCodeIndex(wiki);
  assert.deepEqual((await getFileDeps(wiki, 'src/auth/service.ts')).about, { 'src/util/helpers.ts': ['비밀번호 도구'] });
  assert.deepEqual((await getFileDeps(wiki, 'src/util/helpers.ts')).about, {});
});

test('Rust: use 트리를 펴서 모듈 파일로 풀고, 인라인 mod tests의 super는 이 파일이다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'rs/src/sim'), { recursive: true });
  writeFileSync(join(root, 'rs/src/main.rs'), 'mod sim;\nuse bevy::prelude::*;\nfn main() {}\n');
  writeFileSync(join(root, 'rs/src/sim/mod.rs'), 'pub mod food;\nmod util;\npub use food::Store;\n');
  writeFileSync(join(root, 'rs/src/sim/util.rs'), 'pub fn f() {}\n');
  writeFileSync(
    join(root, 'rs/src/sim/food.rs'),
    'use crate::sim::{util::f, Store as S};\nuse super::util;\npub struct Store;\n#[cfg(test)]\nmod tests {\n    use super::*;\n    use super::super::util::f;\n}\n',
  );
  await updateCodeIndex(wiki);
  const food = await getFileDeps(wiki, 'rs/src/sim/food.rs');
  assert.deepEqual(food.uses, [{ path: 'rs/src/sim/mod.rs', lines: [1] }, { path: 'rs/src/sim/util.rs', lines: [1, 2, 7] }], 'mod tests 안의 super::*는 이 파일이라 빠지고, super::super는 한 단계 위다');
  const mod = await getFileDeps(wiki, 'rs/src/sim/mod.rs');
  assert.deepEqual(mod.uses, [{ path: 'rs/src/sim/food.rs', lines: [1, 3] }, { path: 'rs/src/sim/util.rs', lines: [2] }]);
  assert.deepEqual(mod.usedBy, [{ path: 'rs/src/main.rs', lines: [1] }, { path: 'rs/src/sim/food.rs', lines: [1] }]);
  const main = await getFileDeps(wiki, 'rs/src/main.rs');
  assert.deepEqual(main.external, [{ spec: 'bevy::prelude::*', lines: [2] }]);
});

test('Rust use 트리 펴기와 경로 풀기', () => {
  assert.deepEqual(expandUseTree('crate::a::{b::{C, d}, e as f, self}'), ['crate::a::b::C', 'crate::a::b::d', 'crate::a::e', 'crate::a']);
  const files = new Set(['src/main.rs', 'src/a.rs', 'src/a/b/mod.rs']);
  const has = (p: string) => files.has(p);
  assert.equal(resolveRustPath('src/a.rs', 'crate::a::b::C', has), 'src/a/b/mod.rs');
  assert.equal(resolveRustPath('src/a/b/mod.rs', 'super::Thing', has), 'src/a.rs');
  assert.equal(resolveRustPath('src/a.rs', 'crate::Root', has), 'src/main.rs');
  assert.equal(resolveRustPath('src/a.rs', 'std::fmt', has), null);
});

test('디렉터리 의존 요약: 밖으로 나가는·밖에서 오는 연결만 상대 디렉터리별로 센다', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src/util/more.ts'), "import { hashPassword } from './helpers';\nexport const x = hashPassword('a');\n");
  await updateCodeIndex(wiki);
  const util = await getDirDeps(wiki, 'src/util');
  assert.deepEqual(util.uses, [], '안끼리(more → helpers)는 세지 않는다');
  assert.deepEqual(util.usedBy, [{ dir: 'src/auth', files: 1, links: 1 }]);
  const auth = await getDirDeps(wiki, 'src/auth');
  assert.deepEqual(auth.uses, [{ dir: 'src/util', files: 1, links: 1 }]);
  assert.ok(auth.scanned >= 5);
  // 파일 수는 두 방향 모두 쓰는 쪽을 센다. 구조 탭의 의존 표와 같은 뜻이다
  writeFileSync(join(root, 'src/auth/extra.ts'), "import { hashPassword } from '../util/helpers';\nexport const e = hashPassword('b');\n");
  await updateCodeIndex(wiki);
  assert.deepEqual((await getDirDeps(wiki, 'src/auth')).uses, [{ dir: 'src/util', files: 2, links: 2 }]);
  assert.deepEqual((await getDirDeps(wiki, 'src/util')).usedBy, [{ dir: 'src/auth', files: 2, links: 2 }]);
  await assert.rejects(getDirDeps(wiki, 'nope'), /notFound|nope/);
});

test('디렉터리 의존 그래프: 깊이로 묶고, 같은 묶음 안 연결은 빼며, 깊이는 1~4로 자른다', async () => {
  const { wiki } = setup();
  await updateCodeIndex(wiki);
  assert.equal(dirAtDepth('src/a/b/c.ts', 2), 'src/a');
  assert.equal(dirAtDepth('src/c.ts', 2), 'src');
  assert.equal(dirAtDepth('README.md', 2), '');
  const two = await getDirGraph(wiki, 2);
  assert.ok(two.edges.some(e => e.from === 'src/auth' && e.to === 'src/util'));
  assert.ok(two.nodes.some(n => n.dir === 'src/auth' && n.files >= 1));
  const one = await getDirGraph(wiki, 1);
  assert.ok(!one.edges.some(e => e.from === 'src' && e.to === 'src'), '같은 묶음 안은 선이 없다');
  const edge = two.edges.find(e => e.from === 'src/auth' && e.to === 'src/util')!;
  const files = await getDirGraphFiles(wiki, 2, 'src/auth', 'src/util');
  assert.deepEqual(files, [{ from: 'src/auth/service.ts', to: ['src/util/helpers.ts'] }], '칸을 이루는 파일');
  assert.equal(files.reduce((n, x) => n + x.to.length, 0), edge.links, '칸의 숫자와 같다');
  assert.deepEqual(await getDirGraphFiles(wiki, 2, 'src/util', 'nope'), []);
  assert.equal((await getDirGraph(wiki, 99)).depth, 4);
  assert.equal((await getDirGraph(wiki, 0)).depth, 2, '잘못된 값은 기본 2');
});

test('Python: 상대 import와 저장소 안 패키지를 가장 깊은 모듈 파일로 풀고, 바깥 패키지는 null이다', () => {
  const files = new Set(['app/__init__.py', 'app/main.py', 'app/helpers.py', 'app/models/__init__.py', 'app/models/user.py', 'src/lib/tool.py', 'ns/mod.py']);
  const has = (p: string) => files.has(p);
  const r = (spec: string, from = 'app/main.py') => resolvePythonModule(from, spec, has);
  assert.equal(r('.helpers'), 'app/helpers.py');
  assert.equal(r('.models.User'), 'app/models/__init__.py', '모듈이 아닌 이름은 그 패키지의 __init__.py');
  assert.equal(r('.models.user.User'), 'app/models/user.py');
  assert.equal(r('..up'), null, '저장소 루트 위로는 가지 않는다');
  assert.equal(r('app.models.user'), 'app/models/user.py');
  assert.equal(r('lib.tool'), 'src/lib/tool.py', 'src/ 배치');
  assert.equal(r('ns.mod'), 'ns/mod.py', '__init__.py 없는 namespace 패키지');
  assert.equal(r('os.path'), null);
});

test('import 대상은 색인 때 담아 두어, 그래프는 파일을 다시 읽지 않고 편집 뒤 갱신에서 바뀐다', async () => {
  const { root, wiki } = setup();
  await updateCodeIndex(wiki);
  const specs = () => wiki.db.all<{ specifier: string }>("SELECT specifier FROM imports WHERE from_file = 'src/auth/service.ts'").map(r => r.specifier);
  assert.ok(specs().length > 0, '색인이 import 대상을 담는다');
  const edge = (g: Awaited<ReturnType<typeof getDirGraph>>) => g.edges.some(e => e.from === 'src/auth' && e.to === 'src/util');
  assert.ok(edge(await getDirGraph(wiki, 2)));

  // 색인을 갱신하기 전에는 디스크를 읽지 않으므로 그래프가 그대로다 (누를 때 파싱하지 않음)
  writeFileSync(join(root, 'src/auth/service.ts'), 'export const nothing = 1;\n');
  assert.ok(edge(await getDirGraph(wiki, 2)));
  await updateCodeIndex(wiki, { paths: ['src/auth/service.ts'] });
  assert.deepEqual(specs(), []);
  assert.ok(!edge(await getDirGraph(wiki, 2)), '편집 뒤 갱신이 import 대상을 바꾼다');
  assert.deepEqual((await getFileDeps(wiki, 'src/util/helpers.ts')).usedBy.map(u => u.path), []);
});
