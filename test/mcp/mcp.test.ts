import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { acceptIntentDoc, refreshWiki, writeIntentDoc } from '../../src/core/api.ts';
import { loadGlossary } from '../../src/core/glossary/glossary.ts';
import { setupFixtureWiki } from '../helpers.ts';

const CLI = fileURLToPath(new URL('../../src/cli/main.ts', import.meta.url));

type TextResult = { content: { type: string; text: string }[]; isError?: boolean };
const text = (r: unknown) => (r as TextResult).content.map(c => c.text).join('\n');

/** 실제 `devwiki mcp`를 띄워 v2 클라이언트로 붙는다. */
async function connect(root: string) {
  const client = new Client({ name: 'devwiki-test', version: '0.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--root', root], env: { ...process.env, DEVWIKI_LANG: 'en' } as Record<string, string> }));
  return client;
}

test('MCP 서버는 도구 10개를 제공하고 core와 같은 결과를 준다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Auth is required', body: '## Decision\n\nEvery handler checks the token.', covers: ['src/auth/**'], strength: 'must' });
  acceptIntentDoc(wiki, dec.id);

  const client = await connect(root);
  try {
    const instructions = client.getInstructions() ?? '';
    assert.match(instructions, /wiki_context_for/, '연결할 때 사용 흐름을 안내한다');
    for (const tool of ['wiki_brief', 'wiki_propose', 'wiki_request_add', 'wiki_resolve_stale']) assert.ok(instructions.includes(tool), tool);
    const tools = (await client.listTools()).tools.map(t => t.name).sort();
    assert.deepEqual(tools, ['wiki_brief', 'wiki_context_for', 'wiki_milestone', 'wiki_packages', 'wiki_page', 'wiki_propose', 'wiki_propose_link', 'wiki_reconfirm', 'wiki_reconfirm_triage', 'wiki_refs', 'wiki_report', 'wiki_request_add', 'wiki_request_update', 'wiki_resolve_stale', 'wiki_search', 'wiki_task_submit', 'wiki_tasks_add', 'wiki_tasks_next', 'wiki_term', 'wiki_terms']);

    assert.match(text(await client.callTool({ name: 'wiki_brief', arguments: {} })), /Auth is required/);
    assert.match(text(await client.callTool({ name: 'wiki_context_for', arguments: { paths: ['src/auth/service.ts'] } })), /Every handler checks the token\./);
    assert.match(text(await client.callTool({ name: 'wiki_context_for', arguments: { paths: ['README.md'] } })), /No recorded decisions/);
    assert.match(text(await client.callTool({ name: 'wiki_search', arguments: { query: 'handler' } })), new RegExp(dec.id));
    const refs = text(await client.callTool({ name: 'wiki_refs', arguments: { target: 'src/util/helpers.ts#hashPassword' } }));
    assert.match(refs, /used in \d+ places/);
    assert.match(refs, /src\/auth\/service\.ts#AuthService\.login/);
    assert.match(text(await client.callTool({ name: 'wiki_term', arguments: { code: 'hashPassword', term: 'password hash', def: 'Hashes a password.' } })), /Term recorded/);
    assert.match(text(await client.callTool({ name: 'wiki_term', arguments: { code: 'Missing', term: 'x', def: 'y' } })), /`Missing` was not found in the current code/);
    assert.doesNotMatch(text(await client.callTool({ name: 'wiki_term', arguments: { code: 'AuthService', term: 'auth', def: 'Auth.' } })), /matches \d+ symbols/);
    assert.match(text(await client.callTool({ name: 'wiki_tasks_add', arguments: { kind: 'explain', path: 'src/util/helpers.ts#ids' } })), /Queued 1 new tasks/);
    const next = text(await client.callTool({ name: 'wiki_tasks_next', arguments: {} }));
    const taskId = /Task (TASK-\d+)/.exec(next)![1]!;
    assert.match(text(await client.callTool({ name: 'wiki_task_submit', arguments: { task_id: taskId, explanations: { ids: 'Makes numbers.' } } })), /done \(1 explanations saved\)[\s\S]*queue is empty/);
    assert.match(text(await client.callTool({ name: 'wiki_tasks_next', arguments: {} })), /queue is empty/);

    const proposed = await client.callTool({ name: 'wiki_propose', arguments: { type: 'decision', title: 'Use tokens', covers: ['src/auth/service.ts'] } });
    assert.match(text(proposed), /Proposed DEC-002 .*must accept/);
    assert.doesNotMatch(text(proposed), /not found/, '있는 대상만 적으면 경고가 없다');
    const typo = text(await client.callTool({ name: 'wiki_propose', arguments: { type: 'glossary', title: 'Typo', covers: ['src/auth/service.ts#AuthService.loginUser'] } }));
    assert.match(typo, /not found in the current code[\s\S]*- src\/auth\/service\.ts#AuthService\.loginUser: no symbol with that name in this file Did you mean: src\/auth\/service\.ts#AuthService\.login/);
    assert.match(text(await client.callTool({ name: 'wiki_propose', arguments: { type: 'note', title: 'A note' } })), /Recorded NOTE-001/);
    const warned = text(await client.callTool({ name: 'wiki_propose', arguments: { type: 'note', title: 'Bad name', body: 'See `noSuchFunctionHere`.' } }));
    assert.match(warned, /noSuchFunctionHere/);
    assert.match(warned, /\(\.devwiki\/[^)]*NOTE-002\.md\)/, '경고가 어느 문서인지 알린다');
    assert.doesNotMatch(warned, /\{file\}/);
    const strayFields = (await client.callTool({
      name: 'wiki_propose',
      arguments: { type: 'decision', title: 'Body in wrong fields', decision: 'Use X', rationale: 'Because' },
    })) as TextResult;
    assert.equal(strayFields.isError, true, '없는 칸에 넣은 본문을 버리고 제목만 저장하지 않는다');
    assert.match(text(strayFields), /Unknown argument\(s\) decision, rationale\. This tool takes: type, title, body,/);
    assert.doesNotMatch(text(await client.callTool({ name: 'wiki_search', arguments: { query: 'wrong fields' } })), /DEC-/);

    assert.match(text(await client.callTool({ name: 'wiki_resolve_stale', arguments: { id: dec.id, note: 'checked' } })), /Resolved 0 stale/);

    const bad = (await client.callTool({ name: 'wiki_resolve_stale', arguments: { id: 'DEC-404', note: 'checked' } })) as TextResult;
    assert.equal(bad.isError, true);
    assert.match(text(bad), /No intent document with id DEC-404/);

    const noNote = (await client.callTool({ name: 'wiki_resolve_stale', arguments: { id: dec.id } })) as TextResult;
    assert.equal(noNote.isError, true, 'note 없이는 해소할 수 없다');

    // 요청 목록
    assert.match(text(await client.callTool({ name: 'wiki_request_add', arguments: { text: 'Rename the button' } })), /Recorded REQ-001/);
    assert.match(text(await client.callTool({ name: 'wiki_request_update', arguments: { id: 'REQ-001', status: 'done', note: 'renamed' } })), /Marked REQ-001 done/);
    const noReason = (await client.callTool({ name: 'wiki_request_update', arguments: { id: 'REQ-001', status: 'deferred' } })) as TextResult;
    assert.equal(noReason.isError, true, '근거 없이는 닫을 수 없다');

    // 미결 결정
    assert.match(
      text(await client.callTool({ name: 'wiki_propose', arguments: { type: 'decision', title: 'Which cache?', open: true, covers: ['src/util/**'] } })),
      /Recorded open decision DEC-003/,
    );
    assert.match(text(await client.callTool({ name: 'wiki_context_for', arguments: { paths: ['src/util/helpers.ts'] } })), /not decided yet/);

    // 보고서: 요청한 세션이 없으면 사실 없이 쓰고 그렇다고 알린다
    const report = text(await client.callTool({ name: 'wiki_report', arguments: { title: 'Work', html: '<p>done</p>', verification: { ran: [{ command: 'npm test', ok: true, result: 'ok' }] } } }));
    assert.match(report, /Wrote report RPT-001/);
    assert.match(report, /Could not find the session/);
    // verification의 칸 이름이 틀리면 조용히 버리지 않고 거부한다 (RPT-004 C10)
    assert.match(text(await client.callTool({ name: 'wiki_report', arguments: { title: 'W', html: '<p>x</p>', verification: { ran: [], not_run: [] } } })), /not_run/);
  } finally {
    await client.close();
  }
});

