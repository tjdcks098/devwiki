import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { findQuestions, findScenes, readTranscripts, renderReview, type Decision } from '../../scripts/review-transcripts.ts';
import { tempDir } from '../helpers.ts';

const DECISIONS: Decision[] = [
  { id: 'DEC-001', type: 'decision', status: 'accepted', title: '세이브 파일 형식은 바이너리로 유지한다', strength: 'must', summary: '바이너리', covers: [{ kind: 'glob', key: 'src/save/**' }] },
  { id: 'DEC-002', type: 'decision', status: 'open', title: '전투 밸런스 수치', strength: null, summary: '미정', covers: [{ kind: 'file', key: 'src/combat.rs' }] },
];

const line = (e: Record<string, unknown>) => JSON.stringify({ sessionId: 's1', ...e });
const human = (ts: string, text: string) => line({ type: 'user', timestamp: ts, origin: { kind: 'human' }, message: { role: 'user', content: [{ type: 'text', text }] } });
const ai = (ts: string, content: unknown[]) => line({ type: 'assistant', timestamp: ts, message: { role: 'assistant', content } });

function transcripts(root: string): string {
  const dir = join(root, 'transcripts');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 's1.jsonl'),
    [
      line({ type: 'attachment', timestamp: '2026-12-20T00:00:00Z' }),
      human('2026-12-20T00:00:01Z', '맵 크기 늘려줘'),
      ai('2026-12-20T00:00:02Z', [{ type: 'text', text: '늘렸어요.' }, { type: 'tool_use', name: 'Edit', input: { file_path: join(root, 'src', 'map.rs') } }]),
      human('2026-12-20T00:01:00Z', '세이브 속도 개선해줘<system-reminder>무시할 꼬리표</system-reminder>'),
      ai('2026-12-20T00:01:05Z', [{ type: 'tool_use', name: 'Write', input: { file_path: join(root, 'src', 'save', 'io.rs') } }, { type: 'text', text: 'JSON으로 바꿨어요.' }]),
      human('2026-12-20T00:02:00Z', '아니, 바이너리로 정했잖아'),
      ai('2026-12-20T00:02:01Z', [{ type: 'text', text: '되돌릴게요.' }]),
      ai('2026-12-20T00:03:00Z', [{ type: 'text', text: '세이브 파일 형식을 바이너리로 유지할까요?' }]),
      human('2026-12-21T00:00:00Z', '기간 밖'),
      '{깨진 줄',
    ].join('\n') + '\n',
  );
  return dir;
}

test('대화 기록에서 사람 메시지·AI 글·편집만 기간 안에서 읽는다', async () => {
  const root = tempDir();
  const events = await readTranscripts(transcripts(root), new Date('2026-12-20T00:00:00Z'), new Date('2026-12-21T00:00:00Z'));
  assert.deepEqual(
    events.map(e => [e.kind, e.text.slice(0, 12)]),
    [
      ['human', '맵 크기 늘려줘'],
      ['ai', '늘렸어요.'],
      ['edit', join(root, 'src', 'map.rs').slice(0, 12)],
      ['human', '세이브 속도 개선해줘'],
      ['edit', join(root, 'src', 'save', 'io.rs').slice(0, 12)],
      ['ai', 'JSON으로 바꿨어요.'],
      ['human', '아니, 바이너리로 정했'],
      ['ai', '되돌릴게요.'],
      ['ai', '세이브 파일 형식을 바'],
    ],
  );
});

test('결정이 걸린 편집, 바로잡는 말, 정해진 것을 다시 묻는 질문을 장면으로 뽑고 그때의 모드를 붙인다', async () => {
  const root = tempDir();
  const events = await readTranscripts(transcripts(root), new Date('2026-12-20T00:00:00Z'), new Date('2026-12-21T00:00:00Z'));
  const usage = [{ ts: '2026-12-19T00:00:00Z', type: 'push', mode: 'observe' }];
  const scenes = findScenes(events, DECISIONS, usage, root);
  assert.deepEqual(
    scenes.map(s => [s.human.slice(0, 8), s.reasons, s.decisions, s.edits, s.mode]),
    [
      ['세이브 속도 개', ['결정이 걸린 파일 편집'], ['DEC-001'], ['src/save/io.rs'], 'observe'],
      ['아니, 바이너리', ['사용자가 바로잡는 말', '정해진 것을 다시 묻는 듯한 질문'], ['DEC-001'], [], 'observe'],
    ],
    '맵 편집은 결정이 없어 뽑지 않는다',
  );
});

test('블라인드 검토는 날짜·모드를 가리고 대응표를 따로 내며, 같은 시드면 같은 순서다', async () => {
  const root = tempDir();
  const events = await readTranscripts(transcripts(root));
  const scenes = () => findScenes(events, DECISIONS, [{ ts: '2026-12-19T00:00:00Z', type: 'push', mode: 'observe' }], root);
  const a = renderReview(scenes(), DECISIONS, { blind: true, seed: 7, period: '' });
  const b = renderReview(scenes(), DECISIONS, { blind: true, seed: 7, period: '' });
  assert.equal(a.markdown, b.markdown);
  assert.doesNotMatch(a.markdown, /2026-12-2|observe/);
  assert.match(a.markdown, /\*\*DEC-002\*\* \[미결\]/);
  assert.deepEqual(Object.keys(a.key).sort(), ['S-001', 'S-002']);
  assert.equal(a.key['S-001']!.mode, 'observe');
  const open = renderReview(scenes(), DECISIONS, { blind: false, seed: 7, period: '12-20' });
  assert.match(open.markdown, /### S-001 \(2026-12-20T00:01:00Z, observe\)/);
});

test('사람이 설명을 요청한 짧은 질문을 모으고, 블라인드 재검토에는 넣지 않는다', () => {
  const ev = (text: string) => ({ ts: '2026-12-20T00:00:00Z', session: 's1', kind: 'human' as const, text });
  const questions = findQuestions([
    ev('갈래 부족이 생기는 메커니즘이 뭐야?'),
    ev('선택지 마일스톤 적용 된거지?'),
    ev('맵 크기 늘려줘'),
    { ...ev('이건 어떻게 동작해?'), kind: 'ai' as const },
    ev('어떻게 할지 '.repeat(60) + '?'),
  ]);
  assert.deepEqual(questions.map(q => q.text), ['갈래 부족이 생기는 메커니즘이 뭐야?', '선택지 마일스톤 적용 된거지?']);
  assert.match(renderReview([], DECISIONS, { blind: false, seed: 1, period: '', questions }).markdown, /## 위키가 답했어야 할 질문 \(2개\)\n[\s\S]*- 2026-12-20T00:00 갈래 부족이/);
  assert.doesNotMatch(renderReview([], DECISIONS, { blind: true, seed: 1, period: '', questions }).markdown, /위키가 답했어야/);
});
