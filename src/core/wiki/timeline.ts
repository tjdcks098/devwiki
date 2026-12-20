// 타임라인: 결정의 변화, 검토 기록, 연결 코드·페이지의 git 커밋을 시간순으로 합친다 (PLAN.md §13.3 "언제 어긋났어?").
// 보여줄 때 git과 문서 frontmatter에서 만든다. 파일에 쓰지 않고 AI 토큰도 쓰지 않는다.
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { Db } from '../db/adapter.ts';
import { readParsed } from '../fsx.ts';
import { coverScope, NARRATIVE_TYPES, type CoverTarget } from '../intent/model.ts';
import { docsFingerprint } from '../intent/store.ts';
import { splitFrontmatter } from '../intent/parse.ts';
import { coversPath } from '../link/links.ts';
import { loadReviews, type Reviews } from '../link/reviews.ts';
import type { WikiPaths } from '../paths.ts';
import { localDate } from '../time.ts';
import { fromTop, git, type DocBrief } from './page.ts';

export type DocChange = 'proposed' | 'deferred' | 'created' | 'accepted' | 'rejected' | 'superseded' | 'retired';

/**
 * day는 현지 날짜(YYYY-MM-DD). 문서의 상태 변화와 검토는 날짜만 기록돼 있어 at이 없고,
 * 커밋과 커밋 전 변경은 시각(at, ISO)까지 안다.
 */
export type TimelineEvent =
  | { kind: 'doc'; day: string; doc: DocBrief; change: DocChange; by?: string; reason?: string }
  | { kind: 'review'; day: string; doc: DocBrief; target: string; by: string | null; note: string | null; targets?: string[] }
  | { kind: 'commit'; day: string; at: string; hash: string; author: string; subject: string; files: string[]; pages: DocBrief[]; unreviewed: string[] }
  | { kind: 'uncommitted'; day: string; at: string; files: string[]; pages: DocBrief[]; unreviewed: string[] };

export interface Timeline {
  events: TimelineEvent[];
  /** 커밋을 limit개까지만 읽었다 (더 오래된 커밋이 있을 수 있음) */
  truncated: boolean;
  /** git 저장소가 아니면 false: 커밋 이력 없이 문서 기록만 보인다 */
  git: boolean;
}

type ScopeDoc = DocBrief & { path: string };

const DATE_FIELDS: readonly [string, DocChange][] = [
  ['proposed_at', 'proposed'],
  ['deferred_at', 'deferred'],
  ['created_at', 'created'],
  ['accepted_at', 'accepted'],
  ['rejected_at', 'rejected'],
  ['retired_at', 'retired'],
];

export function frontmatterOf(root: string, path: string): Record<string, unknown> {
  const file = join(root, path);
  if (!existsSync(file)) return {};
  try {
    return readParsed(file, 'frontmatter', text => {
      const { frontmatter } = splitFrontmatter(text);
      const data = frontmatter === null ? null : (parse(frontmatter) as unknown);
      return data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
    });
  } catch {
    return {};
  }
}

const dayOf = (v: unknown): string | undefined =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : v instanceof Date ? localDate(v) : undefined;

/** 거절·폐기된 문서의 사유와 날짜. 인덱스에 담지 않으므로 문서 화면이 열 때 파일에서 읽는다 */
export function rejectionOf(root: string, path: string, status: 'rejected' | 'retired' = 'rejected'): { reason: string; at: string | null } | null {
  const fm = frontmatterOf(root, path);
  const reason = fm[`${status}_reason`];
  return typeof reason === 'string' && reason.trim() ? { reason: reason.trim(), at: dayOf(fm[`${status}_at`]) ?? null } : null;
}

const toBrief = (d: ScopeDoc): DocBrief => ({ id: d.id, title: d.title, type: d.type, status: d.status });

