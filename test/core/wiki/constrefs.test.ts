import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getIntentDoc, getIntentStatus, pushAfterEdit, refreshWiki, resolveStaleLinks, writeIntentDoc } from '../../../src/core/api.ts';
import { extractConstMentions } from '../../../src/core/wiki/refs.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const S = 'session-const';

function put(root: string, rel: string, text: string) {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), text);
}

const LIMITS = 'src/sim/limits.ts';
const limits = (range: number) => `export const CAMP_RANGE = ${range};\nconst TIGHT_GAP = 2;\nexport const COOKED_BITE_RESTORE = 0.4;\n`;

async function withLimits() {
  const { root, wiki } = setupFixtureWiki();
  put(root, LIMITS, limits(40));
  await refreshWiki(wiki);
  return { root, wiki };
}

const valueLinks = async (wiki: Parameters<typeof getIntentDoc>[0], id: string) =>
  (await getIntentDoc(wiki, id)).links.filter(l => l.source === 'value').map(l => [l.target, l.state]);

test('본문의 상수 이름: 밑줄 있는 대문자 이름과 mod:: 단서만 읽고, 펜스 안과 약어는 뺀다', () => {
  const body = 'Range `CAMP_RANGE`, gap `life::TIGHT_GAP`, acronym `API`, call `run()`.\n\n```\nconst X = `FENCED_NAME`;\n```\n';
  assert.deepEqual(extractConstMentions(body), [
    { name: 'CAMP_RANGE', scope: null },
    { name: 'TIGHT_GAP', scope: 'life' },
  ]);
});

test('값 인용: 색인 상수로 연결하고(비공개 포함), 없는 이름은 비슷한 이름과 함께 경고한다. 코드가 쓰는 이름(환경 변수)은 경고하지 않는다', async () => {
  const { root, wiki } = await withLimits();
  put(root, 'src/sim/env.ts', 'export const fast = process.env.SIM_FAST_MODE;\n');
  await refreshWiki(wiki);
  const w = writeIntentDoc(wiki, {
    type: 'topic',
    title: 'Camp',
    body: 'Reach is 40 tiles (`CAMP_RANGE`), gap 2 (`limits::TIGHT_GAP`), bite 0.4 days (`COOK_BITE_RESTORE`), unrelated `ZZQ_NOTHING_LIKE`, env `SIM_FAST_MODE`.',
  });
  assert.deepEqual(await valueLinks(wiki, w.id), [[`${LIMITS}#CAMP_RANGE`, 'ok'], [`${LIMITS}#TIGHT_GAP`, 'ok']]);
  assert.deepEqual(w.warnings.map(x => [x.key, x.params['name'], x.params['similar']]), [
    ['intent.warn.unknownConstSimilar', 'COOK_BITE_RESTORE', 'COOKED_BITE_RESTORE'],
    ['intent.warn.unknownConst', 'ZZQ_NOTHING_LIKE', ''],
  ]);
  assert.equal(getIntentStatus(wiki).warnings.filter(x => x.path === w.path).length, 2, '현황 경고에도 남는다');
});

test('클래스 안의 상수: Java static final과 Kotlin companion const를 이름만으로도 Type.NAME으로도 잇고, enum 값은 이름만 같은 상수로 잇지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  const order = (lines: number, name = 'MAX_LINES') => `package a;\n\npublic class Order {\n    private static final int ${name} = ${lines};\n}\n`;
  put(root, 'app/Order.java', order(20));
  put(root, 'app/Cart.java', 'package a;\n\npublic class Cart {\n    static final int MAX_LINES = 5;\n    static final int NOT_FOUND = 404;\n}\n');
  put(root, 'app/State.java', 'package a;\n\npublic enum State { NOT_FOUND }\n');
  put(root, 'app/View.kt', 'package a\n\nclass View {\n    companion object {\n        const val MAX_TITLE = 40\n    }\n}\n');
  await refreshWiki(wiki);
  const w = writeIntentDoc(wiki, { type: 'topic', title: 'Order', body: 'Up to 20 lines (`Order.MAX_LINES`), 40 letters (`MAX_TITLE`), state `State.NOT_FOUND`, and `Order.NO_SUCH`.' });
  assert.deepEqual(await valueLinks(wiki, w.id), [['app/Order.java#Order.MAX_LINES', 'ok'], ['app/View.kt#View.MAX_TITLE', 'ok']]);
  assert.deepEqual(w.warnings.map(x => x.params['name']), ['NO_SUCH']);
  put(root, 'app/Order.java', order(50));
  await refreshWiki(wiki);
  assert.deepEqual((await valueLinks(wiki, w.id)).map(l => l[1]), ['drift', 'ok']);
  put(root, 'app/Order.java', order(50, 'LINE_LIMIT'));
  await refreshWiki(wiki);
  assert.deepEqual((await valueLinks(wiki, w.id)).map(l => l[1]), ['broken', 'ok'], '사라진 이름은 남의 MAX_LINES로 옮겨 가지 않고 끊긴다');
});

