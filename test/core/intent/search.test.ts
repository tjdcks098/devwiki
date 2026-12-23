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
import { queryWords, searchCode, searchRecords, type RecordHit } from '../../../src/core/search.ts';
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

test('괄호·따옴표·문장 부호가 붙은 말로도 찾는다: `pushRead()`는 pushread다. 이름 안에 쓰는 글자는 남긴다', async () => {
  assert.deepEqual(queryWords('`pushRead()`가 뭐야?'), ['pushread', '뭐야']);
  assert.deepEqual(queryWords('searchDocs(db, query)'), ['searchdocs', 'db', 'query']);
  assert.deepEqual(queryWords('.devwiki, C++ node:sqlite src/a.ts#Foo.bar 끝.'), ['.devwiki', 'c++', 'node:sqlite', 'src/a.ts#foo.bar']);
  assert.deepEqual(queryWords('src/app/(auth)/page.tsx app/[slug]/page.tsx 검토/(승인 대기)'), ['src/app/(auth)/page.tsx', 'app/[slug]/page.tsx', '검토/', '승인', '대기'], '폴더 이름의 괄호에서만 가르지 않는다');
  const { wiki } = await setup();
  await refreshWiki(wiki);
  const uses = writeIntentDoc(wiki, { type: 'note', title: '저장 규칙', body: '저장 전에 `hashPassword`를 부른다.' }, NOW).id;
  for (const q of ['hashPassword()', '`hashPassword`', 'hashPassword(raw)', '"저장 규칙"', `[[${uses}]]`]) assert.deepEqual(searchIntentDocs(wiki, q).map(h => h.id), [uses], q);
  assert.deepEqual(searchCode(wiki.db, 'AuthService.login()').map(h => h.symbol), ['AuthService.login']);
  assert.deepEqual(searchCode(wiki.db, '`auth/service.ts#AuthService.login()`').map(h => h.symbol), ['AuthService.login']);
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
  assert.equal(searchIntentDocs(wiki, "큐잉").find(h => h.id === linked)!.snippet, "DEC-001 뒤에 [큐잉] 설명.", "본문 대괄호는 일치 표시와 섞이지 않고, 제목은 되풀이하지 않는다");
  const far = writeIntentDoc(wiki, { type: "note", title: "먼 메모", body: `재시도 이야기.\n\n${"다른 말. ".repeat(40)}\n\n재시도 간격과 백오프를 함께 정한다. 재시도는 세 번.` }, NOW).id;
  assert.match(searchIntentDocs(wiki, "재시도 백오프").find(h => h.id === far)!.snippet, /\[재시도\] 간격과 \[백오프\]를 함께 정한다\. \[재시도\]는 세 번\.$/, "낱말이 모인 자리를 고르고 모두 표시한다");
  const dropped = writeIntentDoc(wiki, { type: "note", title: "버린 방안 메모", body: `## 결정\n\n캐시는 파일로 둔다.\n\n${"다른 말. ".repeat(20)}\n\n## 기각된 대안\n\n- 캐시를 메모리에 둔다: 레디스가 필요하다.` }, NOW).id;
  assert.match(searchIntentDocs(wiki, "캐시 메모리").find(h => h.id === dropped)!.snippet, /\[캐시\]는 파일로 둔다/, "낱말이 더 모였어도 버린 방안보다 결정을 먼저 보인다");
  assert.match(searchIntentDocs(wiki, "레디스").find(h => h.id === dropped)!.snippet, /\[레디스\]/, "버린 방안에만 있으면 그것을 보인다");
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
  assert.deepEqual(hits[0]!.via, ['비밀번호 해시(pw hash)'], '다른 말로만 맞았으면 그 다른 말을 붙여 엉뚱한 다른 말을 알아보게 한다');
  assert.deepEqual(searchIntentDocs(wiki, '비밀번호')[0]!.via, ['비밀번호 해시'], '말로 맞으면 말만 보인다');
  assert.deepEqual(searchGlossaryTerms(wiki, 'pw').map(x => [x.code, x.byAlias]), [['hashPassword', ['pw hash']]], '용어도 다른 말로만 맞은 것을 알린다');
  assert.equal(searchGlossaryTerms(wiki, '비밀번호')[0]!.byAlias, undefined);
  assert.match(hits[0]!.snippet, /\[hashPassword\]/);
  assert.deepEqual(searchIntentDocs(wiki, '해시값'), [], '`hash`는 hashPassword·rehash 안에서 맞지 않는다');
  const terms = searchGlossaryTerms(wiki, '해시');
  assert.deepEqual(terms.map(x => x.code), ['hashPassword', 'hash']);
  assert.equal(terms[0]!.location?.path, 'src/util/helpers.ts', '코드 자리를 붙여 화면이 그리로 간다');
  assert.equal(terms[1]!.location, undefined, '색인에 없는 이름은 자리가 없다');
  assert.deepEqual(searchGlossaryTerms(wiki, '바꾼다').map(x => x.code), ['hashPassword'], '정의에만 맞아도 보인다');
});

