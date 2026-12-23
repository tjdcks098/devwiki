import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { sha1 } from '../../../src/core/code/extract.ts';
import { loadReviews, saveReviews } from '../../../src/core/link/reviews.ts';
import {
  acceptIntentDoc,
  acceptLinkProposal,
  getIntentStatus,
  getReviewDiff,
  proposeLinkChange,
  refreshWiki,
  writeIntentDoc,
} from '../../../src/core/api.ts';
import { coverToYaml, parseCover } from '../../../src/core/intent/model.ts';
import { BROAD_COVER_SYMBOLS } from '../../../src/core/link/links.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const NOW = new Date(2026, 11, 19, 10, 0, 0);

async function seeded(covers: string[]) {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki, { now: NOW });
  const doc = writeIntentDoc(wiki, { type: 'decision', title: '경계 규칙', body: '본문', covers }, NOW);
  acceptIntentDoc(wiki, doc.id, NOW);
  await refreshWiki(wiki, { now: NOW });
  return { root, wiki, id: doc.id };
}

const prepend = (root: string, path: string, text: string) => writeFileSync(join(root, path), text + readFileSync(join(root, path), 'utf8'));
const append = (root: string, path: string, text: string) => writeFileSync(join(root, path), readFileSync(join(root, path), 'utf8') + text);
const stateOf = (wiki: Parameters<typeof getIntentStatus>[0], id: string) => getIntentStatus(wiki).stale.filter(s => s.docId === id).map(s => s.target);

test('구조 연결 표기: 문자열 접두어와 객체 모두 받고, 파일에는 객체로 쓴다', () => {
  assert.deepEqual(parseCover('structure:src/web/**'), { kind: 'structure', key: 'structure:src/web/**' });
  assert.deepEqual(parseCover({ structure: './src/a.ts' }), { kind: 'structure', key: 'structure:src/a.ts' });
  assert.equal(parseCover('structure:src/a.ts#Name'), undefined, '구조 연결은 심볼을 받지 않는다');
  assert.equal(parseCover('structure:'), undefined);
  assert.deepEqual(coverToYaml(parseCover('structure:src/web/**')!), { structure: 'src/web/**' });
  assert.deepEqual(parseCover(coverToYaml(parseCover('structure:src/web/**')!)), parseCover('structure:src/web/**'));
});

test('구조 연결: 함수 안쪽 수정은 stale이 아니고, import·파일이 바뀌면 stale이며 바뀐 내용은 구조 줄로 보인다', async () => {
  const { root, wiki, id } = await seeded(['structure:src/util/**']);
  append(root, 'src/util/helpers.ts', '\nexport const added = () => 1;\n');
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(stateOf(wiki, id), [], '본문·심볼만 바뀌면 구조는 그대로');

  prepend(root, 'src/util/helpers.ts', "import { readFileSync } from 'node:fs';\n");
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(stateOf(wiki, id), ['structure:src/util/**']);
  const diff = await getReviewDiff(wiki, id, 'structure:src/util/**');
  assert.equal(diff.base, 'snapshot');
  assert.equal(diff.files.length, 1);
  assert.equal(diff.files[0]!.path, 'structure:src/util/**');
  assert.ok(!diff.files[0]!.before!.includes('node:fs') && diff.files[0]!.after!.includes('  → node:fs'));
  assert.equal(diff.files[0]!.symbols, undefined, '구조 글은 코드가 아니라 심볼 요약을 붙이지 않는다');
});

