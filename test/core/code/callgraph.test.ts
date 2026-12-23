import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getCallNeighbors, updateCodeIndex, writeIntentDoc, writeTerm } from '../../../src/core/api.ts';
import { CALL_GRAPH_SIDE_LIMIT } from '../../../src/core/code/callGraph.ts';
import { setupFixtureWiki as setup } from '../../helpers.ts';

const ids = (links: { node: { path: string; symbol: string }; confirmed: boolean }[]) => links.map(l => [`${l.node.path}#${l.node.symbol}`, l.confirmed]);

test('호출 그래프 부르는 쪽: 쓰인 줄을 품은 심볼로 묶고, import한 파일만 확인되며, 함수 밖(import 줄)은 세기만 한다', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src/use.js'), "export function go() {\n  return hashPassword('x') + hashPassword('y');\n}\n");
  await updateCodeIndex(wiki);
  const r = await getCallNeighbors(wiki, 'src/util/helpers.ts', 'hashPassword');
  assert.equal(r.supported, true);
  assert.deepEqual(ids(r.callers), [
    ['src/auth/service.ts#AuthService.login', true],
    ['src/use.js#go', false],
  ]);
  assert.deepEqual(r.callers[1]!.lines, [2], '한 줄에 두 번 써도 줄은 하나');
  assert.equal(r.topLevel, 1, 'service.ts의 import 줄');
  assert.deepEqual(r.callersMore, { callable: 0, other: 0 });
  assert.equal(r.truncated, false);
});

test('호출 그래프는 시험 코드를 뒤에 둔다: 시험이 한도를 채워도 제품 코드의 부르는 쪽은 남는다', async () => {
  const { root, wiki } = setup();
  const uses = Array.from({ length: CALL_GRAPH_SIDE_LIMIT + 5 }, (_, i) => `export function t${i}() {\n  return hashPassword('x') + hashPassword(\n    hashPassword('y'));\n}\n`).join('');
  writeFileSync(join(root, 'src/helpers.test.ts'), `import { hashPassword } from './util/helpers.ts';\n${uses}`);
  await updateCodeIndex(wiki);
  const r = await getCallNeighbors(wiki, 'src/util/helpers.ts', 'hashPassword');
  assert.equal(r.callers[0]!.node.symbol, 'AuthService.login', '쓰인 줄이 더 많은 시험보다 앞');
  assert.equal(r.callers.length, CALL_GRAPH_SIDE_LIMIT);
  assert.equal(r.callersMore.callable, 6);
});

test('호출 그래프 불리는 쪽: 후보가 하나면 확인되고 여럿이면 이름만 같음이며, 재귀·자기 멤버는 빼고, 타입 선언은 함수가 아닌 노드로 표시한다', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src/util/rec.ts'), 'export function walk(n: number): number {\n  return n ? walk(n - 1) : 0;\n}\nexport function start() {\n  return walk(3);\n}\n');
  writeFileSync(join(root, 'src/util/shape.ts'), 'export interface Shape {\n  w: number;\n}\nexport function area(s: Shape) {\n  return s.w;\n}\n');
  writeFileSync(join(root, 'src/util/pick.ts'), 'export function pick() {\n  return 1;\n}\nexport class Box {\n  pick() {\n    return 2;\n  }\n}\nexport function use() {\n  return pick();\n}\nexport class Bag {\n  pick() {\n    return 3;\n  }\n}\nexport function useAny(b: { pick(): number }) {\n  return b.pick();\n}\n');
  await updateCodeIndex(wiki);

  const walk = await getCallNeighbors(wiki, 'src/util/rec.ts', 'walk');
  assert.deepEqual(ids(walk.callers), [['src/util/rec.ts#start', true]], '자기 안의 재귀 호출은 부르는 쪽이 아니다');
  assert.deepEqual(ids(walk.callees), [], '자기 자신은 불리는 쪽이 아니다');

  const create = await getCallNeighbors(wiki, 'src/auth/service.ts', 'createAuth');
  assert.deepEqual(create.callees.map(l => [l.node.symbol, l.node.kind, l.node.callable, l.confirmed]), [['AuthService', 'class', true, true]], '클래스는 생성 호출로 불린다');

  const area = await getCallNeighbors(wiki, 'src/util/shape.ts', 'area');
  assert.deepEqual(area.callees.map(l => [l.node.symbol, l.node.callable]), [['Shape', false]], '타입 선언은 함수가 아닌 노드(스위치로만 보임)');

  const use = await getCallNeighbors(wiki, 'src/util/pick.ts', 'use');
  assert.deepEqual(ids(use.callees), [['src/util/pick.ts#pick', true]], '맨 이름으로는 메서드(Box.pick)를 부를 수 없어 후보가 하나다');
  const useAny = await getCallNeighbors(wiki, 'src/util/pick.ts', 'useAny');
  assert.deepEqual(ids(useAny.callees).sort(), [['src/util/pick.ts#Bag.pick', false], ['src/util/pick.ts#Box.pick', false]], '받는 값의 타입을 모르면 후보가 둘이고, 어느 쪽도 확인되지 않는다');
});