/** 문서 frontmatter의 날짜 필드로 상태 변화를 만든다. 대체된 날은 대체한 문서가 승인된 날이다 */
function docEvents(root: string, docs: readonly ScopeDoc[], db: Db): TimelineEvent[] {
  const out: TimelineEvent[] = [];
  for (const d of docs) {
    const fm = frontmatterOf(root, d.path);
    for (const [field, change] of DATE_FIELDS) {
      const day = dayOf(fm[field]);
      if (!day) continue;
      out.push({ kind: 'doc', day, doc: toBrief(d), change, ...((change === 'rejected' || change === 'retired') && typeof fm[`${change}_reason`] === 'string' ? { reason: fm[`${change}_reason`] as string } : {}) });
    }
    const by = typeof fm['superseded_by'] === 'string' ? fm['superseded_by'] : undefined;
    if (by) {
      const successor = db.get<{ path: string }>('SELECT path FROM intent_docs WHERE id = ?', by);
      const day = successor ? dayOf(frontmatterOf(root, successor.path)['accepted_at']) : undefined;
      if (day) out.push({ kind: 'doc', day, doc: toBrief(d), change: 'superseded', by });
    }
  }
  return out;
}

/** 검토 기록 중 사람이나 AI가 실제로 검토한 것 (처음 연결할 때 자동으로 잡은 기준점은 뺀다) */
function reviewEvents(reviews: Reviews, docs: readonly ScopeDoc[]): TimelineEvent[] {
  const out: TimelineEvent[] = [];
  for (const d of docs) {
    for (const [target, e] of Object.entries(reviews[d.id] ?? {})) {
      const day = dayOf(e.reviewed_at);
      if (!day || !e.reviewed_by) continue;
      out.push({ kind: 'review', day, doc: toBrief(d), target, by: e.reviewed_by, note: e.note ?? null });
    }
  }
  return out;
}

const KIND_RANK: Record<string, number> = { uncommitted: 0, commit: 1, review: 2, doc: 3 };
const CHANGE_RANK: Record<DocChange, number> = { retired: 0, superseded: 0, rejected: 1, accepted: 2, created: 3, deferred: 4, proposed: 5 };

/** 최신이 위. 같은 날 안에서는 시각을 아는 커밋을 먼저, 날짜만 아는 기록을 뒤에 둔다 */
function sortEvents(events: TimelineEvent[]): TimelineEvent[] {
  return events.sort((a, b) => {
    if (a.day !== b.day) return b.day.localeCompare(a.day);
    if (a.kind !== b.kind) return KIND_RANK[a.kind]! - KIND_RANK[b.kind]!;
    if ('at' in a && 'at' in b) return b.at.localeCompare(a.at);
    if (a.kind === 'doc' && b.kind === 'doc') return CHANGE_RANK[a.change] - CHANGE_RANK[b.change] || a.doc.id.localeCompare(b.doc.id);
    return 0;
  });
}

interface LinkTarget {
  docId: string;
  kind: CoverTarget['kind'];
  target: string;
  state: string;
}

/** git pathspec. glob은 펼치지 않고 git의 glob 매직으로 넘겨 인자 수를 작게 유지한다 */
function pathspecOf(l: Pick<LinkTarget, 'kind' | 'target'>): string {
  const scope = coverScope(l.kind, l.target);
  return scope.isGlob ? `:(glob)${scope.path}` : `:(literal)${scope.path}`;
}

