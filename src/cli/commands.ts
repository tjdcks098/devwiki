import { existsSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ParseArgsConfig } from 'node:util';
import { DevWikiError, orIfUnreadable } from '../core/errors.ts';
import {
  activateVersion,
  checkForUpdate,
  compareVersions,
  currentVersion,
  installedVersions,
  installVersion,
  launcherEntry,
  pruneVersions,
  HUB_PORT,
  listProjects,
  projectGuiPort,
  registerProject,
  setHubCli,
  unregisterProject,
  acceptIntentDoc,
  applyDocMigration,
  CROWDED_SYMBOL_DOCS,
  planDocMigration,
  getBrief,
  getFileContext,
  getIndexStatus,
  getPackages,
  renderPackageList,
  editedAfterApproval,
  getIntentStatus,
  indexedDescribeExcludes,
  INIT_MODES,
  initWiki,
  addTasks,
  BOOTSTRAP_PARTS,
  clearTasks,
  listTasks,
  envEndpoint,
  estimateRun,
  runTasks,
  getLlmSettings,
  setLlmProvider,
  saveLlmKey,
  removeLlmKey,
  checkLlm,
  listLlmModels,
  setLlmModel,
  queueInitTasks,
  type BootstrapPart,
  isWikiRoot,
  readGuiAccessLog,
  openRequests,
  brokenFilesNotice,
  openWiki,
  ownIndex,
  refreshWiki,
  getReport,
  recordIncident,
  parsePeriodBound,
  THRESHOLDS,
  rejectIntentDoc,
  leftText,
  linksLeft,
  requireWiki,
  resolveStaleLinks,
  type InitMode,
  type OpenWikiOptions,
  type Report,
  type RefreshResult,
  type Wiki,
  acceptLinkProposal,
  rejectLinkProposal,
  listLinkProposals,
  linkedFallbackFiles,
  outsideFallbackFiles,
  syncFallbackFiles,
  isLinkProposalId,
  ensureLine,
  nodeEntry,
} from '../core/api.ts';
import type { MessageKey, Translate } from '../core/i18n/index.ts';
import { gitTracked, installPostCommit, uninstallPostCommit } from '../git/install.ts';
import { CODEX_HOOKS, codexHooksInstalled, installClaudeHooks, installCodexHooks, uninstallClaudeHooks, uninstallCodexHooks } from '../hooks/install.ts';
import { CODEX_CONFIG, codexMcpInstalled, installCodexMcp, installMcpConfig, uninstallCodexMcp, uninstallMcpConfig } from '../mcp/install.ts';
import { ensureHub, installShortcut, openAppWindow, uninstallShortcut } from '../web/launch.ts';
import { RESTART_EXIT_CODE, superviseSelf, takeSupervised, watchActiveVersion } from '../web/supervise.ts';

/**
 * 이 CLI의 진입 파일. 런처가 백그라운드 서버를 띄울 때 같은 판(src의 .ts나 dist의 .js)을 쓰게 한다.
 * 판별 설치의 런처로 실행 중이면 런처다: 서버·바로가기·MCP 설정이 판과 상관없는 경로를 가리키게 한다
 */
const SELF_CLI = launcherEntry() ?? fileURLToPath(new URL(`./main${extname(fileURLToPath(import.meta.url))}`, import.meta.url));

/** 사용자 전체 프로젝트 목록에 넣는다. 목록은 부가 기능이라 실패해도 경고만 하고 본 동작은 계속한다 */
function tryRegister(ctx: CommandContext, root: string): void {
  try {
    if (registerProject(root)) ctx.out(ctx.t('projects.registered', { root }));
  } catch (e) {
    ctx.err(ctx.t('projects.registerFailed', { root, detail: (e as Error).message }));
  }
}

