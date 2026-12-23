// MCP 서버 (stdio). 입출력 변환만 하고 동작은 core/api에 맡긴다 (DEC-006).
// stdout은 MCP 프로토콜 전용이므로 여기서 console.log를 쓰면 안 된다.
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import {
  addUserRequest,
  closeUserRequest,
  getBrief,
  getFileContext,
  getPackages,
  refreshWiki,
  renderPackageList,
  getSymbolRefs,
  untermedCodeNames,
  addTasks,
  BOOTSTRAP_PARTS,
  listTasks,
  nextTaskFor,
  proposalOrigin,
  submitTask,
  TASK_KINDS,
  writeTerm,
  writeTerms,
  getWikiPage,
  recordMilestoneProgress,
  recordReconfirm,
  getTriageBatch,
  submitWikiTriage,
  recordUsage,
  brokenFilesNotice,
  olderVersionNotice,
  configErrorNotice,
  leftText,
  narrowHint,
  resolveStaleByAi,
  type ResolvedItem,
  searchGlossaryTerms,
  searchIntentDocs,
  writeIntentDoc,
  proposeLinkChange,
  writeWikiReport,
  type Wiki,
  describeBroadCover,
  describeCoverIssue,
} from '../core/api.ts';
import { DevWikiError } from '../core/errors.ts';
import { DOC_TYPES } from '../core/intent/model.ts';

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

/**
 * 도구 성격 표시. 권한 판단 장치(예: Claude Code auto 모드)가 읽기와 쓰기를 구분할 수 있게 한다.
 * 읽기 도구도 내부 캐시(index.db)와 usage.log는 갱신하지만, 사용자에게 보이는 위키 내용은 바꾸지 않는다.
 */
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
/** wiki_terms 한 번에 받는 용어 수. 용어 정리 한 묶음은 넉넉히 받되, 응답이 문맥을 덮지 않게 둔다 */
const TERMS_MAX = 200;
/** wiki_resolve_stales 한 번에 받는 문서 수 */
const RESOLVES_MAX = 100;