test('호출 그래프 노드는 용어집 말과 걸린 결정을 함께 준다', async () => {
  const { wiki } = setup();
  await updateCodeIndex(wiki);
  writeTerm(wiki, { code: 'hashPassword', term: '비밀번호 해시', def: '비밀번호를 저장용 해시로 바꾼다' });
  acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: 'Hash', body: '## 결정\n\n비밀번호는 해시로만 저장한다.', covers: ['src/util/helpers.ts#hashPassword'] }).id);
  const r = await getCallNeighbors(wiki, 'src/auth/service.ts', 'AuthService.login');
  const hash = r.callees.find(l => l.node.symbol === 'hashPassword')!;
  assert.equal(hash.node.term, '비밀번호 해시');
  assert.equal(hash.node.docs.length, 1);
  assert.equal(r.center.term, null);
});

test('호출 그래프의 실선은 부르는 꼴이 있는 연결만이다: 넘기기만 한 함수와 같은 이름의 필드·변수는 이름만 같음이다 (DEC-188)', async () => {
  const { root, wiki } = setup();
  writeFileSync(join(root, 'src/util/kit.tsx'), `export function plain() { return 1; }
export function typed<T>(x: T) { return x; }
export function optional() { return 1; }
export function Button() { return null; }
export function mark(c: unknown) { return c; }
export function passed() { return 1; }
export function size() { return 1; }
export class Holder {}
`);
  writeFileSync(join(root, 'src/util/useKit.tsx'), `import { Button, Holder, mark, optional, passed, plain, size, typed } from './kit.tsx';
export function user(box: { size: number }, h: Map<string, Holder>) {
  plain();
  typed<{ a: string; f: () => void }>({ a: '', f: () => undefined });
  optional?.();
  [1].map(passed);
  if (box.size < 3 && box.size > (1)) return h;
  return <Button />;
}
export @mark class Marked {}
`);
  writeFileSync(join(root, 'src/calls.kt'), `package app

fun block(f: () -> Unit) { f() }
class Box
fun start(): Box {
  block { }
  return Box()
}
fun empty(): Box? {
  return null
}
`);
  writeFileSync(join(root, 'src/calls.rs'), `macro_rules! shout { () => {}; }
fn turbo<T>() {}
fn count() {}
struct Bag { count: usize }
fn run(bag: Bag) -> bool {
  shout!();
  turbo::<Vec<u8>>();
  bag.count != 0
}
`);
  await updateCodeIndex(wiki);
  const callees = async (path: string, symbol: string) => Object.fromEntries((await getCallNeighbors(wiki, path, symbol)).callees.map(l => [l.node.symbol, l.confirmed]));
  assert.deepEqual(await callees('src/util/useKit.tsx', 'user'), { plain: true, typed: true, optional: true, Button: true, passed: false, Holder: false }, '값의 필드(box.size)는 자유 함수 size가 아니다');
  assert.deepEqual(await callees('src/calls.kt', 'start'), { block: true, Box: true });
  assert.deepEqual(await callees('src/calls.kt', 'empty'), { Box: false }, '돌려주는 타입 뒤의 중괄호는 함수 본문이다');
  const run = await callees('src/calls.rs', 'run');
  assert.deepEqual([run['turbo'], run['count']], [true, undefined], '값의 필드(bag.count)는 자유 함수 count가 아니다');
  if ('shout' in run) assert.equal(run['shout'], true);

  // 부르는 쪽도 같은 기준이다
  const callers = async (symbol: string) => ids((await getCallNeighbors(wiki, 'src/util/kit.tsx', symbol)).callers).filter(([id]) => id === 'src/util/useKit.tsx#user');
  assert.deepEqual(await callers('plain'), [['src/util/useKit.tsx#user', true]]);
  assert.deepEqual(await callers('passed'), [['src/util/useKit.tsx#user', false]]);
  assert.deepEqual(await callers('size'), [['src/util/useKit.tsx#user', false]]);
});