/** --idle-exit <초>를 읽는다. 없으면 undefined, 잘못되면 null */
function idleSeconds(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** 신호(Ctrl+C)나 유휴 종료까지 기다린다 */
/**
 * 런처로 띄운 serve·hub는 감독 부모가 되어 같은 인자의 자식을 띄운다(supervise.ts). 부모면 parent에 자식이 끝날 때의 종료 코드가 온다.
 * 자식이면 supervised가 true라 업데이트 뒤 RESTART_EXIT_CODE로 끝내 새 판으로 다시 뜰 수 있다
 */
function supervision(): { parent?: Promise<number>; supervised: boolean } {
  const supervised = takeSupervised();
  const launcher = launcherEntry();
  return launcher && !supervised ? { parent: superviseSelf(launcher, process.argv.slice(2)), supervised } : { supervised };
}

function untilStopped(setIdle: (fn: () => void) => void): Promise<void> {
  return new Promise<void>(done => {
    process.once('SIGINT', () => done());
    process.once('SIGTERM', () => done());
    setIdle(done);
  });
}

export interface CommandContext {
  root: string;
  version: string;
  t: Translate;
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface Command {
  name: string;
  summary: MessageKey;
  /** 명령 고유 옵션 (공통 옵션은 main이 더한다) */
  options?: ParseArgsConfig['options'];
  /** 위치 인자를 받는지 */
  positionals?: boolean;
  /** 도움말에 덧붙일 옵션·인자 설명 */
  optionHelp?: MessageKey[];
  run: (ctx: CommandContext, values: Record<string, unknown>, positionals: string[]) => number | Promise<number>;
}

export const EXIT = { ok: 0, error: 1, usage: 2 } as const;

/**
 * 화면에 보이지 않게 한 줄을 받는다 (API 키). 터미널이 아니면(파이프) 표준입력 전체를 읽는다.
 * 키를 명령줄 인자로 받지 않는 것은 셸 기록과 다른 프로세스의 명령줄 보기에 남기 때문이다
 */
async function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    let all = '';
    for await (const chunk of stdin) all += String(chunk);
    return all.trim();
  }
  process.stderr.write(prompt);
  return new Promise(resolve => {
    let value = '';
    const done = (result: string) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stderr.write('\n');
      resolve(result);
    };
    const onData = (buf: Buffer) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') return done(value.trim());
        if (ch === '\u0003') return done('');
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

const MAX_LISTED = 5;

/** 긴 목록은 앞의 몇 개만 보여준다. */
function listSome(items: readonly string[], t: Translate): string {
  const shown = items.slice(0, MAX_LISTED).join(', ');
  return items.length > MAX_LISTED ? `${shown} ${t('cli.andMore', { count: items.length - MAX_LISTED })}` : shown;
}

async function withWiki<T>(root: string, fn: (wiki: Wiki) => T | Promise<T>, options: OpenWikiOptions = {}): Promise<T> {
  const wiki = openWiki(root, options);
  try {
    return await fn(wiki);
  } finally {
    wiki.close();
  }
}

function reportRefresh(ctx: CommandContext, { code: s, intent: i }: RefreshResult): void {
  ctx.out(ctx.t('update.done', { scanned: s.scanned, ms: s.durationMs, changed: s.changed, removed: s.removed, symbols: s.symbols }));
  if (s.partial.length > 0) ctx.out(ctx.t('update.partial', { count: s.partial.length, files: listSome(s.partial, ctx.t) }));
  if (s.unreadable.length > 0) ctx.out(ctx.t('update.unreadable', { count: s.unreadable.length, files: listSome(s.unreadable, ctx.t) }));
  if (s.manifestErrors.length > 0) ctx.out(ctx.t('update.manifestErrors', { count: s.manifestErrors.length, files: listSome(s.manifestErrors.map(e => `${e.path} (${e.message})`), ctx.t) }));
  ctx.out(ctx.t('sync.done', { docs: i.docs, links: i.links, stale: i.stale, broken: i.broken, warnings: i.warnings.length }));
}

const initCommand: Command = {
  name: 'init',
  summary: 'cmd.init.summary',
  options: { mode: { type: 'string' }, nested: { type: 'boolean' } },
  optionHelp: ['cmd.init.optMode', 'cmd.init.optNested'],
  async run(ctx, values) {
    const mode = (values['mode'] as string | undefined) ?? 'full';
    if (!INIT_MODES.includes(mode as InitMode)) {
      ctx.err(ctx.t('init.invalidMode', { mode, modes: INIT_MODES.join(', ') }));
      return EXIT.usage;
    }
    const result = await initWiki(ctx.root, { nested: values['nested'] === true });
    for (const file of result.created) ctx.out(ctx.t('init.created', { path: file }));
    for (const file of result.kept) ctx.out(ctx.t('init.kept', { path: file }));
    reportRefresh(ctx, result);
    if (result.code.gitignoreSkipped) ctx.err(ctx.t('init.noGitignore'));
    for (const file of result.fallback) ctx.out(ctx.t('fallback.written', { file }));
    for (const file of result.fallbackOutside) ctx.err(ctx.t('fallback.outside', { file }));
    for (const file of result.fallbackLinked) ctx.err(ctx.t('fallback.linked', { file }));
    tryRegister(ctx, ctx.root);
    ctx.out(ctx.t('init.done', { root: ctx.root }));
    // 저장소를 받은 팀원이 다시 init해도, 이미 채운 위키의 초기 적재를 처음부터 다시 담지 않는다
    const hasDocs = result.intent.docs > 0;
    if (hasDocs) ctx.out(ctx.t('init.trust', { count: result.intent.docs }));
    ctx.out(ctx.t('init.connect'));
    if (hasDocs && values['mode'] === undefined) ctx.out(ctx.t('init.hasDocs'));
    else if (mode === 'light' || mode === 'full') {
      const q = await withWiki(ctx.root, wiki => queueInitTasks(wiki, mode));
      ctx.out(ctx.t('init.queued', { mode, bootstrap: q.bootstrap, explain: q.explain }));
      ctx.out(ctx.t('tasks.cli.hint'));
    }
    if (!hasDocs) ctx.out(ctx.t('init.accept'));
    return EXIT.ok;
  },
};

/** LLM 실행기 켜기·끄기와 API 키 보관 (사용자 전체, OS 보관소). GUI 설정 화면과 같은 api 함수를 쓴다 */
const llmCommand: Command = {
  name: 'llm',
  summary: 'cmd.llm.summary',
  positionals: true,
  options: { 'allow-plaintext': { type: 'boolean' } },
  optionHelp: ['cmd.llm.args'],
  run: (ctx, values, positionals) =>
    withWiki(ctx.root, async wiki => {
      const [action = 'status', sub] = positionals;
      const backendName = (b?: string) => (b ? ctx.t(`llm.backend.${b}` as MessageKey) : '');
      if (action === 'status') {
        const s = await getLlmSettings(wiki);
        ctx.out(ctx.t('llm.cli.status', { state: ctx.t(s.provider === 'none' ? 'llm.cli.off' : 'llm.cli.on'), model: s.model, effort: s.effort }));
        ctx.out(s.key.stored ? ctx.t('llm.cli.keyStored', { last4: s.key.last4 ?? '', backend: backendName(s.key.backend) }) : ctx.t('llm.cli.keyNone'));
        if (s.key.env) ctx.out(ctx.t('llm.cli.env', { name: s.key.env }));
        if (s.key.endpoint) ctx.out(ctx.t('llm.cli.endpoint', { url: s.key.endpoint }));
        return EXIT.ok;
      }
      if (action === 'on' || action === 'off') {
        setLlmProvider(wiki, action === 'on' ? 'claude' : 'none', 'cli');
        ctx.out(ctx.t(action === 'on' ? 'llm.cli.turnedOn' : 'llm.cli.turnedOff'));
        return EXIT.ok;
      }
      if (action === 'model' && sub) {
        setLlmModel(wiki, { model: sub === 'default' ? '' : sub }, 'cli');
        ctx.out(ctx.t('llm.cli.modelSet', { model: (await getLlmSettings(wiki)).model }));
        return EXIT.ok;
      }
      if (action === 'model') {
        const [s, list] = await Promise.all([getLlmSettings(wiki), listLlmModels(wiki)]);
        ctx.out(list.source === 'api' ? ctx.t('llm.cli.modelsApi') : ctx.t('llm.cli.modelsBuiltin', { error: list.error ?? '' }));
        for (const m of list.models) ctx.out(`${m.id === s.model ? '*' : ' '} ${m.id}  ${m.name}`);
        return EXIT.ok;
      }
      if (action === 'effort' && sub) {
        setLlmModel(wiki, { effort: sub }, 'cli');
        ctx.out(ctx.t('llm.cli.effortSet', { effort: sub }));
        return EXIT.ok;
      }
      if (action === 'check') {
        ctx.out(ctx.t('llm.cli.checkOk', { model: (await checkLlm(wiki)).model }));
        return EXIT.ok;
      }
      if (action === 'key' && sub === 'set') {
        const key = await readSecret(ctx.t('llm.cli.prompt'));
        if (!key) {
          ctx.err(ctx.t('llm.cli.noInput'));
          return EXIT.usage;
        }
        const s = await saveLlmKey(wiki, key, { allowPlaintext: values['allow-plaintext'] === true });
        ctx.out(ctx.t('llm.cli.saved', { last4: s.last4 ?? '', backend: backendName(s.backend) }));
        return EXIT.ok;
      }
      if (action === 'key' && sub === 'remove') {
        await removeLlmKey(wiki);
        ctx.out(ctx.t('llm.cli.removed'));
        return EXIT.ok;
      }
      ctx.err(ctx.t('cmd.llm.args'));
      return EXIT.usage;
    }),
};

/**
 * AI 작업 큐 (DEC-087): 사람이 담거나 보고 비운다. 처리는 사용자가 AI에게 요청하거나,
 * 설명 작업이면 run으로 실행기(LLM 직접 호출, MS-003)에 맡긴다
 */
const tasksCommand: Command = {
  name: 'tasks',
  summary: 'cmd.tasks.summary',
  positionals: true,
  options: { limit: { type: 'string' }, batch: { type: 'boolean' } },
  optionHelp: ['cmd.tasks.args', 'cmd.tasks.optRun'],
  run: (ctx, values, positionals) =>
    withWiki(ctx.root, async wiki => {
      const [action, kind, arg, arg2] = positionals;
      if (action === 'run') {
        const limit = values['limit'] === undefined ? undefined : Number(values['limit']);
        if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) {
          ctx.err(ctx.t('tasks.run.badLimit'));
          return EXIT.usage;
        }
        const plan = await estimateRun(wiki);
        if (!plan.enabled) throw new DevWikiError('llm.disabled');
        const endpoint = envEndpoint();
        if (endpoint) ctx.out(ctx.t('llm.cli.endpoint', { url: endpoint }));
        ctx.out(ctx.t('tasks.run.plan', { provider: plan.provider, model: plan.model, tasks: plan.tasks, symbols: plan.symbols, stale: plan.staleSymbols, aliases: plan.aliasTargets, tokens: plan.inputTokens }));
        if (!plan.tasks && !plan.waitingBatches) {
          ctx.out(ctx.t('tasks.run.nothing'));
          return EXIT.ok;
        }
        const r = await runTasks(wiki, {
          source: 'cli',
          ...(limit !== undefined && { limit }),
          ...(values['batch'] === true && { batch: true }),
          onProgress: p => ctx.out(ctx.t('tasks.run.progress', { n: p.index + 1, total: p.total, id: p.id, path: p.path })),
        });
        if (r.collected) ctx.out(ctx.t('tasks.run.collected', { n: r.collected }));
        if (r.submitted) ctx.out(ctx.t('tasks.run.submitted', { batch: r.submitted.batch, n: r.submitted.tasks }));
        ctx.out(ctx.t('tasks.run.result', { saved: r.saved, done: r.done.length, partial: r.partial.length, failed: r.failed.length, input: r.usage.input, output: r.usage.output, cacheRead: r.usage.cacheRead, cacheWrite: r.usage.cacheWrite }));
        for (const f of r.failed) ctx.err(ctx.t('tasks.run.failed', { id: f.id, error: f.error }));
        if (r.waitingBatches) ctx.out(ctx.t('tasks.run.waiting', { n: r.waitingBatches }));
        if (r.saved) ctx.out(ctx.t('tasks.run.reviewHint'));
        return r.failed.length && !r.saved && !r.submitted ? EXIT.error : EXIT.ok;
      }
      if (action === 'list' || action === undefined) {
        const list = listTasks(wiki);
        if (!list.length) ctx.out(ctx.t('tasks.cli.empty'));
        for (const x of list) ctx.out(ctx.t('tasks.cli.item', { id: x.id, kind: x.part ? `${x.kind}:${x.part}` : x.kind, target: x.path ?? '', count: x.count }));
        return EXIT.ok;
      }
      if (action === 'clear') {
        ctx.out(ctx.t('tasks.cli.cleared', { n: clearTasks(wiki) }));
        return EXIT.ok;
      }
      if (action === 'add' && kind === 'alias') {
        const r = await addTasks(wiki, { kind, ...(arg !== undefined && { path: arg }), source: 'cli' });
        ctx.out(ctx.t('tasks.cli.added', { tasks: r.added.length, items: r.items }));
        ctx.out(ctx.t('tasks.cli.hint'));
        return EXIT.ok;
      }
      if (action === 'add' && (kind === 'explain' || kind === 'bootstrap')) {
        const part = kind === 'bootstrap' ? arg : undefined;
        if (part !== undefined && !BOOTSTRAP_PARTS.includes(part as BootstrapPart)) {
          ctx.err(ctx.t('tasks.badPart', { part, parts: BOOTSTRAP_PARTS.join(', ') }));
          return EXIT.usage;
        }
        const path = kind === 'explain' ? arg : arg2;
        const r = await addTasks(wiki, { kind, ...(path !== undefined && { path }), ...(part !== undefined && { part: part as BootstrapPart }), source: 'cli' });
        ctx.out(ctx.t('tasks.cli.added', { tasks: r.added.length, items: r.items }));
        ctx.out(ctx.t('tasks.cli.hint'));
        return EXIT.ok;
      }
      ctx.err(ctx.t('cli.badArgs', { detail: ctx.t('cmd.tasks.args') }));
      return EXIT.usage;
    }),
};

const updateCommand: Command = {
  name: 'update',
  summary: 'cmd.update.summary',
  positionals: true,
  optionHelp: ['cmd.update.args'],
  run: (ctx, _values, positionals) =>
    withWiki(ctx.root, async wiki => {
      reportRefresh(ctx, await refreshWiki(wiki, positionals.length > 0 ? { paths: positionals } : {}));
      for (const file of syncFallbackFiles(wiki)) ctx.out(ctx.t('fallback.written', { file }));
      for (const file of outsideFallbackFiles(wiki)) ctx.err(ctx.t('fallback.outside', { file }));
      for (const file of linkedFallbackFiles(wiki)) ctx.err(ctx.t('fallback.linked', { file }));
      // 깨진 파일이 있으면 마지막 색인으로 답했을 뿐 갱신된 것이 아니다
      const broken = brokenFilesNotice(wiki);
      if (!broken) return EXIT.ok;
      ctx.err(broken);
      return EXIT.error;
    }),
};

const packagesCommand: Command = {
  name: 'packages',
  summary: 'cmd.packages.summary',
  run: ctx =>
    withWiki(ctx.root, async wiki => {
      ctx.out(renderPackageList(await getPackages(wiki), ctx.t));
      return 0;
    }),
};

const statusCommand: Command = {
  name: 'status',
  summary: 'cmd.status.summary',
  run: ctx =>
    withWiki(ctx.root, async wiki => {
      // hook이 없는 도구나 편집기에서 고친 것도 지금 상태로 보인다. 더 새 판이 고친 위키면 읽기만 한다 (refreshWiki가 지킨다)
      await refreshWiki(wiki);
      const s = getIndexStatus(wiki);
      ctx.out(ctx.t('status.files', { files: s.files, code: s.codeFiles, partial: s.partialFiles.length }));
      ctx.out(ctx.t('status.symbols', { symbols: s.symbols }));
      ctx.out(s.lastFullScan ? ctx.t('status.lastScan', { time: s.lastFullScan }) : ctx.t('status.neverScanned'));
      if (s.partialFiles.length > 0) ctx.out(ctx.t('update.partial', { count: s.partialFiles.length, files: listSome(s.partialFiles, ctx.t) }));
      const own = ownIndex(wiki);
      if (own) ctx.out(ctx.t('status.ownIndex', { file: own }));

      const i = getIntentStatus(wiki);
      ctx.out(ctx.t('status.intent', i.byStatus));
      const issue = (x: { docId: string; target: string }) => `${x.docId} → ${x.target}`;
      if (i.open.length) ctx.out(ctx.t('status.open', { items: listSome(i.open, ctx.t) }));
      const requests = openRequests(wiki);
      if (requests.length) ctx.out(ctx.t('status.requests', { count: requests.length, items: listSome(requests.map(r => `${r.id} ${r.text}`), ctx.t) }));
      if (i.proposals.length) ctx.out(ctx.t('status.proposals', { items: listSome(i.proposals, ctx.t) }));
      const edited = editedAfterApproval(wiki);
      if (edited.length) ctx.out(ctx.t('status.edited', { items: listSome(edited, ctx.t) }));
      const links = orIfUnreadable(() => listLinkProposals(wiki), []);
      if (links.length) ctx.out(ctx.t('status.links', { items: listSome(links.map(p => `${p.id} ${p.doc}`), ctx.t) }));
      if (i.stale.length) ctx.out(ctx.t('status.stale', { items: listSome(i.stale.map(issue), ctx.t) }));
      if (i.drift.length) ctx.out(ctx.t('status.drift', { items: listSome(i.drift.map(issue), ctx.t) }));
      if (i.broken.length) ctx.out(ctx.t('status.broken', { items: listSome(i.broken.map(issue), ctx.t) }));
      if (i.warnings.length) {
        ctx.out(ctx.t('status.warnings', { count: i.warnings.length }));
        for (const w of i.warnings.slice(0, MAX_LISTED)) ctx.out(`  ${ctx.t(w.key, w.params)}`);
        if (i.warnings.length > MAX_LISTED) ctx.out(`  ${ctx.t('cli.andMore', { count: i.warnings.length - MAX_LISTED })}`);
      }
      for (const x of indexedDescribeExcludes(wiki)) ctx.out(ctx.t('brief.untrackHint', x));
      if (i.crowded.length) {
        ctx.out(ctx.t('status.crowded', { count: i.crowded.length, min: CROWDED_SYMBOL_DOCS }));
        for (const c of i.crowded.slice(0, MAX_LISTED)) ctx.out(`  ${c.target} ← ${c.docs.join(', ')}`);
        if (i.crowded.length > MAX_LISTED) ctx.out(`  ${ctx.t('cli.andMore', { count: i.crowded.length - MAX_LISTED })}`);
      }
      return EXIT.ok;
    }),
};

/** hook과 MCP가 없는 도구는 이 출력으로 결정을 읽는다. 읽지 못한 위키 파일이 있으면 앞에 알린다 */
const withBrokenNotice = (wiki: Wiki, text: string) => [brokenFilesNotice(wiki), text].filter(Boolean).join('\n\n');

const briefCommand: Command = {
  name: 'brief',
  summary: 'cmd.brief.summary',
  run: ctx =>
    withWiki(ctx.root, async wiki => {
      const { text } = await getBrief(wiki, { source: 'cli' });
      ctx.out(withBrokenNotice(wiki, text));
      return EXIT.ok;
    }),
};

const contextCommand: Command = {
  name: 'context',
  summary: 'cmd.context.summary',
  positionals: true,
  optionHelp: ['cmd.context.args'],
  run: (ctx, _values, positionals) =>
    withWiki(ctx.root, async wiki => {
      if (positionals.length === 0) {
        ctx.err(ctx.t('cli.badArgs', { detail: ctx.t('cmd.context.args') }));
        return EXIT.usage;
      }
      const { text } = await getFileContext(wiki, positionals, { source: 'cli' });
      ctx.out(withBrokenNotice(wiki, text ?? ctx.t('context.none')));
      return EXIT.ok;
    }),
};

const mcpCommand: Command = {
  name: 'mcp',
  summary: 'cmd.mcp.summary',
  // stdout은 MCP 프로토콜 전용이라 아무것도 출력하지 않는다.
  run: ctx =>
    withWiki(ctx.root, async wiki => {
      const { serveStdio } = await import('../mcp/server.ts');
      await serveStdio(wiki, ctx.version);
      return EXIT.ok;
    }, { keepLastConfig: true }),
};

/** 설정 파일을 읽거나 고치지 못한 까닭. DevWikiError의 message는 사람이 읽는 글이 아니라 메시지 키다 */
const reasonOf = (ctx: CommandContext, e: unknown): string => (e instanceof DevWikiError ? e.format(ctx.t) : (e as Error).message);

/** Codex 설정(.codex)을 넣거나 새로 맞춘다 (DEC-195). hook이 바뀌었으면(다시 승인해야 하면) true, 넣지 못했으면 undefined */
async function installCodex(ctx: CommandContext): Promise<boolean | undefined> {
  // 추적하는 파일은 .gitignore가 듣지 않아 이 PC의 경로가 커밋된다
  const files = [CODEX_HOOKS, CODEX_CONFIG];
  const tracked = gitTracked(ctx.root, files);
  if (tracked?.length) {
    ctx.err(ctx.t('hooks.codexTracked', { files: tracked.join(' ') }));
    return undefined;
  }
  // git을 부르지 못했어도 .git이 있으면 더한다
  if (tracked || existsSync(join(ctx.root, '.git'))) for (const f of files) ensureLine(join(ctx.root, '.gitignore'), f);
  let file = CODEX_HOOKS;
  try {
    const hooks = installCodexHooks(ctx.root);
    ctx.out(hooks.changed ? ctx.t('hooks.codexInstalled', { file, replaced: hooks.replaced ? ctx.t('hooks.replaced') : '' }) : ctx.t('hooks.codexKept', { file }));
    if (hooks.moved) ctx.out(ctx.t('hooks.codexMoved', { file }));
    file = CODEX_CONFIG;
    const mcp = await installCodexMcp(ctx.root, SELF_CLI);
    if (mcp.paste) ctx.err(ctx.t('hooks.codexMcpPaste', { file, block: mcp.paste }));
    else ctx.out(ctx.t(mcp.changed ? 'hooks.mcpInstalled' : 'hooks.mcpKept', { file }));
    return hooks.changed;
  } catch (e) {
    ctx.err(ctx.t('hooks.codexFailed', { file, detail: reasonOf(ctx, e) }));
    return undefined;
  }
}

/** Codex 설정에서 DevWiki 것만 뺀다. 뺀 것이 있으면 true, 빼지 못한 것이 있으면 undefined */
async function uninstallCodex(ctx: CommandContext): Promise<boolean | undefined> {
  let file = CODEX_HOOKS;
  try {
    const hooks = uninstallCodexHooks(ctx.root);
    if (hooks) ctx.out(ctx.t('hooks.claudeRemoved', { file }));
    if (hooks && hooks.moved) ctx.out(ctx.t('hooks.codexMoved', { file }));
    file = CODEX_CONFIG;
    const mcp = await uninstallCodexMcp(ctx.root);
    if (mcp === undefined) ctx.err(ctx.t('hooks.codexMcpCut', { file }));
    if (mcp) ctx.out(ctx.t('hooks.mcpRemoved', { file }));
    return mcp === undefined ? undefined : !!hooks || mcp;
  } catch (e) {
    ctx.err(ctx.t('hooks.codexFailed', { file, detail: reasonOf(ctx, e) }));
    return undefined;
  }
}

/**
 * 위키를 열지 않는다: 설정이 깨졌거나 밖을 가리키는 링크라 위키가 열리지 않아도 hook은 뺄 수 있어야 한다.
 * .devwiki를 먼저 지웠어도 마찬가지다. 뺀 것이 없을 때만 위키 폴더인지 보고, 하위 폴더면 위키가 있는 폴더를 알린다.
 * 읽지 못하는 설정이 있어도 나머지는 뺀다
 */
async function uninstallHooks(ctx: CommandContext, codexOnly: boolean): Promise<number> {
  let failed = false;
  const drop = (file: string, run: (root: string) => boolean): boolean => {
    if (codexOnly) return false;
    try {
      return run(ctx.root);
    } catch (e) {
      ctx.err(ctx.t('hooks.codexFailed', { file, detail: reasonOf(ctx, e) }));
      failed = true;
      return false;
    }
  };
  const claude = drop('.claude/settings.local.json', uninstallClaudeHooks);
  const git = drop('post-commit', uninstallPostCommit);
  const mcp = drop('.mcp.json', uninstallMcpConfig);
  if (claude) ctx.out(ctx.t('hooks.claudeRemoved', { file: '.claude/settings.local.json' }));
  if (git) ctx.out(ctx.t('hooks.gitRemoved'));
  if (mcp) ctx.out(ctx.t('hooks.mcpRemoved', { file: '.mcp.json' }));
  const codex = await uninstallCodex(ctx);
  if (codex === undefined || failed) return EXIT.error;
  if (!claude && !git && !mcp && !codex) {
    requireWiki(ctx.root);
    ctx.out(ctx.t('hooks.nothingToRemove'));
  }
  return EXIT.ok;
}

const hooksCommand: Command = {
  name: 'hooks',
  summary: 'cmd.hooks.summary',
  positionals: true,
  optionHelp: ['cmd.hooks.args'],
  run: async (ctx, _values, positionals) => {
    const [action, tool] = positionals;
    const codexOnly = tool === 'codex';
    if ((tool !== undefined && !codexOnly) || (action !== 'install' && action !== 'uninstall')) {
      ctx.err(ctx.t('cli.badArgs', { detail: ctx.t('cmd.hooks.args') }));
      return EXIT.usage;
    }
    if (action === 'uninstall') return uninstallHooks(ctx, codexOnly);
    // 위키가 초기화돼 있는지 확인하고 설정(push.mode)을 읽기 위해 연다.
    return withWiki(ctx.root, async wiki => {
      if (codexOnly && (await installCodex(ctx)) === undefined) return EXIT.error;
      if (!codexOnly) {
        const claude = installClaudeHooks(ctx.root);
        ctx.out(ctx.t('hooks.claudeInstalled', { file: claude.file, replaced: claude.replaced ? ctx.t('hooks.replaced') : '' }));
      }
      const git = installPostCommit(ctx.root);
      ctx.out(git ? ctx.t(git.kept ? 'hooks.gitKept' : 'hooks.gitInstalled', { file: git.file }) : ctx.t('hooks.noGit'));
      if (!codexOnly) ctx.out(ctx.t(installMcpConfig(ctx.root, SELF_CLI) ? 'hooks.mcpInstalled' : 'hooks.mcpKept', { file: '.mcp.json' }));
      // 팀이 함께 쓰는 .mcp.json이나 git hook 폴더(core.hooksPath)는 git이 추적해 .gitignore가 듣지 않는다
      const wrote = [...(codexOnly ? [] : ['.claude/settings.local.json', '.mcp.json']), ...(git && !git.kept ? [git.file] : [])];
      const tracked = wrote.flatMap(file => gitTracked(ctx.root, [file]) ?? []);
      if (tracked.length) ctx.err(ctx.t('hooks.tracked', { files: tracked.join(' ') }));
      ctx.out(ctx.t('hooks.nodePath', { node: nodeEntry(), command: `devwiki hooks install${codexOnly ? ' codex' : ''}` }));
      ctx.out(ctx.t('hooks.mode', { mode: wiki.config.push.mode }));
      // 이미 붙어 있는 Codex도 새로 맞춘다: Node를 옮기면 이 명령을 다시 실행하라는 안내가 Codex에도 맞게
      const refreshed = !codexOnly && (codexHooksInstalled(ctx.root) || codexMcpInstalled(ctx.root)) && (await installCodex(ctx));
      if (codexOnly || refreshed) ctx.out(ctx.t('hooks.codexApprove'));
      return EXIT.ok;
    });
  },
};

/** 판별 설치 (MS-006): 이 CLI의 판을 사용자 전체 폴더의 versions/<버전>/에 설치하고, 런처가 그 판을 쓰게 한다 */
const installCommand: Command = {
  name: 'install',
  summary: 'cmd.install.summary',
  options: { from: { type: 'string' } },
  optionHelp: ['cmd.install.optFrom'],
  async run(ctx, values) {
    const from = values['from'] === undefined ? undefined : resolve(values['from'] as string);
    if (!from) ctx.out(ctx.t('install.downloading', { version: ctx.version }));
    const r = await installVersion(ctx.version, from ? { from } : {});
    ctx.out(ctx.t(r.already ? 'install.already' : r.checked ? 'install.installed' : 'install.installedUnchecked', { version: r.version, dir: r.dir }));
    const paths = activateVersion(r.version);
    ctx.out(ctx.t('install.activated', { version: r.version, launcher: paths.launcher }));
    ctx.out(ctx.t(process.platform === 'win32' ? 'install.pathWindows' : 'install.pathUnix', { bin: paths.bin }));
    ctx.out(ctx.t('install.next'));
    return EXIT.ok;
  },
};

/**
 * 판 바꾸기 (REQ-123): --check(기본)는 지금·최신·설치된 판, --latest는 최신 판, 위치 인자는 그 판으로 바꾼다.
 * 떠 있는 감독 아래 서버(허브·serve)는 판 바뀜을 보고 스스로 다시 뜬다 (watchActiveVersion)
 */
const upgradeCommand: Command = {
  name: 'upgrade',
  summary: 'cmd.upgrade.summary',
  options: { check: { type: 'boolean', short: 'c' }, latest: { type: 'boolean', short: 'l' } },
  positionals: true,
  optionHelp: ['cmd.upgrade.optCheck', 'cmd.upgrade.optLatest', 'cmd.upgrade.args'],
  async run(ctx, values, positionals) {
    const latestMode = values['latest'] === true;
    if ([values['check'] === true, latestMode, positionals.length > 0].filter(Boolean).length > 1 || positionals.length > 1) {
      ctx.err(ctx.t('cli.badArgs', { detail: ctx.t('upgrade.oneMode') }));
      return EXIT.usage;
    }
    const active = currentVersion() ?? ctx.version;
    // 확인이 실패하면 전에 찾은 판이 남아 있을 수 있어, 지금 판보다 새로운 것만 새 판으로 본다
    const newer = (latest: string | undefined) => (latest !== undefined && compareVersions(latest, active) > 0 ? latest : undefined);
    if (!latestMode && positionals.length === 0) {
      const state = await checkForUpdate(active);
      ctx.out(ctx.t('upgrade.current', { version: active }));
      if (active !== ctx.version) ctx.out(ctx.t('upgrade.thisCli', { version: ctx.version }));
      const found = newer(state.latest?.version);
      if (state.error) ctx.err(ctx.t('upgrade.checkFailed', { error: state.error }));
      if (found) ctx.out(ctx.t('upgrade.latest', { version: found, url: state.latest?.url ?? '' }));
      else if (!state.error) ctx.out(ctx.t('upgrade.upToDate'));
      const installed = installedVersions();
      ctx.out(installed.length > 0 ? ctx.t('upgrade.installed', { versions: installed.map(v => (v === active ? `${v} *` : v)).join(', ') }) : ctx.t('upgrade.noneInstalled'));
      return state.error ? EXIT.error : EXIT.ok;
    }
    let target: string;
    if (latestMode) {
      const state = await checkForUpdate(active);
      if (state.error) {
        ctx.err(ctx.t('upgrade.checkFailed', { error: state.error }));
        return EXIT.error;
      }
      const found = newer(state.latest?.version);
      if (!found) {
        ctx.out(ctx.t('upgrade.alreadyLatest', { version: active }));
        return EXIT.ok;
      }
      target = found;
    } else {
      target = positionals[0]!;
    }
    if (currentVersion() === target) {
      ctx.out(ctx.t('upgrade.same', { version: target }));
      return EXIT.ok;
    }
    if (!installedVersions().includes(target)) ctx.out(ctx.t('install.downloading', { version: target }));
    const r = await installVersion(target);
    ctx.out(ctx.t(r.already ? 'install.already' : r.checked ? 'install.installed' : 'install.installedUnchecked', { version: r.version, dir: r.dir }));
    const paths = activateVersion(r.version);
    pruneVersions([ctx.version, active]);
    ctx.out(ctx.t('install.activated', { version: r.version, launcher: paths.launcher }));
    // 옛 판은 새 판이 고친 위키에 쓰지 않는다 (DEC-114)
    if (compareVersions(r.version, active) < 0) ctx.err(ctx.t('upgrade.olderWarn', { version: r.version }));
    if (!launcherEntry()) ctx.out(ctx.t(process.platform === 'win32' ? 'install.pathWindows' : 'install.pathUnix', { bin: paths.bin }));
    ctx.out(ctx.t('upgrade.restartNote'));
    return EXIT.ok;
  },
};

const serveCommand: Command = {
  name: 'serve',
  summary: 'cmd.serve.summary',
  options: { port: { type: 'string' }, 'idle-exit': { type: 'string' }, 'hub-url': { type: 'string' } },
  optionHelp: ['cmd.serve.optPort', 'cmd.serve.optIdle', 'cmd.serve.optHubUrl'],
  run: async (ctx, values) => {
    const port = values['port'] === undefined ? projectGuiPort(ctx.root).port : Number(values['port']);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      ctx.err(ctx.t('serve.badPort', { port: String(values['port']) }));
      return EXIT.usage;
    }
    const idle = idleSeconds(values['idle-exit']);
    if (idle === null) {
      ctx.err(ctx.t('serve.badIdle', { value: String(values['idle-exit']) }));
      return EXIT.usage;
    }
    const hubUrl = values['hub-url'] as string | undefined;
    const { isHubUrl, startServer } = await import('../web/server.ts');
    if (hubUrl !== undefined && !isHubUrl(hubUrl)) {
      ctx.err(ctx.t('serve.badHubUrl', { value: hubUrl }));
      return EXIT.usage;
    }
    const { parent, supervised } = supervision();
    if (parent) return parent;
    const wiki = openWiki(ctx.root);
    tryRegister(ctx, ctx.root);
    let handle;
    let onIdle = () => {};
    let restarting = false;
    const restart = () => ((restarting = true), onIdle());
    try {
      // 원격으로 띄운 서버는 이 컴퓨터의 허브·다른 프로젝트를 띄우지 않는다(내 PC에서 닿지 않는다). 메뉴 대신 허브 링크를 보인다
      handle = await startServer(wiki, { port, ...(hubUrl ? { hubUrl } : { selfCli: SELF_CLI }), log: line => ctx.out(line), ...(idle ? { idleExitMs: idle * 1000, onIdle: () => onIdle() } : {}), ...(supervised && { restart }) });
    } catch (e) {
      wiki.close();
      if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        ctx.err(ctx.t('serve.portInUse', { port }));
        return EXIT.error;
      }
      throw e;
    }
    ctx.out(ctx.t('serve.listening', { url: handle.url }));
    // 원격 serve는 다시 뜨면 포트가 바뀌어 터널이 끊기고, 판은 허브가 맞춘다 (DEC-161 제안)
    const stopWatch = supervised && !hubUrl ? watchActiveVersion(v => (ctx.out(ctx.t('upgrade.restarting', { version: v })), restart())) : undefined;
    // Ctrl+C(또는 런처가 준 유휴 종료)까지 띄워 둔다. 닫을 때 DB도 닫는다.
    await untilStopped(fn => (onIdle = fn));
    stopWatch?.();
    await handle.close();
    wiki.close();
    return restarting ? RESTART_EXIT_CODE : EXIT.ok;
  },
};

