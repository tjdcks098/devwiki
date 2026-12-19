import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { getFileContext, getFileDeps, getPackageGraph, getPackages, renderPackageList, updateCodeIndex } from '../../../src/core/api.ts';
import { stripJsonc } from '../../../src/core/code/languages/npm.ts';
import { loadPackages } from '../../../src/core/code/packages.ts';
import { setupFixtureWiki as setup } from '../../helpers.ts';

function write(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

test('npm 워크스페이스: 패키지 이름 import를 진입점으로, 빌드 결과(dist)는 소스로, 하위 경로는 exports로 푼다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'] }),
    'packages/core/package.json': JSON.stringify({
      name: '@acme/core',
      version: '1.2.0',
      description: '핵심',
      main: 'dist/index.js',
      types: 'dist/index.d.ts',
      exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' }, './util': './dist/util.js', './feat/*': './dist/feat/*.js' },
    }),
    'packages/core/src/index.ts': 'export const core = 1;\n',
    'packages/core/src/util.ts': 'export const util = 1;\n',
    'packages/core/src/feat/a.ts': 'export const a = 1;\n',
    'packages/app/package.json': JSON.stringify({ name: '@acme/app' }),
    'packages/app/src/main.ts': "import { core } from '@acme/core';\nimport { util } from '@acme/core/util';\nimport { a } from '@acme/core/feat/a';\nimport React from 'react';\n",
  });
  const s = await updateCodeIndex(wiki);
  assert.deepEqual(s.manifestErrors, []);
  const index = loadPackages(wiki.db);
  assert.deepEqual(index.packages.map(p => [p.ecosystem, p.dir, p.name]), [['npm', '', 'mono'], ['npm', 'packages/app', '@acme/app'], ['npm', 'packages/core', '@acme/core']]);
  assert.equal(index.packages.find(p => p.name === '@acme/core')?.version, '1.2.0');
  const deps = await getFileDeps(wiki, 'packages/app/src/main.ts');
  assert.deepEqual(deps.uses.map(u => u.path), ['packages/core/src/feat/a.ts', 'packages/core/src/index.ts', 'packages/core/src/util.ts']);
  assert.deepEqual(deps.external, [{ spec: 'react', lines: [4] }], '바깥 패키지는 그대로 외부다');
  const core = await getFileDeps(wiki, 'packages/core/src/index.ts');
  assert.deepEqual(core.usedBy, [{ path: 'packages/app/src/main.ts', lines: [1] }]);
});

test('pnpm-workspace.yaml의 제외 glob(!)과, 워크스페이스에 없는 package.json은 패키지가 아니다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - '!packages/old'\n",
    'packages/a/package.json': JSON.stringify({ name: 'a' }),
    'packages/old/package.json': JSON.stringify({ name: 'old' }),
    'tools/x/package.json': JSON.stringify({ name: 'x' }),
  });
  await updateCodeIndex(wiki);
  assert.deepEqual(loadPackages(wiki.db).packages.map(p => p.name), ['a'], '루트 package.json이 없으면 루트 패키지도 없다');
});

test('tsconfig paths 별칭: 주석·꼬리 쉼표가 있는 tsconfig와 extends의 baseUrl을 따라 푼다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'tsconfig.base.json': '{\n  // 공통\n  "compilerOptions": { "baseUrl": ".", "paths": { "@app/*": ["src/*"], "@h": ["src/util/helpers"], }, },\n}\n',
    'tsconfig.json': '{ "extends": "./tsconfig.base.json", /* 덮지 않음 */ "include": ["src"] }\n',
    'src/alias.ts': "import { a } from '@app/util/helpers';\nimport { b } from '@h';\nimport { c } from '@app/nope';\n",
  });
  await updateCodeIndex(wiki);
  const deps = await getFileDeps(wiki, 'src/alias.ts');
  assert.deepEqual(deps.uses, [{ path: 'src/util/helpers.ts', lines: [1, 2] }]);
  assert.deepEqual(deps.external, [{ spec: '@app/nope', lines: [3] }]);
  assert.equal(stripJsonc('{"a": "//x", /* c */ "b": [1,],}'), '{"a": "//x",  "b": [1]}', '문자열 안의 //는 주석이 아니다');
});

