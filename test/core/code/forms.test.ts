import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { getCallNeighbors, getSymbolUsages, updateCodeIndex } from '../../../src/core/api.ts';
import { setupFixtureWiki } from '../../helpers.ts';

/**
 * 정답표: 줄 끝의 '= 이름'이 그 줄이 진짜로 부르는 심볼이다 (여럿이면 '|'). '= -'는 이 저장소의 것이 아니다.
 * 표에 적힌 이름과 같은 이름의 모든 심볼에 대해, 확인됨과 실선이 정답 줄과 얼마나 맞는지 본다
 */
async function judge(files: Record<string, string>, defFile: string) {
  const { root, wiki } = setupFixtureWiki();
  const truth = new Map<string, Set<string>>();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    const lines = text.split('\n');
    lines.forEach((l, i) => {
      const m = /(?:\/\/|#) = (\S+)\s*$/.exec(l);
      if (m) truth.set(`${path}:${i + 1}`, new Set(m[1]!.split('|')));
    });
    writeFileSync(join(root, path), lines.map(l => l.replace(/\s*(?:\/\/|#) = \S+\s*$/, '')).join('\n'));
  }
  await updateCodeIndex(wiki);
  const targets = wiki.db.all<{ q: string }>("SELECT DISTINCT qualified_name AS q FROM symbols WHERE file = ? AND kind IN ('function', 'method', 'macro', 'class')", defFile).map(r => r.q);
  const lost: string[] = [];
  const wrong: string[] = [];
  const dotted: string[] = [];
  for (const q of targets) {
    const usages = (await getSymbolUsages(wiki, defFile, q)).usages;
    const solid = new Set((await getCallNeighbors(wiki, defFile, q)).callers.filter(c => c.confirmed).flatMap(c => c.lines.map(l => `${c.node.path}:${l}`)));
    for (const [at, names] of truth) {
      const u = usages.find(x => `${x.path}:${x.line}` === at);
      if (names.has(q)) {
        if (!u?.confirmed) lost.push(`${q} ${at}`);
        else if (!solid.has(at)) dotted.push(`${q} ${at}`);
      } else if (u?.confirmed && u.called) wrong.push(`${q} ${at}`);
    }
  }
  return { lost, dotted, wrong };
}

test('Rust 정답표: 다른 타입의 new, 반복자의 count, 매크로 안의 호출을 가리고, 제네릭·연관 타입·트레이트 기본 함수는 남긴다', async () => {
  const r = await judge(
    {
      'Cargo.toml': '[package]\nname = "d"\n',
      'src/lib.rs': 'pub mod store;\npub mod app;\n',
      'src/store.rs': `pub trait Store { fn open() -> Self; fn flush(&self) {} }
pub struct World { pub count: u32 }
impl World {
    pub fn new() -> Self { World { count: 0 } }
    pub fn tick(&mut self) {
        self.grow(); // = World::grow
        Self::boot(); // = World::boot
    }
    fn grow(&mut self) {}
    fn boot() {}
    pub fn count(&self) -> u32 { self.count }
}
pub struct Cage;
impl Cage {
    pub fn new() -> Self {
        Self::boot(); // = Cage::boot
        Cage
    }
    fn boot() {}
    pub fn grow(&self) {}
}
impl Store for World {
    fn open() -> Self {
        World::new() // = World::new
    }
}
impl Default for Cage {
    fn default() -> Self {
        Cage::new() // = Cage::new
    }
}
pub fn count() -> u32 { 1 }
pub fn open() {}
`,
      'src/app.rs': `use crate::store::{self, count, Cage, Store, World};
use crate::store::World as Wd;
pub fn a() {
    World::new(); // = World::new
    let v: Vec<u8> = Vec::new(); // = -
    Cage::new(); // = Cage::new
    Wd::new(); // = World::new
    v.iter().count(); // = -
    count(); // = count
    store::count(); // = count
    store::open(); // = open
    World::open(); // = World::open
    std::fs::File::open("x"); // = -
    Cage::default(); // = Cage::default
    World::flush(&v); // = Store::flush
    println!("{}", World::new().count); // = World::new
    println!("{}", v.iter().count()); // = -
    crate::store::World::new(); // = World::new
}
pub fn b<T: Store>() -> T {
    T::open() // = Store::open
}
pub fn c(w: &World) {
    w.count(); // = World::count
}
pub fn d() -> Cage {
    Default::default() // = Cage::default
}
pub trait App {
    type Db: Store;
    fn boot() -> Self::Db {
        Self::Db::open() // = Store::open
    }
}
`,
      'src/other.rs': '',
    },
    'src/store.rs',
  );
  assert.deepEqual(r.lost, []);
  assert.deepEqual(r.dotted, []);
  assert.deepEqual(r.wrong.sort(), [
    'World::count src/app.rs:17',
    'World::count src/app.rs:8',
  ], '타입을 풀지 않으면 알 수 없는 것만 남는다');
});

test('TypeScript 정답표: 정규식 exec·Promise.all·지역 이름을 가리고, 모듈 이름·구조 분해·상속·줄을 바꾼 호출은 남긴다', async () => {
  const r = await judge(
    {
      'src/box.ts': `export class Box {
  pick() { return 1; }
  all() {}
  exec() {}
  static of() { return new Box(); }
}
export class Jar extends Box {
  open() {
    this.all(); // = Box.all
    super.exec(); // = Box.exec
  }
}
export class Can {
  pick() {}
  use() {
    this.pick(); // = Can.pick
  }
}
export function run() {}
export function count() {}
export const api = { run };
export function twice({ run: other }: { run(): void }) {
  run(); // = run
  other();
}
`,
      'src/use.ts': `import * as ns from './box';
import { Box, Jar, run, api } from './box';
export async function a(box: Box, props: { run(): void }) {
  new Box().pick(); // = Box.pick|Box
  new Box()
    .pick(); // = Box.pick
  box?.exec(); // = Box.exec
  const { pick } = box;
  pick(); // = Box.pick
  Box.of(); // = Box.of
  Jar.of(); // = Box.of
  run(); // = run
  ns.run(); // = run
  api.run(); // = run
  import('./box').then(m => m.run()); // = run
  const late = await import('./box');
  late.run(); // = run
  (await import('./box')).run(); // = run
  props.run(); // = -
  await Promise.all([]); // = -
  /x/.exec('x'); // = -
  const count = () => 1;
  count(); // = -
}
`,
    },
    'src/box.ts',
  );
  assert.deepEqual(r.lost, []);
  assert.deepEqual(r.dotted, []);
  assert.deepEqual(r.wrong.sort(), ['Can.pick src/use.ts:4', 'Can.pick src/use.ts:6', 'Can.pick src/use.ts:9'], '받는 값의 타입을 모르는 것만 남는다');
});

test('Python 정답표: 문자열 join·모듈 함수·이름 붙인 인자를 가리고, cls·모듈 별칭·상속은 남긴다', async () => {
  const r = await judge(
    {
      'app/__init__.py': '',
      'app/store.py': `class Store:
    def open(self):
        self.load()  # = Store.load|Disk.load
    def load(self):
        pass
    def join(self, a):
        pass
    @property
    def size(self):
        return 1
    @size.setter
    def size(self, v):
        pass
    @classmethod
    def make(cls):
        return cls()

class Disk(Store):
    def load(self):
        super().load()  # = Store.load
    def sync(self):
        self.load()  # = Disk.load
        self.open()  # = Store.open

def load():
    pass
`,
      'app/use.py': `import json
import os.path
from . import store
from . import store as st
from .store import Store, Disk, load

def a(x):
    load()  # = load
    store.load()  # = load
    st.load()  # = load
    st.Store.make()  # = Store.make
    Store.make()  # = Store.make
    Disk.make()  # = Store.make
    json.load(x)  # = -
    x.load()  # = Store.load
    ", ".join(x)  # = -
    os.path.join(x)  # = -
    dict(load=load(x))  # = load
    Disk().load()  # = Disk.load|Disk|Store.load

def b(load):
    pass
`,
    },
    'app/store.py',
  );
  assert.deepEqual(r.lost, []);
  assert.deepEqual(r.dotted, []);
  assert.deepEqual(r.wrong.sort(), [
    'Disk.load app/use.py:10',
    'Disk.load app/use.py:15',
    'Disk.load app/use.py:9',
    'Store.load app/use.py:10',
    'Store.load app/use.py:9',
  ], 'from . import store의 store는 모듈일 수도 값일 수도 있고, x의 타입은 모른다');
});

test('맨 이름으로 메서드를 부르는 언어(Java·C++·Kotlin)는 가리지 않는다', async () => {
  const java = await judge(
    {
      'src/a/P.java': `package a;
import java.util.List;
public class P {
  public void print(String s) {}
  void run(List<String> l, P printer) {
    l.forEach(printer::print); // = P.print
    l.forEach(this::print); // = P.print
    print("x"); // = P.print
  }
}
`,
    },
    'src/a/P.java',
  );
  assert.deepEqual([java.lost, java.wrong], [[], []]);
  const cpp = await judge(
    {
      'src/u.h': 'namespace Utils {\nint clamp(int a) { return a; }\n}\nclass Base {\npublic:\n  static int create() { return 1; }\n};\nclass Derived : public Base {};\n',
      'src/m.cpp': '#include "u.h"\nint run() {\n  Utils::clamp(1); // = clamp\n  return Derived::create(); // = Base.create\n}\n',
    },
    'src/u.h',
  );
  assert.deepEqual(cpp, { lost: [], dotted: [], wrong: [] });
});

test('부르는 것: 적힌 꼴이 가리키는 심볼 하나로 좁히고, 데코레이터에 자기 이름이 있어도 정의 줄을 뺀다', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, 'src/two.rs'), 'pub struct A;\nimpl A { pub fn new() -> A { A } }\npub struct B;\nimpl B { pub fn new() -> B { B } }\npub fn both() {\n    A::new();\n    B::new();\n    let _: Vec<u8> = Vec::new();\n}\n');
  writeFileSync(join(root, 'src/prop.py'), 'class A:\n    @property\n    def size(self):\n        return 1\n\n    @size.setter\n    def size(self, v):\n        pass\n\ndef use(a):\n    return a.size\n');
  await updateCodeIndex(wiki);
  const both = await getCallNeighbors(wiki, 'src/two.rs', 'both');
  assert.deepEqual(both.callees.filter(c => c.confirmed && c.node.callable).map(c => [c.node.symbol, c.lines]), [['A::new', [6]], ['B::new', [7]]]);
  assert.deepEqual((await getSymbolUsages(wiki, 'src/prop.py', 'A.size')).usages.map(u => u.line), [11], '@size.setter는 선언의 일부다');
});


test('윗 타입의 self·this 호출은 아래 타입이 다시 정의한 것의 부르는 쪽으로도 남는다 (템플릿 메서드). 부르는 것은 적힌 타입의 것 하나다', async () => {
  const ts = await judge(
    {
      'src/base.ts': `export abstract class Base {
  run() {
    this.step(); // = Base.step|Mid.step|Leaf.step
  }
  abstract step(): void;
}
export class Mid extends Base {
  step() {}
}
export class Leaf extends Mid {
  step() {}
}
export class Other {
  step() {}
}
`,
    },
    'src/base.ts',
  );
  assert.deepEqual(ts, { lost: [], dotted: [], wrong: [] });
  const py = await judge(
    {
      'm.py': `class Base:
    def run(self):
        self.step()  # = Base.step|Disk.step
    def step(self): ...

class Disk(Base):
    def step(self): ...

class Other:
    def step(self): ...
`,
    },
    'm.py',
  );
  assert.deepEqual(py, { lost: [], dotted: [], wrong: [] });
  const rs = await judge(
    {
      'Cargo.toml': '[package]\nname = "d"\n',
      'src/lib.rs': `pub trait Store {
    fn open(&self);
    fn flush(&self) {
        self.open(); // = Store::open|World::open
    }
}
pub struct World;
impl Store for World {
    fn open(&self) {}
}
`,
    },
    'src/lib.rs',
  );
  assert.deepEqual(rs, { lost: [], dotted: [], wrong: [] });

  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, 'src/tpl.ts'), 'export class Base {\n  run() {\n    this.step();\n  }\n  step() {}\n}\nexport class Leaf extends Base {\n  step() {}\n}\n');
  await updateCodeIndex(wiki);
  assert.deepEqual((await getCallNeighbors(wiki, 'src/tpl.ts', 'Base.run')).callees.map(c => [c.node.symbol, c.confirmed]), [['Base.step', true]]);
});