test('C·C++ 심볼 연결: 함수 본문이나 반환 타입을 고치면 stale이다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const src = '#include "ring.h"\nring_t *ring_push(ring_t *r, int v)\n{\n    r->n = v;\n    return r;\n}\n\nint ring_size(ring_t *r)\n{\n    return r->n;\n}\n';
  writeFileSync(join(root, 'ring.c'), src);
  writeFileSync(join(root, 'world.cpp'), 'void World::tick(double dt) {\n  step(dt);\n}\n');
  await refreshWiki(wiki, { now: NOW });
  const doc = writeIntentDoc(wiki, { type: 'decision', title: '넣기 규칙', body: '본문', covers: ['ring.c#ring_push', 'ring.c#ring_size', 'world.cpp#World.tick'] }, NOW);
  acceptIntentDoc(wiki, doc.id, NOW);
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(stateOf(wiki, doc.id), []);
  writeFileSync(join(root, 'ring.c'), src.replace('r->n = v;', 'r->n += v;'));
  writeFileSync(join(root, 'world.cpp'), 'void World::tick(double dt) {\n  step(dt * 2);\n}\n');
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(stateOf(wiki, doc.id).sort(), ['ring.c#ring_push', 'world.cpp#World.tick'], '고치지 않은 함수는 그대로다');
});

test('구조 연결: 파일이 생기면 stale이고, 한 파일 구조 연결도 그 파일의 import만 본다', async () => {
  const { root, wiki, id } = await seeded(['structure:src/util/**', 'structure:src/types.ts']);
  append(root, 'src/types.ts', 'export type Later = 1;\n');
  writeFileSync(join(root, 'src/util/new.ts'), 'export const n = 1;\n');
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(stateOf(wiki, id), ['structure:src/util/**']);
});

test('glob 연결을 같은 범위의 구조 연결로 바꾸면 새 기준점으로 시작해 바로 stale이 되지 않는다', async () => {
  const { root, wiki, id } = await seeded(['src/util/**']);
  append(root, 'src/util/helpers.ts', '// edit\n');
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(stateOf(wiki, id), ['src/util/**']);
  const r = proposeLinkChange(wiki, { doc: id, add: ['structure:src/util/**'], remove: ['src/util/**'], reason: '경계 규칙' }, NOW);
  assert.equal(r.status, 'proposed');
  acceptLinkProposal(wiki, r.proposalId!, NOW);
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(stateOf(wiki, id), []);
  assert.match(readFileSync(join(root, '.devwiki/docs/decisions', `${id}.md`), 'utf8'), /- structure: src\/util\/\*\*/);
});

test('넓은 연결: 심볼이 많은 파일 연결과 규칙 문서의 넓은 glob을 알리고, 심볼·구조 연결과 주제 페이지 glob은 알리지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, 'src/big.ts'), Array.from({ length: BROAD_COVER_SYMBOLS }, (_, i) => `export const c${i} = ${i};\n`).join(''));
  await refreshWiki(wiki, { now: NOW });
  const dec = writeIntentDoc(wiki, { type: 'decision', title: '넓음', body: '본문', covers: ['src/big.ts', 'src/**', 'src/big.ts#c1', 'structure:src/**', 'src/types.ts'] }, NOW);
  assert.deepEqual(dec.broadCovers.map(b => [b.target, b.kind]), [['src/big.ts', 'file'], ['src/**', 'glob']]);
  assert.equal(dec.broadCovers[0]!.symbols, BROAD_COVER_SYMBOLS);
  const topic = writeIntentDoc(wiki, { type: 'topic', title: '주제', body: '본문', covers: ['src/**', 'src/big.ts'] }, NOW);
  assert.deepEqual(topic.broadCovers.map(b => b.target), ['src/big.ts'], '주제 페이지는 파일 연결만');
  const link = proposeLinkChange(wiki, { doc: dec.id, add: ['src/big.ts#c2', 'src/util/**'], reason: '좁힘' }, NOW);
  assert.deepEqual(link.broadCovers, []);
});

test('주제 본문에 심볼이 많은 파일 경로를 쓰면 문서 경고를 내고, 심볼로 쓰면 내지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, 'src/big.ts'), Array.from({ length: BROAD_COVER_SYMBOLS }, (_, i) => `export const c${i} = ${i};\n`).join(''));
  await refreshWiki(wiki, { now: NOW });
  const topic = writeIntentDoc(wiki, { type: 'topic', title: '주제', body: '## 절\n\n- 창구는 `src/big.ts`이고 `src/types.ts`도 본다.\n' }, NOW);
  assert.deepEqual(topic.warnings.map(w => [w.key, w.params['target']]), [['intent.warn.broadBodyLink', 'src/big.ts']]);
  writeFileSync(join(root, topic.path), readFileSync(join(root, topic.path), 'utf8').replace('`src/big.ts`', '`src/big.ts#c1`'));
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(getIntentStatus(wiki).warnings.filter(w => w.key === 'intent.warn.broadBodyLink'), []);
});

