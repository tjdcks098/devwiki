import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { getReport, recordIncident, refreshWiki, writeIntentDoc } from '../../../src/core/api.ts';
import { DevWikiError } from '../../../src/core/errors.ts';
import { computeReport, modeAt, parsePeriodBound, readUsage, type CurrentState, type UsageRecord } from '../../../src/core/usage/report.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const NOW = new Date('2026-12-20T12:00:00Z');
const STATE: CurrentState = { decisions: 10, linkedDecisions: 9, proposals: [], stale: 0, openRequests: 0 };

let n = 0;
/** 분 단위로 시각을 늘려 가며 이벤트를 만든다. */
const ev = (type: string, fields: Record<string, unknown> = {}, ts?: string): UsageRecord => ({
  ts: ts ?? new Date(Date.parse('2026-12-14T00:00:00Z') + n++ * 60_000).toISOString(),
  type,
  ...fields,
});
const push = (mode: string, event: string, action: string, extra: Record<string, unknown> = {}) => ev('push', { mode, event, action, session: `${mode}-s1`, ...extra });

test('관찰과 push를 나눠 도달률·스스로 조회·차단·토큰·사건을 센다', () => {
  const events = [
    // 관찰: 결정이 걸린 편집 2개. 그중 1개는 AI가 MCP로 미리 조회했다.
    ev('context', { source: 'mcp', files: ['src/a.ts'] }),
    push('observe', 'before_edit', 'deny', { linked: true, exposed: 'now', file: 'src/a.ts', tokens: 100 }),
    push('observe', 'before_edit', 'deny', { linked: true, exposed: 'now', file: 'src/b.ts', tokens: 100 }),
    push('observe', 'before_edit', 'none', { file: 'README.md' }),
    ev('incident', { kind: 'violation', mode: 'observe', note: 'x' }),
    // push: 결정이 걸린 편집 2개 모두 노출, 첨부 1, 응답 끝 차단 1(요청 때문)
    push('inject', 'session_start', 'inject', { tokens: 1500 }),
    push('inject', 'read', 'attach', { file: 'src/a.ts', tokens: 200 }),
    push('inject', 'before_edit', 'none', { linked: true, exposed: 'earlier', file: 'src/a.ts' }),
    push('inject', 'before_edit', 'deny', { linked: true, exposed: 'now', file: 'src/c.ts', tokens: 300 }),
    push('inject', 'stop', 'block', { requests: ['REQ-001'] }),
    ev('incident', { kind: 'useless-block', mode: 'inject', note: 'y' }),
  ];
  const r = computeReport(events, STATE, {}, NOW);
  const observe = r.modes.observe!;
  assert.equal(observe.linkedEdits, 2);
  assert.equal(observe.exposed, 0, '관찰 모드는 아무것도 보여주지 않았다');
  assert.equal(observe.denies, 2, 'push였다면 막았을 횟수');
  assert.equal(observe.selfLookups, 1);
  assert.equal(observe.reach, 0.5, '관찰 기간의 도달률은 스스로 조회한 비율이다');
  assert.equal(observe.incidents.violation, 1);

  const inject = r.modes.inject!;
  assert.equal(inject.reach, 1);
  assert.equal(inject.attaches, 1);
  assert.equal(inject.stopBlocksForRequests, 1);
  assert.equal(inject.tokensPerSession, 2000, '세션 1개에 1500+200+300');
  assert.equal(inject.incidents['useless-block'], 1);
  assert.equal(r.checks.reach, true);
});

test('셸로 바뀐 결정 연결 파일은 노출되지 않은 편집으로 도달률에 들어간다', () => {
  const events = [
    push('inject', 'before_edit', 'deny', { linked: true, exposed: 'now', file: 'src/a.ts' }),
    push('inject', 'after_edit', 'none', { via: 'shell', files: ['src/b.ts', 'README.md'], blind: ['src/b.ts'] }),
  ];
  const s = computeReport(events, STATE, {}, NOW).modes.inject!;
  assert.equal(s.shellChanges, 2);
  assert.equal(s.blindEdits, 1);
  assert.equal(s.linkedEdits, 2);
  assert.equal(s.reach, 0.5, '사각지대를 세면 도달률이 정직해진다');
  const seen = computeReport([...events, push('inject', 'after_edit', 'none', { via: 'shell', files: ['src/c.ts', 'src/d.ts'], blind: [], seen: ['src/c.ts', 'src/d.ts'] })], STATE, {}, NOW).modes.inject!;
  assert.deepEqual([seen.linkedEdits, seen.blindEdits, seen.reach], [4, 1, 0.75], '결정을 이미 본 셸 편집은 노출된 편집이다');
  assert.equal(computeReport([push('inject', 'before_shell', 'deny', { linked: true, exposed: 'now', files: ['src/a.ts'] })], STATE, {}, NOW).modes.inject!.denies, 1, '셸 앞에서 막은 것도 막은 횟수다');
});