function gitEvents(
  root: string,
  links: readonly LinkTarget[],
  docs: readonly ScopeDoc[],
  limit: number,
  reviews: Reviews,
): Pick<Timeline, 'truncated' | 'git'> & { events: TimelineEvent[] } {
  const pageByPath = new Map<string, DocBrief>();
  for (const d of docs) {
    pageByPath.set(d.path, toBrief(d));
    pageByPath.set(`.devwiki/proposals/${d.id}.md`, toBrief(d));
  }
  const specs = [...new Set([...links.map(pathspecOf), ...[...pageByPath.keys()].map(p => `:(literal)${p}`)])];
  const log = git(root, ['log', `-n${limit}`, '--relative', '--format=%x00%H%x09%an%x09%aI%x09%s', '--name-only', '--', ...specs]);
  if (log === undefined) return { events: [], truncated: false, git: false };

  // 지금 stale인 연결의 파일이 마지막 검토 뒤에 바뀐 변경을 표시한다 ("언제 어긋났어?").
  // 검토 기록은 날짜만 남으므로 검토한 날보다 뒤의 커밋과 커밋 전 변경만 표시한다 (검토한 날의 커밋은 앞뒤를 알 수 없어 표시하지 않는다).
  const stale = links.filter(l => l.state === 'stale');
  const unreviewedIn = (files: string[], day: string | null) =>
    files.filter(f =>
      stale.some(l => {
        const reviewed = reviews[l.docId]?.[l.target]?.reviewed_at;
        return coversPath(l.kind, l.target, f) && (day === null || !reviewed || day > reviewed);
      }),
    );
  const split = (files: string[], day: string | null) => {
    const code = files.filter(f => !pageByPath.has(f));
    return {
      files: code,
      pages: [...new Map(files.filter(f => pageByPath.has(f)).map(f => [pageByPath.get(f)!.id, pageByPath.get(f)!])).values()],
      unreviewed: unreviewedIn(code, day),
    };
  };
  const events: TimelineEvent[] = [];
  const entries = log.split('\0').slice(1);
  for (const entry of entries) {
    const [head, ...rest] = entry.split('\n');
    const [hash = '', author = '', at = '', ...subject] = (head ?? '').split('\t');
    const day = localDate(new Date(at));
    // 커밋 전 변경(파일 수정 시각, UTC)과 같은 형식으로 맞춰 문자열 정렬이 맞게 한다
    events.push({ kind: 'commit', day, at: at ? new Date(at).toISOString() : at, hash, author, subject: subject.join('\t'), ...split(rest.map(s => s.trim()).filter(Boolean), day) });
  }

  // 커밋 전 변경: -z 형식에서 이름이 바뀐 항목은 원래 이름이 다음 필드로 따로 온다
  const fields = (git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...specs]) ?? '').split('\0').filter(Boolean);
  const dirty: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    const path = fromTop(root, f.slice(3));
    if (path !== null) dirty.push(path);
    if (f[0] === 'R' || f[0] === 'C') i++;
  }
  if (dirty.length) {
    const mtimes = dirty.map(p => join(root, p)).filter(existsSync).map(p => statSync(p).mtime.toISOString());
    const at = mtimes.sort().at(-1) ?? new Date().toISOString();
    events.push({ kind: 'uncommitted', day: localDate(new Date(at)), at, ...split(dirty, null) });
  }
  return { events, truncated: entries.length >= limit, git: true };
}

const docRow = (db: Db, id: string) => db.get<ScopeDoc & { supersedes: string | null }>('SELECT id, title, type, status, path, supersedes FROM intent_docs WHERE id = ?', id);

/**
 * 한 페이지의 타임라인.
 * - 주제·자료 페이지: 본문이 링크한 문서의 변화와 검토, 자기 본문 코드 링크와 링크한 문서가 다루는 코드의 커밋, 자기 서술의 변경
 * - 그 밖의 문서: 자신과 대체 관계로 이어진 문서의 변화와 검토, 자기가 다루는 코드와 문서 파일의 커밋
 */
