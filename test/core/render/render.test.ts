import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, getBrief, getFileContext, refreshWiki, writeIntentDoc, type Wiki } from '../../../src/core/api.ts';
import { createTranslator } from '../../../src/core/i18n/index.ts';
import { renderBrief } from '../../../src/core/render/brief.ts';
import { clipLines, clipText, estimateTokens, section, summaryOf } from '../../../src/core/render/text.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const NOW = new Date(2026, 11, 17, 10, 0, 0);
const t = createTranslator('en');

const decisionBody = (decision: string) =>
  `## Context\n\nbackground text\n\n## Decision\n\n${decision}\n\n## Why\n\nbecause\n\n## Rejected alternatives\n\nplan B`;

function accept(wiki: Wiki, input: Parameters<typeof writeIntentDoc>[1]): string {
  const w = writeIntentDoc(wiki, input, NOW);
  if (w.status === 'proposed') acceptIntentDoc(wiki, w.id, NOW);
  return w.id;
}

async function seeded() {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki, { now: NOW });
  accept(wiki, { type: 'vision', title: 'Vision title', body: 'Vision paragraph.' });
  accept(wiki, { type: 'non-goal', title: 'No embeddings' });
  accept(wiki, { type: 'goal', title: 'Keep direction' });
  const auth = accept(wiki, { type: 'decision', title: 'Auth is required', body: decisionBody('Every handler checks the token.'), covers: ['src/auth/**'], strength: 'must' });
  const hash = accept(wiki, { type: 'decision', title: 'Hash passwords', body: decisionBody('Use the helper.'), covers: ['src/util/helpers.ts#hashPassword'] });
  accept(wiki, { type: 'spec', title: 'User spec', body: 'User has id and name.', covers: ['src/types.ts'] });
  return { root, wiki, auth, hash };
}

test('estimateTokens는 한글 1글자를 약 1.4토큰, ASCII 2글자를 약 1토큰, 그 밖의 글자 1글자를 약 1토큰으로 센다', () => {
  assert.equal(estimateTokens('abcd'), 2);
  assert.equal(estimateTokens('인증'), 3);
  assert.equal(estimateTokens('인증 abcd'), 6);
  assert.equal(estimateTokens('a·b→c'), 4);
});

test('section은 한국어·영어 절 이름을 모두 찾고, summaryOf는 결정 절을 우선한다', () => {
  const ko = '# 제목\n\n## 배경\n\n배경 내용\n\n## 결정\n\n결정 내용\n\n둘째 문단\n\n## 이유\n\n이유 내용';
  assert.equal(section(ko, 'decision'), '결정 내용\n\n둘째 문단');
  assert.equal(section(ko, 'reason'), '이유 내용');
  assert.equal(section(ko, 'rejected'), null);
  assert.equal(section('## 결정 (현재 값)\n\n지금 값', 'decision'), '지금 값', '괄호 설명이 붙은 제목도 같은 절이다');
  assert.equal(section('## 결정하기 전에\n\n다른 절', 'decision'), null, '이름이 같은 말로 시작할 뿐인 제목은 아니다');
  assert.equal(summaryOf(ko), '결정 내용');
  assert.equal(summaryOf('# Title\n\nFirst paragraph.\n\nSecond.'), 'First paragraph.');
  assert.equal(clipText('a  b\nc', 10), 'a b c');
  assert.equal(clipText('abcdef', 4), 'abc…');
});

test('clipLines는 목록의 줄을 살려 자르고, 기호만 남은 마지막 줄은 뺀다', () => {
  assert.equal(clipLines('- 가\n  - 나\n- 다', 100), '- 가\n  - 나\n- 다');
  assert.equal(clipLines('- 가나\n- 다라마바', 9), '- 가나\n- 다…');
  assert.equal(clipLines('- 가나\n- 다라마바', 8), '- 가나…');
  assert.equal(clipLines('1. 가나\n2. 다라마바', 9), '1. 가나…');
  assert.equal(clipLines('- **가:** 나\n- **다라:** 마바', 19), '- **가:** 나…', '굵은 이름표만 남은 항목도 뺀다');
  assert.equal(clipLines('- **가:** 나\n- **다라:** 마바', 14), '- **가:** 나…', '이름표 가운데서 잘려도 같다');
});