test('C·C++: 헤더 원형과 .cpp 정의를 한 심볼로 본다. 헤더를 include한 파일이 부르면 확인되고, 불리는 쪽은 본문이 있는 정의로 잇는다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'cpp'), { recursive: true });
  const put = (name: string, text: string) => writeFileSync(join(root, 'cpp', name), text);
  put('world.hpp', '#pragma once\nclass World {\npublic:\n  void tick(double dt);\n  int size() const { return n_; }\n  int n_;\n};\nint next_id();\nvoid sleep_ms(int ms);\n');
  put('world.cpp', '#include "world.hpp"\nstatic double half(double v) {\n  return v / 2;\n}\nvoid World::tick(double dt) {\n  n_ = half(dt);\n}\nint next_id() {\n  return 1;\n}\n');
  put('sleep_win.cpp', '#include "world.hpp"\nvoid sleep_ms(int ms) {\n  Sleep(ms);\n}\n');
  put('sleep_posix.cpp', '#include "world.hpp"\nvoid sleep_ms(int ms) {\n  usleep(ms);\n}\n');
  put('app.cpp', '#include "world.hpp"\nint run(World &w) {\n  w.tick(0.1);\n  sleep_ms(1);\n  return w.size() + next_id();\n}\n');
  put('other.cpp', 'struct Clock { void tick(double dt); };\nvoid beat(Clock &c) {\n  c.tick(1);\n}\n');
  await updateCodeIndex(wiki);
  const tick = await getCallNeighbors(wiki, 'cpp/world.cpp', 'World.tick');
  assert.deepEqual(ids(tick.callers), [['cpp/app.cpp#run', true], ['cpp/other.cpp#beat', false]]);
  assert.deepEqual(ids(tick.callees.filter(c => c.confirmed)), [['cpp/world.cpp#half', true]], '자기 원형은 불리는 쪽이 아니다');
  const run = await getCallNeighbors(wiki, 'cpp/app.cpp', 'run');
  assert.deepEqual(ids(run.callees.filter(c => c.confirmed)), [
    ['cpp/world.cpp#next_id', true],
    ['cpp/world.cpp#World.tick', true],
    ['cpp/world.hpp#sleep_ms', true],
    ['cpp/world.hpp#World.size', true],
  ], '정의가 여럿이면(플랫폼별) 원형을, 헤더에 본문이 있으면 헤더를 가리킨다');
});

