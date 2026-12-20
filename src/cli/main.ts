#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { nodeBelowRequired } from '../core/api.ts';
import { loadConfig } from '../core/config/index.ts';
import { DevWikiError } from '../core/errors.ts';
import { createTranslator, resolveLang, type Translate } from '../core/i18n/index.ts';
import { wikiPaths } from '../core/paths.ts';
import { COMMANDS, EXIT, type Command } from './commands.ts';

const GLOBAL_OPTIONS = {
  root: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
} satisfies ParseArgsConfig['options'];

interface PackageJson {
  version: string;
  engines?: { node?: string };
}

function readPackage(): PackageJson {
  // src/cli/main.ts와 dist/cli/main.js 모두 두 단계 위에 package.json이 있다.
  return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as PackageJson;
}

function readVersion(): string {
  return readPackage().version;
}

/** 설정이 깨져 있어도 도움말·오류는 출력해야 하므로, 언어를 정할 때 설정 오류는 무시한다. */
function translatorFor(root: string): Translate {
  try {
    return createTranslator(resolveLang(loadConfig(wikiPaths(root).config).config.language));
  } catch {
    return createTranslator(resolveLang('auto'));
  }
}

function renderHelp(t: Translate, command?: Command): string {
  const lines = [t('cli.usage'), ''];
  if (command) {
    lines.push(`  devwiki ${command.name}  ${t(command.summary)}`);
    for (const key of command.optionHelp ?? []) lines.push(`    ${t(key)}`);
  } else {
    lines.push(t('cli.commands'));
    const width = Math.max(...COMMANDS.map(c => c.name.length));
    for (const c of COMMANDS) lines.push(`  ${c.name.padEnd(width)}  ${t(c.summary)}`);
  }
  lines.push('', t('cli.globalOptions'), `  ${t('cli.opt.root')}`, `  ${t('cli.opt.help')}`, `  ${t('cli.opt.version')}`);
  return lines.join('\n');
}

export async function main(argv: string[]): Promise<number> {
  const out = (line: string) => process.stdout.write(line + '\n');
  const err = (line: string) => process.stderr.write(line + '\n');

  // 1단계: 명령 이름만 찾는다. 명령별 옵션은 아직 모르므로 느슨하게 읽는다.
  const { tokens } = parseArgs({ args: argv, options: GLOBAL_OPTIONS, strict: false, allowPositionals: true, tokens: true });
  const first = tokens.find(tok => tok.kind === 'positional');
  const commandName = first?.kind === 'positional' ? first.value : undefined;
  const rest = first ? [...argv.slice(0, first.index), ...argv.slice(first.index + 1)] : argv;
  const command = COMMANDS.find(c => c.name === commandName);

  // 2단계: 공통 옵션 + 명령 옵션으로 엄격하게 다시 읽는다.
  // 인자 오류 메시지도 프로젝트 언어로 내기 위해, 루트만 먼저 느슨하게 읽는다.
  const loose = parseArgs({ args: rest, options: GLOBAL_OPTIONS, strict: false }).values;
  const root = resolve(typeof loose.root === 'string' ? loose.root : process.cwd());
  const t = translatorFor(root);
  let values: Record<string, unknown>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: rest,
      options: { ...GLOBAL_OPTIONS, ...(command?.options ?? {}) },
      strict: true,
      allowPositionals: command?.positionals ?? false,
    }));
  } catch (e) {
    err(t('cli.badArgs', { detail: (e as Error).message }));
    return EXIT.usage;
  }

  if (values['version']) {
    out(readVersion());
    return EXIT.ok;
  }
  if (commandName === undefined || values['help']) {
    out(renderHelp(t, command));
    return EXIT.ok;
  }
  if (!command) {
    err(t('cli.unknownCommand', { name: commandName }));
    return EXIT.usage;
  }
  if (!command.run) {
    err(t('cli.notImplemented', { name: command.name, phase: command.plannedFor ?? '?' }));
    return EXIT.usage;
  }

  // 지원하지 않는 Node에서도 막지 않고 알리기만 한다. stdout을 읽는 쪽(MCP 등)을 깨지 않게 stderr로 낸다
  const required = readPackage().engines?.node;
  if (required && nodeBelowRequired(required)) err(t('cli.nodeUnsupported', { current: process.versions.node, required }));

  try {
    return await command.run({ root, version: readVersion(), t, out, err }, values, positionals);
  } catch (e) {
    if (e instanceof DevWikiError) {
      err(t('cli.error', { detail: e.format(t) }));
      return EXIT.error;
    }
    throw e;
  }
}

// `devwiki update | head -1`처럼 받는 쪽이 먼저 닫히면 출력 쓰기가 EPIPE로 실패해 처리되지 않은 오류로 죽는다.
// 더 읽을 쪽이 없으니 조용히 끝낸다
process.stdout.on('error', e => {
  if ((e as NodeJS.ErrnoException).code === 'EPIPE') process.exit(process.exitCode ?? 0);
  throw e;
});
process.exitCode = await main(process.argv.slice(2));