export function docTimeline(paths: WikiPaths, db: Db, id: string, limit = 150): Timeline | undefined {
  const self = docRow(db, id);
  if (!self) return undefined;
  const scope = new Map<string, ScopeDoc>([[self.id, self]]);
  if ((NARRATIVE_TYPES as readonly string[]).includes(self.type)) {
    const refs = db.all<{ resolved_id: string }>('SELECT DISTINCT resolved_id FROM doc_refs WHERE from_id = ? AND resolved_id IS NOT NULL', id);
    for (const r of refs) {
      const d = docRow(db, r.resolved_id);
      if (d && !(NARRATIVE_TYPES as readonly string[]).includes(d.type)) scope.set(d.id, d);
    }
  } else {
    const related = [self.supersedes, db.get<{ id: string }>('SELECT id FROM intent_docs WHERE supersedes = ?', id)?.id];
    for (const r of related) {
      const d = r ? docRow(db, r) : undefined;
      if (d) scope.set(d.id, d);
    }
  }
  const docs = [...scope.values()];
  // 코드는 이 페이지와, 주제 페이지면 링크한 문서가 다루는 것. 대체 관계의 다른 결정이 다루는 코드는 넣지 않는다
  const codeOwners = (NARRATIVE_TYPES as readonly string[]).includes(self.type) ? docs.map(d => d.id) : [id];
  const links = db.all<LinkTarget>(
    `SELECT doc_id AS docId, target_kind AS kind, target, state FROM links WHERE doc_id IN (${codeOwners.map(() => '?').join(', ')})`,
    ...codeOwners,
  );
  const reviews = loadReviews(paths.reviews);
  const fromGit = gitEvents(paths.root, links, docs, limit, reviews);
  return {
    events: sortEvents([...docEvents(paths.root, docs, db), ...reviewEvents(reviews, docs), ...fromGit.events]),
    truncated: fromGit.truncated,
    git: fromGit.git,
  };
}

// 활동 목록은 문서 파일(머리의 날짜)·검토 기록과 색인의 문서 목록으로만 정해진다. 홈·최근 탭마다 문서 200개의 머리를
// 다시 읽고 복사하면 17ms쯤 들어, 문서·검토 기록 지문(stat만 함)과 문서 목록이 같으면 지난 결과를 쓴다
const feedCache = new WeakMap<Db, { key: string; events: TimelineEvent[] }>();

/** 홈의 최근 활동: 모든 문서의 상태 변화와 검토(사람·AI). git은 읽지 않는다 (페이지 변경은 recentPages가 따로 준다) */
export function activityFeed(paths: WikiPaths, db: Db, limit = 30): TimelineEvent[] {
  const docs = db.all<ScopeDoc>('SELECT id, title, type, status, path FROM intent_docs');
  const key = `${docsFingerprint(paths)}\n${JSON.stringify(docs)}`;
  let hit = feedCache.get(db);
  if (hit?.key !== key) {
    hit = { key, events: sortEvents([...docEvents(paths.root, docs, db), ...groupReviews(reviewEvents(loadReviews(paths.reviews), docs))]) };
    feedCache.set(db, hit);
  }
  return structuredClone(hit.events.slice(0, limit));
}

/**
 * 같은 날 같은 문서를 같은 주체가 같은 메모로 검토한 기록은 하나로 묶는다 (targets에 대상 전부).
 * AI는 한 결정의 여러 covers를 한 번에 해소하므로, 묶지 않으면 같은 카드가 대상 수만큼 늘어선다.
 */
function groupReviews(events: TimelineEvent[]): TimelineEvent[] {
  const groups = new Map<string, Extract<TimelineEvent, { kind: 'review' }>>();
  const out: TimelineEvent[] = [];
  for (const e of events) {
    if (e.kind !== 'review') {
      out.push(e);
      continue;
    }
    const key = JSON.stringify([e.day, e.doc.id, e.by, e.note]);
    const found = groups.get(key);
    if (found) found.targets!.push(e.target);
    else {
      const group = { ...e, targets: [e.target] };
      groups.set(key, group);
      out.push(group);
    }
  }
  return out;
}

/** 결정 섹션의 시간순 보기: 모든 결정의 상태 변화 (결정 로그). git은 읽지 않는다 */
export function decisionLog(paths: WikiPaths, db: Db): TimelineEvent[] {
  const docs = db.all<ScopeDoc>("SELECT id, title, type, status, path FROM intent_docs WHERE type = 'decision'");
  return sortEvents(docEvents(paths.root, docs, db));
}