test('brief는 비전·비목표·목표·결정을 담고 must 결정을 먼저 놓는다', async () => {
  const { wiki, auth, hash } = await seeded();
  const brief = await getBrief(wiki, { source: 'test' });
  const text = brief.text;
  for (const s of ['Vision title', 'Vision paragraph.', 'No embeddings', 'Keep direction', 'Auth is required']) assert.ok(text.includes(s), s);
  assert.ok(!text.includes('Every handler checks the token.'), '결정은 제목만 싣는다. 본문은 파일을 고칠 때 붙는다');
  assert.ok(text.indexOf(auth) < text.indexOf(hash), 'must 결정이 먼저다');
  assert.match(text, new RegExp(`${auth} \\[must · \\d{4}-\\d{2}-\\d{2}\\]`));
  assert.ok(!text.includes('User spec'), '스펙은 brief에 넣지 않는다');
  assert.ok(text.includes(t('brief.rule')));
  assert.equal(brief.omittedDecisions, 0);
});

test('brief는 예산을 넘지 않고, 빠진 결정 수를 알린다', async () => {
  const { wiki } = await seeded();
  for (let i = 0; i < 30; i++) accept(wiki, { type: 'decision', title: `Decision number ${i} with a long enough title`, body: decisionBody('x'.repeat(200)) });
  const brief = renderBrief(wiki.db, t, { tokens: 400, staleTop: 5 });
  assert.ok(brief.tokens <= 400, `tokens ${brief.tokens}`);
  assert.ok(brief.omittedDecisions > 0);
  assert.match(brief.text, /more decision\(s\) not shown/);
  assert.ok(brief.text.includes('Vision title'), '비전은 결정보다 먼저 자리를 잡는다');
});

test('brief의 주제 목차는 남은 예산의 일부만 먼저 쓴다: 넘치면 하위 주제부터 빼고 빠진 수를 알리며, 결정이 적으면 남은 자리를 마저 쓴다', async () => {
  const { wiki, auth } = await seeded();
  const tops: string[] = [];
  for (let i = 0; i < 4; i++) {
    const top = accept(wiki, { type: 'topic', title: `Area ${i}`, body: 'Overview.' });
    tops.push(top);
    for (let k = 0; k < 12; k++) accept(wiki, { type: 'topic', title: `Detail ${i}-${k} of the area`, body: 'Detail.', parent: top });
  }
  const count = (text: string) => (text.match(/^ *- TOPIC-\d+ /gm) ?? []).length;
  const roomy = renderBrief(wiki.db, t, { tokens: 1400, staleTop: 0 });
  assert.equal(count(roomy.text), 52, '결정이 둘뿐이면 60%를 넘어도 목차를 다 싣는다');
  assert.doesNotMatch(roomy.text, /more topic\(s\)/);

  for (let i = 0; i < 20; i++) accept(wiki, { type: 'decision', title: `Rule number ${i} says something specific`, body: decisionBody('x') });
  const tight = renderBrief(wiki.db, t, { tokens: 700, staleTop: 0 });
  assert.ok(tight.tokens <= 700, `tokens ${tight.tokens}`);
  assert.ok(tight.text.includes(auth), '주제가 많아도 결정이 실린다');
  assert.ok(tight.docIds.filter(id => id.startsWith('DEC')).length >= 4, tight.text);
  for (const top of tops) assert.ok(tight.text.includes(`\n- ${top} `), '맨 위 주제는 남는다');
  const shown = count(tight.text);
  assert.ok(shown > 4 && shown < 52);
  assert.ok(tight.text.includes(`- ${52 - shown} more topic(s)`), tight.text);
  assert.match(tight.text, new RegExp(`- ${tops[0]} Area 0\\n  - TOPIC-\\d+ Detail 0-0`), '보이는 순서는 트리 그대로다');

  // 목차가 한 줄도 못 들어가는 자리에서는 빠진 수만이라도 알린다
  const cramped = Array.from({ length: 40 }, (_, i) => renderBrief(wiki.db, t, { tokens: 260 + i * 5, staleTop: 0 })).filter(b => !b.docIds.some(id => tops.includes(id)));
  assert.ok(cramped.some(b => b.text.includes('- 52 more topic(s)')));
});