export function createMcpServer(wiki: Wiki, version: string): McpServer {
  const { t } = wiki;
  const server = new McpServer({ name: 'devwiki', version }, { instructions: t('mcp.instructions') });

  /** 도구 인자는 모르는 칸을 거부한다. 버리면 AI가 본문을 없는 칸에 넣었을 때 오류 없이 제목만 저장된다 */
  const args = <S extends z.ZodRawShape>(shape: S) =>
    z.strictObject(shape, {
      error: issue =>
        issue.code === 'unrecognized_keys' ? t('mcp.unknownArgs', { keys: issue.keys.join(', '), allowed: Object.keys(shape).join(', ') || '-' }) : undefined,
    });

  /** 오류를 도구 결과로 돌려준다. 사용자용 오류는 번역하고, 그 밖의 오류는 메시지만 준다. */
  const run = (tool: string, fn: () => Promise<string> | string, sync: 'none' | 'docs' | 'all' = 'none') => async (): Promise<ToolResult> => {
    try {
      // hook이 없는 도구에서는 이 서버 말고 색인을 갱신할 곳이 없다. 낡은 색인으로 답하면 있는 것을 없다고 한다
      if (sync !== 'none') await refreshWiki(wiki, sync === 'docs' ? { paths: [] } : {});
      const text = await fn();
      recordUsage(wiki, { type: 'mcp.call', tool, ok: true });
      // 업데이트 전부터 떠 있는 서버면 결과마다 다시 시작을 알린다 (DEC-114). 깨진 설정은 고칠 때까지, 그 밖의 읽지 못한 위키 파일은 파일마다 한 번 알린다
      const notices = [olderVersionNotice(wiki), configErrorNotice(wiki), brokenFilesNotice(wiki)].filter(Boolean);
      return { content: [{ type: 'text', text: [...notices, text].join('\n\n') }] };
    } catch (e) {
      recordUsage(wiki, { type: 'mcp.call', tool, ok: false });
      const message = e instanceof DevWikiError ? e.format(t) : (e as Error).message;
      return { content: [{ type: 'text', text: message }], isError: true };
    }
  };

  /** 무엇을 해소했는지 적는다. 문서의 stale 전부를 해소하므로, 확인하지 않은 대상이 섞이면 AI가 여기서 알아챈다 */
  const resolvedLine = ({ docId: id, targets, left = [], repeated = [] }: ResolvedItem) =>
    [
      targets.length ? t('mcp.resolved', { id, count: targets.length, targets: targets.join(', ') }) : left.length ? '' : t('mcp.resolvedNone', { id }),
      left.length ? t('resolve.left', { id, targets: leftText(left, t) }) : '',
      ...repeated.map(target => narrowHint(wiki, id, target)),
    ].filter(Boolean).join(' ');

  server.registerTool('wiki_brief', { description: t('mcp.tool.brief'), annotations: READ_ONLY, inputSchema: args({}) }, () =>
    run('wiki_brief', async () => (await getBrief(wiki, { source: 'mcp' })).text)(),
  );

  server.registerTool(
    'wiki_context_for',
    {
      description: t('mcp.tool.context'),
      annotations: READ_ONLY,
      inputSchema: args({ paths: z.array(z.string()).min(1).describe(t('mcp.arg.paths')) }),
    },
    ({ paths }) => run('wiki_context_for', async () => (await getFileContext(wiki, paths, { source: 'mcp' })).text ?? t('context.none'))(),
  );

  server.registerTool('wiki_packages', { description: t('mcp.tool.packages'), annotations: READ_ONLY, inputSchema: args({}) }, () =>
    run('wiki_packages', async () => {
      await refreshWiki(wiki);
      return renderPackageList(await getPackages(wiki), t);
    })(),
  );

  server.registerTool(
    'wiki_page',
    {
      description: t('mcp.tool.page'),
      annotations: READ_ONLY,
      inputSchema: args({ id: z.string().describe(t('mcp.arg.pageId')) }),
    },
    ({ id }) => run('wiki_page', () => getWikiPage(wiki, id, { source: 'mcp' }))(),
  );

  server.registerTool(
    'wiki_search',
    {
      description: t('mcp.tool.search'),
      annotations: READ_ONLY,
      inputSchema: args({ query: z.string().describe(t('mcp.arg.query')), limit: z.number().int().min(1).max(50).optional().describe(t('mcp.arg.searchLimit')) }),
    },
    ({ query, limit }) =>
      run('wiki_search', () => {
        const hits = searchIntentDocs(wiki, query, limit);
        const terms = searchGlossaryTerms(wiki, query, 5);
        // 검색 순위를 고칠 근거: AI가 실제로 어떤 말로 찾고 무엇이 나왔는지. usage.log는 커밋하지 않는다
        recordUsage(wiki, { type: 'search', source: 'mcp', query, docs: hits.map(h => h.id), terms: terms.length });
        if (!hits.length && !terms.length) return t('mcp.noResults');
        const lines = hits.map(h => `- ${h.id} [${h.type}/${h.status}] ${h.title} — ${h.snippet}${h.via ? ` ${t('mcp.search.via', { terms: h.via.join(', ') })}` : ''}${h.alias ? ` ${t('mcp.search.alias', { aliases: h.alias.join(', ') })}` : ''}${h.covers ? ` ${t('mcp.search.covers', { targets: h.covers.join(', ') })}` : ''}`);
        // 용어는 말 → 코드 이름을 알려 준다. AI가 그 코드 이름으로 wiki_refs·wiki_context_for를 이어 부를 수 있다
        if (terms.length) lines.push('', t('mcp.search.terms'), ...terms.map(x => `- ${x.term} = \`${x.code}\`: ${x.def}${x.byAlias ? ` ${t('mcp.search.termAlias', { aliases: x.byAlias.join(', ') })}` : ''}`));
        return lines.join('\n');
      }, 'docs')(),
  );

  server.registerTool(
    'wiki_refs',
    {
      description: t('mcp.tool.refs'),
      annotations: READ_ONLY,
      inputSchema: args({ target: z.string().min(1).describe(t('mcp.arg.refTarget')) }),
    },
    ({ target }) => run('wiki_refs', () => getSymbolRefs(wiki, target, { source: 'mcp' }))(),
  );

  server.registerTool(
    'wiki_propose',
    {
      description: t('mcp.tool.propose'),
      annotations: WRITES,
      inputSchema: args({
        type: z.enum(DOC_TYPES),
        title: z.string(),
        body: z.string().optional().describe(t('mcp.arg.body')),
        covers: z.array(z.string()).optional().describe(t('mcp.arg.covers')),
        supersedes: z.string().optional().describe(t('mcp.arg.supersedes')),
        strength: z.enum(['must', 'should']).optional(),
        open: z.boolean().optional().describe(t('mcp.arg.open')),
        parent: z.string().optional().describe(t('mcp.arg.parent')),
        aliases: z.array(z.string()).optional().describe(t('mcp.arg.aliases')),
        order: z.number().optional().describe(t('mcp.arg.order')),
        due: z.string().optional().describe(t('mcp.arg.due')),
        progress: z.enum(['planned', 'active']).optional().describe(t('mcp.arg.progress')),
        task: z.string().optional().describe(t('mcp.arg.proposeTask')),
      }),
    },
    input =>
      run('wiki_propose', () => {
        const origin = input.task !== undefined ? proposalOrigin(wiki, input.task) : undefined;
        const w = writeIntentDoc(wiki, {
          ...(origin && { origin }),
          type: input.type,
          title: input.title,
          ...(input.body !== undefined && { body: input.body }),
          ...(input.covers !== undefined && { covers: input.covers }),
          ...(input.supersedes !== undefined && { supersedes: input.supersedes }),
          ...(input.strength !== undefined && { strength: input.strength }),
          ...(input.open !== undefined && { open: input.open }),
          ...(input.parent !== undefined && { parent: input.parent }),
          ...(input.aliases !== undefined && { aliases: input.aliases }),
          ...(input.order !== undefined && { order: input.order }),
          ...(input.due !== undefined && { due: input.due }),
          ...(input.progress !== undefined && { progress: input.progress }),
        }, new Date(), 'mcp');
        const key = w.status === 'proposed' ? 'mcp.proposed' : w.status === 'open' ? 'mcp.openRecorded' : 'mcp.recorded';
        const head = t(key, { id: w.id, path: w.path });
        // 찾지 못한 연결과 문서 경고(틀린 상수 이름 등)는 그대로 저장되므로, 이 자리에서 알려야 AI가 바로 고친다
        const parts = [head];
        if (w.syncDeferred) parts.push(t('mcp.syncDeferred', { id: w.id }));
        if (w.coverIssues.length) parts.push('', t('mcp.coverIssues', { path: w.path }), ...w.coverIssues.map(i => `- ${i.target}: ${describeCoverIssue(t, i)}`));
        // 넓은 연결은 작은 수정마다 stale이 되어 내용 없는 해소를 낳는다. 저장은 하되 좁히게 알린다
        if (w.broadCovers.length) parts.push('', ...w.broadCovers.map(b => `- ${describeBroadCover(t, b)}`));
        if (w.warnings.length) parts.push('', t('push.docWarnings', { file: w.path, items: w.warnings.map(x => `- ${t(x.key, x.params)}`).join('\n') }));
        // 본문에 쓴 코드 이름 중 용어가 없는 것: 등록해야 GUI가 사람이 읽는 말로 보인다
        const untermed = input.body ? untermedCodeNames(wiki, input.body) : [];
        if (untermed.length) parts.push('', t('mcp.untermed', { names: untermed.slice(0, 10).map(n => `\`${n}\``).join(', ') }));
        return parts.join('\n');
      }, 'all')(),
  );

  server.registerTool(
    'wiki_propose_link',
    {
      description: t('mcp.tool.proposeLink'),
      annotations: WRITES,
      inputSchema: args({
        id: z.string().min(1).describe(t('mcp.arg.linkDoc')),
        add: z.array(z.string()).optional().describe(t('mcp.arg.linkAdd')),
        remove: z.array(z.string()).optional().describe(t('mcp.arg.linkRemove')),
        reason: z.string().min(1).describe(t('mcp.arg.linkReason')),
      }),
    },
    input =>
      run('wiki_propose_link', () => {
        const r = proposeLinkChange(wiki, { doc: input.id, add: input.add ?? [], remove: input.remove ?? [], reason: input.reason }, new Date(), 'mcp');
        const counts = { id: r.docId, added: r.added.length, removed: r.removed.length };
        const parts = [r.proposalId ? t('mcp.linkProposed', { ...counts, proposal: r.proposalId }) : t('mcp.linkApplied', counts)];
        if (r.skipped.length) parts.push(t('mcp.linkSkipped', { items: r.skipped.join(', ') }));
        // 찾지 못한 대상도 적은 대로 둔다(앞으로 만들 코드일 수 있다). 고칠 수 있게 이유와 후보를 알린다
        if (r.coverIssues.length) parts.push('', ...r.coverIssues.map(i => `- ${i.target}: ${describeCoverIssue(t, i)}`));
        if (r.broadCovers.length) parts.push('', ...r.broadCovers.map(b => `- ${describeBroadCover(t, b)}`));
        return parts.join('\n');
      }, 'all')(),
  );

  server.registerTool(
    'wiki_tasks_add',
    {
      description: t('mcp.tool.tasksAdd'),
      annotations: WRITES,
      inputSchema: args({
        kind: z.enum(TASK_KINDS),
        path: z.string().optional().describe(t('mcp.arg.taskPath')),
        part: z.enum(BOOTSTRAP_PARTS).optional().describe(t('mcp.arg.taskPart')),
      }),
    },
    input =>
      run('wiki_tasks_add', async () => {
        const r = await addTasks(wiki, { kind: input.kind, ...(input.path !== undefined && { path: input.path }), ...(input.part && { part: input.part }), source: 'ai' });
        return t('mcp.tasksAdded', { tasks: r.added.length, items: r.items, total: listTasks(wiki).length });
      })(),
  );

  server.registerTool(
    'wiki_tasks_next',
    {
      description: t('mcp.tool.tasksNext'),
      annotations: READ_ONLY,
      inputSchema: args({ kind: z.enum(TASK_KINDS).optional().describe(t('mcp.arg.taskKind')) }),
    },
    input =>
      run('wiki_tasks_next', async () => {
        const next = await nextTaskFor(wiki, input.kind);
        return next ? `${next.text}\n\n${t('mcp.tasksRemaining', { n: next.remaining })}` : t('mcp.tasksEmpty');
      })(),
  );

  server.registerTool(
    'wiki_task_submit',
    {
      description: t('mcp.tool.taskSubmit'),
      annotations: WRITES,
      inputSchema: args({
        task_id: z.string().min(1),
        explanations: z.record(z.string(), z.string()).optional().describe(t('mcp.arg.taskExplanations')),
        aliases: z.record(z.string(), z.array(z.string())).optional().describe(t('mcp.arg.taskAliases')),
        note: z.string().optional().describe(t('mcp.arg.taskNote')),
      }),
    },
    input =>
      run('wiki_task_submit', async () => {
        const r = await submitTask(wiki, input.task_id, {
          ...(input.explanations !== undefined && { explanations: input.explanations }),
          ...(input.aliases !== undefined && { aliases: input.aliases }),
          ...(input.note !== undefined && { note: input.note }),
        });
        return [
          t(r.done ? 'mcp.taskDone' : 'mcp.taskPartial', { id: input.task_id, saved: r.saved }),
          ...(r.missing.length ? [t('mcp.taskMissing', { names: r.missing.join(', ') })] : []),
          ...(r.unknown.length ? [t('mcp.taskUnknown', { names: r.unknown.join(', ') })] : []),
          t(!r.remaining ? 'mcp.tasksAllDone' : r.done ? 'mcp.tasksLeft' : 'mcp.tasksRemaining', { n: r.remaining }),
        ].join('\n');
      })(),
  );

  server.registerTool(
    'wiki_term',
    {
      description: t('mcp.tool.term'),
      annotations: WRITES,
      inputSchema: args({
        code: z.string().min(1).describe(t('mcp.arg.termCode')),
        term: z.string().optional().describe(t('mcp.arg.term')),
        def: z.string().optional().describe(t('mcp.arg.termDef')),
        aliases: z.array(z.string()).optional().describe(t('mcp.arg.termAliases')),
        shared: z.boolean().optional().describe(t('mcp.arg.termShared')),
        remove: z.boolean().optional().describe(t('mcp.arg.termRemove')),
      }),
    },
    input =>
      run('wiki_term', () => {
        const r = writeTerm(wiki, {
          code: input.code,
          ...(input.term !== undefined && { term: input.term }),
          ...(input.def !== undefined && { def: input.def }),
          ...(input.aliases !== undefined && { aliases: input.aliases }),
          ...(input.shared !== undefined && { shared: input.shared }),
          ...(input.remove !== undefined && { remove: input.remove }),
        });
        if (r.removed) return t('mcp.termRemoved', { code: r.code });
        const warn = !r.found
          ? [t('mcp.termNoCode', { code: r.code })]
          : r.ambiguous
            ? [t('mcp.termAmbiguous', { code: r.code, n: r.locations.length, items: r.locations.slice(0, 5).map(l => `- ${l.path}#${l.symbol}`).join('\n') })]
            : [];
        return [t('mcp.termSet', { code: r.code, term: r.term }), ...warn].join('\n');
      }, 'all')(),
  );

  const termItem = args({
    code: z.string().min(1).describe(t('mcp.arg.termCode')),
    term: z.string().optional().describe(t('mcp.arg.term')),
    def: z.string().optional().describe(t('mcp.arg.termDef')),
    aliases: z.array(z.string()).optional().describe(t('mcp.arg.termAliases')),
    shared: z.boolean().optional().describe(t('mcp.arg.termShared')),
    remove: z.boolean().optional().describe(t('mcp.arg.termRemove')),
  });
  server.registerTool(
    'wiki_terms',
    {
      description: t('mcp.tool.terms'),
      annotations: WRITES,
      inputSchema: args({ items: z.array(termItem).min(1).max(TERMS_MAX).describe(t('mcp.arg.termItems')) }),
    },
    ({ items }) =>
      run('wiki_terms', () => {
        const r = writeTerms(wiki, items.map(i => ({
          code: i.code,
          ...(i.term !== undefined && { term: i.term }),
          ...(i.def !== undefined && { def: i.def }),
          ...(i.aliases !== undefined && { aliases: i.aliases }),
          ...(i.shared !== undefined && { shared: i.shared }),
          ...(i.remove !== undefined && { remove: i.remove }),
        })));
        const removed = r.saved.filter(x => x.removed).length;
        const noCode = r.saved.filter(x => !x.found).map(x => `\`${x.code}\``);
        const ambiguous = r.saved.filter(x => x.ambiguous).map(x => `\`${x.code}\`(${x.locations.length})`);
        return [
          t('mcp.termsSaved', { saved: r.saved.length - removed, removed }),
          ...(noCode.length ? [t('mcp.termsNoCode', { codes: noCode.join(', ') })] : []),
          ...(ambiguous.length ? [t('mcp.termsAmbiguous', { items: ambiguous.join(', ') })] : []),
          ...(r.failed.length ? [t('mcp.termsFailed', { n: r.failed.length }), ...r.failed.map(f => `- ${f.code}: ${f.error.format(t)}`)] : []),
        ].join('\n');
      }, 'all')(),
  );

  server.registerTool(
    'wiki_request_add',
    {
      description: t('mcp.tool.requestAdd'),
      annotations: WRITES,
      inputSchema: args({ text: z.string().min(1).describe(t('mcp.arg.requestText')), milestone: z.string().optional().describe(t('mcp.arg.requestMilestone')) }),
    },
    ({ text, milestone }) => run('wiki_request_add', () => {
      const item = addUserRequest(wiki, text, new Date(), milestone);
      return t('mcp.requestAdded', { id: item.id });
    })(),
  );

  server.registerTool(
    'wiki_request_update',
    {
      description: t('mcp.tool.requestUpdate'),
      annotations: WRITES,
      inputSchema: args({
        id: z.string(),
        status: z.enum(['done', 'deferred']),
        note: z.string().min(1).describe(t('mcp.arg.requestNote')),
      }),
    },
    ({ id, status, note }) => run('wiki_request_update', () => {
      const item = closeUserRequest(wiki, id, { status, note, by: 'ai' });
      return t(status === 'done' ? 'mcp.requestDone' : 'mcp.requestDeferred', { id, files: item.files?.length ?? 0 });
    })(),
  );

  server.registerTool(
    'wiki_milestone',
    {
      description: t('mcp.tool.milestone'),
      annotations: WRITES,
      inputSchema: args({
        id: z.string(),
        note: z.string().min(1).describe(t('mcp.arg.milestoneNote')),
        done: z.boolean().optional().describe(t('mcp.arg.milestoneDone')),
      }),
    },
    ({ id, note, done }) =>
      run('wiki_milestone', () => {
        const progress = recordMilestoneProgress(wiki, id, { note, ...(done !== undefined && { done }) });
        return t(progress === 'review' ? 'mcp.milestoneDoneProposed' : 'mcp.milestoneRecorded', { id });
      })(),
  );

  server.registerTool(
    'wiki_reconfirm',
    {
      description: t('mcp.tool.reconfirm'),
      annotations: WRITES,
      inputSchema: args({
        id: z.string(),
        action: z.enum(['keep', 'raise', 'applies', 'excepts']).describe(t('mcp.arg.reconfirmAction')),
        note: z.string().min(1).describe(t('mcp.arg.reconfirmNote')),
        area: z.string().optional().describe(t('mcp.arg.reconfirmArea')),
      }),
    },
    ({ id, action, note, area }) =>
      run('wiki_reconfirm', () => {
        recordReconfirm(wiki, id, action, note, area);
        return t('mcp.reconfirmed', { id, action });
      })(),
  );

  server.registerTool(
    'wiki_reconfirm_triage',
    {
      description: t('mcp.tool.reconfirmTriage'),
      annotations: WRITES,
      inputSchema: args({
        reviewed: z.array(z.string()).optional().describe(t('mcp.arg.triageReviewed')),
        picks: z.array(args({ id: z.string(), reason: z.string().min(1) })).optional().describe(t('mcp.arg.triagePicks')),
      }),
    },
    ({ reviewed, picks }) =>
      run('wiki_reconfirm_triage', () => {
        if (!reviewed?.length && !picks?.length) return getTriageBatch(wiki) ?? t('mcp.triageNone');
        const result = submitWikiTriage(wiki, reviewed ?? [], picks ?? []);
        return t('mcp.triageDone', { picked: result.picked, floor: result.floor.length ? t('mcp.triageFloor', { items: result.floor.join(', ') }) : '' });
      })(),
  );

  server.registerTool(
    'wiki_resolve_stale',
    {
      description: t('mcp.tool.resolve'),
      annotations: WRITES,
      inputSchema: args({
        id: z.string(),
        note: z.string().min(1).describe(t('mcp.arg.note')),
        target: z.string().optional().describe(t('mcp.arg.target')),
      }),
    },
    ({ id, note, target }) =>
      run('wiki_resolve_stale', async () => {
        const [r] = await resolveStaleByAi(wiki, [{ docId: id, note, ...(target !== undefined && { coverKey: target }) }]);
        if (r!.error) throw r!.error;
        return resolvedLine(r!);
      })(),
  );

  server.registerTool(
    'wiki_resolve_stales',
    {
      description: t('mcp.tool.resolves'),
      annotations: WRITES,
      inputSchema: args({
        items: z.array(args({ id: z.string(), note: z.string().min(1).describe(t('mcp.arg.note')), target: z.string().optional().describe(t('mcp.arg.target')) })).min(1).max(RESOLVES_MAX),
      }),
    },
    ({ items }) =>
      run('wiki_resolve_stales', async () =>
        (await resolveStaleByAi(wiki, items.map(i => ({ docId: i.id, note: i.note, ...(i.target !== undefined && { coverKey: i.target }) }))))
          .map(r => `- ${r.error ? `${r.docId}: ${r.error.format(t)}` : resolvedLine(r)}`)
          .join('\n'),
      )(),
  );

  server.registerTool(
    'wiki_report',
    {
      description: t('mcp.tool.report'),
      annotations: WRITES,
      inputSchema: args({
        title: z.string().min(1).describe(t('mcp.arg.reportTitle')),
        html: z.string().min(1).describe(t('mcp.arg.reportHtml')),
        // 바깥도 strict: not_run처럼 틀린 칸 이름이 조용히 버려져 "못 한 검증"이 빈 보고서가 되지 않게 (DEC-107)
        verification: args({
          ran: z.array(args({ command: z.string(), ok: z.boolean(), result: z.string() })).default([]).describe(t('mcp.arg.reportRan')),
          notRun: z.array(args({ what: z.string(), reason: z.string() })).default([]).describe(t('mcp.arg.reportNotRun')),
        }).describe(t('mcp.arg.reportVerification')),
      }),
    },
    ({ title, html, verification }) =>
      run('wiki_report', () => {
        const report = writeWikiReport(wiki, { title, html, verification });
        return [t('mcp.reportWritten', { id: report.id }), ...(report.session ? [] : [t('mcp.reportNoSession')])].join('\n');
      })(),
  );

  return server;
}

/** stdio로 서버를 열고, 클라이언트가 연결을 닫을 때까지 기다린다. */
export async function serveStdio(wiki: Wiki, version: string): Promise<void> {
  const server = createMcpServer(wiki, version);
  const transport = new StdioServerTransport();
  const closed = new Promise<void>(resolve => {
    transport.onclose = () => resolve();
  });
  await server.connect(transport);
  await closed;
}