test('wiki_term은 생략한 칸을 지금 값으로 두고, wiki_resolve_stale은 covers에 없는 대상을 거절하며, wiki_page는 파일 경로를 알린다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Auth is required', body: '## Decision\n\nCheck tokens.', covers: ['src/auth/**'], strength: 'must' });
  acceptIntentDoc(wiki, dec.id);
  const entry = () => loadGlossary(wiki.paths.glossary)['hashPassword'];

  const client = await connect(root);
  try {
    const term = (args: Record<string, unknown>) => client.callTool({ name: 'wiki_term', arguments: { code: 'hashPassword', ...args } }) as Promise<TextResult>;
    await term({ term: 'password hash', def: 'Hashes a password.', aliases: ['digest', 'Digest', ' salt '] });
    assert.deepEqual(entry()?.aliases, ['digest', 'salt'], '겹친 다른 말은 하나로 줄인다');

    // 사람이 GUI에서 넣은 다른 말이 있어도, AI가 정의만 고치면 그대로 남는다
    assert.match(text(await term({ def: 'Hashes a password with salt.' })), /Term recorded: `hashPassword` = password hash/);
    assert.deepEqual(entry(), { term: 'password hash', def: 'Hashes a password with salt.', aliases: ['digest', 'salt'] });
    await term({ aliases: [] });
    assert.deepEqual(entry(), { term: 'password hash', def: 'Hashes a password with salt.' }, '빈 배열은 다른 말을 지운다');

    const fresh = (await client.callTool({ name: 'wiki_term', arguments: { code: 'AuthService', aliases: ['auth'] } })) as TextResult;
    assert.equal(fresh.isError, true, '새 용어는 term과 def가 필요하다');

    // 용어 정리: 여러 개를 한 번에. 틀린 항목은 건너뛰고 나머지는 저장한다
    const bulk = text(await client.callTool({
      name: 'wiki_terms',
      arguments: {
        items: [
          { code: 'AuthService', term: 'auth service', def: 'Checks tokens.' },
          { code: 'hashPassword', aliases: ['digest'] },
          { code: 'NoDef', term: 'no definition' },
          { code: 'Missing', remove: true },
          { code: 'Nowhere', term: 'nowhere', def: 'Not in the code.' },
        ],
      },
    }));
    assert.match(bulk, /Recorded 3 terms and removed 0/);
    assert.match(bulk, /Not found in the current code \(saved as written\): `Nowhere`/);
    assert.match(bulk, /2 entries were not saved[\s\S]*- NoDef: [\s\S]*- Missing: /);
    const glossary = loadGlossary(wiki.paths.glossary);
    assert.deepEqual(glossary['hashPassword'], { term: 'password hash', def: 'Hashes a password with salt.', aliases: ['digest'] }, '생략한 칸은 유지한다');
    assert.equal(glossary['AuthService']?.term, 'auth service');
    assert.equal(glossary['NoDef'], undefined);
    const strict = (await client.callTool({ name: 'wiki_terms', arguments: { items: [{ code: 'X', term: 'x', def: 'y', note: 'stray' }] } })) as TextResult;
    assert.equal(strict.isError, true, '항목 안의 모르는 칸도 거부한다');

    const wrong = (await client.callTool({ name: 'wiki_resolve_stale', arguments: { id: dec.id, note: 'checked', target: 'src/auth/service.ts' } })) as TextResult;
    assert.equal(wrong.isError, true, '없는 대상을 0개 해소로 넘기지 않는다');
    assert.match(text(wrong), /Write it exactly as listed: src\/auth\/\*\*/);
    assert.match(text(await client.callTool({ name: 'wiki_resolve_stale', arguments: { id: dec.id, note: 'checked', target: './src/auth/**' } })), /Resolved 0 stale/);

    assert.match(text(await client.callTool({ name: 'wiki_page', arguments: { id: dec.id } })), new RegExp(`decision · accepted · \\.devwiki/docs/decisions/${dec.id}\\.md`));
  } finally {
    await client.close();
  }
});