test('brief는 AGENTS.md가 이미 싣는 결정도 빼지 않고 제목만 짧게 하며, 전체가 어디 있는지 알린다', async () => {
  const { root, wiki } = await seeded();
  const title = 'Sessions expire after thirty minutes of inactivity on every device';
  const id = accept(wiki, { type: 'decision', title, body: decisionBody('Expire.'), strength: 'must' });
  const listed = (await getBrief(wiki, { source: 'test' })).text;
  assert.match(listed, new RegExp(`- ${id} \\[must\\] Sessions expire after thirty …\\n`));
  assert.match(listed, /in full in AGENTS\.md/);
  assert.match(listed, /\[must · \d{4}-\d{2}-\d{2}\] Auth is required/, '짧은 제목은 그대로 싣는다');

  const brief = async () => (await getBrief(wiki, { source: 'test' })).text;
  const whole = async (why: string) => {
    const text = await brief();
    assert.ok(text.includes(title), why);
    assert.doesNotMatch(text, /in full in/);
  };
  // Claude Code는 CLAUDE.md가 있으면 AGENTS.md를 읽지 않는다
  writeFileSync(join(root, 'CLAUDE.md'), '# Rules\n\nSee AGENTS.md.\n');
  await whole('CLAUDE.md가 있고 불러오지 않으면 자르지 않는다');
  writeFileSync(join(root, 'CLAUDE.md'), '# Rules\r\n\r\n@AGENTS.md\r\n');
  assert.match(await brief(), /in full in AGENTS\.md/, 'CLAUDE.md가 @로 불러오면 읽는다');
  rmSync(join(root, 'CLAUDE.md'));

  const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  writeFileSync(join(root, 'AGENTS.md'), agents.replace(title, 'Sessions never expire'));
  await whole('파일의 제목이 지금 결정과 다르면 자르지 않는다');
  writeFileSync(join(root, 'AGENTS.md'), agents.replace(/\n/g, '\r\n'));
  assert.match(await brief(), /in full in AGENTS\.md/, 'CRLF 파일도 읽는다');
  writeFileSync(join(root, 'AGENTS.md'), '# 관리 구역이 없는 파일\n');
  await whole('지시 파일에 없으면 제목을 자르지 않는다');
});

test('brief는 stale 연결을 상위 N개까지 보여준다', async () => {
  const { root, wiki, auth } = await seeded();
  writeFileSync(join(root, 'src/auth/new.ts'), 'export const x = 1;\n');
  await refreshWiki(wiki, { now: NOW });
  const brief = renderBrief(wiki.db, t, { tokens: 2000, staleTop: 5 });
  assert.ok(brief.text.includes(`- ${auth} → src/auth/**`));
  assert.ok(!renderBrief(wiki.db, t, { tokens: 2000, staleTop: 0 }).text.includes(`- ${auth} →`));
});

test('승인된 문서가 없으면 그렇다고 알린다', async () => {
  const { wiki } = setupFixtureWiki();
  assert.ok((await getBrief(wiki, { source: 'test' })).text.includes(t('brief.empty')));
});

test('파일 컨텍스트는 glob·심볼·파일 연결로 걸린 문서를 결정·이유·기각된 대안과 함께 보여준다', async () => {
  const { wiki, auth, hash } = await seeded();
  const ctx = await getFileContext(wiki, ['src/auth/service.ts'], { source: 'test' });
  assert.deepEqual(ctx.docIds, [auth]);
  assert.ok(ctx.text);
  for (const s of ['Every handler checks the token.', 'Why: because', 'Rejected alternatives: plan B', 'Applies to: src/auth/service.ts']) assert.ok(ctx.text.includes(s), s);

  const helpers = await getFileContext(wiki, ['src/util/helpers.ts', 'src/types.ts'], { source: 'test' });
  assert.equal(helpers.docIds.length, 2, '심볼 연결은 그 심볼이 있는 파일에, 파일 연결은 그 파일에 걸린다');
  assert.ok(helpers.docIds.includes(hash));

  assert.equal((await getFileContext(wiki, ['README.md'], { source: 'test' })).text, null);
});

