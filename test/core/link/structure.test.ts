import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  acceptIntentDoc,
  acceptLinkProposal,
  getIntentStatus,
  getReviewDiff,
  proposeLinkChange,
  refreshWiki,
  writeIntentDoc,
} from '../../../src/core/api.ts';
import { coverToYaml, parseCover } from '../../../src/core/intent/model.ts';
import { BROAD_COVER_SYMBOLS } from '../../../src/core/link/links.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const NOW = new Date(2026, 11, 19, 10, 0, 0);

async function seeded(covers: string[]) {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki, { now: NOW });
  const doc = writeIntentDoc(wiki, { type: 'decision', title: '경계 규칙', body: '본문', covers }, NOW);
  acceptIntentDoc(wiki, doc.id, NOW);
  await refreshWiki(wiki, { now: NOW });
  return { root, wiki, id: doc.id };
}

const prepend = (root: string, path: string, text: string) => writeFileSync(join(root, path), text + readFileSync(join(root, path), 'utf8'));
const append = (root: string, path: string, text: string) => writeFileSync(join(root, path), readFileSync(join(root, path), 'utf8') + text);
const stateOf = (wiki: Parameters<typeof getIntentStatus>[0], id: string) => getIntentStatus(wiki).stale.filter(s => s.docId === id).map(s => s.target);

test('구조 연결 표기: 문자열 접두어와 객체 모두 받고, 파일에는 객체로 쓴다', () => {
  assert.deepEqual(parseCover('structure:src/web/**'), { kind: 'structure', key: 'structure:src/web/**' });
  assert.deepEqual(parseCover({ structure: './src/a.ts' }), { kind: 'structure', key: 'structure:src/a.ts' });
  assert.equal(parseCover('structure:src/a.ts#Name'), undefined, '구조 연결은 심볼을 받지 않는다');
  assert.equal(parseCover('structure:'), undefined);
  assert.deepEqual(coverToYaml(parseCover('structure:src/web/**')!), { structure: 'src/web/**' });
  assert.deepEqual(parseCover(coverToYaml(parseCover('structure:src/web/**')!)), parseCover('structure:src/web/**'));
});

test('구조 연결: 함수 안쪽 수정은 stale이 아니고, import·파일이 바뀌면 stale이며 바뀐 내용은 구조 줄로 보인다', async () => {
  const { root, wiki, id } = await seeded(['structure:src/util/**']);
  append(root, 'src/util/helpers.ts', '\nexport const added = () => 1;\n');
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(stateOf(wiki, id), [], '본문·심볼만 바뀌면 구조는 그대로');

  prepend(root, 'src/util/helpers.ts', "import { readFileSync } from 'node:fs';\n");
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(stateOf(wiki, id), ['structure:src/util/**']);
  const diff = await getReviewDiff(wiki, id, 'structure:src/util/**');
  assert.equal(diff.base, 'snapshot');
  assert.equal(diff.files.length, 1);
  assert.equal(diff.files[0]!.path, 'structure:src/util/**');
  assert.ok(!diff.files[0]!.before!.includes('node:fs') && diff.files[0]!.after!.includes('  → node:fs'));
  assert.equal(diff.files[0]!.symbols, undefined, '구조 글은 코드가 아니라 심볼 요약을 붙이지 않는다');
});

test('구조 연결: 파일이 생기면 stale이고, 한 파일 구조 연결도 그 파일의 import만 본다', async () => {
  const { root, wiki, id } = await seeded(['structure:src/util/**', 'structure:src/types.ts']);
  append(root, 'src/types.ts', 'export type Later = 1;\n');
  writeFileSync(join(root, 'src/util/new.ts'), 'export const n = 1;\n');
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(stateOf(wiki, id), ['structure:src/util/**']);
});

test('glob 연결을 같은 범위의 구조 연결로 바꾸면 새 기준점으로 시작해 바로 stale이 되지 않는다', async () => {
  const { root, wiki, id } = await seeded(['src/util/**']);
  append(root, 'src/util/helpers.ts', '// edit\n');
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(stateOf(wiki, id), ['src/util/**']);
  const r = proposeLinkChange(wiki, { doc: id, add: ['structure:src/util/**'], remove: ['src/util/**'], reason: '경계 규칙' }, NOW);
  assert.equal(r.status, 'proposed');
  acceptLinkProposal(wiki, r.proposalId!, NOW);
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(stateOf(wiki, id), []);
  assert.match(readFileSync(join(root, '.devwiki/docs/decisions', `${id}.md`), 'utf8'), /- structure: src\/util\/\*\*/);
});

test('넓은 연결: 심볼이 많은 파일 연결과 규칙 문서의 넓은 glob을 알리고, 심볼·구조 연결과 주제 페이지 glob은 알리지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, 'src/big.ts'), Array.from({ length: BROAD_COVER_SYMBOLS }, (_, i) => `export const c${i} = ${i};\n`).join(''));
  await refreshWiki(wiki, { now: NOW });
  const dec = writeIntentDoc(wiki, { type: 'decision', title: '넓음', body: '본문', covers: ['src/big.ts', 'src/**', 'src/big.ts#c1', 'structure:src/**', 'src/types.ts'] }, NOW);
  assert.deepEqual(dec.broadCovers.map(b => [b.target, b.kind]), [['src/big.ts', 'file'], ['src/**', 'glob']]);
  assert.equal(dec.broadCovers[0]!.symbols, BROAD_COVER_SYMBOLS);
  const topic = writeIntentDoc(wiki, { type: 'topic', title: '주제', body: '본문', covers: ['src/**', 'src/big.ts'] }, NOW);
  assert.deepEqual(topic.broadCovers.map(b => b.target), ['src/big.ts'], '주제 페이지는 파일 연결만');
  const link = proposeLinkChange(wiki, { doc: dec.id, add: ['src/big.ts#c2', 'src/util/**'], reason: '좁힘' }, NOW);
  assert.deepEqual(link.broadCovers, []);
});

test('주제 본문에 심볼이 많은 파일 경로를 쓰면 문서 경고를 내고, 심볼로 쓰면 내지 않는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, 'src/big.ts'), Array.from({ length: BROAD_COVER_SYMBOLS }, (_, i) => `export const c${i} = ${i};\n`).join(''));
  await refreshWiki(wiki, { now: NOW });
  const topic = writeIntentDoc(wiki, { type: 'topic', title: '주제', body: '## 절\n\n- 창구는 `src/big.ts`이고 `src/types.ts`도 본다.\n' }, NOW);
  assert.deepEqual(topic.warnings.map(w => [w.key, w.params['target']]), [['intent.warn.broadBodyLink', 'src/big.ts']]);
  writeFileSync(join(root, topic.path), readFileSync(join(root, topic.path), 'utf8').replace('`src/big.ts`', '`src/big.ts#c1`'));
  await refreshWiki(wiki, { now: NOW });
  assert.deepEqual(getIntentStatus(wiki).warnings.filter(w => w.key === 'intent.warn.broadBodyLink'), []);
});
