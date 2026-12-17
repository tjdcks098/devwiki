import type { ParseArgsConfig } from 'node:util';
import {
  getBrief,
  getFileContext,
  getIndexStatus,
  getIntentStatus,
  INIT_MODES,
  initWiki,
  openWiki,
  refreshWiki,
  type InitMode,
  type RefreshResult,
  type Wiki,
} from '../core/api.ts';
import type { MessageKey, Translate } from '../core/i18n/index.ts';
import { serveStdio } from '../mcp/server.ts';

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
  /** 아직 구현 전이면 예정 단계를 적는다 */
  plannedFor?: string;
  run?: (ctx: CommandContext, values: Record<string, unknown>, positionals: string[]) => number | Promise<number>;
}

export const EXIT = { ok: 0, error: 1, usage: 2 } as const;

const MAX_LISTED = 5;

/** 긴 목록은 앞의 몇 개만 보여준다. */
function listSome(items: readonly string[], t: Translate): string {
  const shown = items.slice(0, MAX_LISTED).join(', ');
  return items.length > MAX_LISTED ? `${shown} ${t('cli.andMore', { count: items.length - MAX_LISTED })}` : shown;
}

async function withWiki<T>(root: string, fn: (wiki: Wiki) => T | Promise<T>): Promise<T> {
  const wiki = openWiki(root);
  try {
    return await fn(wiki);
  } finally {
    wiki.close();
  }
}

function reportRefresh(ctx: CommandContext, { code: s, intent: i }: RefreshResult): void {
  ctx.out(ctx.t('update.done', { scanned: s.scanned, ms: s.durationMs, changed: s.changed, removed: s.removed, symbols: s.symbols }));
  if (s.partial.length > 0) ctx.out(ctx.t('update.partial', { count: s.partial.length, files: listSome(s.partial, ctx.t) }));
  ctx.out(ctx.t('sync.done', { docs: i.docs, links: i.links, stale: i.stale, broken: i.broken, warnings: i.warnings.length }));
}

const initCommand: Command = {
  name: 'init',
  summary: 'cmd.init.summary',
  options: { mode: { type: 'string', default: 'full' } },
  optionHelp: ['cmd.init.optMode'],
  async run(ctx, values) {
    const mode = values['mode'] as string;
    if (!INIT_MODES.includes(mode as InitMode)) {
      ctx.err(ctx.t('init.invalidMode', { mode, modes: INIT_MODES.join(', ') }));
      return EXIT.usage;
    }
    const result = await initWiki(ctx.root);
    for (const file of result.created) ctx.out(ctx.t('init.created', { path: file }));
    for (const file of result.kept) ctx.out(ctx.t('init.kept', { path: file }));
    reportRefresh(ctx, result);
    ctx.out(ctx.t('init.done', { root: ctx.root }));
    if (mode !== 'code-only') ctx.out(ctx.t('init.modeLater', { mode }));
    return EXIT.ok;
  },
};

const updateCommand: Command = {
  name: 'update',
  summary: 'cmd.update.summary',
  positionals: true,
  optionHelp: ['cmd.update.args'],
  run: (ctx, _values, positionals) =>
    withWiki(ctx.root, async wiki => {
      reportRefresh(ctx, await refreshWiki(wiki, positionals.length > 0 ? { paths: positionals } : {}));
      return EXIT.ok;
    }),
};

const statusCommand: Command = {
  name: 'status',
  summary: 'cmd.status.summary',
  run: ctx =>
    withWiki(ctx.root, wiki => {
      const s = getIndexStatus(wiki);
      ctx.out(ctx.t('status.files', { files: s.files, code: s.codeFiles, partial: s.partialFiles.length }));
      ctx.out(ctx.t('status.symbols', { symbols: s.symbols }));
      ctx.out(s.lastFullScan ? ctx.t('status.lastScan', { time: s.lastFullScan }) : ctx.t('status.neverScanned'));
      if (s.partialFiles.length > 0) ctx.out(ctx.t('update.partial', { count: s.partialFiles.length, files: listSome(s.partialFiles, ctx.t) }));

      const i = getIntentStatus(wiki);
      ctx.out(ctx.t('status.intent', i.byStatus));
      const issue = (x: { docId: string; target: string }) => `${x.docId} → ${x.target}`;
      if (i.proposals.length) ctx.out(ctx.t('status.proposals', { items: listSome(i.proposals, ctx.t) }));
      if (i.stale.length) ctx.out(ctx.t('status.stale', { items: listSome(i.stale.map(issue), ctx.t) }));
      if (i.broken.length) ctx.out(ctx.t('status.broken', { items: listSome(i.broken.map(issue), ctx.t) }));
      if (i.warnings.length) {
        ctx.out(ctx.t('status.warnings', { count: i.warnings.length }));
        for (const w of i.warnings.slice(0, MAX_LISTED)) ctx.out(`  ${ctx.t(w.key, w.params)}`);
        if (i.warnings.length > MAX_LISTED) ctx.out(`  ${ctx.t('cli.andMore', { count: i.warnings.length - MAX_LISTED })}`);
      }
      return EXIT.ok;
    }),
};

const briefCommand: Command = {
  name: 'brief',
  summary: 'cmd.brief.summary',
  run: ctx =>
    withWiki(ctx.root, async wiki => {
      ctx.out((await getBrief(wiki, { source: 'cli' })).text);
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
      ctx.out((await getFileContext(wiki, positionals, { source: 'cli' })).text ?? ctx.t('context.none'));
      return EXIT.ok;
    }),
};

const mcpCommand: Command = {
  name: 'mcp',
  summary: 'cmd.mcp.summary',
  // stdout은 MCP 프로토콜 전용이라 아무것도 출력하지 않는다.
  run: ctx =>
    withWiki(ctx.root, async wiki => {
      await serveStdio(wiki, ctx.version);
      return EXIT.ok;
    }),
};

export const COMMANDS: readonly Command[] = [
  initCommand,
  updateCommand,
  statusCommand,
  briefCommand,
  contextCommand,
  mcpCommand,
  { name: 'hooks', summary: 'cmd.hooks.summary', plannedFor: 'M1a A4' },
  { name: 'serve', summary: 'cmd.serve.summary', plannedFor: 'M1a A5' },
];