const hubCommand: Command = {
  name: 'hub',
  summary: 'cmd.hub.summary',
  options: { port: { type: 'string' }, 'idle-exit': { type: 'string' } },
  optionHelp: ['cmd.hub.optPort', 'cmd.serve.optIdle'],
  run: async (ctx, values) => {
    const port = values['port'] === undefined ? HUB_PORT : Number(values['port']);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      ctx.err(ctx.t('serve.badPort', { port: String(values['port']) }));
      return EXIT.usage;
    }
    const idle = idleSeconds(values['idle-exit']);
    if (idle === null) {
      ctx.err(ctx.t('serve.badIdle', { value: String(values['idle-exit']) }));
      return EXIT.usage;
    }
    const { parent, supervised } = supervision();
    if (parent) return parent;
    const { startHub } = await import('../web/hub.ts');
    let handle;
    let onIdle = () => {};
    let restarting = false;
    const restart = () => ((restarting = true), onIdle());
    try {
      handle = await startHub({ port, selfCli: SELF_CLI, log: line => ctx.out(line), ...(idle ? { idleExitMs: idle * 1000, onIdle: () => onIdle() } : {}), ...(supervised && { restart }) });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        ctx.err(ctx.t('serve.portInUse', { port }));
        return EXIT.error;
      }
      throw e;
    }
    ctx.out(ctx.t('hub.listening', { url: handle.url }));
    const stopWatch = supervised ? watchActiveVersion(v => (ctx.out(ctx.t('upgrade.restarting', { version: v })), restart())) : undefined;
    await untilStopped(fn => (onIdle = fn));
    stopWatch?.();
    await handle.close();
    return restarting ? RESTART_EXIT_CODE : EXIT.ok;
  },
};

