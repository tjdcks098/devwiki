import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { DevWikiError } from '../errors.ts';
import { guardWikiLinks, isMap, LOCK_STALE_MS, updateFile, writeFileAtomic } from '../fsx.ts';
import { join } from 'node:path';
import type { WikiPaths } from '../paths.ts';

/**
 * AI 도구 세션 하나의 push 상태. hook은 매번 새 프로세스라 상태를 파일에 둔다.
 * .devwiki/sessions/는 gitignore 대상이다.
 */
export interface SessionState {
  /**
   * 결정 ID → 보여준 시점의 문서 해시. 결정 단위로 센다: 이미 본 결정만 걸린 파일은 다시 붙이거나 막지 않고,
   * 문서가 바뀌었거나 처음 보는 결정이 있을 때만 붙이거나 막는다.
   * 제목만 보인 것은 앞말을 붙여 따로 적는다: 읽을 때는 title:, 고치기 전에는 far:
   */
  shown: Record<string, string>;
  /** 마지막 Stop 이후 바뀐 파일 (회고 대상) */
  changed: string[];
  /** changed 가운데 새로 만든 파일. 같은 응답에서 지우면 바꾼 파일에서 뺀다 */
  created?: string[];
  /** 'docId|target' → 알린 시점의 대상 해시. 같은 stale을 반복해서 알리지 않기 위해 둔다 */
  notified: Record<string, string>;
  /**
   * 세션 시작 시각 (ISO). MCP 서버는 세션 ID를 모르므로, 이 시각 이후에 기록된 요청을 "이번 세션의 요청"으로 본다.
   * 같은 저장소에서 세션을 동시에 돌리면 서로의 요청에 막힐 수 있다 (허용하는 한계).
   */
  startedAt?: string;
  /**
   * 편집 기록. 요청을 완료할 때 "받은 뒤 바뀐 파일"을 근거로 붙이는 데 쓴다.
   * hash: 그때 색인의 파일 해시(지운 파일은 null). 이미 알린 글 그대로를 커밋만 한 것인지 가른다
   */
  edits: { file: string; at: string; hash?: string | null }[];
  /** 사용자가 보고서를 요청한 시각 (DEC-048). 보고서의 구간은 이때부터다 */
  reportRequestedAt?: string;
  /** 그 요청에 대해 쓴 보고서. 있으면 Stop이 보고서를 요구하지 않는다 */
  reportId?: string;
  /** 보고서를 쓰라고 이미 한 번 막았다. 잘못 알아본 요청이 매번 막지 않도록 요청당 한 번만 막는다 */
  reportNagged?: boolean;
  /** 응답 끝에서 이미 알린 열린 요청의 ID. 같은 요청만으로 응답마다 막지 않기 위해 둔다 */
  askedRequests?: string[];
  /** 마지막으로 본 git HEAD와 그때 시각. 셸 명령 뒤 HEAD가 바뀌었으면 커밋으로 보고 마일스톤 진행을 묻는다 (DEC-082) */
  head?: string;
  headAt?: string;
}

const EMPTY: SessionState = { shown: {}, changed: [], notified: {}, edits: [] };
const KEEP_DAYS = 7;

/** 세션 ID는 외부 입력이라 파일 이름에 쓸 수 있는 문자만 남긴다 */
const nameOf = (sessionId: string) => sessionId.replace(/[^A-Za-z0-9_-]/g, '_') || 'unknown';

function fileOf(paths: WikiPaths, sessionId: string): string {
  return join(paths.sessions, `${nameOf(sessionId)}.json`);
}

const AGENT_MARK = '_agent_';

/** 하위 에이전트가 "이미 보여 줌"을 적는 상태의 ID (DEC-193) */
export const agentSessionId = (sessionId: string, agent: string): string => `${sessionId}${AGENT_MARK}${agent}`;

/** 그 세션의 하위 에이전트들이 쓰는 상태의 ID */
export function agentSessions(paths: WikiPaths, sessionId: string): string[] {
  if (!existsSync(paths.sessions)) return [];
  const prefix = `${nameOf(sessionId)}${AGENT_MARK}`;
  return readdirSync(paths.sessions).filter(name => name.startsWith(prefix) && name.endsWith('.json')).map(name => name.slice(0, -'.json'.length));
}

