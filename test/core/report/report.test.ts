import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  addUserRequest,
  closeUserRequest,
  getWikiReport,
  getWikiReportBody,
  listWikiReports,
  pushAfterEdit,
  pushPrompt,
  pushStop,
  refreshWiki,
  writeIntentDoc,
  writeWikiReport,
} from '../../../src/core/api.ts';
import { DevWikiError } from '../../../src/core/errors.ts';
import { loadSession } from '../../../src/core/push/session.ts';
import { linkDocRefs, reportFramePage } from '../../../src/web/report-frame.ts';
import { setupFixtureWiki } from '../../helpers.ts';

const S = 'report-session';
const VERIFIED = { ran: [{ command: 'npm test', ok: true, result: '12 passed' }], notRun: [{ what: 'GUI', reason: 'no browser' }] };

test('보고서를 요청한 세션: 끝낼 때 한 번 요구하고, 보고서를 쓰면 그 구간에 붙는다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);

  // 보고서 요청이 아닌 메시지는 세션에 표시하지 않는다
  pushPrompt(wiki, S, 'Rename the button');
  assert.equal(loadSession(wiki.paths, S).reportRequestedAt, undefined);

  const prompt = pushPrompt(wiki, S, 'Refactor the auth module and give me a report when done');
  assert.match(prompt.text!, /wiki_report/, '요청한 턴에 보고서 안내를 붙인다');
  const from = loadSession(wiki.paths, S).reportRequestedAt!;
  assert.ok(from);

  const req = addUserRequest(wiki, 'Refactor auth');
  writeFileSync(join(root, 'src/auth/service.ts'), 'export class AuthService { refactored() {} }\n');
  await pushAfterEdit(wiki, S, join(root, 'src/auth/service.ts'));
  writeFileSync(join(root, 'README.md'), '# notes\n');
  await pushAfterEdit(wiki, S, join(root, 'README.md'));
  closeUserRequest(wiki, req.id, { status: 'done', note: 'split service', by: 'ai' });
  const proposal = writeIntentDoc(wiki, { type: 'decision', title: 'Split auth service' });
  const undecided = writeIntentDoc(wiki, { type: 'decision', title: 'Which token store?', open: true });

  const stop = pushStop(wiki, S, false);
  assert.equal(stop.kind, 'block');
  assert.match(stop.text!, /report was requested/);
  assert.equal(pushStop(wiki, S, true).kind, 'none');
  // 요청당 한 번만 막는다: 잘못 알아본 요청("보고서 탭 버그")이 매번 막지 않게
  assert.ok(!pushStop(wiki, S, false).text?.includes('report was requested'));

  const report = writeWikiReport(wiki, { title: 'Auth refactor', html: '<h2>What</h2><p>See [[DEC-001]].</p>', verification: VERIFIED });
  assert.equal(report.id, 'RPT-001');
  assert.equal(report.session?.id, S);
  assert.equal(report.session?.from, from);
  assert.deepEqual(report.session?.files, ['README.md', 'src/auth/service.ts']);
  assert.equal(loadSession(wiki.paths, S).reportId, 'RPT-001', '세션에 보고서를 묶어 다시 요구하지 않는다');
  assert.match(readFileSync(wiki.paths.gitignore, 'utf8'), /^reports\/$/m, '보고서는 커밋하지 않는다');

  const view = await getWikiReport(wiki, 'RPT-001');
  assert.equal(view.title, 'Auth refactor');
  assert.equal((view as { html?: string }).html, undefined, '본문은 격리된 주소로만 준다');
  assert.deepEqual(view.facts!.requests.map(r => [r.id, r.status]), [[req.id, 'done']]);
  assert.deepEqual(view.facts!.files, [
    { path: 'README.md', indexed: true },
    { path: 'src/auth/service.ts', indexed: true },
  ]);
  assert.deepEqual(view.facts!.commits, [], 'git 저장소가 아니면 커밋은 비어 있다');
  assert.deepEqual(view.facts!.pending.map(d => d.id), [proposal.id], '구간에 만든 제안은 꼬리에서 승인한다');
  assert.deepEqual(view.facts!.open.map(d => d.id), [undecided.id]);
  assert.equal(getWikiReportBody(wiki, 'RPT-001').html, report.html);

  // 같은 세션에서 다시 요청하면 새 보고서를 받는다
  pushPrompt(wiki, S, '보고서 다시 써줘');
  assert.equal(loadSession(wiki.paths, S).reportId, undefined);
});

test('요청한 세션이 없으면 사실 없이 저장하고, 잘못된 입력은 거부한다', async () => {
  const { wiki } = setupFixtureWiki();
  const report = writeWikiReport(wiki, { title: 'Manual', html: '<p>x</p>', verification: { ran: [], notRun: [] } });
  assert.equal(report.session, undefined);
  assert.equal((await getWikiReport(wiki, report.id)).facts, null);

  writeWikiReport(wiki, { title: 'Second', html: '<p>y</p>', verification: { ran: [], notRun: [] } });
  assert.deepEqual(listWikiReports(wiki).map(r => r.id).sort(), ['RPT-001', 'RPT-002']);

  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return (e as DevWikiError).key;
    }
    return null;
  };
  assert.equal(code(() => writeWikiReport(wiki, { title: '  ', html: '<p/>', verification: { ran: [], notRun: [] } })), 'workReport.titleRequired');
  assert.equal(code(() => getWikiReportBody(wiki, '../config')), 'workReport.notFound', '형식이 아닌 ID로 파일을 읽지 않는다');
  assert.equal(code(() => getWikiReportBody(wiki, 'RPT-404')), 'workReport.notFound');
});

test('본문 페이지: [[ID]]를 문서 링크로 바꾸고 높이·링크 브리지를 붙인다', () => {
  assert.equal(linkDocRefs('[[DEC-001]]'), '<a class="dw-doc" href="#" data-doc="DEC-001" data-section="">DEC-001</a>');
  assert.match(linkDocRefs('[[TOPIC-005#요청|요청 절]]'), /data-doc="TOPIC-005" data-section="요청">요청 절</);
  assert.equal(linkDocRefs('[[a"b]]'), '[[a"b]]', 'ID 형식이 아니면 건드리지 않는다');
  const page = reportFramePage('T <x>', '<p>body</p>', 'ko');
  assert.match(page, /<title>T &lt;x&gt;<\/title>/);
  assert.match(page, /postMessage\(\{ devwiki: 'height'/);
});
