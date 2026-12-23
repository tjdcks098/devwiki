// 흔한 프로젝트 배치마다 import가 저장소 안 파일로 풀리는가, 바깥 것을 안의 것으로 잘못 풀지 않는가
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createWikiSkeleton, getFileDeps, openWiki, updateCodeIndex } from '../../../src/core/api.ts';
import { python } from '../../../src/core/code/languages/python.ts';
import type { ResolveContext } from '../../../src/core/code/languages/types.ts';
import { loadPackages } from '../../../src/core/code/packages.ts';
import { tempDir } from '../../helpers.ts';

async function depsOf(files: Record<string, string>, from: string) {
  const root = tempDir();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  createWikiSkeleton(root);
  const wiki = openWiki(root);
  await updateCodeIndex(wiki);
  const deps = await getFileDeps(wiki, from);
  const packages = loadPackages(wiki.db).packages.map(p => p.dir);
  wiki.close();
  return { uses: deps.uses.map(u => u.path), external: deps.external.map(e => e.spec), packages };
}

const H = { 'src/lib/h.ts': 'export const h = 1;\n' };
const PATHS = '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }';
const CRATE = { 'Cargo.toml': '[package]\nname = "d"\n' };
const PY = 'def f(): pass\n';

const CASES: [what: string, files: Record<string, string>, from: string, uses: string[]][] = [
  ['TS: Vite 기본 틀 (tsconfig.json은 references뿐, paths는 tsconfig.app.json)', { ...H, 'tsconfig.json': '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.node.json" }] }', 'tsconfig.app.json': '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["./src/*"] } } }', 'tsconfig.node.json': '{ "include": ["vite.config.ts"] }', 'src/a.ts': "import { h } from '@/lib/h';\n" }, 'src/a.ts', ['src/lib/h.ts']],
  ["TS: baseUrl만 있는 tsconfig의 'src/…'", { ...H, 'tsconfig.json': '{ "compilerOptions": { "baseUrl": "./" } }', 'src/a.ts': "import { h } from 'src/lib/h';\nimport { x } from 'rxjs';\n" }, 'src/a.ts', ['src/lib/h.ts']],
  ['TS: extends 배열의 둘째에 있는 paths', { ...H, 'tsconfig.json': '{ "extends": ["./a.json", "./b.json"] }', 'a.json': '{ "compilerOptions": {} }', 'b.json': PATHS, 'src/a.ts': "import { h } from '@/lib/h';\n" }, 'src/a.ts', ['src/lib/h.ts']],
  ['TS: package.json의 imports(#lib/*)', { ...H, 'package.json': '{ "name": "x", "imports": { "#lib/*": "./src/lib/*.ts" } }', 'src/a.ts': "import { h } from '#lib/h';\n" }, 'src/a.ts', ['src/lib/h.ts']],
  ["TS: import x = require('./y')", { ...H, 'src/a.ts': "import h = require('./lib/h');\n" }, 'src/a.ts', ['src/lib/h.ts']],
  ['npm: 루트에 package.json이 없고 web/ 아래에만 있는 워크스페이스', { 'web/package.json': '{ "name": "w", "workspaces": ["p/*"] }', 'web/p/c/package.json': '{ "name": "@w/c" }', 'web/p/c/src/index.ts': 'export const c = 1;\n', 'web/p/d/package.json': '{ "name": "@w/d" }', 'web/p/d/src/a.ts': "import { c } from '@w/c';\n" }, 'web/p/d/src/a.ts', ['web/p/c/src/index.ts']],
  ['Python: 저장소 루트의 src 배치', { 'src/pk/__init__.py': '', 'src/pk/a.py': PY, 'tests/test_a.py': 'from pk.a import f\n' }, 'tests/test_a.py', ['src/pk/a.py']],
  ['Python: 하위 폴더의 src 배치 (services/api/{src,tests})', { 'services/api/src/pk/__init__.py': '', 'services/api/src/pk/a.py': PY, 'services/api/tests/test_a.py': 'from pk.a import f\n' }, 'services/api/tests/test_a.py', ['services/api/src/pk/a.py']],
  ['Python: uv workspace의 패키지 사이', { 'pyproject.toml': '[tool.uv.workspace]\nmembers = ["packages/*"]\n', 'packages/y/pyproject.toml': '[project]\nname = "y"\n', 'packages/y/src/y/__init__.py': '', 'packages/y/src/y/a.py': PY, 'packages/x/pyproject.toml': '[project]\nname = "x"\n', 'packages/x/src/x/b.py': 'from y.a import f\n' }, 'packages/x/src/x/b.py', ['packages/y/src/y/a.py']],
  ['Python: src/ 없는 프로젝트의 패키지 (packages/y/y)', { 'packages/y/pyproject.toml': '[project]\nname = "y"\n', 'packages/y/y/__init__.py': '', 'packages/y/y/a.py': PY, 'packages/x/x/b.py': 'from y.a import f\n' }, 'packages/x/x/b.py', ['packages/y/y/a.py']],
  ['Rust: tests/it.rs의 mod common', { ...CRATE, 'src/lib.rs': '', 'tests/common/mod.rs': 'pub fn s() {}\n', 'tests/it.rs': 'mod common;\nuse common::s;\n' }, 'tests/it.rs', ['tests/common/mod.rs']],
  ['Rust: src/bin/x.rs의 하위 모듈', { ...CRATE, 'src/lib.rs': '', 'src/bin/x.rs': 'mod h;\n', 'src/bin/h.rs': 'pub fn s() {}\n' }, 'src/bin/x.rs', ['src/bin/h.rs']],
  ['Rust: #[path]와 r# 이름', { ...CRATE, 'src/lib.rs': '#[cfg(unix)]\n#[path = "odd_name.rs"]\nmod x;\nmod r#type;\n', 'src/odd_name.rs': '', 'src/type.rs': '' }, 'src/lib.rs', ['src/odd_name.rs', 'src/type.rs']],
  ['Rust: 루트에 Cargo.toml이 없음 (src-tauri/)', { 'src-tauri/Cargo.toml': '[package]\nname = "app"\n[lib]\nname = "app_lib"\n', 'src-tauri/src/lib.rs': 'pub fn run() {}\n', 'src-tauri/src/main.rs': 'use app_lib::run;\n' }, 'src-tauri/src/main.rs', ['src-tauri/src/lib.rs']],
  // 전부터 풀리던 것
  ['Rust: src/tests/foo.rs의 crate::', { ...CRATE, 'src/lib.rs': 'pub mod store;\n#[cfg(test)]\nmod tests;\n', 'src/store.rs': 'pub struct Store;\n', 'src/tests/mod.rs': 'mod foo;\n', 'src/tests/foo.rs': 'use crate::store::Store;\n' }, 'src/tests/foo.rs', ['src/store.rs']],
  ['Rust: src/sim/tests/foo.rs의 super::super', { ...CRATE, 'src/lib.rs': 'pub mod sim;\n', 'src/sim/mod.rs': 'pub mod food;\nmod tests;\n', 'src/sim/food.rs': 'pub fn a() {}\n', 'src/sim/tests/mod.rs': 'mod foo;\n', 'src/sim/tests/foo.rs': 'use super::super::food::a;\n' }, 'src/sim/tests/foo.rs', ['src/sim/food.rs']],
  ['Rust: 모듈 폴더 src/examples/', { ...CRATE, 'src/lib.rs': 'pub mod store;\npub mod examples;\n', 'src/store.rs': 'pub struct Store;\n', 'src/examples/mod.rs': 'pub mod a;\n', 'src/examples/a.rs': 'use crate::store::Store;\nmod inner;\n', 'src/examples/a/inner.rs': '' }, 'src/examples/a.rs', ['src/examples/a/inner.rs', 'src/store.rs']],
  // 바깥 것을 안의 것으로 풀지 않는다
  ['Python: import redis는 lib/integrations/redis가 아니다', { 'pyproject.toml': '[project]\nname = "app"\n', 'app/main.py': 'import redis\n', 'lib/integrations/redis/__init__.py': '' }, 'app/main.py', []],
  ['Python: from openai import OpenAI는 tests/fakes/openai가 아니다', { 'pyproject.toml': '[project]\nname = "app"\n', 'src/app/__init__.py': '', 'src/app/m.py': 'from openai import OpenAI\n', 'tests/fakes/openai/__init__.py': 'class OpenAI: pass\n' }, 'src/app/m.py', []],
  ['Python: 두 프로젝트에 같은 이름의 패키지가 있으면 모른다', { 'a/pyproject.toml': '', 'a/src/common/__init__.py': '', 'b/pyproject.toml': '', 'b/src/common/__init__.py': '', 'c/main.py': 'import common\n' }, 'c/main.py', []],
  ['Python: 다른 프로젝트의 queue.py·email/은 표준 라이브러리가 아니다', { 'api/pyproject.toml': '', 'api/queue.py': PY, 'api/email/__init__.py': '', 'api/email/message.py': PY, 'api/src/types/__init__.py': '', 'worker/main.py': 'import queue\nimport types\nfrom email import message\n' }, 'worker/main.py', []],
  ['Python: 다른 프로젝트 폴더의 낱개 모듈과 시험 폴더는 설치되지 않는다', { 'a/pyproject.toml': '', 'a/redis.py': PY, 'a/tests/__init__.py': '', 'a/tests/helpers.py': PY, 'a/conf/x.py': PY, 'b/main.py': 'import redis\nfrom tests.helpers import f\nfrom conf.x import f\n' }, 'b/main.py', []],
  ['Rust: cfg_attr의 path는 따르지 않고 원래 자리를 본다', { ...CRATE, 'src/lib.rs': '#[cfg_attr(windows, path = "win.rs")]\nmod sys;\n', 'src/win.rs': '', 'src/sys.rs': '' }, 'src/lib.rs', ['src/sys.rs']],
];

