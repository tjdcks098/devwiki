import type { ParseArgsConfig } from 'node:util';
import { INIT_MODES, initWiki, type InitMode } from '../core/api.ts';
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
  /** 도움말에 덧붙일 옵션 설명 */
  optionHelp?: MessageKey[];
  /** 아직 구현 전이면 예정 단계를 적는다 */
  plannedFor?: string;
  run?: (ctx: CommandContext, values: Record<string, unknown>) => number;
}

export const EXIT = { ok: 0, error: 1, usage: 2 } as const;

const initCommand: Command = {
  name: 'init',
  summary: 'cmd.init.summary',
  options: { mode: { type: 'string', default: 'full' } },
  optionHelp: ['cmd.init.optMode'],
  run(ctx, values) {
    const mode = values['mode'] as string;
    if (!INIT_MODES.includes(mode as InitMode)) {
      ctx.err(ctx.t('init.invalidMode', { mode, modes: INIT_MODES.join(', ') }));
      return EXIT.usage;
    }
    const result = initWiki(ctx.root);
    for (const file of result.created) ctx.out(ctx.t('init.created', { path: file }));
    for (const file of result.kept) ctx.out(ctx.t('init.kept', { path: file }));
    ctx.out(ctx.t('init.done', { root: ctx.root }));
    ctx.out(ctx.t('init.modePending', { mode }));
    return EXIT.ok;
  },
};

export const COMMANDS: readonly Command[] = [
  initCommand,
  { name: 'update', summary: 'cmd.update.summary', plannedFor: 'M1 P2' },
  { name: 'status', summary: 'cmd.status.summary', plannedFor: 'M1 P2' },
  { name: 'mcp', summary: 'cmd.mcp.summary', plannedFor: 'M1 P4' },
  { name: 'hooks', summary: 'cmd.hooks.summary', plannedFor: 'M1 P5' },
  { name: 'serve', summary: 'cmd.serve.summary', plannedFor: 'M1 P6' },
];