test('파일 컨텍스트는 심볼·줄이 붙은 경로와 폴더도 알아보고, 색인에 없는 경로는 "결정 없음"과 가려 알린다', async () => {
  const { wiki, auth } = await seeded();
  const ask = (path: string) => getFileContext(wiki, [path], { source: 'test' });
  for (const p of ['src/auth/service.ts#AuthService', 'src/auth/service.ts:5', 'src/auth/service.ts:5:2', './src/auth/service.ts']) assert.deepEqual((await ask(p)).docIds, [auth], p);
  if (process.platform === 'win32' || process.platform === 'darwin') assert.deepEqual((await ask('SRC/Auth/Service.ts')).docIds, [auth], '대소문자를 가리지 않는 파일 시스템');
  const folder = (await ask('src/auth/')).text!;
  assert.match(folder, new RegExp(`src/auth is a folder[\\s\\S]*- ${auth} \\[`));
  assert.doesNotMatch(folder, /Every handler checks the token/, '폴더는 제목만');
  const typo = (await ask('service.ts')).text!;
  assert.match(typo, /Not in the index: service\.ts.*src\/auth\/service\.ts\?/);
  // 새로 만들 파일이라도 폴더에 건 결정은 보인다
  assert.match((await ask('src/auth/brand-new.ts')).text!, /Not in the index[\s\S]*Every handler checks the token/);
});

test('파일 컨텍스트는 stale을 경고하고, 절대 경로도 받는다', async () => {
  const { root, wiki } = await seeded();
  writeFileSync(join(root, 'src/auth/service.ts'), 'export class AuthService {}\n');
  const ctx = await getFileContext(wiki, [join(root, 'src/auth/service.ts')], { source: 'test' });
  assert.ok(ctx.text?.includes('⚠'), '편집된 파일만 갱신한 뒤에도 stale을 잡는다');
});

test('brief와 컨텍스트 제공은 사용 기록에 남는다', async () => {
  const { root, wiki } = await seeded();
  await getBrief(wiki, { source: 'test' });
  await getFileContext(wiki, ['src/auth/service.ts'], { source: 'test' });
  const { readFileSync } = await import('node:fs');
  const events = readFileSync(join(root, '.devwiki/usage.log'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { type: string; source: string });
  // 준비 과정의 승인 등 다른 사용 기록도 있으므로 brief·context만 골라 본다.
  const served = events.filter(e => e.type === 'brief' || e.type === 'context');
  assert.deepEqual(served.map(e => `${e.type}:${e.source}`), ['brief:test', 'context:test']);
});

test('끊긴 결정은 방향 요약과 조회 답에 나온다: 세션 밖에서 끊긴 것을 말하지 않으면 걸린 결정이 없는 줄 알고 고친다', async () => {
  const { root, wiki, hash } = await seeded();
  const file = join(root, 'src/util/helpers.ts');
  writeFileSync(file, readFileSync(file, 'utf8').replaceAll('hashPassword', 'digest'));
  const future = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'non-goal', title: 'No payments', body: 'Use a service.', covers: ['src/pay/**'] }).id).id;
  const brief = await getBrief(wiki, { source: 'test' });
  assert.ok(!brief.text.includes(`${future} →`), '앞으로 만들 자리에 건 연결은 세션마다 재촉하지 않는다');
  assert.match(brief.text, new RegExp(`- ${hash} → src/util/helpers\\.ts#hashPassword \\(broken: `));
  const both = acceptIntentDoc(wiki, writeIntentDoc(wiki, { type: 'decision', title: 'Two links', body: 'Keep.', covers: ['src/util/helpers.ts#ids', 'src/util/helpers.ts#gone'] }).id).id;
  const context = await getFileContext(wiki, ['src/util/helpers.ts'], { source: 'test' });
  assert.ok(!context.text!.includes(`- ${both} [`), '다른 연결로 본문이 실린 결정은 못 실은 것으로 적지 않는다');
  assert.match(context.text ?? '', new RegExp(`was not found[\\s\\S]*wiki_propose_link[\\s\\S]*- ${hash} \\[should\\] Hash passwords → src/util/helpers\\.ts#hashPassword`));
  assert.ok(!(await getFileContext(wiki, ['src/types.ts'], { source: 'test' })).text?.includes(hash), '다른 파일을 물으면 나오지 않는다');
});