export function loadSession(paths: WikiPaths, sessionId: string): SessionState {
  const file = fileOf(paths, sessionId);
  if (!existsSync(file)) return structuredClone(EMPTY);
  try {
    const data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return structuredClone(EMPTY);
    // 칸의 모양이 틀리면(손으로 고침·옛 판) 그 칸만 빈 값으로 둔다. 그대로 두면 이 세션의 hook이 끝까지 TypeError로 실패한다
    const fixed: Record<string, unknown> = { ...data };
    for (const key of ['shown', 'notified'] as const) if (!isMap(data[key])) fixed[key] = {};
    for (const key of ['changed', 'created', 'edits', 'askedRequests'] as const) if (!Array.isArray(data[key])) fixed[key] = [];
    return { ...structuredClone(EMPTY), ...(fixed as Partial<SessionState>) };
  } catch {
    // 깨진 상태 파일 때문에 hook이 멈추면 안 된다. 처음부터 다시 시작한다.
    return structuredClone(EMPTY);
  }
}

export function saveSession(paths: WikiPaths, sessionId: string, state: SessionState): void {
  mkdirSync(paths.sessions, { recursive: true });
  writeFileAtomic(fileOf(paths, sessionId), JSON.stringify(state));
}

/**
 * 적지 못한 세션 파일과 다시 해 볼 시각. hook 하나가 여러 번 적으므로, 적을 때마다 다시 기다리면(쓰기 금지 0.5초, 남은 잠금 3초) hook의 시간 한도에 걸린다.
 * 오래 떠 있는 MCP 서버가 한 번 실패했다고 끝까지 안 적지는 않게, 버려진 잠금이 회수될 만큼만 기억한다
 */
const denied = new Map<string, number>();

/** 세션 상태를 쓸 수 없다는 오류: 쓰기 금지 폴더이거나, 다른 hook이 잠금을 놓지 않는다 */
const unwritable = (e: unknown) => ['EPERM', 'EACCES', 'EROFS'].includes((e as NodeJS.ErrnoException).code ?? '') || (e instanceof DevWikiError && e.key === 'fs.lockTimeout');

/**
 * 세션 상태를 잠근 동안 읽고 고치고 쓴다. 병렬로 도는 hook이 서로의 기록을 지우지 않게 한다 (DEC-093).
 * 쓸 수 없으면 저장 없이 fn을 부르고 recorded를 false로 준다: 기록이 안 된다고 결정까지 빠지면 안 된다.
 * 이미 보여 줬는지 남지 않으므로, 그때는 한 번만 막아야 하는 일(편집 전·응답 끝 막기)을 하면 안 된다
 */
export function updateSession<T>(paths: WikiPaths, sessionId: string, fn: (state: SessionState, recorded: boolean) => T): T {
  const file = fileOf(paths, sessionId);
  if ((denied.get(file) ?? 0) > Date.now()) return fn(loadSession(paths, sessionId), false);
  try {
    mkdirSync(paths.sessions, { recursive: true });
    return updateFile(file, () => {
      const state = loadSession(paths, sessionId);
      const result = fn(state, true);
      saveSession(paths, sessionId, state);
      return result;
    });
  } catch (e) {
    if (!unwritable(e)) throw e;
    denied.set(file, Date.now() + LOCK_STALE_MS);
    return fn(loadSession(paths, sessionId), false);
  }
}

/** 이미 알린 열린 요청을 잊는다. 대화가 압축되면 앞서 알린 글이 AI의 문맥에서 사라지므로, 그때 불러 응답 끝에서 한 번 더 알리게 한다 */
export function forgetAskedRequests(state: SessionState): void {
  delete state.askedRequests;
}

/** 모든 세션의 [세션 ID(파일 이름), 상태]. MCP 서버처럼 세션 ID를 모르는 쪽이 세션을 찾을 때 쓴다 */
export function allSessions(paths: WikiPaths): [string, SessionState][] {
  if (!existsSync(paths.sessions)) return [];
  return readdirSync(paths.sessions)
    .filter(name => name.endsWith('.json'))
    .map(name => {
      const id = name.slice(0, -'.json'.length);
      return [id, loadSession(paths, id)] as [string, SessionState];
    });
}

/**
 * 모든 세션에서 since 이후에 편집된 파일. MCP로 요청을 완료할 때는 어느 세션인지 모르므로 전체를 본다.
 */
export function editsSince(paths: WikiPaths, since: string): string[] {
  const files = new Set<string>();
  for (const [, state] of allSessions(paths)) for (const e of state.edits) if (e.at >= since) files.add(e.file);
  return [...files].sort();
}

/** 오래된 세션 상태 파일을 지운다. 세션 시작 때 부른다. */
export function pruneSessions(paths: WikiPaths, now: Date): void {
  if (!existsSync(paths.sessions)) return;
  guardWikiLinks(paths.sessions);
  const cutoff = now.getTime() - KEEP_DAYS * 24 * 60 * 60 * 1000;
  for (const name of readdirSync(paths.sessions)) {
    const file = join(paths.sessions, name);
    try {
      if (statSync(file).mtimeMs < cutoff) rmSync(file, { force: true });
    } catch {
      // 다른 hook이 동시에 지웠을 수 있다.
    }
  }
}
