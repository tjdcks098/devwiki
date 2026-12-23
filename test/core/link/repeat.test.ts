// 본문 그대로 거듭 해소된 파일 연결을 심볼로 좁히라는 안내
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acceptIntentDoc, confirmAiResolutions, narrowHint, refreshWiki, resolveStaleByAi, resolveStaleLinks, writeIntentDoc } from '../../../src/core/api.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const FILE = 'src/auth/service.ts';
const HOUR = 3_600_000;

async function seeded(type: 'decision' | 'topic', covers: string[], body = 'Login checks the password in `AuthService.login`.') {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, 'style.css'), 'a {}\n');
  await refreshWiki(wiki);
  const { id } = writeIntentDoc(wiki, { type, title: 'Login', body, covers });
  if (type === 'decision') acceptIntentDoc(wiki, id);
  let clock = Date.now();
  let n = 0;
  /** 파일을 고치고 hours시간 뒤에 AI가 해소한다. 이번에 안내할 연결을 돌려준다 */
  const round = async (hours = 4, file = FILE) => {
    appendFileSync(join(root, file), file.endsWith('.css') ? `b${++n} {}\n` : `export const extra${++n} = ${n};\n`);
    clock += hours * HOUR;
    const now = new Date(clock);
    await refreshWiki(wiki, { now });
    const [r] = await resolveStaleByAi(wiki, [{ docId: id, note: '그대로 맞음' }], now);
    assert.ok(r!.targets.length, '해소할 것이 있었다');
    return r!.repeated ?? [];
  };
  const file = join(root, '.devwiki/docs/decisions', `${id}.md`);
  const editBody = () => writeFileSync(file, readFileSync(file, 'utf8').replace('Login checks', 'Login always checks'));
  return { root, wiki, id, round, editBody };
}

test('파일 연결이 본문 그대로 3번 거듭 해소되면 한 번만 좁히라고 알리고, 본문에 적은 이름과 바뀐 이름을 댄다', async () => {
  const { wiki, id, round } = await seeded('decision', [FILE]);
  assert.deepEqual([await round(), await round(), await round(), await round(), await round(), await round()], [[], [], [FILE], [], [], []]);
  const hint = narrowHint(wiki, id, FILE);
  assert.match(hint, /wiki_propose_link/);
  assert.match(hint, /`structure:src\/auth\/service\.ts`/, '경계 규칙이면 구조 연결이 맞다 (DEC-106)');
  assert.match(hint, /Names the body mentions: src\/auth\/service\.ts#AuthService\.login\./);
  assert.match(hint, /Changed since a person last saw it: extra1, extra2/);
});

test('세 시간 안에 잇따라 해소한 것은 한 번으로 센다', async () => {
  const { round } = await seeded('decision', [FILE]);
  assert.deepEqual([await round(), await round(0.1), await round(0.1), await round(0.1), await round()], [[], [], [], [], []]);
  assert.deepEqual(await round(), [FILE]);
});

test('본문이 바뀌면 0부터, 사람이 확인하거나 직접 해소하면 1부터 다시 센다', async () => {
  const edited = await seeded('decision', [FILE]);
  await edited.round();
  await edited.round();
  edited.editBody();
  assert.deepEqual([await edited.round(), await edited.round(), await edited.round(), await edited.round()], [[], [], [], [FILE]], '본문을 함께 고친 해소는 그대로가 아니다');

  const seen = await seeded('decision', [FILE]);
  await seen.round();
  await seen.round();
  confirmAiResolutions(seen.wiki, [{ docId: seen.id, target: FILE }]);
  assert.deepEqual([await seen.round(), await seen.round()], [[], []]);
  appendFileSync(join(seen.root, FILE), 'export const byHand = 1;\n');
  await refreshWiki(seen.wiki);
  resolveStaleLinks(seen.wiki, seen.id, { reviewer: 'human' });
  assert.deepEqual([await seen.round(), await seen.round(), await seen.round()], [[], [], [FILE]]);
});

test('심볼·구조 연결과 좁힐 이름이 없는 파일은 세지 않고, 주제 본문에 적은 경로는 본문을 고치라고 한다', async () => {
  const css = await seeded('decision', ['style.css']);
  const structure = await seeded('decision', [`structure:${FILE}`]);
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(await css.round(4, 'style.css'), []);
    writeFileSync(join(structure.root, FILE), `import 'm${i}';\n${readFileSync(join(structure.root, FILE), 'utf8')}`);
    assert.deepEqual(await structure.round(), []);
  }
  const topic = await seeded('topic', [], `Login lives in \`${FILE}\`.`);
  assert.deepEqual([await topic.round(), await topic.round(), await topic.round()], [[], [], [FILE]]);
  const hint = narrowHint(topic.wiki, topic.id, FILE);
  assert.match(hint, /written in the body/);
  assert.doesNotMatch(hint, /wiki_propose_link/, '본문 연결은 그 도구로 바꿀 수 없다');
});
