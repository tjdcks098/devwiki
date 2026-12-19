import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getBrief, getIntentStatus, refreshWiki, writeIntentDoc, writeTerm } from '../../../src/core/api.ts';
import { bodyCodeNames, markOf } from '../../../src/core/wiki/codeNames.ts';
import { setupFixtureWiki } from '../../helpers.ts';

function put(root: string, rel: string, text: string) {
  mkdirSync(join(root, rel, '..'), { recursive: true });
  writeFileSync(join(root, rel), text);
}

async function withSim() {
  const { root, wiki } = setupFixtureWiki();
  put(root, 'src/sim/mod.rs', 'pub mod calendar;\npub struct Brain {\n    pub work: [f32; 4],\n    hunger: f32,\n}\npub enum Zone {\n    Night,\n    Walk,\n}\npub enum Kind {\n    Food,\n}\n');
  put(root, 'src/sim/calendar.rs', 'pub fn pace(tribe: u8) -> f32 {\n    1.0\n}\n');
  // 코드 주석의 경로(roles::Roles::assign)는 이어진 부분(Roles::assign)으로도 맞아야 한다
  put(root, 'src/sim/roles.rs', '/// roles::Roles::assign이 자리를 나눈다\npub struct Roles {\n    seats: u8,\n}\nimpl Roles {\n    pub fn assign(&mut self) {}\n}\n');
  put(root, 'src/sim/flocks.rs', 'pub enum FlockKind {\n    Hen,\n}\nimpl FlockKind {\n    pub fn breed(self) -> f32 {\n        1.0\n    }\n}\n');
  put(root, 'src/ui/text.ts', "export const label = (t: (k: string) => string) => t('llm.run');\nexport const describe = { exclude: ['x'] };\n");
  await refreshWiki(wiki);
  return { root, wiki };
}

test('본문 코드 이름: old:·ext: 표시, 값 인용 상수, 코드 블록 안, 코드 꼴이 아닌 글자는 검사하지 않는다', () => {
  const body = 'Uses `Brain::work`, `old:open_site`, `ext:count_tokens`, `CAMP_RANGE`, `npm test`, `src/a.ts#x`.\n\n```\nlet q = `Fenced::name`;\n```\n';
  assert.deepEqual(bodyCodeNames(body), ['Brain::work']);
  assert.deepEqual(markOf('old:open_site'), { mark: 'old', name: 'open_site' });
  assert.deepEqual(markOf('Brain::work'), { mark: null, name: 'Brain::work' });
});

test('코드에 없는 이름 경고: 필드·enum 값·모듈 경로·impl 메서드·문자열 키·속성 경로는 있는 것으로 보고, 지어낸 이름만 비슷한 이름과 함께 경고한다', async () => {
  const { wiki } = await withSim();
  const w = writeIntentDoc(wiki, {
    type: 'topic',
    title: 'Sim',
    body: [
      '있는 것: `Brain::work`, `Brain::hunger`, `Zone::Night`, `calendar::pace`, `sim::calendar::pace`, `crate::sim::calendar::pace`, `Roles::assign`, `FlockKind::breed`, `llm.run`, `describe.exclude`, `calendar.rs`, `pace`.',
      '없는 것: `RoleBook::assign`, `Kind::breed`, `Zone::Swim`, `calendar::nope`, `gone.rs`, `open_site`.',
      '표시한 것: `old:open_site`, `ext:count_tokens`.',
    ].join('\n'),
  });
  assert.deepEqual(w.warnings.filter(x => x.key.startsWith('intent.warn.unknownCodeName')).map(x => [x.params['name'], x.params['similar']]), [
    ['RoleBook::assign', '`Roles::assign`'],
    ['Kind::breed', '`FlockKind::breed`'],
    ['Zone::Swim', ''],
    ['calendar::nope', ''],
    ['gone.rs', ''],
    ['open_site', ''],
  ]);
  assert.equal(getIntentStatus(wiki).warnings.filter(x => x.path === w.path && x.key.startsWith('intent.warn.unknownCodeName')).length, 6, '현황(문서 경고)에도 남는다');
});

test('대체·거절된 문서는 코드 이름을 검사하지 않는다', async () => {
  const { wiki } = await withSim();
  const old = writeIntentDoc(wiki, { type: 'decision', title: 'Old', body: '## 결정\n\n`RoleBook::assign`으로 나눈다.' });
  acceptIntentDoc(wiki, old.id);
  const next = writeIntentDoc(wiki, { type: 'decision', title: 'New', body: '## 결정\n\n`Roles::assign`으로 나눈다.', supersedes: old.id });
  acceptIntentDoc(wiki, next.id);
  assert.deepEqual(getIntentStatus(wiki).warnings.filter(x => x.key.startsWith('intent.warn.unknownCodeName')).map(x => x.params['name']), []);
});

test('용어 등록과 brief: 색인 심볼이 아니어도 코드에 있는 이름(필드)은 찾은 것으로 보고, 코드에 없는 이름만 알린다', async () => {
  const { wiki } = await withSim();
  assert.equal(writeTerm(wiki, { code: 'Brain::work', term: '일 몫', def: '일마다 들인 시간 몫' }).found, true);
  assert.equal(writeTerm(wiki, { code: 'RoleBook::assign', term: '자리 나누기', def: '역할 자리를 나눈다' }).found, false);
  acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: 'Seats', body: '## 결정\n\n자리는 일 몫으로 나눈다.' }).id);
  const brief = (await getBrief(wiki, { source: 'cli' })).text;
  assert.match(brief, /`RoleBook::assign`/);
  assert.doesNotMatch(brief, /`Brain::work`/);
});
