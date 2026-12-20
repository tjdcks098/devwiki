// 문서·용어 검색과 검색 별칭 (REQ-114): 붙여 쓴 말 안쪽, 일부 낱말 일치, 용어집으로 넓히기, 주제·자료의 별칭
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import {
  acceptIntentDoc,
  getGlossary,
  getIntentDoc,
  getIntentStatus,
  refreshWiki,
  searchGlossaryTerms,
  searchIntentDocs,
  setDocAliases,
  setTermAliases,
  syncIntentDocs,
  writeIntentDoc,
  writeTerm,
} from '../../../src/core/api.ts';
import { DevWikiError } from '../../../src/core/errors.ts';
import { queryWords } from '../../../src/core/search.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const NOW = new Date(2026, 11, 20, 10, 0, 0);
const frontmatter = (root: string, rel: string) => parse(/^---\n([\s\S]*?)\n---/.exec(readFileSync(join(root, rel), 'utf8'))![1]!) as Record<string, unknown>;
const isKey = (key: string) => (e: unknown) => e instanceof DevWikiError && e.key === key;

async function setup() {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki, { now: NOW });
  const decision = writeIntentDoc(wiki, { type: 'decision', title: '인증은 모든 핸들러에서 필수다', body: '토큰을 검증한다.', covers: [] }, NOW).id;
  acceptIntentDoc(wiki, decision, NOW);
  return { root, wiki, decision };
}

test('queryWords는 소문자로 맞추고, 겹친 낱말과 (두 글자 이상 낱말이 있을 때) 한 글자 낱말을 버린다', () => {
  assert.deepEqual(queryWords('Auth  auth 의 토큰'), ['auth', '토큰']);
  assert.deepEqual(queryWords('탭'), ['탭'], '한 글자만 쳤으면 그대로 찾는다');
  assert.deepEqual(queryWords('   '), []);
});

test('문서 검색은 붙여 쓴 말 안쪽과 두 글자 낱말도 찾고, 일부 낱말만 맞아도 맞은 수가 많은 순으로 보인다', async () => {
  const { wiki } = await setup();
  const both = writeIntentDoc(wiki, { type: 'note', title: '데이터전처리 흐름', body: '수집한 로그를 정리한다.' }, NOW).id;
  const one = writeIntentDoc(wiki, { type: 'note', title: '다른 메모', body: '전처리는 밤에 돈다.' }, NOW).id;
  assert.deepEqual(searchIntentDocs(wiki, '전처리').map(h => h.id), [both, one], '제목에 맞은 문서가 앞');
  assert.deepEqual(searchIntentDocs(wiki, '로그').map(h => h.id), [both], '두 글자 낱말 (trigram이 못 찾던 것)');
  assert.deepEqual(searchIntentDocs(wiki, '전처리 로그 없는낱말').map(h => h.id), [both, one], '낱말 셋 중 둘·하나만 맞아도 보인다');
  assert.match(searchIntentDocs(wiki, '전처리')[1]!.snippet, /\[전처리\]/);
  const linked = writeIntentDoc(wiki, { type: "note", title: "링크 메모", body: "[[DEC-001]] 뒤에 큐잉 설명." }, NOW).id;
  assert.equal(searchIntentDocs(wiki, "큐잉").find(h => h.id === linked)!.snippet, "# 링크 메모 DEC-001 뒤에 [큐잉] 설명.", "본문 대괄호는 일치 표시와 섞이지 않는다");
  assert.deepEqual(searchIntentDocs(wiki, '없는낱말'), []);
});

