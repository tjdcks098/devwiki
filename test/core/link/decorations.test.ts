import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getIntentStatus, getReviewDiff, refreshWiki, writeIntentDoc } from '../../../src/core/api.ts';
import { sha1 } from '../../../src/core/code/extract.ts';
import { loadReviews, saveReviews } from '../../../src/core/link/reviews.ts';
import { currentExplanationHash } from '../../../src/core/tasks/explain.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const NOW = new Date(2026, 11, 23, 10, 0, 0);
const RS = `#[derive(Clone)]
#[serde(deny_unknown_fields)]
pub struct Save {
    pub t: u32,
}
pub struct Plain;
pub struct Api;
impl Api {
    /// 실행
    #[cfg(feature = "x")]
    pub fn run(&self) {}
}
`;
const TS = "export class Users {\n  /** 목록 */\n  @Get('/users')\n  @UseGuards(Auth)\n  list() { return 1; }\n}\n";
const TARGETS = ['src/save.rs#Save', 'src/save.rs#Plain', 'src/save.rs#Api::run', 'src/users.ts#Users.list'];

async function seeded(eol = '\n') {
  const { root, wiki } = setupFixtureWiki();
  const write = (rs: string, ts: string) => {
    writeFileSync(join(root, 'src/save.rs'), rs.replaceAll('\n', eol));
    writeFileSync(join(root, 'src/users.ts'), ts.replaceAll('\n', eol));
  };
  write(RS, TS);
  await refreshWiki(wiki, { now: NOW });
  const id = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: '꾸밈', body: '본문', covers: TARGETS }, NOW).id, NOW).id;
  await refreshWiki(wiki, { now: NOW });
  const stale = async () => (await refreshWiki(wiki, { now: NOW }), getIntentStatus(wiki).stale.filter(s => s.docId === id).map(s => s.target).sort());
  return { root, wiki, id, write, stale };
}

test('Rust 속성과 TS 메서드 데코레이터가 바뀌거나 새로 붙으면 연결된 결정이 stale이 된다', async () => {
  const { wiki, write, stale } = await seeded();
  assert.deepEqual(await stale(), []);
  assert.equal(wiki.db.get<{ doc: string }>("SELECT doc FROM symbols WHERE qualified_name = 'Users.list'")?.doc, '목록', '데코레이터 위의 주석도 문서다');
  const explained = currentExplanationHash(wiki.db, 'src/save.rs', 'Save');
  write(
    RS.replace('#[serde(deny_unknown_fields)]\n', '').replace('pub struct Plain', '#[non_exhaustive]\npub struct Plain').replace('    #[cfg(feature = "x")]\n', ''),
    TS.replace('  @UseGuards(Auth)\n', ''),
  );
  assert.deepEqual(await stale(), [...TARGETS].sort());
  assert.equal(currentExplanationHash(wiki.db, 'src/save.rs', 'Save'), explained, '쉬운 말 설명은 본문에 대한 것이라 낡지 않는다');
});

test('뜻이 바뀌지 않는 속성(allow·expect·warn·inline·doc)과 꾸밈의 줄 나눔은 stale을 만들지 않는다', async () => {
  const { write, stale } = await seeded();
  write(
    RS.replace('pub struct Save', '#[allow(dead_code)]\n#[expect(unused)]\n#[warn(missing_docs)]\npub struct Save').replace('pub struct Plain', '#[doc = "x"]\npub struct Plain').replace('    pub fn run', '    #[inline]\n    pub fn run'),
    TS.replace("@Get('/users')\n  @UseGuards(Auth)", "@Get('/users')\n  // 로그인한 사람만\n  @UseGuards(Auth)"),
  );
  assert.deepEqual(await stale(), []);
  // rustfmt·prettier가 여러 줄로 나누면 끝 쉼표가 붙는다
  write(RS.replace('#[derive(Clone)]', '#[derive(\n    Clone,\n)]'), TS.replace('@UseGuards(Auth)', '@UseGuards(\n    Auth,\n  )'));
  assert.deepEqual(await stale(), []);
});

for (const [name, eol, column] of [['LF', '\n', 'body'], ['CRLF', '\r\n', 'crlf_hash']] as const) {
  test(`꾸밈을 보지 않던 판이 적은 기준점은 본문이 그대로면 조용히 옮긴다 (${name} 파일)`, async () => {
    const { wiki, id, write, stale } = await seeded(eol);
    const old = (target: string) => {
      const [file, symbol] = target.split('#') as [string, string];
      const row = wiki.db.get<{ hash: string; crlf_hash: string }>('SELECT hash, crlf_hash FROM symbols WHERE file = ? AND qualified_name = ?', file, symbol)!;
      return sha1(column === 'body' ? row.hash.split('+')[0]! : row.crlf_hash);
    };
    const reviews = loadReviews(wiki.paths.reviews);
    const now = structuredClone(reviews[id]!);
    for (const t of TARGETS) reviews[id]![t] = { ...reviews[id]![t]!, hash: old(t) };
    assert.notDeepEqual(reviews[id], now);
    saveReviews(wiki.paths.reviews, reviews, '');
    assert.deepEqual(await stale(), []);
    assert.deepEqual(loadReviews(wiki.paths.reviews)[id], now);
    write(RS.replace('#[derive(Clone)]\n', ''), TS);
    assert.deepEqual(await stale(), ['src/save.rs#Save'], '옮긴 뒤의 꾸밈 변경은 잡는다');
  });
}

test('검토 비교의 심볼 범위에 꾸밈 줄이 든다: 본문과 함께 바뀌어도 속성 변경이 가려지지 않는다', async () => {
  const { root, wiki, id, write } = await seeded();
  write(RS.replace('#[serde(deny_unknown_fields)]\n', '').replace('t: u32', 't: u64'), TS);
  await refreshWiki(wiki, { now: NOW });
  const f = (await getReviewDiff(wiki, id, 'src/save.rs#Save')).files[0]!;
  assert.deepEqual([f.focus!.before, f.focus!.after], [[[1, 5]], [[1, 4]]]);
  assert.match(readFileSync(join(root, 'src/save.rs'), 'utf8').split('\n')[0]!, /derive/);
});