test('C·C++: 바깥 이름 공간이 다르거나 이 파일에서만 부르는 정의는 헤더 원형과 짝짓지 않는다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'cpp'), { recursive: true });
  const put = (name: string, text: string) => writeFileSync(join(root, 'cpp', name), text);
  put('audio.h', '#pragma once\nnamespace audio {\nint init();\nint level();\nint mute();\nint gain();\nint stop();\nclass Bus { void open(); static int count(); };\n}\nnamespace video {\nclass Bus { void open(); };\n}\n');
  put('video.cpp', '#include "audio.h"\nnamespace video {\nint init() {\n  return 1;\n}\nvoid Bus::open() {\n}\n}\nnamespace {\nint level() {\n  return 2;\n}\n}\nstatic int mute() {\n  return 3;\n}\n');
  put('audio.cpp', '#include "audio.h"\nint audio::gain() {\n  return 4;\n}\nnamespace audio {\nint stop() {\n  return 5;\n}\nint Bus::count() {\n  return 6;\n}\n}\nvoid audio::Bus::open() {\n}\n');
  put('main.cpp', '#include "audio.h"\nint main() {\n  audio::init(); audio::level(); audio::mute();\n  audio::gain(); audio::stop();\n  return audio::Bus::count();\n}\n');
  await updateCodeIndex(wiki);
  const main = await getCallNeighbors(wiki, 'cpp/main.cpp', 'main');
  assert.deepEqual(ids(main.callees.filter(c => c.node.callable)).map(([id]) => id).sort(), [
    'cpp/audio.cpp#Bus.count',
    'cpp/audio.cpp#gain',
    'cpp/audio.cpp#stop',
    'cpp/audio.h#Bus',
    'cpp/audio.h#init',
    'cpp/audio.h#level',
    'cpp/audio.h#mute',
  ]);
  const confirmed = async (path: string, symbol: string) => (await getCallNeighbors(wiki, path, symbol)).callers.map(c => [c.node.symbol, c.confirmed]);
  assert.deepEqual(await confirmed('cpp/video.cpp', 'init'), [['main', false]]);
  assert.deepEqual(await confirmed('cpp/video.cpp', 'level'), [['main', false]]);
  assert.deepEqual(await confirmed('cpp/audio.cpp', 'gain'), [['main', true]]);
});

test('C·C++: 클래스 이름을 생성자 본문으로 바꾸지 않고, 같은 이름의 자유 함수와 멤버를 서로의 본문으로 보지 않는다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'cpp'), { recursive: true });
  const put = (name: string, text: string) => writeFileSync(join(root, 'cpp', name), text);
  put('file.h', '#pragma once\nint open(void);\nclass File {\npublic:\n  File(int n);\n  int open(void);\n};\n');
  put('file.cpp', '#include "file.h"\nFile::File(int n) {\n}\nint File::open(void) {\n  return 1;\n}\n');
  put('main.cpp', '#include "file.h"\nint use(File &f) {\n  return 1;\n}\nint main() {\n  return open();\n}\n');
  await updateCodeIndex(wiki);
  assert.deepEqual(ids((await getCallNeighbors(wiki, 'cpp/main.cpp', 'use')).callees), [['cpp/file.h#File', false]], '타입으로만 썼으므로 부르는 것은 아니지만 클래스를 가리킨다');
  assert.deepEqual(ids((await getCallNeighbors(wiki, 'cpp/main.cpp', 'main')).callees), [['cpp/file.cpp#File.open', false], ['cpp/file.h#open', false]], '어느 쪽인지 모르므로 확인된 것이 아니다');
});

test('C·C++: 내보내기 매크로가 붙은 공개 API의 원형도 매크로 없는 본문과 짝짓는다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'cpp'), { recursive: true });
  const put = (name: string, text: string) => writeFileSync(join(root, 'cpp', name), text);
  put('lib.h', '#pragma once\nLIB_API lib_result lib_start(int a);\nLIB_API std::string lib_text(int a);\nvoid LIB_CALL lib_stop(int a);\n');
  put('lib.cpp', '#include "lib.h"\nlib_result lib_start(int a) {\n  return 0;\n}\nstd::string lib_text(int a) {\n  return "";\n}\n');
  put('stop.c', '#include "lib.h"\nvoid LIB_CALL lib_stop(int a) {\n}\n');
  put('main.cpp', '#include "lib.h"\nint main() {\n  lib_start(1);\n  lib_text(1);\n  lib_stop(1);\n}\n');
  await updateCodeIndex(wiki);
  assert.deepEqual(ids((await getCallNeighbors(wiki, 'cpp/main.cpp', 'main')).callees), [['cpp/lib.cpp#lib_start', true], ['cpp/lib.cpp#lib_text', true], ['cpp/stop.c#lib_stop', true]]);
  assert.deepEqual(ids((await getCallNeighbors(wiki, 'cpp/lib.cpp', 'lib_start')).callers), [['cpp/main.cpp#main', true]]);
});