test('용어의 말·다른 말로 찾으면 그 코드 이름을 쓴 문서도 찾고, 이름 일부에만 맞은 코드는 치지 않는다', async () => {
  const { wiki } = await setup();
  writeTerm(wiki, { code: 'hashPassword', term: '비밀번호 해시', def: '비밀번호를 해시로 바꾼다', aliases: ['pw hash'] });
  writeTerm(wiki, { code: 'hash', term: '해시값', def: '해시 한 개' });
  const uses = writeIntentDoc(wiki, { type: 'note', title: '저장 규칙', body: '저장 전에 `hashPassword`를 부른다.' }, NOW).id;
  writeIntentDoc(wiki, { type: 'note', title: '무관', body: '`rehash`만 쓴다.' }, NOW);
  const hits = searchIntentDocs(wiki, 'pw');
  assert.deepEqual(hits.map(h => h.id), [uses]);
  assert.deepEqual(hits[0]!.via, ['비밀번호 해시']);
  assert.match(hits[0]!.snippet, /\[hashPassword\]/);
  assert.deepEqual(searchIntentDocs(wiki, '해시값'), [], '`hash`는 hashPassword·rehash 안에서 맞지 않는다');
  const terms = searchGlossaryTerms(wiki, '해시');
  assert.deepEqual(terms.map(x => x.code), ['hashPassword', 'hash']);
  assert.equal(terms[0]!.location?.path, 'src/util/helpers.ts', '코드 자리를 붙여 화면이 그리로 간다');
  assert.equal(terms[1]!.location, undefined, '색인에 없는 이름은 자리가 없다');
  assert.deepEqual(searchGlossaryTerms(wiki, '바꾼다').map(x => x.code), ['hashPassword'], '정의에만 맞아도 보인다');
});

test('주제·자료의 검색 별칭: 제목처럼 치고, 화면에서 고치며, 다른 종류에는 쓰지 않는다', async () => {
  const { root, wiki, decision } = await setup();
  const topic = writeIntentDoc(wiki, { type: 'topic', title: '수집 파이프라인', body: '가져온 파일을 정리한다.', aliases: ['ETL', ' etl ', ''] }, NOW);
  assert.deepEqual(frontmatter(root, topic.path)['aliases'], ['ETL'], '겹침·빈 값은 버린다');
  const note = writeIntentDoc(wiki, { type: 'note', title: '메모', body: 'ETL 작업은 밤에.' }, NOW).id;
  assert.deepEqual(searchIntentDocs(wiki, 'etl').map(h => h.id), [topic.id, note], '별칭에 맞은 문서가 본문에만 맞은 문서보다 앞');
  assert.deepEqual((await getIntentDoc(wiki, topic.id)).aliases, ['ETL']);
  assert.equal((await getIntentDoc(wiki, decision)).aliases, undefined, '별칭을 쓰지 않는 종류는 칸이 없다');

  assert.deepEqual(setDocAliases(wiki, topic.id, ['적재', '적재', 'Loader'], NOW).aliases, ['적재', 'Loader']);
  assert.deepEqual(searchIntentDocs(wiki, 'loader').map(h => h.id), [topic.id]);
  setDocAliases(wiki, topic.id, [], NOW);
  assert.equal(frontmatter(root, topic.path)['aliases'], undefined, '비우면 필드를 지운다');
  assert.deepEqual(searchIntentDocs(wiki, 'loader'), []);

  assert.throws(() => setDocAliases(wiki, decision, ['x'], NOW), isKey('intent.aliasesNotForType'));
  assert.throws(() => writeIntentDoc(wiki, { type: 'decision', title: 'x', aliases: ['y'] }, NOW), isKey('intent.aliasesNotForType'));
  const file = join(root, (await getIntentDoc(wiki, decision)).path);
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^---\n/, '---\naliases: [옛말]\n'));
  syncIntentDocs(wiki, NOW);
  assert.ok(getIntentStatus(wiki).warnings.some(w => w.key === 'intent.warn.notForType'), '결정에 직접 적은 별칭은 경고하고 읽지 않는다');
  assert.deepEqual(searchIntentDocs(wiki, '옛말'), []);
});

test('용어의 다른 말만 바꾸면 말·정의는 그대로다 (GUI)', async () => {
  const { wiki } = await setup();
  writeTerm(wiki, { code: 'hashPassword', term: '비밀번호 해시', def: '정의' });
  assert.deepEqual(setTermAliases(wiki, 'hashPassword', ['pw', 'PW', ' ']).aliases, ['pw']);
  const item = () => getGlossary(wiki).find(g => g.code === 'hashPassword')!;
  assert.deepEqual([item().term, item().def, item().aliases], ['비밀번호 해시', '정의', ['pw']]);
  setTermAliases(wiki, 'hashPassword', []);
  assert.equal(item().aliases, undefined);
  assert.equal(item().term, '비밀번호 해시');
  assert.throws(() => setTermAliases(wiki, 'nope', ['x']), isKey('glossary.notFound'));
});
