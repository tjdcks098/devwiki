import type { ParseArgsConfig } from 'node:util';
import {
  getIndexStatus,
  INIT_MODES,
  initWiki,
  openWiki,
  updateCodeIndex,
  type InitMode,
  type UpdateSummary,
  type Wiki,
} from '../core/api.ts';
import type { MessageKey, Translate } from '../core/i18n/index.ts';

export interface CommandContext {
  root: string;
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

function reportUpdate(ctx: CommandContext, s: UpdateSummary): void {
  ctx.out(ctx.t('update.done', { scanned: s.scanned, ms: s.durationMs, changed: s.changed, removed: s.removed, symbols: s.symbols }));
  if (s.partial.length > 0) ctx.out(ctx.t('update.partial', { count: s.partial.length, files: listSome(s.partial, ctx.t) }));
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
    reportUpdate(ctx, result.scan);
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
      const summary = await updateCodeIndex(wiki, positionals.length > 0 ? { paths: positionals } : {});
      reportUpdate(ctx, summary);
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
      return EXIT.ok;
    }),
};

export const COMMANDS: readonly Command[] = [
  initCommand,
  updateCommand,
  statusCommand,
  { name: 'mcp', summary: 'cmd.mcp.summary', plannedFor: 'M1a A3' },
  { name: 'hooks', summary: 'cmd.hooks.summary', plannedFor: 'M1a A4' },
  { name: 'serve', summary: 'cmd.serve.summary', plannedFor: 'M1a A5' },
];