test('용어로 맞은 낱말은 그 낱말만 맞은 것으로 센다: 뒤에 오는 안 맞은 낱말까지 세어 엉뚱한 문서가 앞서지 않는다', async () => {
  const { wiki } = await setup();
  writeTerm(wiki, { code: 'hashPassword', term: '비밀번호 지문', def: '비밀번호를 해시로 바꾼다.' });
  const note = (title: string, body: string) => writeIntentDoc(wiki, { type: 'note', title, body, covers: [] }, NOW).id;
  const byTerm = note('저장 방식', '`hashPassword`로 바꿔 둔다.');
  const byWords = note('파서', '로드가 실패하면 캐시하지 않는다.');
  // '지문'은 용어로 첫 문서에만, 나머지 두 낱말은 둘째 문서에만 맞는다
  assert.deepEqual(searchIntentDocs(wiki, '지문 캐시 실패').map(h => h.id).slice(0, 2), [byWords, byTerm]);
});

test('주제·자료의 검색 별칭: 제목처럼 치고, 화면에서 고치며, 다른 종류에는 쓰지 않는다', async () => {
  const { root, wiki, decision } = await setup();
  const topic = writeIntentDoc(wiki, { type: 'topic', title: '수집 파이프라인', body: '가져온 파일을 정리한다.', aliases: ['ETL', ' etl ', ''] }, NOW);
  assert.deepEqual(frontmatter(root, topic.path)['aliases'], ['ETL'], '겹침·빈 값은 버린다');
  const note = writeIntentDoc(wiki, { type: 'note', title: '메모', body: 'ETL 작업은 밤에.' }, NOW).id;
  const etl = searchIntentDocs(wiki, 'etl');
  assert.deepEqual(etl.map(h => h.id), [topic.id, note], '별칭에 맞은 문서가 본문에만 맞은 문서보다 앞');
  assert.deepEqual(etl.map(h => h.alias), [['ETL'], undefined], '제목·본문에 없고 별칭으로만 맞은 것을 알린다');
  assert.equal(searchIntentDocs(wiki, '수집')[0]!.alias, undefined, '제목으로 맞으면 별칭 표시가 없다');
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

test('영문은 낱말 경계로 맞은 것을 앞에 두고, 두 글자 이하 영문은 낱말 통째로만 맞는다 (REQ-116)', async () => {
  const { wiki } = await setup();
  const part = writeIntentDoc(wiki, { type: 'note', title: '화면 capture 흐름', body: '찍는다.' }, NOW).id;
  const whole = writeIntentDoc(wiki, { type: 'note', title: '한도 메모', body: 'cap 값을 넘지 않는다.' }, NOW).id;
  assert.deepEqual(searchIntentDocs(wiki, 'cap').map(h => h.id), [whole, part], '통째 일치(본문)가 앞부분 일치(제목)보다 앞, 앞부분 일치도 보인다');

  const es = writeIntentDoc(wiki, { type: 'note', title: '대구 ES 색인', body: '`esIndex`를 쓴다.' }, NOW).id;
  writeIntentDoc(wiki, { type: 'note', title: 'BootstrapIngress 설정', body: 'Uploader는 results를 올린다.' }, NOW);
  assert.deepEqual(searchIntentDocs(wiki, 'es').map(h => h.id), [es], '`es`는 Ingress·results 안에서 맞지 않고, camelCase 조각(esIndex)에는 맞는다');

  writeTerm(wiki, { code: 'BootstrapIngress', term: '부트스트랩 입구', def: '처음 요청을 받는다' });
  writeTerm(wiki, { code: 'CopyBatchResultUploader', term: '결과 올리기', def: '묶음 결과를 올린다' });
  writeTerm(wiki, { code: 'EsClient', term: '검색 엔진 연결', def: 'ES에 붙는다' });
  assert.deepEqual(searchGlossaryTerms(wiki, '대구 es').map(t => t.code), ['EsClient'], '짧은 낱말이 코드 이름 안쪽에 맞아 용어가 붙지 않는다');
});

test('문서 번호로 찾는다: 그 번호가 맨 앞이고, 앞부분만 치면 번호 순으로 늘어선다. 대체된 문서는 뒤로 가도 잘리지 않는다', async () => {
  const { wiki } = await setup();
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) {
    const { id } = writeIntentDoc(wiki, { type: 'decision', title: `규칙 ${'가나다라마바사아자차카타'[i]}`, body: '## 결정\n\n본문.', ...(i === 11 && { supersedes: ids[0]! }) }, NOW);
    acceptIntentDoc(wiki, id, NOW);
    ids.push(id);
  }
  const at = (n: number) => ids[n]!;
  const find = (q: string, limit?: number) => searchIntentDocs(wiki, q, limit).map(h => h.id);
  assert.deepEqual(find(at(4)), [at(4)]);
  assert.deepEqual([find(at(4).toLowerCase()), find(at(4).replace('-', '')), find(String(Number(at(4).slice(4))))], [[at(4)], [at(4)], [at(4)]]);
  const tens = ids.filter(id => id.startsWith('DEC-01'));
  assert.deepEqual(find('DEC-01'), tens, '앞부분은 번호 순');
  assert.deepEqual(find('dec'), [], '글자만 치면 번호로 보지 않는다');

  const note = writeIntentDoc(wiki, { type: 'note', title: '옛 규칙', body: `${at(0)}을 바꿨다.` }, NOW).id;
  const note2 = writeIntentDoc(wiki, { type: 'note', title: '옛 규칙 둘', body: `${at(0)} 이야기.` }, NOW).id;
  assert.deepEqual(find(at(0)).slice(-1), [at(0)], '대체된 문서는 뒤로 (DEC-051)');
  const two = find(at(0), 2);
  assert.ok(two.length === 2 && two[1] === at(0) && [note, note2, at(11)].includes(two[0]!), '개수 제한에 잘리지 않는다');
});

test('요청·보고서는 번호나 제목으로 찾고, 번호가 맞은 것 → 열린 요청 → 최근 것 순이다', () => {
  const rec = (id: string, title: string, at: string, status?: string): RecordHit => ({ kind: status ? 'request' : 'report', id, title, at, ...(status && { status }) });
  const all = [rec('REQ-001', '로그인 고치기', '2026-12-01', 'done'), rec('REQ-002', '로그인 화면 바꾸기', '2026-11-01', 'open'), rec('REQ-010', '배포', '2026-12-02', 'open'), rec('RPT-001', '로그인 점검 보고', '2026-12-03')];
  const find = (q: string) => searchRecords(all, q).map(r => r.id);
  assert.deepEqual(find('로그인'), ['REQ-002', 'RPT-001', 'REQ-001']);
  assert.deepEqual(find('로그인 화면'), ['REQ-002'], '낱말이 모두 들어야 한다');
  assert.deepEqual([find('REQ-001'), find('rpt1'), find('req-00'), find('없음')], [['REQ-001'], ['RPT-001'], ['REQ-002', 'REQ-001'], []], '앞의 0은 빼고 쳐도 되고, 0으로 시작하면 번호를 치는 중으로 본다');
  for (const q of ['[[REQ-010]]', '`REQ-010`', '(REQ-010)', 'REQ-010.']) assert.deepEqual(find(q), ['REQ-010'], `괄호·따옴표가 붙은 번호로도 찾는다: ${q}`);
});

test('코드 이름 검색은 위키가 쓰는 경로#심볼 표기를 그대로 받는다', async () => {
  const { wiki } = await setup();
  await refreshWiki(wiki);
  assert.deepEqual(searchCode(wiki.db, 'auth/service.ts#AuthService.login').map(h => [h.path, h.symbol]), [['src/auth/service.ts', 'AuthService.login']]);
  assert.deepEqual(searchCode(wiki.db, 'src/nope.ts#AuthService'), []);
});

test('검색어 전체가 제목·별칭에 통째로 든 문서가 그 말을 본문에 더 많이 쓴 문서보다 앞이다 (REQ-116)', async () => {
  const { wiki } = await setup();
  const hub = writeIntentDoc(wiki, { type: 'topic', title: '대구 ES 리허설', body: '현장 모음.' }, NOW).id;
  const mention = writeIntentDoc(wiki, { type: 'note', title: '대구 일정과 ES 리허설 회고', body: '대구 ES 리허설은 [[대구 ES 리허설]]에 모았다. 대구 ES 리허설 둘째 날.' }, NOW).id;
  assert.deepEqual(searchIntentDocs(wiki, '대구 ES 리허설').map(h => h.id), [hub, mention]);
});

test('조사가 붙은 말, 띄어쓰기만 다른 말, 붙여 쓴 두 낱말로도 찾는다 (한글)', async () => {
  const { wiki } = await setup();
  const note = (title: string, body: string) => writeIntentDoc(wiki, { type: 'note', title, body }, NOW).id;
  const edit = note('첫 편집 차단', '걸린 규칙을 보인다.');
  const tab = note('화면 나눔', '검토 탭에 판정할 것을 모은다.');
  const install = note('설치 안내', '설치하는 방법을 적는다.');
  const find = (q: string) => searchIntentDocs(wiki, q);
  assert.deepEqual(find('편집을').map(h => h.id), [edit]);
  assert.deepEqual(find('편집에서는 뭐가 막나?').map(h => h.id), [edit]);
  assert.deepEqual(find('검토탭').map(h => h.id), [tab]);
  assert.match(find('검토탭')[0]!.snippet, /\[검토 탭\]/, '글에 있는 그대로 표시한다');
  assert.deepEqual(find('검토탭에서').map(h => h.id), [tab], '조사와 띄어쓰기가 함께 달라도 찾는다');
  assert.deepEqual(find('설치방법').map(h => h.id), [install], '어디에도 없는 말은 둘로 갈라 찾는다');
  assert.deepEqual(find('설치우주선'), [], '한쪽만 위키에 있으면 가르지 않는다');

  // 조사처럼 보이는 글자로 끝나는 이름씨는 친 그대로 든 문서가 앞이다
  const restart = note('재시작 순서', '재시작 재시작 재시작');
  const retry = note('재시도 간격', '세 번까지 한다.');
  assert.deepEqual(find('재시도').map(h => h.id), [retry, restart]);
  // 뒤에 조사가 또 붙은 곳이 있으면 이름씨다. 조사를 떼지 않아, 제목에 "재시"가 든 문서가 본문에서 다룬 문서를 이기지 않는다
  const policy = note('실패 처리', '재시도를 세 번까지 한다.');
  assert.deepEqual(find('재시도').map(h => h.id), [retry, policy]);
});

test('위키에 없는 말은 억지로 맞추지 않는다: 영문 낱말 안, 다른 말의 앞 글자, 붙여 넣은 긴 덩어리', async () => {
  const { wiki } = await setup();
  const note = (title: string, body: string) => writeIntentDoc(wiki, { type: 'note', title, body }, NOW).id;
  note('묶음 만들기', 'web 화면을 pack으로 묶는다. 결정 문서를 적는다.');
  const install = note('설치 안내', '설치하는 방법을 적는다. 걸린 규칙을 보인다.');
  const find = (q: string) => searchIntentDocs(wiki, q).map(h => h.id);
  assert.deepEqual(find('webpack을'), [], 'web과 pack으로 가르지 않는다');
  assert.deepEqual(find('결정문'), [], '"결정 문서"에 맞지 않는다');
  assert.deepEqual(find('설치방법'), [install]);
  assert.deepEqual(find('설치하는방법을적는다걸린규칙을보인다'), [], '긴 덩어리는 가르지 않는다 (천 글자면 십 초가 넘게 걸렸다)');
});

test('여러 낱말로 찾으면 드문 낱말이 맞은 문서가 흔한 낱말만 여럿 맞은 문서보다 앞이다', async () => {
  const { wiki } = await setup();
  for (let i = 0; i < 8; i++) writeIntentDoc(wiki, { type: 'note', title: `메모 ${i}`, body: '화면에서 파일을 보는 일을 적는다.' }, NOW);
  const rare = writeIntentDoc(wiki, { type: 'note', title: '열쇠고리', body: '암호화 보관소를 쓴다.' }, NOW).id;
  assert.equal(searchIntentDocs(wiki, '화면에서 파일을 보관소')[0]!.id, rare);
});

test('짧은 검색어: 낱말 하나면 그 말을 제목에 두고 많이 쓴 긴 주제 페이지가 짧은 결정에 밀리지 않는다', async () => {
  const { wiki } = await setup();
  const long = (word: string) => `${word} 이야기를 적는다. `.repeat(6) + '여기서는 곁가지로 다른 일도 길게 풀어 쓴다. '.repeat(120);
  const topic = (title: string, word: string) => writeIntentDoc(wiki, { type: 'topic', title, body: long(word) }, NOW).id;
  const rule = (title: string, body: string) => {
    const { id } = writeIntentDoc(wiki, { type: 'decision', title, body: `## 결정\n\n${body}`, covers: [] }, NOW);
    acceptIntentDoc(wiki, id, NOW);
    return id;
  };
  const hub = topic('앱과 허브', '허브');
  const approval = topic('제안과 승인', '승인');
  const install = topic('MCP·CLI·설치', '설치');
  const hubScreen = rule('허브 화면은 프로젝트를 나란히 보인다', '허브 화면에서 고른다.');
  const hubOrder = rule('허브 목록은 이름 순이다', '허브 목록을 이름으로 줄 세운다.');
  const approveFirst = rule('승인 전에 옛 규칙을 함께 보인다', '승인 단추 위에 둔다.');
  const installEach = rule('설치는 판마다 따로 둔다', '설치 폴더를 나눈다.');
  const first = (q: string) => searchIntentDocs(wiki, q)[0]?.id;
  for (const [q, id] of [
    ['허브', hub], ['승인', approval], ['설치', install],
    // 위키에 없는 말이 섞여도 남은 낱말이 하나면 같다
    ['허브 뷁뷁', hub],
    // 조사가 붙어도 같다
    ['허브를', hub], ['승인까지', approval], ['설치에서', install],
    // 둘이면 둘 다 맞은 문서가 앞이다
    ['허브 화면', hubScreen], ['허브 목록', hubOrder], ['승인 단추', approveFirst], ['설치 폴더를', installEach],
  ] as const) assert.equal(first(q), id, q);
});

test('연결(covers)한 코드 이름으로 찾고, 본문에 그 이름이 없으면 어느 연결로 찾았는지 알린다', async () => {
  const { wiki } = await setup();
  const covers = ['src/auth/service.ts#AuthService.login', 'src/auth/service.ts#AuthService'];
  const doc = writeIntentDoc(wiki, { type: 'decision', title: '만료 규칙', body: '## 결정\n\n만료를 본다.', covers }, NOW).id;
  acceptIntentDoc(wiki, doc, NOW);
  const mention = writeIntentDoc(wiki, { type: 'note', title: '메모', body: 'login login login' }, NOW).id;
  const find = (q: string) => searchIntentDocs(wiki, q).map(h => [h.id, h.covers]);
  assert.deepEqual(find('login()'), [[doc, [covers[0]]], [mention, undefined]], '그 코드에 건 결정이 말만 한 문서보다 앞');
  assert.deepEqual(find('service.ts'), [[doc, ['src/auth/service.ts']]], '파일 이름으로 맞은 연결 여럿은 경로 하나로 보인다');
  assert.deepEqual(find('src\\auth\\service.ts'), [[doc, ['src/auth/service.ts']]], 'Windows에서 복사한 경로도 된다');
  assert.deepEqual(find('AuthService.login을 만료'), [[doc, [covers[0]]]]);
  assert.deepEqual(find('log').map(x => x[0]), [mention], '이름 일부로는 연결에 맞지 않는다');
});