test('요청 처리율, 제안 대기 일수, 연결률, 매주 사람 사용을 판정한다', () => {
  const events = [
    ev('request', { action: 'add', id: 'REQ-001' }),
    ev('request', { action: 'add', id: 'REQ-002' }),
    ev('request', { action: 'done', id: 'REQ-001', by: 'ai' }),
    ev('intent', { action: 'propose', id: 'DEC-009' }, '2026-12-10T00:00:00Z'),
    ev('intent', { action: 'propose', id: 'DEC-010' }, '2026-12-19T00:00:00Z'),
    ev('intent', { action: 'accept', id: 'DEC-008', source: 'gui' }, '2026-12-15T00:00:00Z'),
    ev('intent', { action: 'accept', id: 'DEC-007', source: 'api' }, '2026-12-15T00:00:00Z'),
    ev('resolve', { reviewer: 'ai', count: 2 }),
    ev('gui.view', { page: 'home' }, '2026-12-15T01:00:00Z'),
  ];
  const r = computeReport(events, { decisions: 10, linkedDecisions: 7, proposals: ['DEC-009', 'DEC-010', 'DEC-001'], stale: 3, openRequests: 1 }, {
    since: new Date('2026-12-08T00:00:00Z'),
  }, NOW);
  assert.equal(r.requests.rate, 0.5);
  assert.equal(r.requests.closedByAi, 1);
  assert.deepEqual(r.pending, [{ id: 'DEC-009', days: 10 }, { id: 'DEC-010', days: 1 }, { id: 'DEC-001', days: null }]);
  assert.equal(r.checks.proposals, false, '7일 넘은 제안이 있다');
  assert.equal(r.links.rate, 0.7);
  assert.equal(r.checks.linkRate, false);
  assert.equal(r.human.approvals, 1, '스크립트(api)로 한 승인은 사람 사용으로 세지 않는다');
  assert.equal(r.intent.resolvedByAi, 2);
  assert.ok(r.human.weeks >= 2);
  assert.equal(r.checks.humanWeekly, false, '첫 주(12/8)에 사람 활동이 없다');
});

test('기간 밖의 이벤트는 세지 않는다', () => {
  const events = [ev('request', { action: 'add' }, '2026-12-01T00:00:00Z'), ev('request', { action: 'add' }, '2026-12-15T00:00:00Z')];
  const r = computeReport(events, STATE, { since: new Date('2026-12-10T00:00:00Z'), until: new Date('2026-12-16T00:00:00Z') }, NOW);
  assert.equal(r.events, 1);
  assert.equal(r.requests.added, 1);
});

test('사건 기록은 종류와 메모를 검사하고 지금의 push 모드를 함께 남긴다', () => {
  const { wiki } = setupFixtureWiki();
  recordIncident(wiki, 'requery', '정한 결정을 다시 물음');
  const line = readFileSync(join(wiki.paths.dir, 'usage.log'), 'utf8').trim();
  assert.deepEqual({ ...JSON.parse(line), ts: undefined }, { ts: undefined, type: 'incident', kind: 'requery', note: '정한 결정을 다시 물음', mode: 'inject' });
  const key = (fn: () => void) => {
    try {
      fn();
    } catch (e) {
      return e instanceof DevWikiError ? e.key : String(e);
    }
    return 'no error';
  };
  assert.equal(key(() => recordIncident(wiki, 'oops', 'x')), 'log.badKind');
  assert.equal(key(() => recordIncident(wiki, 'violation', '  ')), 'log.noteRequired');
});