test('값이 바뀌면 stale이 아니라 값 바뀜으로 알리고(막지 않음), AI가 해소하면 사람 확인 목록에 남는다', async () => {
  const { root, wiki } = await withLimits();
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Camp reach', body: '## Decision\n\nCamps reach 40 tiles (`CAMP_RANGE`).', covers: ['src/auth/**'] }).id;
  acceptIntentDoc(wiki, dec);
  const topic = writeIntentDoc(wiki, { type: 'topic', title: 'Camps', body: 'A camp covers 40 tiles (`CAMP_RANGE`).' }).id;
  await refreshWiki(wiki);
  put(root, LIMITS, limits(45));
  const notice = await pushAfterEdit(wiki, S, join(root, LIMITS));
  assert.equal(notice.kind, 'notice');
  assert.match(notice.text!, new RegExp(`${dec} \\(Camp reach\\) → ${LIMITS}#CAMP_RANGE`));
  // 승인된 결정의 숫자는 규칙이다. 주제의 본문은 코드를 따라간다
  assert.match(notice.text!, new RegExp(`${dec}[^\\n]*\\n[\\s\\S]*supersedes[\\s\\S]*${topic} \\(Camps\\)[^\\n]*\\n[^\\n]*fix the body`));
  assert.doesNotMatch(notice.text!.split(topic)[0]!, /fix the body/);
  assert.deepEqual(await valueLinks(wiki, dec), [[`${LIMITS}#CAMP_RANGE`, 'drift']]);
  assert.equal(getIntentStatus(wiki).stale.length, 0, 'stale로 세지 않는다');
  assert.equal(resolveStaleLinks(wiki, dec, { reviewer: 'ai', note: '본문의 40을 45로 고침' }), 1);
  assert.deepEqual(await valueLinks(wiki, dec), [[`${LIMITS}#CAMP_RANGE`, 'ok']]);
});

test('같은 이름이 여럿이면 전에 연결한 것을 지키고, 새 문서는 경고한다. 이름이 사라지면 전에 연결한 것은 끊김이 된다', async () => {
  const { root, wiki } = await withLimits();
  const first = writeIntentDoc(wiki, { type: 'topic', title: 'Camp', body: 'Reach (`CAMP_RANGE`).' }).id;
  put(root, 'src/other/limits.ts', 'export const CAMP_RANGE = 10;\n');
  await refreshWiki(wiki);
  assert.deepEqual(await valueLinks(wiki, first), [[`${LIMITS}#CAMP_RANGE`, 'ok']], '전에 연결한 쪽');
  const second = writeIntentDoc(wiki, { type: 'topic', title: 'Other', body: 'Reach (`CAMP_RANGE`).' });
  assert.deepEqual(second.warnings.map(x => x.key), ['intent.warn.ambiguousConst']);
  const scoped = writeIntentDoc(wiki, { type: 'topic', title: 'Scoped', body: 'Reach (`other::CAMP_RANGE`).' });
  assert.deepEqual(scoped.warnings, []);
  assert.deepEqual(await valueLinks(wiki, scoped.id), [['src/other/limits.ts#CAMP_RANGE', 'ok']], 'mod:: 단서로 고른다');

  put(root, LIMITS, 'export const CAMP_REACH = 40;\n');
  put(root, 'src/other/limits.ts', 'export const OTHER = 1;\n');
  await refreshWiki(wiki);
  assert.deepEqual(await valueLinks(wiki, first), [[`${LIMITS}#CAMP_RANGE`, 'broken']]);
});