const appCommand: Command = {
  name: 'app',
  summary: 'cmd.app.summary',
  options: { install: { type: 'boolean' }, uninstall: { type: 'boolean' } },
  optionHelp: ['cmd.app.opts'],
  run: async (ctx, values) => {
    if (values['install']) {
      for (const file of installShortcut(SELF_CLI)) ctx.out(ctx.t('app.installed', { file }));
      return EXIT.ok;
    }
    if (values['uninstall']) {
      const removed = uninstallShortcut();
      for (const file of removed) ctx.out(ctx.t('app.uninstalled', { file }));
      if (removed.length === 0) ctx.out(ctx.t('app.nothingToUninstall'));
      return EXIT.ok;
    }
    // 프로젝트 안에서 실행하면 그 프로젝트도 목록에 넣는다 (프로젝트 밖에서는 목록만 연다)
    if (isWikiRoot(ctx.root)) tryRegister(ctx, ctx.root);
    // 프로젝트 화면(고정본 포함)이 허브·다른 프로젝트를 띄울 때 이 CLI를 쓰게 남긴다. 실패해도 앱은 연다
    try {
      setHubCli(SELF_CLI);
    } catch {
      // 목록 폴더를 못 쓰면 각 서버가 자기 CLI로 띄운다
    }
    const hub = await ensureHub(SELF_CLI);
    const how = openAppWindow(hub.url);
    ctx.out(ctx.t(how === 'app' ? 'app.opened' : how === 'browser' ? 'app.openedInBrowser' : 'app.noDisplay', { url: hub.url, port: new URL(hub.url).port }));
    return EXIT.ok;
  },
};