const LAYERS: Record<string, string> = {
  'rs/Cargo.toml': '[package]\nname = "g"\n',
  'rs/src/lib.rs': 'pub mod sim;\npub mod ui;\n',
  'rs/src/sim/mod.rs': 'pub mod core;\npub mod food;\n',
  'rs/src/sim/food.rs': 'pub fn a() {}\npub fn b() {}\n',
  'rs/src/ui/mod.rs': 'pub fn toast() {}\npub struct Bar;\nimpl Bar {\n    pub fn go() {}\n}\n',
  'py/sim/__init__.py': '',
  'py/sim/food.py': 'def a(): pass\ndef b(): pass\n',
  'py/ui/__init__.py': 'def toast(): pass\n',
  'jvm/sim/Food.java': 'package app.food;\npublic class Food {\n  public static void a() {}\n  public static void b() {}\n}\n',
  'jvm/sim/stock.kt': 'package app.food\nfun first() {}\nfun second() {}\n',
  'jvm/ui/Bar.java': 'package app.ui;\npublic class Bar {\n  public static void go() {}\n}\n',
};
const CORE = { rs: 'rs/src/sim/core.rs', py: 'py/sim/core.py', java: 'jvm/sim/Core.java', kt: 'jvm/sim/Core.kt' };
const SIM = { rs: 'structure:rs/src/sim/**', py: 'structure:py/sim/**', java: 'structure:jvm/sim/**', kt: 'structure:jvm/sim/**' };