test('Cargo 워크스페이스: 다른 크레이트 use를 lib.rs부터 모듈로 풀고, 이름 바꾼 의존과 자기 크레이트 이름도 푼다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/old"]\n\n[workspace.package]\nversion = "0.3.0"\n',
    'crates/core/Cargo.toml': '[package]\nname = "civil-core"\nversion.workspace = true\n',
    'crates/core/src/lib.rs': 'pub mod food;\n',
    'crates/core/src/food.rs': 'pub struct Store;\n',
    'crates/core/src/main.rs': 'use civil_core::food::Store;\nfn main() {}\n',
    'crates/app/Cargo.toml': '[package]\nname = "app"\n\n[dependencies]\nengine = { package = "civil-core", path = "../core" }\nserde = "1"\n',
    'crates/app/src/main.rs': 'use engine::food::Store;\nuse serde::Serialize;\nfn main() {}\n',
    'crates/old/Cargo.toml': '[package]\nname = "old"\n',
  });
  const s = await updateCodeIndex(wiki);
  assert.deepEqual(s.manifestErrors, []);
  const index = loadPackages(wiki.db);
  assert.deepEqual(index.packages.map(p => [p.dir, p.name, p.crate]), [['crates/app', 'app', 'app'], ['crates/core', 'civil-core', 'civil_core']], '루트는 [package]가 없어 패키지가 아니고, 제외한 멤버는 빠진다');
  assert.equal(index.packages[1]!.version, '0.3.0', 'version.workspace = true는 [workspace.package]에서 가져온다');
  const app = await getFileDeps(wiki, 'crates/app/src/main.rs');
  assert.deepEqual(app.uses, [{ path: 'crates/core/src/food.rs', lines: [1] }]);
  assert.deepEqual(app.external, [{ spec: 'serde::Serialize', lines: [2] }]);
  const bin = await getFileDeps(wiki, 'crates/core/src/main.rs');
  assert.deepEqual(bin.uses, [{ path: 'crates/core/src/food.rs', lines: [1] }], '바이너리가 자기 라이브러리를 크레이트 이름으로 부른다');
});

test('manifest 형식 오류는 그 패키지만 빼고 알리며, manifest를 고치면 편집 뒤 갱신에서 다시 읽는다', async () => {
  const { root, wiki } = setup();
  write(root, {
    'Cargo.toml': '[workspace]\nmembers = ["a", "b"]\n',
    'a/Cargo.toml': '[package]\nname = "a"\n',
    'b/Cargo.toml': '[package\nname = "b"\n',
    'package.json': '{ "name": ',
  });
  const s = await updateCodeIndex(wiki);
  assert.deepEqual(s.manifestErrors.map(e => e.path).sort(), ['b/Cargo.toml', 'package.json']);
  assert.deepEqual(loadPackages(wiki.db).packages.map(p => p.name), ['a']);
  write(root, { 'b/Cargo.toml': '[package]\nname = "b"\n' });
  const again = await updateCodeIndex(wiki, { paths: ['b/Cargo.toml'] });
  assert.deepEqual(again.manifestErrors.map(e => e.path), ['package.json']);
  assert.deepEqual(loadPackages(wiki.db).packages.map(p => p.name), ['a', 'b']);
  const quiet = await updateCodeIndex(wiki, { paths: ['src/types.ts'] });
  assert.deepEqual(quiet.manifestErrors, [], 'manifest가 아닌 파일만 바뀌면 다시 읽지 않는다');
});

test('패키지 목록·그래프와 AI 글: 쓰는·쓰이는 패키지를 import 기준으로 세고, context_for에는 패키지가 둘 이상일 때만 한 줄을 붙인다', async () => {
  const { root, wiki } = setup();
  const single = renderPackageList(await getPackages(wiki), wiki.t);
  assert.match(single, /찾은 패키지가 없습니다|No packages/);
  write(root, {
    'package.json': JSON.stringify({ name: 'mono', workspaces: ['packages/*'] }),
    'packages/core/package.json': JSON.stringify({ name: '@acme/core', main: 'src/index.ts' }),
    'packages/core/src/index.ts': "export { x } from './x';\n",
    'packages/core/src/x.ts': 'export const x = 1;\n',
    'packages/app/package.json': JSON.stringify({ name: '@acme/app' }),
    'packages/app/src/main.ts': "import { x } from '@acme/core';\nimport { y } from '@acme/core/src/x';\n",
  });
  await updateCodeIndex(wiki);
  const list = await getPackages(wiki);
  const core = list.packages.find(p => p.name === '@acme/core')!;
  assert.equal(core.entry, 'packages/core/src/index.ts');
  assert.equal(core.files, 3);
  assert.deepEqual(core.usedBy, [{ key: 'npm:packages/app', name: '@acme/app', dir: 'packages/app', files: 1, links: 2 }]);
  assert.deepEqual(core.uses, [], '패키지 안의 연결은 세지 않는다');
  const graph = await getPackageGraph(wiki);
  assert.deepEqual(graph.edges, [{ from: 'npm:packages/app', to: 'npm:packages/core', links: 2, files: 1 }]);
  assert.match(renderPackageList(list, wiki.t), /@acme\/core \[npm\] packages\/core/);
  const ctx = await getFileContext(wiki, ['packages/app/src/main.ts'], { source: 'cli' });
  assert.match(ctx.text ?? '', /@acme\/app \(packages\/app\).*@acme\/core/);
});