/** 접근 기록 시각은 이 PC의 시간대로 보인다 */
const accessCommand: Command = {
  name: 'access',
  summary: 'cmd.access.summary',
  options: { hub: { type: 'boolean' }, limit: { type: 'string' } },
  optionHelp: ['cmd.access.opts'],
  run: (ctx, values) => {
    const limit = values['limit'] === undefined ? 50 : Number(values['limit']);
    if (!(Number.isInteger(limit) && limit > 0)) {
      ctx.err(ctx.t('access.badLimit', { value: String(values['limit']) }));
      return EXIT.usage;
    }
    const hub = values['hub'] === true;
    if (!hub && !isWikiRoot(ctx.root)) {
      ctx.err(ctx.t('projects.notWiki', { root: ctx.root }));
      return EXIT.usage;
    }
    const entries = readGuiAccessLog(hub ? undefined : ctx.root, limit);
    if (entries.length === 0) ctx.out(ctx.t('access.empty'));
    for (const line of entries) ctx.out(line);
    return EXIT.ok;
  },
};

const projectsCommand: Command = {
  name: 'projects',
  summary: 'cmd.projects.summary',
  positionals: true,
  options: { cli: { type: 'string' } },
  optionHelp: ['cmd.projects.args'],
  run: (ctx, values, positionals) => {
    const [action = 'list', target] = positionals;
    if (action === 'list' && target === undefined) {
      const projects = listProjects();
      if (projects.length === 0) ctx.out(ctx.t('projects.empty'));
      for (const p of projects) ctx.out(`${p.name}  ${p.root}${p.cli ? `  (${ctx.t('projects.pinned', { cli: p.cli })})` : ''}`);
      return EXIT.ok;
    }
    if ((action === 'add' || action === 'remove') && target !== undefined) {
      const root = resolve(target);
      if (action === 'remove') {
        ctx.out(ctx.t(unregisterProject(root) ? 'projects.removed' : 'projects.notRegistered', { root }));
        return EXIT.ok;
      }
      if (!isWikiRoot(root)) {
        ctx.err(ctx.t('projects.notWiki', { root }));
        return EXIT.error;
      }
      const cli = values['cli'] as string | undefined;
      if (cli !== undefined && !existsSync(cli)) {
        ctx.err(ctx.t('app.cliMissing', { cli }));
        return EXIT.error;
      }
      ctx.out(ctx.t(registerProject(root, cli === undefined ? {} : { cli }) ? 'projects.registered' : 'projects.already', { root }));
      return EXIT.ok;
    }
    ctx.err(ctx.t('cli.badArgs', { detail: ctx.t('cmd.projects.args') }));
    return EXIT.usage;
  },
};