for (const [what, lang, before, after, want] of [
  ['같은 파일에서 이름 하나 더 (Rust)', 'rs', 'use crate::sim::food::a;\n', 'use crate::sim::food::{a, b};\n', 'ok'],
  ['바깥 크레이트의 같은 모듈에서 이름 하나 더', 'rs', 'use std::collections::HashMap;\n', 'use std::collections::{HashMap, HashSet};\n', 'ok'],
  ['바깥 크레이트의 다른 모듈', 'rs', 'use bevy::ecs::system::Query;\n', 'use bevy::ecs::system::Query;\nuse bevy::render::Camera;\n', 'stale'],
  ['표준 라이브러리의 다른 모듈', 'rs', 'use std::collections::HashMap;\n', 'use std::collections::HashMap;\nuse std::fs::File;\n', 'stale'],
  ['표준 라이브러리의 모듈째로', 'rs', 'use std::mem;\n', 'use std::mem;\nuse std::fs;\n', 'stale'],
  ['use로 경계를 넘음', 'rs', 'pub fn t() {}\n', 'use crate::ui::toast;\npub fn t() { toast(); }\n', 'stale'],
  ['전체 경로로 경계를 넘음', 'rs', 'pub fn t() {}\n', 'pub fn t() { crate::ui::Bar::go(); }\n', 'stale'],
  ['매크로 인자 안에서 전체 경로로 경계를 넘음', 'rs', 'pub fn t() {}\n', 'pub fn t() { println!("{:?}", super::super::ui::toast()); }\n', 'stale'],
  ['타입 자리에서 전체 경로로 경계를 넘음', 'rs', 'pub fn t() {}\n', 'pub fn t(_: Option<crate::ui::Bar>) {}\n', 'stale'],
  ['자기 파일의 전체 경로', 'rs', 'pub fn t() {}\n', 'pub fn t() { self::u(); }\npub(in crate::sim) fn u() {}\n', 'ok'],
  ['같은 파일에서 이름 하나 더 (Python)', 'py', 'from .food import a\n', 'from .food import a, b\n', 'ok'],
  ['경계를 넘음 (Python)', 'py', 'from .food import a\n', 'from .food import a\nfrom ui import toast\n', 'stale'],
  ['바깥 패키지의 같은 모듈에서 이름 하나 더', 'py', 'from typing import Any\n', 'from typing import Any, List\n', 'ok'],
  ['바깥 패키지의 다른 모듈', 'py', 'from django.utils import timezone\n', 'from django.utils import timezone\nfrom django.db import models\n', 'stale'],
  ['같은 클래스에서 이름 하나 더 (Java)', 'java', 'package app;\nimport static app.food.Food.a;\n', 'package app;\nimport static app.food.Food.a;\nimport static app.food.Food.b;\n', 'ok'],
  ['바깥 package의 다른 타입 (Java)', 'java', 'package app;\nimport java.util.List;\n', 'package app;\nimport java.util.List;\nimport java.util.Map;\n', 'ok'],
  ['다른 바깥 package (Java)', 'java', 'package app;\nimport java.util.List;\n', 'package app;\nimport java.util.List;\nimport java.io.File;\n', 'stale'],
  ['경계를 넘음 (Java)', 'java', 'package app;\nimport app.food.*;\n', 'package app;\nimport app.food.*;\nimport static app.ui.Bar.go;\n', 'stale'],
  ['같은 파일에서 함수 하나 더 (Kotlin)', 'kt', 'package app\nimport app.food.first\n', 'package app\nimport app.food.first\nimport app.food.second\n', 'ok'],
  ['경계를 넘음 (Kotlin)', 'kt', 'package app\nimport app.food.first\n', 'package app\nimport app.food.first\nimport app.ui.*\n', 'stale'],
] as const) {
  test(`구조 연결: ${what} → ${want}`, async () => {
    const { root, wiki } = setupFixtureWiki();
    const put = (path: string, text: string) => {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    for (const [path, text] of Object.entries(LAYERS)) put(path, text);
    put(CORE[lang], before);
    await refreshWiki(wiki, { now: NOW });
    const doc = writeIntentDoc(wiki, { type: 'decision', title: 'sim은 ui를 모른다', body: '본문', covers: [SIM[lang]] }, NOW);
    acceptIntentDoc(wiki, doc.id, NOW);
    await refreshWiki(wiki, { now: NOW });
    put(CORE[lang], after);
    await refreshWiki(wiki, { now: NOW });
    assert.equal(wiki.db.get<{ state: string }>('SELECT state FROM links WHERE doc_id = ?', doc.id)?.state, want);
  });
}

test('구조 글에 가져온 이름을 적던 판의 기준점은 import가 그대로면 조용히 옮긴다', async () => {
  const { root, wiki } = setupFixtureWiki();
  mkdirSync(join(root, 'py'), { recursive: true });
  writeFileSync(join(root, 'py/a.py'), 'from os import path\nfrom .b import x, y\n');
  writeFileSync(join(root, 'py/b.py'), 'x = 1\ny = 2\n');
  await refreshWiki(wiki, { now: NOW });
  const doc = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: '구조', body: '본문', covers: ['structure:py/**'] }, NOW).id, NOW);
  await refreshWiki(wiki, { now: NOW });
  const reviews = loadReviews(wiki.paths.reviews);
  const now = reviews[doc.id]!['structure:py/**']!.hash;
  reviews[doc.id]!['structure:py/**']!.hash = sha1('py/a.py\n  → .b.x\n  → .b.y\n  → os.path\npy/b.py\n');
  saveReviews(wiki.paths.reviews, reviews, '');
  assert.equal((await refreshWiki(wiki, { now: NOW })).intent.stale, 0);
  assert.equal(loadReviews(wiki.paths.reviews)[doc.id]!['structure:py/**']!.hash, now);
});

