// AI 작업 큐: 사람이나 init이 쌓아 두고, 사용자가 처리를 요청할 때만 처리한다. 평소 작업 중에는 알리지 않는다.
// 처리하는 쪽은 둘이다: 사용자의 AI 세션(wiki_tasks_next)과, 설명·별칭 작업을 맡는 실행기(devwiki tasks run·GUI 실행 버튼, MS-003).
// 파일은 .devwiki/tasks.yaml이고 커밋하지 않는다(처리하면 지워지는 일시 상태). DB를 다시 만들어도 남게 파일에 둔다.
import { existsSync, readFileSync } from 'node:fs';
import { parseYaml, writeFileAtomic } from '../fsx.ts';
import { stringify } from 'yaml';
import { DevWikiError } from '../errors.ts';

export const TASK_KINDS = ['explain', 'bootstrap', 'alias'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
/** 초기 적재의 갈래: 비전·목표·비목표 / 과거 결정 / 설명 없는 파일의 주제 페이지 */
export const BOOTSTRAP_PARTS = ['intent', 'decisions', 'topics'] as const;
export type BootstrapPart = (typeof BOOTSTRAP_PARTS)[number];
export type TaskSource = 'init' | 'cli' | 'gui' | 'ai';

export interface Task {
  id: string;
  kind: TaskKind;
  /** bootstrap만 */
  part?: BootstrapPart;
  /** explain: 파일 경로 / bootstrap topics: 묶은 디렉터리 */
  path?: string;
  /** explain: 설명할 심볼(qualified_name) */
  symbols?: string[];
  /** bootstrap topics: 설명할 파일 */
  files?: string[];
  /** alias: 별칭을 만들 대상 열쇠 (`term:코드 이름`·`doc:문서 ID`, tasks/alias.ts) */
  targets?: string[];
  source: TaskSource;
  created_at: string;
  /** 실행기가 묶음(batch)으로 보내 결과를 기다리는 중이면 그 묶음 ID. 그동안은 꺼내지도 합치지도 않는다 */
  batch?: string;
}

/** 작업 하나에 담는 심볼·파일 수. 한 번에 꺼내는 양(토큰)을 묶는 기준이다 */
export const TASK_BATCH = 30;

export function loadTasks(file: string): Task[] {
  if (!existsSync(file)) return [];
  const data = parseYaml(file, readFileSync(file, 'utf8'));
  return Array.isArray(data) ? data.filter((x): x is Task => !!x && typeof x === 'object' && typeof x.id === 'string' && TASK_KINDS.includes(x.kind)) : [];
}

/**
 * 갈래별 작업 수. 세션 시작마다 도는 brief가 쓴다. 파일 1만 개를 적재한 큐(2.4MB)는 파싱에만 1.5초가 들어,
 * saveTasks가 쓰는 줄 모양이면 갈래 줄만 센다. 사람이 고쳐 모양이 다르면 파싱한다
 */
export function countTasks(file: string): Record<TaskKind, number> {
  const count = (kinds: readonly string[]) => Object.fromEntries(TASK_KINDS.map(k => [k, kinds.filter(x => x === k).length])) as Record<TaskKind, number>;
  if (!existsSync(file)) return count([]);
  const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(l => l && !l.startsWith('#'));
  const kinds = lines.flatMap(l => /^(?:- | {2})kind: (explain|bootstrap|alias)$/.exec(l)?.[1] ?? []);
  const ids = lines.filter(l => /^(?:- | {2})id: TASK-\d+$/.test(l)).length;
  const items = lines.filter(l => l.startsWith('- ')).length;
  const plain = items === kinds.length && items === ids && lines.every(l => /^(?: |- [a-z_]+: )/.test(l));
  return count(plain ? kinds : loadTasks(file).map(x => x.kind));
}

export function saveTasks(file: string, tasks: readonly Task[], header: string): void {
  const comment = header.split('\n').map(line => `# ${line}`).join('\n') + '\n\n';
  writeFileAtomic(file, comment + (tasks.length ? stringify(tasks) : ''));
}

const idNumber = (id: string) => Number(/^TASK-(\d+)$/.exec(id)?.[1] ?? 0);

/** 새 작업에 ID를 붙여 더한다. 같은 일(같은 갈래·경로)이 이미 있으면 합치거나 건너뛴다. 실제로 더한 작업을 돌려준다 */
export function enqueue(tasks: Task[], fresh: readonly Omit<Task, 'id' | 'created_at'>[], now: Date): Task[] {
  let next = Math.max(0, ...tasks.map(x => idNumber(x.id))) + 1;
  const added: Task[] = [];
  for (const f of fresh) {
    if (f.kind === 'explain') {
      // 같은 파일의 설명 작업은 심볼을 합쳐, 한 작업이 넘치면 새 작업으로 나눈다
      const have = new Set(tasks.filter(x => x.kind === 'explain' && x.path === f.path).flatMap(x => x.symbols ?? []));
      let rest = (f.symbols ?? []).filter(s => !have.has(s));
      for (const open of tasks.filter(x => x.kind === 'explain' && x.path === f.path && !x.batch && (x.symbols?.length ?? 0) < TASK_BATCH)) {
        const room = TASK_BATCH - (open.symbols?.length ?? 0);
        open.symbols = [...(open.symbols ?? []), ...rest.slice(0, room)];
        rest = rest.slice(room);
      }
      for (let i = 0; i < rest.length; i += TASK_BATCH) {
        const task: Task = { ...f, id: `TASK-${next++}`, symbols: rest.slice(i, i + TASK_BATCH), created_at: now.toISOString() };
        tasks.push(task);
        added.push(task);
      }
      continue;
    }
    if (f.kind === 'alias') {
      // 별칭 대상은 경로가 없다: 담긴 적 없는 대상만 덜 찬 작업부터 채우고, 넘치면 새 작업으로 나눈다
      const have = new Set(tasks.filter(x => x.kind === 'alias').flatMap(x => x.targets ?? []));
      let rest = [...new Set(f.targets ?? [])].filter(k => !have.has(k));
      for (const open of tasks.filter(x => x.kind === 'alias' && !x.batch && (x.targets?.length ?? 0) < TASK_BATCH)) {
        const room = TASK_BATCH - (open.targets?.length ?? 0);
        open.targets = [...(open.targets ?? []), ...rest.slice(0, room)];
        rest = rest.slice(room);
      }
      for (let i = 0; i < rest.length; i += TASK_BATCH) {
        const task: Task = { ...f, id: `TASK-${next++}`, targets: rest.slice(i, i + TASK_BATCH), created_at: now.toISOString() };
        tasks.push(task);
        added.push(task);
      }
      continue;
    }
    if (tasks.some(x => x.kind === f.kind && x.part === f.part && x.path === f.path)) continue;
    const task: Task = { ...f, id: `TASK-${next++}`, created_at: now.toISOString() };
    tasks.push(task);
    added.push(task);
  }
  return added;
}

/** 다음 작업: 초기 적재(위키의 뼈대)를 먼저, 그 안에서는 쌓인 순서 */
export function nextTask(tasks: readonly Task[], kind?: TaskKind): Task | undefined {
  const pool = tasks.filter(x => !x.batch && (!kind || x.kind === kind));
  return pool.find(x => x.kind === 'bootstrap') ?? pool[0];
}

export function findTask(tasks: readonly Task[], id: string): Task {
  const task = tasks.find(x => x.id === id);
  if (!task) throw new DevWikiError('tasks.notFound', { id });
  return task;
}