test('C·C++의 #define과 클래스 상수도 값 인용으로 연결한다: 값이 바뀌면 값 바뀜, 이름이 사라지면 끊김이다', async () => {
  const { root, wiki } = await withLimits();
  const put2 = (cap: number, limits: string) => {
    put(root, 'src/ring.h', `#pragma once\n#define RING_CAP ${cap}\n`);
    put(root, 'src/limits.hpp', limits);
  };
  put2(256, 'struct Limits { static constexpr int MAX_DEPTH = 4; };\n');
  await refreshWiki(wiki);
  const doc = writeIntentDoc(wiki, { type: 'topic', title: 'Ring', body: 'Holds 256 slots (`RING_CAP`), depth 4 (`Limits::MAX_DEPTH`).' });
  assert.deepEqual(doc.warnings, []);
  assert.deepEqual(await valueLinks(wiki, doc.id), [['src/limits.hpp#Limits.MAX_DEPTH', 'ok'], ['src/ring.h#RING_CAP', 'ok']]);
  put2(512, 'struct Limits { static constexpr int DEPTH = 4; };\n');
  await refreshWiki(wiki);
  assert.deepEqual(await valueLinks(wiki, doc.id), [['src/limits.hpp#Limits.MAX_DEPTH', 'broken'], ['src/ring.h#RING_CAP', 'drift']]);
});

test('점으로 적은 앞 조각은 대문자 상수와 그 밖의 상수가 같은 규칙으로 맞춘다: 타입, 파일, 폴더(Go 패키지)가 맞을 때만 잇는다', async () => {
  const { root, wiki } = await withLimits();
  put(root, 'limits/values.go', 'package limits\n\nconst MaxDepth = 4\n\nconst MAX_WIDTH = 9\n');
  put(root, 'cs/Http.cs', 'namespace Shop;\npublic static class Http { public const int NOT_FOUND = 404; public const int Gone = 410; }\npublic enum OrderStatus { NOT_FOUND, Gone }\n');
  await refreshWiki(wiki);
  const doc = writeIntentDoc(wiki, { type: 'topic', title: 'Limits', body: 'Depth 4 (`limits.MaxDepth`), width 9 (`limits.MAX_WIDTH`), 404 (`Http.NOT_FOUND`), 410 (`Http.Gone`).' });
  assert.deepEqual(await valueLinks(wiki, doc.id), [['cs/Http.cs#Http.Gone', 'ok'], ['cs/Http.cs#Http.NOT_FOUND', 'ok'], ['limits/values.go#MAX_WIDTH', 'ok'], ['limits/values.go#MaxDepth', 'ok']]);
  const states = writeIntentDoc(wiki, { type: 'topic', title: 'States', body: 'An order is `OrderStatus.NOT_FOUND` or `OrderStatus.Gone`.' });
  assert.deepEqual(await valueLinks(wiki, states.id), [], 'enum 값은 이름만 같은 상수로 잇지 않는다');
});

test('대문자가 아닌 상수(kMaxFires, MaxLines)는 숫자로 정한 상수 하나와만 맞을 때 잇고, 못 이어도 값 인용 경고는 없다', async () => {
  const { root, wiki } = await withLimits();
  const cs = (max: number) => `namespace Shop;\npublic class Order {\n    public const int MaxLines = ${max}, SoftLines = 50;\n    public static readonly Order Empty = new Order(1);\n    public int Total { get { return 3; } }\n}\n`;
  put(root, 'cs/Order.cs', cs(100));
  put(root, 'cpp/pool.hpp', '#pragma once\nnamespace sim {\nconstexpr uint32_t kMaxFires = 128;\nconstexpr double kGain = 0.5;\n}\n');
  put(root, 'cpp/other.cpp', 'static const double kGain = 0.7;\n');
  await refreshWiki(wiki);
  const doc = writeIntentDoc(wiki, {
    type: 'topic',
    title: 'Order',
    body: 'Up to 100 lines (`Order.MaxLines`), 50 soft (`SoftLines`), 128 fires (`sim::kMaxFires`), gain 0.5 (`kGain`), `Empty`, `Total`, `Order`, `int.MaxLines`.',
  });
  assert.deepEqual(doc.warnings.filter(w => w.key.startsWith('intent.warn.') && /Const/.test(w.key)), []);
  assert.deepEqual(await valueLinks(wiki, doc.id), [['cpp/pool.hpp#kMaxFires', 'ok'], ['cs/Order.cs#Order.MaxLines', 'ok'], ['cs/Order.cs#Order.SoftLines', 'ok']], '이름이 둘인 kGain, 숫자가 아닌 상수와 프로퍼티는 잇지 않는다');
  put(root, 'cs/Order.cs', cs(200));
  put(root, 'cpp/later.cpp', 'static const int kMaxFires = 4;\n');
  await refreshWiki(wiki);
  assert.deepEqual(await valueLinks(wiki, doc.id), [['cpp/pool.hpp#kMaxFires', 'ok'], ['cs/Order.cs#Order.MaxLines', 'drift'], ['cs/Order.cs#Order.SoftLines', 'drift']], '같은 이름이 더 생겨도 전에 이은 것은 남는다');
  put(root, 'cpp/pool.hpp', '#pragma once\nnamespace sim {\nconstexpr uint32_t kBase = 4;\nconstexpr uint32_t kMaxFires = kBase * 64;\nconstexpr double kGain = 0.5;\n}\n');
  await refreshWiki(wiki);
  assert.deepEqual((await valueLinks(wiki, doc.id))[0], ['cpp/pool.hpp#kMaxFires', 'drift'], '숫자가 식으로 바뀐 것도 값 바뀜이다. 연결을 조용히 놓지 않는다');
});