test('사건을 일어난 시각으로 남기면 그 시각의 push 모드를 hook 기록에서 찾는다', () => {
  const { wiki } = setupFixtureWiki();
  const log = join(wiki.paths.dir, 'usage.log');
  writeFileSync(
    log,
    [
      { ts: '2026-12-19T01:00:00.000Z', type: 'push', mode: 'observe', event: 'session_start' },
      { ts: '2026-12-26T01:00:00.000Z', type: 'push', mode: 'inject', event: 'session_start' },
    ]
      .map(e => JSON.stringify(e))
      .join('\n') + '\n',
  );
  assert.equal(modeAt(readUsage(log), new Date('2026-12-18T00:00:00Z')), undefined, '기록 이전');
  assert.equal(modeAt(readUsage(log), new Date('2026-12-20T00:00:00Z')), 'observe');
  assert.equal(modeAt(readUsage(log), new Date('2026-12-27T00:00:00Z')), 'inject');

  // 설정은 inject지만 그때는 관찰 기간이었다.
  assert.deepEqual(recordIncident(wiki, 'requery', '다시 물음', { at: new Date('2026-12-20T03:00:00Z'), ref: 'S-004' }), { mode: 'observe' });
  assert.deepEqual(recordIncident(wiki, 'violation', '명시한 모드가 우선', { at: new Date('2026-12-20T03:00:00Z'), mode: 'inject' }), { mode: 'inject' });
  assert.deepEqual(recordIncident(wiki, 'violation', '기록 이전은 지금 설정', { at: new Date('2026-12-01T00:00:00Z') }), { mode: 'inject' });
  const incidents = readUsage(log).filter(e => e.type === 'incident');
  assert.deepEqual(incidents[0], { ts: '2026-12-20T03:00:00.000Z', type: 'incident', kind: 'requery', note: '다시 물음', mode: 'observe', ref: 'S-004' });
  assert.equal(computeReport(readUsage(log), STATE, { since: new Date('2026-12-19T00:00:00Z') }, NOW).modes.observe?.incidents.requery, 1, '보고서가 관찰 기간 사건으로 센다');
});

test('기간 경계는 날짜나 날짜+시각을 현지 시각으로 읽고, 날짜만 준 until은 그날을 포함한다', () => {
  assert.deepEqual(parsePeriodBound('2026-12-18', 'since'), new Date(2026, 11, 18));
  assert.deepEqual(parsePeriodBound('2026-12-18T00:56', 'since'), new Date(2026, 11, 18, 0, 56));
  assert.deepEqual(parsePeriodBound('2026-12-24', 'until'), new Date(2026, 11, 25), '날짜만 준 until은 다음 날 0시');
  assert.deepEqual(parsePeriodBound('2026-12-24T23:00', 'until'), new Date(2026, 11, 24, 23, 0), '시각을 준 until은 그 시각');
  for (const bad of ['2026-02-30', '2026-13-01', '2026-12-18T24:00', '2026-12-18T10:60', '2026-12-18 10:00', '12-18', ''])
    assert.equal(parsePeriodBound(bad, 'since'), undefined, bad);
});

test('getReport는 위키의 지금 상태(연결률, 대기 제안)와 제안 기록을 합친다', async () => {
  const { wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  writeIntentDoc(wiki, { type: 'decision', title: 'Linked', covers: ['src/auth/**'] }, new Date(), 'mcp');
  const r = await getReport(wiki);
  assert.equal(r.intent.proposed, 1, '제안이 기록된다');
  assert.deepEqual(r.pending.map(p => [p.id, p.days]), [['DEC-001', 0]]);
  assert.equal(r.links.decisions, 0, '제안은 아직 승인된 결정이 아니다');
  assert.equal(r.checks.linkRate, null);
});

test('hook 오류는 횟수와 함께 마지막 날짜와 첫 줄을 준다', () => {
  const r = computeReport([
    ev('hook.error', { event: 'PostToolUse', message: 'old' }, '2026-12-15T01:00:00Z'),
    ev('hook.error', { event: 'Stop', message: 'boom\nstack' }, '2026-12-18T01:00:00Z'),
  ], STATE, {}, NOW);
  assert.equal(r.hookErrors, 2);
  assert.equal(r.lastHookError?.message, 'boom');
  assert.match(r.lastHookError?.day ?? '', /^2026-12-1[78]$/);
  assert.equal(computeReport([], STATE, {}, NOW).lastHookError, null);
});