test('Java·Kotlin: 구조 글에 가져온 이름을 적던 판의 기준점을 조용히 옮기고, package를 통째로 import한 쪽은 그 package에 파일이 늘어도 그대로다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const put = (path: string, text: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put('jvm/sim/Core.java', 'package app;\nimport app.food.*;\nimport static app.food.Food.a;\nimport static app.food.Food.b;\nimport java.util.List;\n');
  put('jvm/sim/Run.kt', 'package app\nimport app.food.first\nimport app.food.second\n');
  put('jvm/food/Food.java', LAYERS['jvm/sim/Food.java']!);
  put('jvm/food/stock.kt', LAYERS['jvm/sim/stock.kt']!);
  await refreshWiki(wiki, { now: NOW });
  const doc = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: '구조', body: '본문', covers: ['structure:jvm/sim/**'] }, NOW).id, NOW);
  await refreshWiki(wiki, { now: NOW });
  const reviews = loadReviews(wiki.paths.reviews);
  const now = structuredClone(reviews[doc.id]!);
  assert.equal(now['structure:jvm/sim/**']!.hash, sha1('jvm/sim/Core.java\n  → app.food\n  → java.util\n  → jvm/food/Food.java\njvm/sim/Run.kt\n  → jvm/food/stock.kt\n'));
  reviews[doc.id]!['structure:jvm/sim/**']!.hash = sha1('jvm/sim/Core.java\n  → app.food.*\n  → app.food.Food.a\n  → app.food.Food.b\n  → java.util.List\njvm/sim/Run.kt\n  → app.food.first\n  → app.food.second\n');
  saveReviews(wiki.paths.reviews, reviews, '');
  put('jvm/food/New.java', 'package app.food;\npublic class New {}\n');
  assert.equal((await refreshWiki(wiki, { now: NOW })).intent.stale, 0);
  assert.deepEqual(loadReviews(wiki.paths.reviews)[doc.id], now);
});

test('옛 판이 보지 않던 import(Rust 전체 경로·#[path]·r#, TS import x = require)가 있어도 옛 구조 기준점을 조용히 옮기고, 그 사이 진짜로 바뀐 것은 stale로 남긴다', async () => {
  const { root, wiki } = setupFixtureWiki();
  mkdirSync(join(root, 'rs/src'), { recursive: true });
  mkdirSync(join(root, 'cts'), { recursive: true });
  writeFileSync(join(root, 'rs/src/lib.rs'), 'pub mod ui;\n#[path = "odd_name.rs"]\nmod odd;\nmod r#type;\npub fn t() {\n    crate::ui::toast();\n    println!("{:?}", crate::ui::toast());\n}\n');
  writeFileSync(join(root, 'rs/src/ui.rs'), 'use std::fs::File;\npub fn toast() {}\n');
  for (const f of ['odd_name', 'type']) writeFileSync(join(root, `rs/src/${f}.rs`), '');
  writeFileSync(join(root, 'cts/a.ts'), "import { b } from './b';\nimport c = require('./c');\n");
  for (const f of ['b', 'c']) writeFileSync(join(root, `cts/${f}.ts`), 'export const x = 1;\n');
  await refreshWiki(wiki, { now: NOW });
  const doc = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: '구조', body: '본문', covers: ['structure:rs/src/**', 'structure:cts/**'] }, NOW).id, NOW);
  await refreshWiki(wiki, { now: NOW });
  const now = structuredClone(loadReviews(wiki.paths.reviews)[doc.id]!);
  const put = (rs: string) => {
    const reviews = loadReviews(wiki.paths.reviews);
    reviews[doc.id]!['structure:rs/src/**']!.hash = sha1(rs);
    reviews[doc.id]!['structure:cts/**']!.hash = sha1('cts/a.ts\n  → ./b\ncts/b.ts\ncts/c.ts\n');
    saveReviews(wiki.paths.reviews, reviews, '');
  };
  const old = 'rs/src/lib.rs\n  → self::odd\n  → self::r#type\n  → self::ui\nrs/src/odd_name.rs\nrs/src/type.rs\nrs/src/ui.rs\n  → std::fs::File\n';
  put(old);
  assert.equal((await refreshWiki(wiki, { now: NOW })).intent.stale, 0);
  assert.deepEqual(loadReviews(wiki.paths.reviews)[doc.id], now);
  put(old.replace('  → std::fs::File\n', ''));
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(wiki.db.all<{ target: string }>("SELECT target FROM links WHERE doc_id = ? AND state = 'stale'", doc.id).map(r => r.target), ['structure:rs/src/**']);
});