for (const [what, files, from, uses] of CASES) {
  test(`배치: ${what}`, async () => {
    const got = await depsOf(files, from);
    assert.deepEqual(got.uses, uses, `바깥으로 본 것: ${got.external.join(', ')}`);
  });
}

test('루트에 manifest가 없을 때 시험·예제가 담은 package.json·Cargo.toml은 패키지로 보지 않는다', async () => {
  const got = await depsOf(
    { 'app/main.py': '', 'tests/fixtures/web/package.json': '{ "name": "x" }', 'examples/a/Cargo.toml': '[package]\nname = "a"\n', 'web/package.json': '{ "name": "w" }' },
    'app/main.py',
  );
  assert.deepEqual(got.packages, ['web']);
});

test('Python: 프로젝트가 많은 저장소에서 같은 바깥 패키지를 import하는 파일마다 모든 프로젝트를 다시 찾지 않는다', () => {
  const projects = Array.from({ length: 100 }, (_, i) => `libs/p${i}/pyproject.toml`);
  const files = new Set([...projects, 'libs/p7/src/p7/__init__.py', 'libs/p7/src/p7/a.py']);
  let asked = 0;
  const ctx: ResolveContext = {
    has: p => (asked++, files.has(p)),
    packages: { packages: [], aliases: [], errors: [] },
    inDir: () => [],
    named: name => projects.filter(p => p.endsWith(`/${name}`)),
    declaring: () => [],
    declaredBy: () => [],
    symbolsOf: () => new Set(),
    partial: () => false,
  };
  const resolve = (from: string, spec: string) => python.parse!.deps!.resolve(from, spec, ctx);
  for (let i = 0; i < 200; i++) assert.equal(resolve(`libs/p${i % 100}/src/a${i}.py`, 'numpy.linalg.norm'), null);
  assert.ok(asked < 20_000, `프로젝트마다 다시 찾으면 14만 번 묻는다: ${asked}`);
  assert.equal(resolve('libs/p1/src/p1/b.py', 'p7.a.f'), 'libs/p7/src/p7/a.py');
});