test('문서를 직접 고치면 그 문서의 경고를 바로 알린다', async () => {
  const { root, wiki } = await withLimits();
  const w = writeIntentDoc(wiki, { type: 'topic', title: 'Camp', body: 'Reach (`CAMP_RANGE`).' });
  writeFileSync(join(root, w.path), readText(root, w.path).replace('CAMP_RANGE', 'CAMP_RANGES'));
  const notice = await pushAfterEdit(wiki, S, join(root, w.path));
  assert.equal(notice.kind, 'notice');
  assert.match(notice.text!, /CAMP_RANGES/);
  assert.match(notice.text!, /CAMP_RANGE\b/);
});

function readText(root: string, rel: string): string {
  return readFileSync(join(root, rel), 'utf8');
}

test('코드에 정의는 있지만 심볼이 아닌 상수(클래스 안, 조건 안, 객체의 숫자)를 인용하면 값 알림이 오지 않는다고 경고하고, 감싼 심볼을 연결하면 경고하지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  put(root, 'app/settings.py', 'import os\n\nclass Settings:\n    MAX_TOKENS_OUT = 4\n    RETRY_COUNT: int = 3\n\nif os.name == "nt":\n    PATH_LIMIT_WIN = 260\n\ndef go():\n    run(\n        ENV_ONLY_NAME="x",\n    )\n');
  put(root, 'src/limits.ts', 'export class Limits {\n  static readonly PAGE_SIZE_MAX = 50;\n}\nexport const limits = {\n  BATCH_SIZE_MAX: 20,\n};\nspawn("x", { env: { SOME_ENV_LANG: "en" } });\nconst demo = `const SAMPLE_IN_TEXT = 1`;\n');
  put(root, 'src/camp.rs', 'pub struct Camp;\nimpl Camp {\n    pub const RANGE_IN_IMPL: u32 = 4;\n}\n');
  await refreshWiki(wiki);
  const names = ['MAX_TOKENS_OUT', 'RETRY_COUNT', 'PATH_LIMIT_WIN', 'PAGE_SIZE_MAX', 'BATCH_SIZE_MAX', 'RANGE_IN_IMPL', 'ENV_ONLY_NAME', 'SOME_ENV_LANG', 'SAMPLE_IN_TEXT'];
  const body = names.map(n => `한도는 4(\`${n}\`)다.`).join('\n');
  const w = writeIntentDoc(wiki, { type: 'topic', title: 'Limits', body });
  const got = Object.fromEntries(w.warnings.filter(x => x.key === 'intent.warn.untrackedConst').map(x => [x.params['name'], x.params['target']]));
  assert.deepEqual(got, {
    MAX_TOKENS_OUT: 'app/settings.py#Settings',
    RETRY_COUNT: 'app/settings.py#Settings',
    PATH_LIMIT_WIN: 'app/settings.py',
    PAGE_SIZE_MAX: 'src/limits.ts#Limits',
    BATCH_SIZE_MAX: 'src/limits.ts#limits',
    RANGE_IN_IMPL: 'src/camp.rs',
  });
  const linked = writeIntentDoc(wiki, { type: 'topic', title: 'Linked', body: '한도는 4(`MAX_TOKENS_OUT`)다.', covers: ['app/settings.py#Settings'] });
  assert.deepEqual(linked.warnings, [], '감싼 클래스가 바뀌면 stale로 온다');
  put(root, 'src/status.ts', 'export enum Status {\n  NOT_FOUND = 404,\n}\n');
  await refreshWiki(wiki);
  const dotted = writeIntentDoc(wiki, { type: 'topic', title: 'Dotted', body: '한도는 4(`Settings.MAX_TOKENS_OUT`)고, 없으면 `Status.NOT_FOUND`, 바깥 것은 `Other.RETRY_COUNT`다.' });
  assert.deepEqual(dotted.warnings.filter(x => x.key === 'intent.warn.untrackedConst').map(x => x.params['name']), ['MAX_TOKENS_OUT'], '점으로 적은 enum 값과 다른 타입의 것은 이름만 말한 것이다');
});
