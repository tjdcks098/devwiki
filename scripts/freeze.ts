// 검증용 (배포물에 넣지 않음): 커밋 하나를 고정본으로 만들어 설치하고, 검증 대상 프로젝트의 네 진입점을 그것으로 바꾼다 (DEC-031).
// 네 진입점: Claude Code hook, git post-commit, MCP 서버(.mcp.json), GUI 서버(이 PC의 .claude/launch.json, 허브 목록(~/.devwiki-hub)의 고정본 CLI, 사람이 띄우는 명령).
// 고정본은 관찰·push 기간 경계에서만 바꾼다. 실행 중인 MCP 서버와 GUI 서버는 다시 띄워야 새 고정본을 쓴다.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { registerProject } from '../src/core/api.ts';

const REPO = resolve(import.meta.dirname, '..');
function run(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** npm은 Windows에서 .cmd라 셸로 부른다. 인자는 이 스크립트가 만든 경로뿐이다. 경고(stderr)도 함께 돌려준다. */
function npm(args: string[], cwd: string): string {
  const r = spawnSync(`npm ${args.map(a => `"${a}"`).join(' ')}`, { cwd, encoding: 'utf8', shell: true });
  if (r.status !== 0) throw new Error(`npm ${args.join(' ')} 실패:\n${r.stderr}`);
  return `${r.stdout}\n${r.stderr}`;
}

const posix = (p: string) => p.replace(/\\/g, '/');

/** .mcp.json의 devwiki 서버가 가리키는 CLI 경로를 바꾼다. 다른 서버와 설정은 건드리지 않는다. 바꿨으면 true. */
export function retargetMcp(file: string, cliPath: string): boolean {
  if (!existsSync(file)) return false;
  const json = JSON.parse(readFileSync(file, 'utf8')) as { mcpServers?: Record<string, { args?: string[] }> };
  const server = json.mcpServers?.['devwiki'];
  if (!server?.args?.length) return false;
  server.args[0] = cliPath;
  writeFileSync(file, JSON.stringify(json, null, 2) + '\n', 'utf8');
  return true;
}

/** 이 PC의 launch.json에서 --root가 대상인 DevWiki GUI 설정을 고정본 CLI로 바꾼다. 바꾼 설정 이름들. */
export function retargetLaunch(file: string, root: string, cliPath: string): string[] {
  if (!existsSync(file)) return [];
  const json = JSON.parse(readFileSync(file, 'utf8')) as { configurations?: { name: string; runtimeArgs?: string[] }[] };
  const changed: string[] = [];
  for (const c of json.configurations ?? []) {
    const args = c.runtimeArgs ?? [];
    const rootAt = args.indexOf('--root');
    if (!args.includes('serve') || rootAt < 0 || posix(resolve(args[rootAt + 1] ?? '')) !== posix(resolve(root))) continue;
    args[0] = cliPath;
    changed.push(c.name);
  }
  if (changed.length) writeFileSync(file, JSON.stringify(json, null, 2) + '\n', 'utf8');
  return changed;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      target: { type: 'string' },
      dir: { type: 'string', default: 'D:/workspace/_devwiki_frozen' },
      'allow-dirty': { type: 'boolean', default: false },
    },
  });
  const commit = run('git', ['rev-parse', '--short=7', 'HEAD'], REPO).trim();
  const dirty = run('git', ['status', '--porcelain'], REPO).trim();
  if (dirty && !values['allow-dirty']) {
    console.error('작업 트리에 커밋하지 않은 변경이 있습니다. 고정본은 커밋 하나와 같아야 하므로 커밋한 뒤 다시 실행하세요 (시험용: --allow-dirty).');
    process.exitCode = 2;
    return;
  }
  const name = dirty ? `${commit}-dirty` : commit;
  const dest = resolve(values.dir, name);
  if (existsSync(dest)) {
    console.error(`이미 있습니다: ${dest}. 같은 고정본을 다시 만들지 않습니다 (지우고 다시 하려면 직접 지우세요).`);
    process.exitCode = 2;
    return;
  }

  // npm pack은 prepare(문법 복사 + 빌드)를 먼저 돌린다. 그래서 dist는 항상 이 커밋의 소스로 다시 만들어진다.
  const packDir = join(tmpdir(), `devwiki-pack-${Date.now()}`);
  mkdirSync(packDir, { recursive: true });
  console.log(`1/4 ${name} 패키지 만드는 중 (빌드 포함)…`);
  npm(['pack', '--pack-destination', packDir], REPO);
  const tgz = readdirSync(packDir).find(f => f.endsWith('.tgz'));
  if (!tgz) throw new Error('npm pack 결과가 없습니다');

  console.log(`2/4 ${dest}에 설치하는 중…`);
  mkdirSync(dest, { recursive: true });
  copyFileSync(join(packDir, tgz), join(dest, tgz));
  rmSync(packDir, { recursive: true, force: true });
  writeFileSync(join(dest, 'package.json'), JSON.stringify({ name: `devwiki-frozen-${name}`, private: true }, null, 2) + '\n');
  const installLog = npm(['install', `./${tgz}`], dest);
  const cli = posix(join(dest, 'node_modules', 'devwiki', 'dist', 'cli', 'main.js'));
  console.log(`   버전: ${run(process.execPath, [cli, '--version'], dest).trim()}`);
  if (/prepare/i.test(installLog)) console.log(`   npm 설치 메시지에 prepare 언급: ${installLog.split('\n').filter(l => /prepare/i.test(l)).join(' / ')}`);

  if (!values.target) {
    console.log(`3/4 대상 없음: 고정본만 만들었습니다. CLI: ${cli}`);
    return;
  }
  const root = resolve(values.target);
  console.log(`3/4 ${root}의 진입점을 고정본으로 바꾸는 중…`);
  console.log(run(process.execPath, [cli, 'hooks', 'install', '--root', root], root).trim().replace(/^/gm, '   '));
  console.log(`   MCP(.mcp.json): ${retargetMcp(join(root, '.mcp.json'), cli) ? '바꿈' : '설정 없음'}`);
  const launch = retargetLaunch(join(REPO, '.claude', 'launch.json'), root, cli);
  console.log(`   GUI 실행 설정(이 PC): ${launch.length ? launch.join(', ') : '해당 없음'}`);
  // 허브가 이 프로젝트를 열 때 개발본이 아니라 고정본으로 띄우게 한다
  registerProject(root, { cli });
  console.log('   허브 목록(~/.devwiki-hub): 고정본 CLI로 등록');

  console.log('4/4 확인');
  console.log(`   상태: ${run(process.execPath, [cli, 'status', '--root', root], root).split('\n')[0]}`);
  console.log('\n남은 일 (사람):');
  console.log('   - 실행 중인 대상 프로젝트의 AI 세션을 다시 시작해야 MCP 서버가 새 고정본을 씁니다 (hook은 바로 바뀜).');
  console.log(`   - 떠 있는 GUI 서버를 끄고 다시 띄우세요: node "${cli}" serve --root "${posix(root)}"`);
  console.log(`   - 보고서에 바꾼 날과 커밋(${name})을 적으세요 (DEC-031).`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
