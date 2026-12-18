import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getCodeView, getIntentStatus, getTodo, refreshWiki, writeIntentDoc } from '../../../src/core/api.ts';
import type { IntentDoc } from '../../../src/core/intent/model.ts';
import { parseIntentDoc } from '../../../src/core/intent/parse.ts';
import { checkPageSize, sectionsOf } from '../../../src/core/wiki/size.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const topic = (body: string): IntentDoc => ({ ...parseIntentDoc('t.md', `---\nid: TOPIC-001\ntype: topic\nstatus: accepted\ntitle: T\n---\n\n${body}`).doc! });
const keys = (body: string) => checkPageSize(topic(body)).map(w => w.key);

test('주제 크기: 절마다 목록 항목 수·항목 길이·목록 밖 문단을 센다', () => {
  const items = (n: number) => Array.from({ length: n }, (_, i) => `- 기능 ${i}`).join('\n');
  assert.deepEqual(keys(`# T\n\n## 화면\n\n${items(9)}`), [], '9개는 기준 아래');
  assert.deepEqual(keys(`# T\n\n## 화면\n\n${items(10)}`), ['intent.warn.sectionItems']);
  assert.deepEqual(keys(`# T\n\n## 가\n\n${items(6)}\n\n## 나\n\n${items(6)}`), [], '절이 다르면 따로 센다');
  assert.deepEqual(keys(`# T\n\n## 정한 것\n\n${Array.from({ length: 12 }, (_, i) => `- [[DEC-${i}]]`).join('\n')}`), [], '문서 링크만 있는 항목은 목차라 세지 않는다');

  const long = '가'.repeat(300);
  assert.deepEqual(keys(`## 가\n\n- ${long}\n  ${long}`), ['intent.warn.longItem'], '들여쓴 이어진 줄은 같은 항목이다');
  assert.deepEqual(keys(`## 가\n\n- ${long}\n\n- ${long}`), [], '항목 둘로 나누면 괜찮다');

  const para = '나'.repeat(1300);
  assert.deepEqual(keys(`## 가\n\n${para}\n\n${para}`), ['intent.warn.sectionProse']);
  assert.deepEqual(keys(`## 가\n\n\`\`\`\n${para}\n${para}\n\`\`\`\n\n| a | ${para} |\n| b | ${para} |`), [], '코드 블록과 표는 세지 않는다');

  const w = checkPageSize(topic(`# T\n\n## 화면\n\n${items(10)}`))[0]!;
  assert.deepEqual(w.params, { path: 't.md', section: '화면', count: 10, max: 10 });
  assert.deepEqual(checkPageSize({ ...topic(`## 가\n\n${items(20)}`), type: 'reference' }), [], '자료(바깥 문서)는 보지 않는다');
  assert.equal(sectionsOf('').length, 0);
});

test('주제 크기: 이 저장소의 주제 페이지는 걸리지 않고, 나누기 전 GUI 페이지는 세 기준에 다 걸린다', () => {
  const dir = join(import.meta.dirname, '../../../.devwiki/docs/topics');
  for (const f of readdirSync(dir)) {
    const doc = parseIntentDoc(f, readFileSync(join(dir, f), 'utf8')).doc!;
    assert.deepEqual(checkPageSize(doc), [], f);
  }
  // 137a315의 TOPIC-008(30KB)에서 문제 절만 줄여 옮긴 것: 한 절에 긴 항목이 많고, 다른 절에 문단이 길다
  const big = `# GUI\n\n## 화면\n\n${'다'.repeat(2600)}\n\n### 목록 잡음 줄이기\n\n${Array.from({ length: 28 }, (_, i) => `- 규칙 ${i} ${'라'.repeat(i === 0 ? 800 : 50)}`).join('\n')}`;
  assert.deepEqual(keys(big).sort(), ['intent.warn.longItem', 'intent.warn.sectionItems', 'intent.warn.sectionProse']);
});

test('기능이 몰린 심볼: 서로 다른 문서 5개 이상이 covers로 직접 건 심볼만, 본문 언급은 세지 않는다', async () => {
  const { wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const decide = (n: number, covers: string[]) => {
    for (let i = 0; i < n; i++) acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: `결정 ${covers[0]} ${i}`, covers }).id);
  };
  decide(4, ['src/auth/service.ts#AuthService.login']);
  writeIntentDoc(wiki, { type: 'topic', title: '본문 언급', body: '`src/auth/service.ts#AuthService.login`을 부른다.' });
  await refreshWiki(wiki);
  assert.deepEqual(getIntentStatus(wiki).crowded, [], '직접 4개 + 본문 언급 1개는 기준 아래');

  decide(1, ['src/auth/service.ts#AuthService.login', 'src/auth/service.ts#createAuth']);
  decide(5, ['src/auth/service.ts']);
  await refreshWiki(wiki);
  const crowded = getIntentStatus(wiki).crowded;
  assert.deepEqual(crowded.map(c => [c.target, c.docs.length]), [['src/auth/service.ts#AuthService.login', 5]], '파일 전체 covers는 심볼로 세지 않는다');
  assert.deepEqual((await getTodo(wiki)).crowded, crowded);

  const view = await getCodeView(wiki, 'src/auth/service.ts');
  assert.ok(view.kind === 'file');
  assert.deepEqual(view.crowded, [{ name: 'AuthService.login', docs: 5 }]);
  const other = await getCodeView(wiki, 'src/util/helpers.ts');
  assert.ok(other.kind === 'file');
  assert.deepEqual(other.crowded, []);
});
