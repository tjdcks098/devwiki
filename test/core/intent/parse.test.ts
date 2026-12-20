import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCover } from '../../../src/core/intent/model.ts';
import { parseIntentDoc, renderNewDoc, updateFrontmatter } from '../../../src/core/intent/parse.ts';
import { nextId } from '../../../src/core/intent/store.ts';
import type { IntentDoc } from '../../../src/core/intent/model.ts';

const doc = (frontmatter: string, body = '# 제목\n\n본문') => `---\n${frontmatter}\n---\n\n${body}\n`;
const warningKeys = (r: ReturnType<typeof parseIntentDoc>) => r.warnings.map(w => `${w.key}:${w.params['field'] ?? ''}`);

test('필드를 읽고 제목은 frontmatter, 없으면 첫 제목 줄에서 가져온다', () => {
  const r = parseIntentDoc('d.md', doc([
    'id: DEC-004', 'type: decision', 'status: accepted', 'covers:', '  - src/auth/**', '  - symbol: src/a.ts#A.b',
    'supersedes: DEC-002', 'decided_at: 2026-12-17', 'last_confirmed: 2026-12-18', 'strength: must',
  ].join('\n'), '# 인증은 필수다\n\n모든 API에 적용한다.'));
  assert.deepEqual(r.warnings, []);
  assert.ok(r.doc);
  assert.equal(r.doc.title, '인증은 필수다');
  assert.equal(r.doc.body, '# 인증은 필수다\n\n모든 API에 적용한다.');
  assert.deepEqual(r.doc.covers, [{ kind: 'glob', key: 'src/auth/**' }, { kind: 'symbol', key: 'src/a.ts#A.b' }]);
  assert.equal(r.doc.supersedes, 'DEC-002');
  assert.equal(r.doc.decidedAt, '2026-12-17');
  assert.equal(r.doc.lastConfirmed, '2026-12-18');
  assert.equal(r.doc.strength, 'must');

  const titled = parseIntentDoc('d.md', doc('id: NOTE-001\ntype: note\nstatus: accepted\ntitle: 직접 지정'));
  assert.equal(titled.doc?.title, '직접 지정');
});

test('필수 필드가 빠지면 경고만 하고, id·type이 없으면 건너뛴다', () => {
  const noCovers = parseIntentDoc('d.md', doc('id: DEC-001\ntype: decision'));
  assert.ok(noCovers.doc, 'status·covers가 없어도 읽는다');
  assert.equal(noCovers.doc.status, 'accepted');
  assert.deepEqual(warningKeys(noCovers), ['intent.warn.missingField:status', 'intent.warn.missingField:covers']);

  // 효력 없는 문서는 covers를 따지지 않고, 코드와 무관한 문서는 covers: []로 경고를 끈다
  assert.deepEqual(warningKeys(parseIntentDoc('d.md', doc('id: DEC-002\ntype: decision\nstatus: superseded'))), []);
  assert.deepEqual(warningKeys(parseIntentDoc('d.md', doc('id: DEC-003\ntype: decision\nstatus: rejected'))), []);
  assert.deepEqual(warningKeys(parseIntentDoc('d.md', doc('id: DEC-004\ntype: decision\nstatus: accepted\ncovers: []'))), []);

  assert.equal(parseIntentDoc('d.md', doc('type: decision')).doc, undefined);
  assert.equal(parseIntentDoc('d.md', '# frontmatter 없음').doc, undefined);
  assert.deepEqual(warningKeys(parseIntentDoc('d.md', '# 없음')), ['intent.warn.noFrontmatter:']);
  assert.deepEqual(warningKeys(parseIntentDoc('d.md', '---\nid: [\n---\n')), ['intent.warn.badFrontmatter:']);
});

test('잘못된 값과 ID 접두어, 날짜 형식을 경고한다', () => {
  const r = parseIntentDoc('d.md', doc('id: X-1\ntype: decision\nstatus: maybe\nstrength: hard\ndecided_at: 17/12/2026\ncovers: [1]'));
  assert.deepEqual(warningKeys(r).sort(), [
    'intent.warn.badCover:', 'intent.warn.badDate:decided_at', 'intent.warn.badValue:status', 'intent.warn.badValue:strength', 'intent.warn.idPrefix:',
  ]);
  assert.equal(parseIntentDoc('d.md', doc('id: DEC-1\ntype: memo')).doc, undefined);
});

test('covers 항목: 파일·glob·심볼 문자열·심볼 객체를 구분한다', () => {
  assert.deepEqual(parseCover('src/a.ts'), { kind: 'file', key: 'src/a.ts' });
  assert.deepEqual(parseCover('./src\\**'), { kind: 'glob', key: 'src/**' });
  assert.deepEqual(parseCover('src/a.ts#A.b'), { kind: 'symbol', key: 'src/a.ts#A.b' });
  assert.deepEqual(parseCover({ symbol: 'src/a.ts#f' }), { kind: 'symbol', key: 'src/a.ts#f' });
  assert.equal(parseCover('src/a.ts#'), undefined);
  assert.equal(parseCover(''), undefined);
  assert.equal(parseCover(42), undefined);
});

test('frontmatter 일부만 바꿀 때 주석과 순서를 유지한다', () => {
  const text = '---\nid: DEC-001 # 사람이 단 주석\ntype: decision\nstatus: proposed\n---\n\n본문\n';
  const out = updateFrontmatter(text, { status: 'accepted', accepted_at: '2026-12-17', type: undefined });
  assert.equal(out, '---\nid: DEC-001 # 사람이 단 주석\nstatus: accepted\naccepted_at: 2026-12-17\n---\n\n본문\n');
});

test('새 문서는 값이 없는 필드를 쓰지 않는다', () => {
  const out = renderNewDoc({ id: 'NOTE-001', type: 'note', supersedes: undefined, title: '메모' }, '# 메모\n\n내용');
  assert.equal(out, '---\nid: NOTE-001\ntype: note\ntitle: 메모\n---\n\n# 메모\n\n내용\n');
  assert.equal(parseIntentDoc('n.md', out).doc?.title, '메모');
});

test('nextId는 같은 종류의 최대 번호 다음을 준다', () => {
  const d = (id: string) => ({ id }) as IntentDoc;
  assert.equal(nextId('decision', []), 'DEC-001');
  assert.equal(nextId('decision', [d('DEC-001'), d('DEC-009'), d('GOAL-020')]), 'DEC-010');
  assert.equal(nextId('vision', []), 'VISION');
});

test('파일 앞에 BOM이 있어도 frontmatter를 읽고, 고쳐 쓸 때 BOM은 빠진다', () => {
  const text = '\uFEFF---\r\nid: DEC-001\r\ntype: decision\r\nstatus: accepted\r\ntitle: BOM\r\n---\r\n\r\n본문\r\n';
  const { doc, warnings } = parseIntentDoc('d.md', text);
  assert.equal(doc?.id, 'DEC-001');
  assert.deepEqual(warnings.filter(w => w.key === 'intent.warn.noFrontmatter'), []);
  assert.ok(updateFrontmatter(text, { status: 'superseded' }).startsWith('---\n'));
});