test('MCP 도구는 읽기 전용 여부를 표시한다', async () => {
  const { root } = setupFixtureWiki();
  const client = await connect(root);
  try {
    const hints = Object.fromEntries((await client.listTools()).tools.map(t => [t.name, t.annotations?.readOnlyHint]));
    assert.deepEqual(hints, {
      wiki_brief: true,
      wiki_context_for: true,
      wiki_page: true,
      wiki_packages: true,
      wiki_search: true,
      wiki_refs: true,
      wiki_propose: false,
      wiki_propose_link: false,
      wiki_resolve_stale: false,
      wiki_milestone: false,
      wiki_reconfirm: false,
      wiki_reconfirm_triage: false,
    wiki_report: false,
      wiki_request_add: false,
      wiki_request_update: false,
      wiki_term: false,
      wiki_terms: false,
      wiki_tasks_add: false,
      wiki_tasks_next: true,
      wiki_task_submit: false,
    });
  } finally {
    await client.close();
  }
});

test('wiki_propose_link는 승인된 결정의 연결 변경을 제안으로 담고, 주제 페이지는 바로 바꾼다', async () => {
  const { root, wiki } = setupFixtureWiki();
  await refreshWiki(wiki);
  const dec = writeIntentDoc(wiki, { type: 'decision', title: 'Auth', covers: ['src/auth/**'], strength: 'must' });
  acceptIntentDoc(wiki, dec.id);
  const topic = writeIntentDoc(wiki, { type: 'topic', title: 'Auth flow', body: 'How it works' });

  const client = await connect(root);
  try {
    const call = (args: Record<string, unknown>) => client.callTool({ name: 'wiki_propose_link', arguments: args });
    assert.match(text(await call({ id: dec.id, add: ['src/types.ts'], reason: 'types too' })), /as LINK-001 \(1 added, 0 removed\)/);
    assert.match(text(await call({ id: topic.id, add: ['src/types.ts', 'src/nope.ts'], reason: 'explains them' })), /Changed the link targets of TOPIC-001 \(2 added[\s\S]*src\/nope\.ts/);
    const bad = await call({ id: dec.id, remove: ['src/other.ts'], reason: 'x' });
    assert.equal((bad as { isError?: boolean }).isError, true);
  } finally {
    await client.close();
  }
});