test('TypeScript: 나중에 불러와 담은 모듈, 타입을 바꿔 읽은 모듈, 모듈을 담은 객체로 부른 자유 함수는 남는다', async () => {
  const r = await judge(
    {
      'src/box.ts': 'export function run() {}\nexport function stop() {}\n',
      'src/a.test.ts': `import * as ns from './box';
let mod: typeof import('./box');
let late: any;
beforeEach(async () => {
  mod = await import('./box');
  late = require('./box');
});
const api = { ...ns, io: ns };
const own = { go: () => 1, run: () => 2 };
export function t() {
  mod.run(); // = run
  late.run(); // = run
  (ns as any).run(); // = run
  api.run(); // = run
  api.io.stop(); // = stop
  own.run(); // = -
}
`,
    },
    'src/box.ts',
  );
  assert.deepEqual(r, { lost: [], dotted: [], wrong: [] });
});

test('Rust: 소문자로 지은 타입과 macro_rules!의 되풀이 안에서 부른 것은 남는다', async () => {
  const r = await judge(
    {
      'Cargo.toml': '[package]\nname = "d"\n',
      'src/lib.rs': `#[allow(non_camel_case_types)]
pub struct f32x4;
impl f32x4 {
    pub fn splat() {}
}
pub trait Part {
    fn init();
}
pub struct A;
impl A {
    pub fn make() {}
}
pub fn a() {
    f32x4::splat(); // = f32x4::splat
}
macro_rules! parts {
    ($($name:ident),*) => {
        pub fn all() {
            $($name::init();)* // = Part::init
            $(A::make(); stringify!($name);)* // = A::make
        }
    };
}
`,
    },
    'src/lib.rs',
  );
  assert.deepEqual(r, { lost: [], dotted: [], wrong: [] });
});

