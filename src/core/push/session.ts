import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { updateFile, writeFileAtomic } from '../fsx.ts';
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
   */
  shown: Record<string, string>;
  /** 마지막 Stop 이후 바뀐 파일 (회고 대상) */
  changed: string[];
  /** 'docId|target' → 알린 시점의 대상 해시. 같은 stale을 반복해서 알리지 않기 위해 둔다 */
  notified: Record<string, string>;
  /**
   * 세션 시작 시각 (ISO). MCP 서버는 세션 ID를 모르므로, 이 시각 이후에 기록된 요청을 "이번 세션의 요청"으로 본다.
   * 같은 저장소에서 세션을 동시에 돌리면 서로의 요청에 막힐 수 있다 (허용하는 한계).
   */
  startedAt?: string;
  /** 편집 기록. 요청을 완료할 때 "받은 뒤 바뀐 파일"을 근거로 붙이는 데 쓴다 */
  edits: { file: string; at: string }[];
  /** 사용자가 보고서를 요청한 시각 (DEC-048). 보고서의 구간은 이때부터다 */
  reportRequestedAt?: string;
  /** 그 요청에 대해 쓴 보고서. 있으면 Stop이 보고서를 요구하지 않는다 */
  reportId?: string;
  /** 보고서를 쓰라고 이미 한 번 막았다. 잘못 알아본 요청이 매번 막지 않도록 요청당 한 번만 막는다 */
  reportNagged?: boolean;
  /** 마지막으로 본 git HEAD와 그때 시각. 셸 명령 뒤 HEAD가 바뀌었으면 커밋으로 보고 마일스톤 진행을 묻는다 (DEC-082) */
  head?: string;
  headAt?: string;
}

const EMPTY: SessionState = { shown: {}, changed: [], notified: {}, edits: [] };
const KEEP_DAYS = 7;

function fileOf(paths: WikiPaths, sessionId: string): string {
  // 세션 ID는 외부 입력이라 파일 이름에 쓸 수 있는 문자만 남긴다.
  return join(paths.sessions, `${sessionId.replace(/[^A-Za-z0-9_-]/g, '_') || 'unknown'}.json`);
}

export function loadSession(paths: WikiPaths, sessionId: string): SessionState {
  const file = fileOf(paths, sessionId);
  if (!existsSync(file)) return structuredClone(EMPTY);
  try {
    const data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return structuredClone(EMPTY);
    // 칸의 모양이 틀리면(손으로 고침·옛 판) 그 칸만 빈 값으로 둔다. 그대로 두면 이 세션의 hook이 끝까지 TypeError로 실패한다
    const isMap = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
    const fixed: Record<string, unknown> = { ...data };
    for (const key of ['shown', 'notified'] as const) if (!isMap(data[key])) fixed[key] = {};
    for (const key of ['changed', 'edits'] as const) if (!Array.isArray(data[key])) fixed[key] = [];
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

/** 세션 상태를 잠근 동안 읽고 고치고 쓴다. 병렬로 도는 hook이 서로의 기록을 지우지 않게 한다 (DEC-093) */
export function updateSession<T>(paths: WikiPaths, sessionId: string, fn: (state: SessionState) => T): T {
  mkdirSync(paths.sessions, { recursive: true });
  return updateFile(fileOf(paths, sessionId), () => {
    const state = loadSession(paths, sessionId);
    const result = fn(state);
    saveSession(paths, sessionId, state);
    return result;
  });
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