const acceptCommand: Command = {
  name: 'accept',
  summary: 'cmd.accept.summary',
  positionals: true,
  optionHelp: ['cmd.accept.args'],
  run: (ctx, _values, positionals) =>
    withWiki(ctx.root, wiki => {
      if (positionals.length === 0) {
        ctx.err(ctx.t('cli.badArgs', { detail: ctx.t('cmd.accept.args') }));
        return EXIT.usage;
      }
      for (const id of positionals) {
        if (isLinkProposalId(id)) {
          acceptLinkProposal(wiki, id, new Date(), 'cli');
          ctx.out(ctx.t('links.cli.accepted', { id }));
          continue;
        }
        const w = acceptIntentDoc(wiki, id, new Date(), 'cli');
        ctx.out(ctx.t('accept.done', { id, path: w.path }));
      }
      return EXIT.ok;
    }),
};

const rejectCommand: Command = {
  name: 'reject',
  summary: 'cmd.reject.summary',
  positionals: true,
  options: { reason: { type: 'string' } },
  optionHelp: ['cmd.reject.args'],
  run: (ctx, values, positionals) =>
    withWiki(ctx.root, wiki => {
      const id = positionals[0];
      if (!id || positionals.length > 1) {
        ctx.err(ctx.t('cli.badArgs', { detail: ctx.t('cmd.reject.args') }));
        return EXIT.usage;
      }
      const reason = typeof values['reason'] === 'string' ? values['reason'] : '';
      if (isLinkProposalId(id)) rejectLinkProposal(wiki, id, reason, new Date(), 'cli');
      else rejectIntentDoc(wiki, id, reason, new Date(), 'cli');
      ctx.out(ctx.t('reject.done', { id }));
      return EXIT.ok;
    }),
};

