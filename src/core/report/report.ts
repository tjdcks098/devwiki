// 긴 작업의 보고서 (DEC-048). AI가 쓴 본문(자유 HTML)과 검증 칸, 그리고 그 작업 구간을 담는다.
// .devwiki/reports/에 두고 커밋하지 않는다. 사실(요청·파일·커밋·결정 변화)은 볼 때 구간으로 다시 모은다.
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DevWikiError } from '../errors.ts';
import { writeFileAtomic } from '../fsx.ts';
import type { WikiPaths } from '../paths.ts';
import { allSessions, updateSession } from '../push/session.ts';

export interface VerificationRun {
  command: string;
  ok: boolean;
  result: string;
}

export interface VerificationSkip {
  what: string;
  reason: string;
}

/** AI가 정해진 칸으로 내는 검증 결과. 둘 다 비면 화면에 "검증 기록 없음"으로 드러난다 */
export interface Verification {
  ran: VerificationRun[];
  notRun: VerificationSkip[];
}

export interface Report {
  id: string;
  title: string;
  /** AI가 쓴 본문. 앱 페이지에 섞지 않고 격리된 iframe으로만 그린다 */
  html: string;
  verification: Verification;
  createdAt: string;
  /**
   * 보고서를 요청한 세션과 그 구간(요청한 때 ~ 보고서를 쓴 때). 요청한 세션을 못 찾으면 없다
   * (hook이 없는 도구이거나, 사용자가 보고서를 요청한 표시가 없을 때). 그때는 사실 부분을 붙이지 못한다.
   */
  session?: { id: string; from: string; files: string[] };
}

export type ReportSummary = Omit<Report, 'html'>;

export interface ReportInput {
  title: string;
  html: string;
  verification: Verification;
}

const ID = /^RPT-(\d+)$/;

/**
 * 보고서는 개인 작업 기록이라 커밋하지 않는다. .devwiki/.gitignore는 처음 한 번만 만들어지므로,
 * 보고서 기능 전에 만든 위키에도 줄을 더한다.
 */
function ensureIgnored(paths: WikiPaths): void {
  const current = existsSync(paths.gitignore) ? readFileSync(paths.gitignore, 'utf8') : '';
  if (current.split(/\r?\n/).includes('reports/')) return;
  writeFileAtomic(paths.gitignore, `${current}${current && !current.endsWith('\n') ? '\n' : ''}reports/\n`);
}
/** 본문 상한. 보고서 한 편이 GUI를 느리게 할 만큼 커지지 않게 한다 */
export const REPORT_MAX_BYTES = 2 * 1024 * 1024;

function dirOf(paths: WikiPaths): string {
  return join(paths.dir, 'reports');
}

function readAll(paths: WikiPaths): Report[] {
  const dir = dirOf(paths);
  if (!existsSync(dir)) return [];
  const out: Report[] = [];
  for (const name of readdirSync(dir)) {
    if (!ID.test(name.replace(/\.json$/, '')) || !name.endsWith('.json')) continue;
    try {
      out.push(JSON.parse(readFileSync(join(dir, name), 'utf8')) as Report);
    } catch {
      // 깨진 보고서 하나 때문에 목록 전체가 안 보이면 안 된다.
    }
  }
  return out;
}

/** 최근 것부터 */
export function listReports(paths: WikiPaths): ReportSummary[] {
  return readAll(paths)
    .map(({ html: _html, ...rest }) => rest)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id, undefined, { numeric: true }));
}

export function loadReport(paths: WikiPaths, id: string): Report {
  // id는 바깥 입력이라 형식을 확인한 뒤에만 파일 이름으로 쓴다.
  const file = ID.test(id) ? join(dirOf(paths), `${id}.json`) : null;
  if (!file || !existsSync(file)) throw new DevWikiError('workReport.notFound', { id });
  return JSON.parse(readFileSync(file, 'utf8')) as Report;
}

/**
 * 보고서를 쓴다. 보고서를 요청했고 아직 보고서를 받지 않은 세션 중 가장 최근에 요청한 세션에 붙인다.
 * MCP 서버는 세션 ID를 모르므로 이렇게 찾는다. 같은 저장소에서 두 세션이 동시에 보고서를 요청하면 섞일 수 있다(허용하는 한계).
 */
export function writeReport(paths: WikiPaths, input: ReportInput, now: Date): Report {
  const title = input.title.trim();
  if (!title) throw new DevWikiError('workReport.titleRequired');
  if (Buffer.byteLength(input.html, 'utf8') > REPORT_MAX_BYTES) throw new DevWikiError('workReport.tooLarge', { max: REPORT_MAX_BYTES });
  const max = readAll(paths).reduce((m, r) => Math.max(m, Number(ID.exec(r.id)?.[1] ?? 0)), 0);
  const id = `RPT-${String(max + 1).padStart(3, '0')}`;

  const waiting = allSessions(paths)
    .filter(([, s]) => s.reportRequestedAt && !s.reportId)
    .sort(([, a], [, b]) => b.reportRequestedAt!.localeCompare(a.reportRequestedAt!))[0];
  let session: Report['session'];
  if (waiting) {
    const [sessionId, state] = waiting;
    const from = state.reportRequestedAt!;
    session = { id: sessionId, from, files: [...new Set(state.edits.filter(e => e.at >= from).map(e => e.file))].sort() };
    updateSession(paths, sessionId, s => {
      s.reportId = id;
    });
  }

  ensureIgnored(paths);
  const report: Report = { id, title, html: input.html, verification: input.verification, createdAt: now.toISOString(), ...(session ? { session } : {}) };
  mkdirSync(dirOf(paths), { recursive: true });
  writeFileAtomic(join(dirOf(paths), `${id}.json`), JSON.stringify(report, null, 2));
  return report;
}