test('바깥 것과 이름이 같은 매개변수·지역 변수로 부른 메서드, 풀지 못한 저장소 안 import로 얻은 값의 메서드, 모듈에서 꺼낸 함수는 남는다', async () => {
  const ts = await judge(
    {
      'src/pdf.ts': 'export class Pdf {\n  addPage() {}\n  exec() {}\n}\nexport function run() {}\n',
      'src/a.ts': `import path from 'node:path';
import * as ns from './pdf';
import type { Pdf } from './pdf';
import { conn } from '@/conn';
import { gen } from './generated';
export function a(document: Pdf) {
  document.addPage(); // = Pdf.addPage
}
export function b(path: Pdf) {
  const process = new ns.Pdf();
  process.exec(); // = Pdf.exec
  path.exec(); // = Pdf.exec
}
export function c() {
  conn.exec(); // = Pdf.exec
  gen.exec(); // = Pdf.exec
  const { run } = ns;
  run(); // = run
}
export function d() {
  document.addPage(); // = -
  path.exec(); // = -
}
`,
    },
    'src/pdf.ts',
  );
  assert.deepEqual(ts, { lost: [], dotted: [], wrong: [] });
  const py = await judge(
    {
      'app/__init__.py': '',
      'app/jobs.py': 'class Jobs:\n    def get(self): pass\n',
      'app/use.py': `import queue
import json
from app.jobs import Jobs

def a(queue: Jobs):
    queue.get()  # = Jobs.get

def b():
    queue = Jobs()
    queue.get()  # = Jobs.get

def c(object):
    object.get()  # = Jobs.get

def d():
    json.get()  # = -
    queue.get()  # = -
`,
    },
    'app/jobs.py',
  );
  assert.deepEqual(py, { lost: [], dotted: [], wrong: [] });
});