const resolveCommand: Command = {
  name: 'resolve',
  summary: 'cmd.resolve.summary',
  positionals: true,
  options: { target: { type: 'string' }, note: { type: 'string' } },
  optionHelp: ['cmd.resolve.args'],
  run: (ctx, values, positionals) =>
    withWiki(ctx.root, async wiki => {
      const id = positionals[0];
      if (!id || positionals.length > 1) {
        ctx.err(ctx.t('cli.badArgs', { detail: ctx.t('cmd.resolve.args') }));
        return EXIT.usage;
      }
      const target = typeof values['target'] === 'string' ? values['target'] : undefined;
      const note = typeof values['note'] === 'string' ? values['note'] : undefined;
      const count = resolveStaleLinks(wiki, id, { reviewer: 'human', ...(note ? { note } : {}), ...(target ? { coverKey: target } : {}) });
      ctx.out(ctx.t('resolve.done', { id, count }));
      const left = await linksLeft(wiki, id);
      if (left.length) ctx.out(ctx.t('resolve.left', { id, targets: leftText(left, ctx.t) }));
      return EXIT.ok;
    }),
};

const logCommand: Command = {
  name: 'log',
  summary: 'cmd.log.summary',
  positionals: true,
  options: { at: { type: 'string' }, mode: { type: 'string' }, ref: { type: 'string' } },
  optionHelp: ['cmd.log.args', 'cmd.log.opts'],
  run: (ctx, values, positionals) =>
    withWiki(ctx.root, wiki => {
      const [kind, ...rest] = positionals;
      if (!kind) {
        ctx.err(ctx.t('cli.badArgs', { detail: ctx.t('cmd.log.args') }));
        return EXIT.usage;
      }
      const atRaw = values['at'];
      const at = typeof atRaw === 'string' ? new Date(atRaw) : undefined;
      if (at && Number.isNaN(at.getTime())) {
        ctx.err(ctx.t('log.badAt', { value: String(atRaw) }));
        return EXIT.usage;
      }
      const mode = values['mode'];
      if (mode !== undefined && mode !== 'inject' && mode !== 'observe') {
        ctx.err(ctx.t('log.badMode', { value: String(mode) }));
        return EXIT.usage;
      }
      const recorded = recordIncident(wiki, kind, rest.join(' '), {
        ...(at ? { at } : {}),
        ...(mode ? { mode } : {}),
        ...(typeof values['ref'] === 'string' ? { ref: values['ref'] } : {}),
      });
      ctx.out(ctx.t('log.done', { kind, mode: recorded.mode }));
      return EXIT.ok;
    }),
};