test('C·C++: 뒤에 매크로가 붙은 공개 API의 원형도 본문과 짝지어 부르는 쪽을 확인한다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'cpp'), { recursive: true });
  const put = (name: string, text: string) => writeFileSync(join(root, 'cpp', name), text);
  put('api.h', '#pragma once\ntypedef struct engine engine;\nLIB_API void engine_set(engine *e, float v) LIB_NOEXCEPT;\n');
  put('api.cpp', '#include "api.h"\nLIB_API void engine_set(engine *e, float v) LIB_NOEXCEPT {\n}\n');
  put('app.cpp', '#include "api.h"\nvoid apply(engine *e) {\n  engine_set(e, 1);\n}\n');
  await updateCodeIndex(wiki);
  assert.deepEqual(ids((await getCallNeighbors(wiki, 'cpp/api.cpp', 'engine_set')).callers), [['cpp/app.cpp#apply', true]]);
  assert.deepEqual(ids((await getCallNeighbors(wiki, 'cpp/api.h', 'engine_set')).callers), [['cpp/app.cpp#apply', true]]);
});

test("C·C++: '#if' 갈래마다 괄호를 따로 연 함수에서 어느 갈래에서 부른 것이든 쓰인 곳과 부르는 쪽에 남는다", async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'c'), { recursive: true });
  const put = (name: string, text: string) => writeFileSync(join(root, 'c', name), text);
  const names = ['win_ready', 'mac_ready', 'unix_ready', 'win_done', 'unix_done'];
  put('api.h', names.map(n => `int ${n}(void);\n`).join(''));
  put('api.c', '#include "api.h"\n' + names.map(n => `int ${n}(void) { return 1; }\n`).join(''));
  put('main.c', `#include "api.h"
int start(int a)
{
#ifdef WIN32
    if (win_ready()) {
#elif defined(MAC)
    if (a) {
        a--;
    } else if (mac_ready()) {
#else
    while (unix_ready()) {
#endif
        a++;
#ifdef WIN32
    } else if (win_done()) {
#else
    } while (unix_done());
    {
#endif
        a--;
    }
    return a;
}
`);
  await updateCodeIndex(wiki);
  for (const n of names) assert.deepEqual(ids((await getCallNeighbors(wiki, 'c/api.c', n)).callers), [['c/main.c#start', true]], n);
});

test('C++: 이름 공간인지 모르고 소속으로 읽은 정의도 헤더 원형과 짝짓는다', async () => {
  const { root, wiki } = setup();
  mkdirSync(join(root, 'cpp'), { recursive: true });
  const put = (name: string, text: string) => writeFileSync(join(root, 'cpp', name), text);
  put('sim.h', 'namespace sim { void step(int n); }\n');
  put('sim.cpp', '#include "sim.h"\nvoid sim::step(int n) {\n}\n');
  put('main.cpp', '#include "sim.h"\nint main() {\n  sim::step(1);\n}\n');
  await updateCodeIndex(wiki);
  assert.deepEqual(ids((await getCallNeighbors(wiki, 'cpp/main.cpp', 'main')).callees), [['cpp/sim.cpp#sim.step', true]]);
  assert.deepEqual(ids((await getCallNeighbors(wiki, 'cpp/sim.cpp', 'sim.step')).callers), [['cpp/main.cpp#main', true]]);
});