const migrateCommand: Command = {
  name: 'migrate',
  summary: 'cmd.migrate.summary',
  positionals: true,
  options: { force: { type: 'boolean' }, 'dry-run': { type: 'boolean' } },
  optionHelp: ['cmd.migrate.args', 'cmd.migrate.opts'],
  run: (ctx, values, positionals) =>
    withWiki(ctx.root, async wiki => {
      const [step, dir, ...rest] = positionals;
      if (step === 'plan' && dir && rest.length === 0) {
        const { plan, path } = planDocMigration(wiki, dir, values['force'] === true);
        const count = (kind: string) => plan.files.filter(f => f.kind === kind).length;
        ctx.out(ctx.t('migrate.planned', { path, total: plan.files.length, topic: count('topic'), reference: count('reference'), checklist: count('checklist') }));
        return EXIT.ok;
      }
      if (step === 'apply' && !dir) {
        const r = await applyDocMigration(wiki, values['dry-run'] === true);
        if (r.dryRun) ctx.out(ctx.t('migrate.dryRun'));
        for (const w of r.written) ctx.out(`  ${w.id} ← ${w.source} (${ctx.t('migrate.lines', { n: w.lines })})`);
        ctx.out(ctx.t(r.dryRun ? 'migrate.wouldWrite' : 'migrate.written', { count: r.written.length, requests: r.requests }));
        for (const w of r.warnings) ctx.out(`  ⚠ ${ctx.t(w.key, w.params)}`);
        if (r.outsideRefs.length) {
          ctx.out(ctx.t('migrate.outsideRefs', { count: r.outsideRefs.length }));
          for (const o of r.outsideRefs) ctx.out(`  ${o.file}:${o.line}  ${o.source} → ${o.id}`);
        }
        return EXIT.ok;
      }
      ctx.err(ctx.t('cli.badArgs', { detail: ctx.t('cmd.migrate.args') }));
      return EXIT.usage;
    }),
};

const reportCommand: Command = {
  name: 'report',
  summary: 'cmd.report.summary',
  options: { since: { type: 'string' }, until: { type: 'string' } },
  optionHelp: ['cmd.report.opts'],
  run: async (ctx, values) => {
    const period: { since?: Date; until?: Date } = {};
    for (const key of ['since', 'until'] as const) {
      const raw = values[key];
      if (typeof raw !== 'string') continue;
      const date = parsePeriodBound(raw, key);
      if (!date) {
        ctx.err(ctx.t('report.badDate', { value: raw }));
        return EXIT.usage;
      }
      period[key] = date;
    }
    return withWiki(ctx.root, async wiki => {
      for (const line of formatReport(await getReport(wiki, period), ctx.t, values)) ctx.out(line);
      return EXIT.ok;
    });
  },
};

/** 보고서를 사람이 읽는 줄로 바꾼다. 계산은 core에서 끝났고 여기서는 표시만 한다. */
function formatReport(r: Report, t: Translate, values: Record<string, unknown>): string[] {
  const pct = (v: number | null) => (v === null ? '-' : `${Math.round(v * 100)}%`);
  const check = (v: boolean | null) => (v === null ? '' : v ? '✓' : '⚠');
  const period =
    values['since'] || values['until']
      ? t('report.period.range', { since: String(values['since'] ?? '…'), until: String(values['until'] ?? t('report.period.now')) })
      : t('report.period.all');
  const out = [t('report.title', { period, events: r.events })];

  const modes = (['observe', 'inject'] as const).filter(m => r.modes[m]);
  if (modes.length === 0) out.push('', t('report.noHooks'));
  for (const m of modes) {
    const s = r.modes[m]!;
    out.push('', t(m === 'inject' ? 'report.mode.inject' : 'report.mode.observe', { sessions: s.sessions }));
    if (m === 'inject') {
      out.push(t('report.reach', { exposed: s.exposed, edits: s.linkedEdits, pct: pct(s.reach), check: check(r.checks.reach), target: pct(THRESHOLDS.reach) }));
      out.push(t('report.pushCounts', { denies: s.denies, attaches: s.attaches, notices: s.staleNotices }));
    } else {
      out.push(t('report.observeEdits', { edits: s.linkedEdits, denies: s.denies }));
    }
    if (s.shellChanges) out.push(t('report.shell', { files: s.shellChanges, blind: s.blindEdits }));
    out.push(t('report.selfLookups', { n: s.selfLookups, edits: s.linkedEdits, pct: pct(s.linkedEdits ? s.selfLookups / s.linkedEdits : null) }));
    out.push(t('report.stopBlocks', { blocks: s.stopBlocks, requests: s.stopBlocksForRequests }));
    if (s.tokensPerSession !== null) out.push(t('report.tokens', { tokens: s.tokensPerSession }));
    out.push(t('report.incidents', {
      violation: s.incidents.violation, requery: s.incidents.requery, useless: s.incidents['useless-block'], decided: s.incidents['decided-open'],
    }));
  }

  const q = r.requests;
  out.push('', t('report.requests', { added: q.added, done: q.done, deferred: q.deferred, ai: q.closedByAi, open: q.openNow, pct: pct(q.rate) }));
  const i = r.intent;
  out.push('', t('report.intent', { proposed: i.proposed, accepted: i.accepted, rejected: i.rejected, open: i.openRecorded }));
  out.push(t('report.stale', { ai: i.resolvedByAi, human: i.resolvedByHuman, stale: r.stale }));
  out.push(
    r.pending.length
      ? t('report.pending', {
        items: r.pending.map(p => `${p.id} (${p.days === null ? t('report.daysUnknown') : t('report.days', { n: p.days })})`).join(', '),
        check: check(r.checks.proposals),
        target: THRESHOLDS.proposalMaxDays,
      })
      : t('report.pendingNone'),
  );
  out.push('', t('report.links', { linked: r.links.linked, decisions: r.links.decisions, pct: pct(r.links.rate), check: check(r.checks.linkRate), target: pct(THRESHOLDS.linkRate) }));
  out.push('', t('report.human', { views: r.human.guiViews, approvals: r.human.approvals, active: r.human.activeWeeks, weeks: r.human.weeks, check: check(r.checks.humanWeekly) }));
  if (r.hookErrors) out.push('', t('report.hookErrors', { n: r.hookErrors, day: r.lastHookError?.day ?? '-', message: r.lastHookError?.message ?? '' }));
  return out;
}

export const COMMANDS: readonly Command[] = [
  initCommand,
  installCommand,
  upgradeCommand,
  updateCommand,
  statusCommand,
  packagesCommand,
  briefCommand,
  contextCommand,
  acceptCommand,
  rejectCommand,
  resolveCommand,
  mcpCommand,
  hooksCommand,
  serveCommand,
  appCommand,
  hubCommand,
  projectsCommand,
  accessCommand,
  logCommand,
  tasksCommand,
  llmCommand,
  reportCommand,
  migrateCommand,
];
