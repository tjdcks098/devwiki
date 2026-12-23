// 사람이 보는 위키 화면의 자동 부분을 보여줄 때 합성한다 (PLAN.md §13.2: Markdown에는 서술만 두고 나머지는 인덱스에서 만든다).
import { execFile, spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../db/adapter.ts';
import { coverScope, NARRATIVE_TYPES, NARRATIVE_TYPES_SQL, type CoverTarget } from '../intent/model.ts';
import { coversPath, crowdedSymbols, type LinkState } from '../link/links.ts';
import { sha1 } from '../code/extract.ts';
import type { DiskEntry } from '../code/source.ts';
import { excludeFilter, filterByPattern, gitStatusAt, gitStatusAtAsync, type GitRepoStatus } from '../code/files.ts';
import { clipLines, clipText, summaryOf } from '../render/text.ts';
import { extractMentions, stripFences } from './refs.ts';
import { topicTree, type TreeNode } from './tree.ts';

export interface DocBrief {
  id: string;
  title: string;
  type: string;
  status: string;
}

/** 본문의 [[..]] 하나. 찾은 문서면 펼쳐 보여줄 내용을 함께 준다 */
export interface RefInfo {
  target: string;
  doc: (DocBrief & { strength: string | null; decidedAt: string | null; lastConfirmed: string | null; implementation: string | null; summary: string; supersededBy: DocBrief | null }) | null;
}

export interface PageExtras {
  parent: DocBrief | null;
  children: DocBrief[];
  refs: RefInfo[];
  /** 본문에 그냥 적힌 번호 가운데 이 위키에 있는 다른 문서 */
  mentions: { id: string; title: string }[];
  backlinks: DocBrief[];
  /** 이 페이지와 같은 코드를 다루는 결정 (본문에서 링크하지 않은 것). 같은 심볼에 걸린 것부터, shared는 함께 건 그 심볼들 */
  related: (DocBrief & { shared: string[] })[];
  /** 이 문서가 대체하는(대체하려는) 문서와 그 요약. 제안을 승인하기 전에 무엇이 바뀌는지 보이게 한다 */
  supersedes: (DocBrief & { summary: string; strength: string | null }) | null;
  /** 이 문서를 대체한(대체하려는) 문서. 승인된 것을 먼저 고른다 */
  supersededBy: DocBrief | null;
}

/**
 * 이 문서를 대체한(대체하려는) 문서 하나. 실제로 대체한 쪽(승인됨, 또는 승인됐다가 다시 대체됨)을 먼저,
 * 그다음 아직 살아 있는 제안을 고르고, 거절된 것은 마지막이다. 같은 상태면 번호가 큰(나중) 것. 번호는 숫자로 비교한다(DEC-999 < DEC-1000).
 */
const supersederOf = (db: Db, id: string): DocBrief | null =>
  db.get<DocBrief>(
    `SELECT id, title, type, status FROM intent_docs WHERE supersedes = ?
     ORDER BY CASE status WHEN 'accepted' THEN 0 WHEN 'superseded' THEN 1 WHEN 'proposed' THEN 2 ELSE 3 END,
              CAST(substr(id, instr(id, '-') + 1) AS INTEGER) DESC
     LIMIT 1`,
    id,
  ) ?? null;

interface LinkRowDb {
  doc_id: string;
  target_kind: CoverTarget['kind'];
  target: string;
  state: LinkState;
  source: string;
}

const brief = (db: Db, id: string): DocBrief | undefined =>
  db.get<DocBrief>('SELECT id, title, type, status FROM intent_docs WHERE id = ?', id);

/** 연결 대상이 가리키는 실제 파일들 (glob은 인덱스의 파일로 펼친다) */
/** 문서가 적어 둔 covers (상태와 상관없이 저장된다, DEC-050) */
function coversOf(db: Db, id: string): Pick<LinkRowDb, 'target_kind' | 'target'>[] {
  const raw = db.get<{ covers: string | null }>('SELECT covers FROM intent_docs WHERE id = ?', id)?.covers;
  if (!raw) return [];
  return (JSON.parse(raw) as { kind: LinkRowDb['target_kind']; key: string }[]).map(c => ({ target_kind: c.kind, target: c.key }));
}

function filesOf(db: Db, links: readonly Pick<LinkRowDb, 'target_kind' | 'target'>[]): Set<string> {
  const all = db.all<{ path: string }>('SELECT path FROM files').map(f => f.path);
  const out = new Set<string>();
  for (const l of links) {
    const scope = coverScope(l.target_kind, l.target);
    if (scope.isGlob) {
      for (const f of all) if (coversPath('glob', scope.path, f)) out.add(f);
    } else {
      out.add(scope.path);
    }
  }
  return out;
}

export function pageExtras(db: Db, id: string): PageExtras {
  const self = db.get<{ parent: string | null; supersedes: string | null; body: string }>('SELECT parent, supersedes, body FROM intent_docs WHERE id = ?', id);
  const mentioned = extractMentions(self?.body ?? '').filter(m => m !== id);
  const mentions = mentioned.length
    ? db.all<{ id: string; title: string }>(`SELECT id, title FROM intent_docs WHERE id IN (${mentioned.map(() => '?').join(', ')}) ORDER BY id`, ...mentioned)
    : [];
  const replaced = self?.supersedes
    ? db.get<DocBrief & { body: string; strength: string | null }>('SELECT id, title, type, status, body, strength FROM intent_docs WHERE id = ?', self.supersedes)
    : undefined;
  const supersedes = replaced ? { id: replaced.id, title: replaced.title, type: replaced.type, status: replaced.status, strength: replaced.strength, summary: clipLines(summaryOf(replaced.body), 400) } : null;
  const parent = self?.parent ? (brief(db, self.parent) ?? null) : null;
  const children = db.all<DocBrief>("SELECT id, title, type, status FROM intent_docs WHERE parent = ? AND type = 'topic' ORDER BY title, id", id);

  const refs: RefInfo[] = db
    .all<{ target: string; resolved_id: string | null }>('SELECT target, resolved_id FROM doc_refs WHERE from_id = ? ORDER BY rowid', id)
    .map(r => {
      const row = r.resolved_id
        ? db.get<DocBrief & { strength: string | null; decided_at: string | null; last_confirmed: string | null; implementation: string | null; body: string }>(
            'SELECT id, title, type, status, strength, decided_at, last_confirmed, implementation, body FROM intent_docs WHERE id = ?',
            r.resolved_id,
          )
        : undefined;
      return {
        target: r.target,
        doc: row
          ? {
              id: row.id, title: row.title, type: row.type, status: row.status, strength: row.strength,
              decidedAt: row.decided_at, lastConfirmed: row.last_confirmed, implementation: row.implementation, summary: clipLines(summaryOf(row.body), 400),
              // 대체된 결정을 끌어온 페이지가 지금 유효한 결정으로 바로 가게 한다
              supersededBy: supersederOf(db, row.id),
            }
          : null,
      };
    });

  const backlinks = db.all<DocBrief>(
    `SELECT DISTINCT d.id, d.title, d.type, d.status FROM doc_refs r JOIN intent_docs d ON d.id = r.from_id
     WHERE r.resolved_id = ? AND r.from_id != ? ORDER BY d.type, d.id`,
    id, id,
  );

  // 같은 코드를 다루는 결정. 주제 페이지가 "이 동작에 걸린 규칙"을 링크하지 않았어도 보이게 한다.
  // 제안은 아직 연결(links)이 없으므로 문서가 적어 둔 covers로 찾는다. 승인하기 전에 겹치는 결정이 보여야 한다.
  const ownLinks = db.all<LinkRowDb>('SELECT target_kind, target FROM links WHERE doc_id = ?', id);
  const own = ownLinks.length ? ownLinks : coversOf(db, id);
  const mine = filesOf(db, own);
  const linked = new Set(refs.map(r => r.doc?.id).filter(Boolean));
  const near = new Map<string, { doc: DocBrief; symbols: Set<string>; files: Set<string> }>();
  if (mine.size) {
    const mySymbols = new Set(own.filter(l => l.target_kind === 'symbol').map(l => l.target));
    const myFiles = new Set(own.map(l => coverScope(l.target_kind, l.target)).filter(s => !s.isGlob).map(s => s.path));
    const rules = db.all<LinkRowDb & DocBrief>(
      `SELECT l.doc_id, l.target_kind, l.target, d.id, d.title, d.type, d.status FROM links l JOIN intent_docs d ON d.id = l.doc_id
       WHERE d.type NOT IN (${NARRATIVE_TYPES_SQL}) AND l.doc_id != ? ORDER BY d.id`,
      id,
    );
    for (const r of rules) {
      // 대체하려는 결정은 "대체합니다"로 따로 보이므로 겹치는 결정 목록에 다시 넣지 않는다
      if (linked.has(r.id) || r.id === self?.supersedes) continue;
      const scope = coverScope(r.target_kind, r.target);
      const hit = scope.isGlob ? near.has(r.id) || [...mine].some(f => coversPath(r.target_kind, r.target, f)) : mine.has(scope.path);
      if (!hit) continue;
      const n = near.get(r.id) ?? { doc: { id: r.id, title: r.title, type: r.type, status: r.status }, symbols: new Set(), files: new Set() };
      if (r.target_kind === 'symbol' && mySymbols.has(r.target)) n.symbols.add(r.target);
      if (!scope.isGlob && myFiles.has(scope.path)) n.files.add(scope.path);
      near.set(r.id, n);
    }
  }
  // 큰 파일에는 결정이 수십 개 걸린다. 번호 순이면 정작 같은 함수를 다루는 결정이 접힌 뒤쪽에 묻힌다
  const related = [...near.values()]
    .sort((a, b) => b.symbols.size - a.symbols.size || b.files.size - a.files.size || (a.doc.id < b.doc.id ? -1 : 1))
    .map(n => ({ ...n.doc, shared: [...n.symbols] }));
  return { parent, children, refs, mentions, backlinks, related, supersedes, supersededBy: supersederOf(db, id) };
}

// ── 홈: 목차와 최근 바뀐 페이지 ─────────────────────────────

export function topicTreeOf(db: Db): TreeNode[] {
  const rows = db.all<{ id: string; title: string; parent: string | null; body: string }>("SELECT id, title, parent, body FROM intent_docs WHERE type = 'topic' AND status = 'accepted'");
  const summaries = new Map(rows.map(r => [r.id, clipText(summaryOf(r.body), 120)]));
  const withSummary = (nodes: TreeNode[]): TreeNode[] =>
    nodes.map(n => {
      const summary = summaries.get(n.id);
      return { ...n, ...(summary && summary !== n.title ? { summary } : {}), children: withSummary(n.children) };
    });
  return withSummary(topicTree(rows));
}

/**
 * "본 뒤 바뀜"의 기준. 파일 전체가 아니라 본문만 본다: 승인·확인일 갱신처럼 frontmatter만 바뀐 것은
 * 사람이 읽을 내용이 바뀐 게 아니고, 상태는 배지로 이미 보인다.
 */
export const bodyHash = (body: string): string => sha1(body);

export interface RecentPage extends DocBrief {
  bodyHash: string;
  /** 커밋되지 않은 변경이면 파일 수정 시각, 아니면 마지막 커밋 시각 (ISO) */
  changedAt: string;
  /** 마지막 커밋의 작성자. 커밋 전이거나 git이 없으면 null */
  author: string | null;
  uncommitted: boolean;
  /** 마지막 커밋의 제목. 커밋 전이거나 git이 없으면 없다 */
  subject?: string;
  /** 커밋 전에 바뀐 것 (최근 탭에서만 채운다) */
  edits?: DocEdits;
}

/** 문서 하나의 커밋 전 변경 요약. sections는 바뀐 줄이 든 절의 제목들이고, 머리(frontmatter)만 바뀌었으면 비어 있다 */
export interface DocEdits {
  isNew: boolean;
  added: number;
  removed: number;
  sections: string[];
}

/**
 * git에 넘기는 경로를 글자 그대로 쓰게 한다. 그냥 넘기면 git이 '*'·'[id]'·':(glob)'을 패턴으로 읽어
 * 다른 파일(제외 설정에 걸린 것 포함)의 이력·diff가 섞인다
 */
export const lit = (path: string): string => `:(literal)${path}`;

/**
 * git을 부를 때 맨 앞에 두는 인자. git은 폴더가 맨 저장소(bare) 모양이면 그 안의 config를 읽고, 거기 적힌 명령(core.fsmonitor 등)을 실행한다.
 * 받은 저장소는 그런 폴더를 커밋해 둘 수 있으므로, .git으로 찾은 저장소만 쓴다
 */
export const gitAt = (root: string): string[] => ['-c', 'safe.bareRepository=explicit', '-C', root];

export function git(root: string, args: string[]): string | undefined {
  // quotePath를 끄지 않으면 한글 등 비 ASCII 경로가 "\355..." 꼴로 나와 경로 비교가 모두 어긋난다
  const r = spawnSync('git', ['-c', 'core.quotePath=false', ...gitAt(root), ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  return r.status === 0 ? r.stdout : undefined;
}

/**
 * git을 기다리지 않고 부른다. 서로 기다릴 필요 없는 git 여럿을 함께 띄울 때 쓴다(Windows에서 git 하나가 30~40ms).
 * 셸 명령마다 도는 hook처럼 git 출력이 파일 수만큼 커질 수 있는 곳에서 쓰므로 받는 크기는 64MiB까지다
 */
export function gitAsync(root: string, args: string[]): Promise<string | undefined> {
  return new Promise(done =>
    execFile('git', ['-c', 'core.quotePath=false', ...gitAt(root), ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout) =>
      done(err ? undefined : stdout),
    ),
  );
}

/*
 * 위키 루트가 저장소 최상위가 아닐 수 있다(모노레포의 하위 폴더). git은 경로를 명령마다 다른 기준으로 낸다:
 * ls-files·check-ignore·pathspec은 루트(-C) 기준이지만, status와 log·diff·show의 파일 이름은 최상위 기준이다.
 * 그래서 이름을 받는 log·diff·show에는 --relative를 붙이고(루트 밖 파일은 빠진다), status 출력은 fromTop으로 바꾸며,
 * 커밋의 파일 내용은 revPath(`<rev>:./<path>`)로 루트 기준으로 집는다.
 */
const prefixes = new Map<string, string>();

/** 저장소 최상위에서 루트까지의 접두(예: 'apps/web/'). 최상위면 ''다 */
export function gitPrefix(root: string): string {
  let prefix = prefixes.get(root);
  if (prefix === undefined) {
    const out = git(root, ['rev-parse', '--show-prefix']);
    // git 저장소가 아니면 기억하지 않는다 (나중에 git init할 수 있다)
    if (out === undefined) return '';
    prefix = out.trim();
    prefixes.set(root, prefix);
  }
  return prefix;
}

/** gitPrefix를 미리 구해 둔다. 다른 git과 함께 띄워, 뒤의 fromTop이 git을 따로 기다리지 않게 한다 */
export async function loadGitPrefix(root: string): Promise<void> {
  if (prefixes.has(root)) return;
  const out = await gitAsync(root, ['rev-parse', '--show-prefix']);
  if (out !== undefined) prefixes.set(root, out.trim());
}

/** status가 낸 최상위 기준 경로를 루트 기준으로. 루트 밖이면 null */
export function fromTop(root: string, path: string): string | null {
  const prefix = gitPrefix(root);
  if (!prefix) return path;
  return path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

/** 커밋(rev)의 파일 내용 지정. './'가 경로를 최상위가 아니라 루트(-C) 기준으로 읽게 한다 */
export const revPath = (rev: string, path: string): string => `${rev}:./${path}`;

/**
 * 서술 문서(주제·자료) 중 최근에 바뀐 것. AI가 승인 없이 고친 서술을 사람이 확인하는 입구다 (DEC-033).
 * git 호출은 두 번(log, status)으로 끝낸다.
 */
interface FileChange {
  changedAt: string;
  author: string | null;
  uncommitted: boolean;
  subject?: string;
}

const DOC_DIRS = ['.devwiki/docs', '.devwiki/proposals'];
/** 루트 → 문서 폴더의 마지막 커밋 기록과 그때의 HEAD. HEAD가 그대로면 log 결과가 같아 다시 부르지 않는다 */
interface LastCommit {
  author: string;
  at: string;
  subject: string;
}
const lastCommits = new Map<string, { head: string; lastCommit: Map<string, LastCommit> }>();

/** 문서 폴더의 파일마다 마지막 커밋 시각과 작성자. git 저장소가 아니면 undefined다 */
function docLastCommits(root: string, head: string | undefined): Map<string, LastCommit> | undefined {
  const hit = lastCommits.get(root);
  if (head && hit?.head === head) return hit.lastCommit;
  const log = git(root, ['log', '-n', '500', '--relative', '--format=%x00%an%x09%aI%x09%s', '--name-only', '--', ...DOC_DIRS]);
  if (log === undefined) return undefined;
  const lastCommit = new Map<string, LastCommit>();
  for (const entry of log.split('\0').slice(1)) {
    const [line, ...files] = entry.split('\n');
    const [author, at, ...subject] = (line ?? '').split('\t');
    // git은 작성자 시간대(+09:00)로, 파일 수정 시각은 UTC(Z)로 온다. 문자열로 정렬하므로 UTC ISO로 맞춘다.
    const iso = at ? new Date(at).toISOString() : '';
    for (const f of files.map(x => x.trim()).filter(Boolean)) if (!lastCommit.has(f)) lastCommit.set(f, { author: author ?? '', at: iso, subject: subject.join(' ') });
  }
  if (head) lastCommits.set(root, { head, lastCommit });
  return lastCommit;
}

/**
 * 문서 폴더의 git status를 기다리지 않고 띄운다. git 저장소가 아니면 null이다.
 * 화면 API가 색인 확인·다른 계산을 하는 동안 git이 함께 돌게 먼저 띄워 두고, recentPages·docTable에 넘긴다
 */
export function docGitStatus(root: string): Promise<DocStatus> {
  return gitStatusAtAsync(root, DOC_DIRS).then(s => s ?? null);
}

/**
 * recentPages에 넘길 문서 폴더 git status를 먼저 띄운다. 승인된 서술 문서(주제·자료)가 없으면 recentPages가 git을 부르지 않으므로
 * 띄우지 않고 undefined를 준다(그 사이 문서가 생겼으면 recentPages가 직접 읽는다)
 */
export function recentPagesStatus(root: string, db: Db): Promise<DocStatus | undefined> {
  const any = db.get<{ x: number }>(`SELECT 1 AS x FROM intent_docs WHERE type IN (${NARRATIVE_TYPES.map(t => `'${t}'`).join(', ')}) AND status = 'accepted' LIMIT 1`);
  return any ? docGitStatus(root) : Promise.resolve(undefined);
}

/** 문서 폴더의 git status. null은 git 저장소가 아닌 것이다 */
export type DocStatus = GitRepoStatus | null;

/**
 * 문서 파일마다 마지막으로 바뀐 때: 커밋 전 변경이면 파일 수정 시각, 아니면 마지막 커밋 시각과 작성자.
 * git은 status(HEAD 포함) 한 번에, HEAD가 바뀌었을 때만 log를 더 부른다. git이 없으면 파일 수정 시각만 쓴다.
 * status를 미리 띄워 두었으면(docGitStatus) 받아 쓰고, 없으면 여기서 읽는다
 */
function fileChanges(root: string, paths: readonly string[], docStatus?: DocStatus): Map<string, FileChange> {
  const status = docStatus === undefined ? gitStatusAt(root, DOC_DIRS) : (docStatus ?? undefined);
  // 커밋이 하나도 없으면 log가 실패해 undefined다. 그때는 예전처럼 커밋 전 변경을 status로만 판단한다
  const log = status && docLastCommits(root, status.head);
  const lastCommit = log ?? new Map<string, LastCommit>();
  const dirty = new Set((status?.entries ?? []).map(e => e.path));
  const out = new Map<string, FileChange>();
  for (const path of paths) {
    const commit = lastCommit.get(path);
    const uncommitted = dirty.has(path) || (!commit && log !== undefined);
    // 파일 수정 시각은 커밋 시각을 쓰지 않을 때만 본다 (문서 수백 개를 요청마다 stat하지 않게)
    const file = join(root, path);
    // existsSync와 statSync를 따로 부르면 Windows에서 문서 300개에 13ms가 더 든다. 없거나 못 읽으면 빈 값은 그대로다
    const mtime = () => {
      try {
        return statSync(file, { throwIfNoEntry: false })?.mtime.toISOString() ?? '';
      } catch {
        return '';
      }
    };
    out.set(path, { changedAt: uncommitted || !commit ? mtime() : commit.at, author: uncommitted ? null : (commit?.author ?? null), uncommitted, ...(!uncommitted && commit ? { subject: commit.subject } : {}) });
  }
  return out;
}

/** 문서 폴더의 커밋 전 변경: 파일마다 줄 수와 바뀐 절. git이 추적하지 않는 새 파일은 여기 없다. git이 답하지 못하면 undefined다 */
export async function docEdits(root: string): Promise<Map<string, DocEdits> | undefined> {
  const out = new Map<string, DocEdits>();
  const diff = await gitAsync(root, ['diff', '--no-color', '--no-ext-diff', '-U0', '--src-prefix=a/', '--dst-prefix=b/', '--relative', 'HEAD', '--', ...DOC_DIRS]);
  if (diff === undefined) return undefined;
  for (const part of diff.split(/^diff --git /m).slice(1)) {
    // 이름에 빈칸이 있으면 git이 줄 끝에 탭을 붙인다
    const path = /^\+\+\+ b\/(.+?)[\t\r]*$/m.exec(part)?.[1];
    if (!path) continue;
    const edits: DocEdits = { isNew: /^new file mode/m.test(part), added: 0, removed: 0, sections: [] };
    const { headings, lines } = headingLines(root, path);
    const touched = new Set<string>();
    for (const m of part.matchAll(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      const [removed, start, added] = [Number(m[1] ?? 1), Number(m[2]), Number(m[3] ?? 1)];
      edits.removed += removed;
      edits.added += added;
      // 문서 제목은 그 아래 본문이 바뀌었을 때만 절로 친다. 제목 줄만 바뀐 것은 머리 정보다 (added가 0이면 start 다음 줄을 지운 것이다)
      const below = (h: { line: number; top: boolean }) => !h.top || added === 0 || start + added - 1 > h.line;
      const above = headings.findLast(h => h.line <= start);
      // 끝에 새 절을 덧붙이면 앞에 빈 줄이 함께 더해진다. 그 빈 줄만으로 윗절이 바뀌었다고 하지 않는다
      const next = headings.find(h => h.line > start && h.line < start + added);
      const onlyGap = removed === 0 && next !== undefined && above?.line !== start && lines.slice(start - 1, next.line - 1).every(l => !l.trim());
      if (above && below(above) && !onlyGap) touched.add(above.text);
      for (const h of headings) if (h.line > start && h.line < start + added && below(h)) touched.add(h.text);
    }
    edits.sections = [...touched];
    out.set(path, edits);
  }
  return out;
}

/** 문서 파일의 줄과, 절 제목의 줄 번호. top은 문서 제목(#)으로, 첫 절 앞의 본문이 여기 든다. 머리 정보(frontmatter) 안의 '#' 주석은 뺀다 */
function headingLines(root: string, path: string): { lines: string[]; headings: { line: number; text: string; top: boolean }[] } {
  let text: string;
  try {
    text = readFileSync(join(root, path), 'utf8');
  } catch {
    return { lines: [], headings: [] };
  }
  const lines = stripFences(text).split('\n');
  const head = lines[0]?.trim() === '---' ? lines.findIndex((l, i) => i > 0 && l.trim() === '---') : -1;
  const headings = lines.flatMap((l, i) => {
    const m = i > head ? /^(#{1,4})\s+(\S[^]*)$/.exec(l) : null;
    return m ? [{ line: i + 1, text: m[2]!.trimEnd().replace(/[`*]/g, ''), top: m[1] === '#' }] : [];
  });
  return { lines, headings };
}

export function recentPages(root: string, db: Db, limit = 10, docStatus?: DocStatus, edits?: ReadonlyMap<string, DocEdits>): RecentPage[] {
  const docs = db.all<DocBrief & { path: string; body: string }>(
    `SELECT id, title, type, status, path, body FROM intent_docs WHERE type IN (${NARRATIVE_TYPES.map(t => `'${t}'`).join(', ')}) AND status = 'accepted'`,
  );
  if (!docs.length) return [];
  const changes = fileChanges(root, docs.map(d => d.path), docStatus);
  const pages = docs.map(d => ({ id: d.id, title: d.title, type: d.type, status: d.status, bodyHash: bodyHash(d.body), ...changes.get(d.path)!, ...(edits && changes.get(d.path)!.uncommitted ? { edits: edits.get(d.path) ?? { isNew: true, added: 0, removed: 0, sections: [] } } : {}) }));
  return pages.sort((a, b) => b.changedAt.localeCompare(a.changedAt)).slice(0, limit);
}

// ── 문서 표 ─────────────────────────────────────────────────

/** 문서 탭의 표 한 줄: 모든 의도 문서를 상위 주제·코드 연결·마지막 수정과 함께 */
export interface DocRow extends DocBrief, FileChange {
  parent: DocBrief | null;
  links: number;
  stale: number;
  broken: number;
}

function linkCounts(db: Db): Map<string, { links: number; stale: number; broken: number }> {
  const rows = db.all<{ doc_id: string; links: number; stale: number; broken: number }>(
    "SELECT doc_id, count(*) AS links, sum(state = 'stale') AS stale, sum(state = 'broken') AS broken FROM links GROUP BY doc_id",
  );
  return new Map(rows.map(r => [r.doc_id, { links: r.links, stale: r.stale, broken: r.broken }]));
}

export function docTable(root: string, db: Db, docStatus?: DocStatus): DocRow[] {
  const docs = db.all<DocBrief & { path: string; parent: string | null }>('SELECT id, title, type, status, path, parent FROM intent_docs');
  const byId = new Map(docs.map(d => [d.id, d]));
  const changes = fileChanges(root, docs.map(d => d.path), docStatus);
  const counts = linkCounts(db);
  return docs.map(d => {
    const p = d.parent ? byId.get(d.parent) : undefined;
    const { subject: _, ...change } = changes.get(d.path)!;
    return {
      id: d.id, title: d.title, type: d.type, status: d.status,
      parent: p ? { id: p.id, title: p.title, type: p.type, status: p.status } : null,
      ...(counts.get(d.id) ?? { links: 0, stale: 0, broken: 0 }),
      ...change,
    };
  });
}

// ── 결정 섹션 ───────────────────────────────────────────────

export interface DecisionRow extends DocBrief {
  strength: string | null;
  decidedAt: string | null;
  implementation: string | null;
  supersedes: string | null;
  supersededBy: string | null;
  /** 이 결정을 링크한 주제 페이지 (결정이 어느 주제에 속하는지는 이 역링크로 안다, §13.2) */
  topics: DocBrief[];
  summary: string;
  /** 코드 연결 수와 그중 stale·끊긴 수 */
  links: number;
  stale: number;
  broken: number;
}

export function decisionList(db: Db): DecisionRow[] {
  const rows = db.all<DocBrief & { strength: string | null; decided_at: string | null; implementation: string | null; supersedes: string | null; body: string }>(
    "SELECT id, title, type, status, strength, decided_at, implementation, supersedes, body FROM intent_docs WHERE type = 'decision'",
  );
  const supersededBy = new Map(rows.filter(r => r.supersedes).map(r => [r.supersedes!, r.id]));
  const counts = linkCounts(db);
  const topics = db.all<{ resolved_id: string } & DocBrief>(
    "SELECT r.resolved_id, d.id, d.title, d.type, d.status FROM doc_refs r JOIN intent_docs d ON d.id = r.from_id WHERE d.type = 'topic' ORDER BY d.title",
  );
  return rows
    .map(r => ({
      id: r.id, title: r.title, type: r.type, status: r.status, strength: r.strength, decidedAt: r.decided_at,
      implementation: r.implementation, supersedes: r.supersedes, supersededBy: supersededBy.get(r.id) ?? null,
      topics: topics.filter(t => t.resolved_id === r.id).map(t => ({ id: t.id, title: t.title, type: t.type, status: t.status })),
      summary: clipText(summaryOf(r.body), 240),
      ...(counts.get(r.id) ?? { links: 0, stale: 0, broken: 0 }),
    }))
    .sort((a, b) => (b.decidedAt ?? '').localeCompare(a.decidedAt ?? '') || b.id.localeCompare(a.id, undefined, { numeric: true }));
}

// ── 코드 페이지 ─────────────────────────────────────────────

export interface CodeLinkInfo extends DocBrief {
  target: string;
  state: string;
  source: string;
}

export interface CodeEntry {
  kind: 'dir' | 'file';
  path: string;
  name: string;
  /** 디렉터리 아래 파일 수 (파일이면 1) */
  files: number;
  /** 이 항목을 다루는 문서 수 (결정·주제 등) */
  docs: number;
  stale: number;
  /** 설명 대상 파일 수: 글자 파일이고 describe.exclude에 걸리지 않은 것. 테스트·문서·설정도 포함한다 */
  describable: number;
  /** 설명 대상 중 주제·자료 페이지가 설명하는 파일 수 (코드 탭의 막대: 사람이 읽을 설명이 있는 비율) */
  described: number;
  /** 이 항목이 무엇인지 말해 주는 주제·자료 (설명된 파일의 절반 이상을 다루는 것, 많이 다루는 순으로 3개까지) */
  about: { id: string; title: string }[];
  /** 얕게 읽은 디렉터리 항목: files만 있고 문서·설명 수는 아직 세지 않았다 (codeEntryStats로 따로 받는다) */
  pending?: boolean;
  /** 추적 해제한 폴더: 색인하지 않고, 설명은 폴더 하나를 한 대상으로 센다 (REQ-112) */
  untracked?: true;
}

/** 코드 화면 항목 하나의 수 (codeEntryStats). 디렉터리를 얕게 읽은 뒤 항목마다 따로 받는다 */
export type CodeEntryStats = Pick<CodeEntry, 'path' | 'files' | 'docs' | 'stale' | 'describable' | 'described' | 'about'>;

export interface CodeDirView {
  kind: 'dir';
  path: string;
  entries: CodeEntry[];
  /** 이 폴더 자체를 가리키는 문서 연결: 폴더 경로 그대로이거나 폴더 전체에 맞는 glob (REQ-120). 루트는 비운다 */
  docs: CodeLinkInfo[];
  /** 주요 코드(review.watch)로 골랐는지: self는 스스로, ancestor는 위 디렉터리가 (DEC-091) */
  watched?: 'self' | 'ancestor';
}

export interface CodeFileView {
  kind: 'file';
  path: string;
  lang: string | null;
  parseStatus: string;
  /** 일부만 파싱된 파일에서 파서가 읽지 못한 줄 (앞 PARSE_ERROR_LINES개와 전체 수) */
  parseErrors?: { lines: number[]; total: number };
  /** 공개 여부를 모르는 기본 지원 언어(문법 패키지의 tags로 읽음). 심볼이 모두 비공개다 (DEC-089) */
  basicSupport?: true;
  /** 주요 코드(review.watch)로 골랐는지: self는 스스로, ancestor는 위 디렉터리가 (DEC-091) */
  watched?: 'self' | 'ancestor';
  /** doc은 소스의 문서 주석(JSDoc 등). 모르는 언어의 코드를 사람이 읽을 때 가장 먼저 필요한 설명이다 */
  symbols: {
    name: string;
    qualifiedName: string;
    kind: string;
    signature: string | null;
    doc: string | null;
    exported: boolean;
    startLine: number;
    endLine: number;
    /** 쉬운 말 설명 (tasks/explain.ts). stale은 쓴 뒤 코드가 바뀜 */
    explanation?: { text: string; stale: boolean; unreviewed: boolean };
  }[];
  /** JSON 파일의 최상위 키. 연결한 자리를 짚는 데만 쓴다 (심볼 목록의 쓰인 곳·설명 단추가 키에는 맞지 않는다) */
  keys?: { qualifiedName: string; startLine: number; endLine: number }[];
  docs: CodeLinkInfo[];
  /** 기능이 몰린 심볼(qualifiedName)과 직접 건 문서 수 (crowdedSymbols) */
  crowded: { name: string; docs: number }[];
}

/** 주제·자료 페이지가 설명하지 않는 파일. 코드 탭의 "설명 없는 파일만"이 쓴다 */
export interface CodeGap {
  path: string;
  lang: string | null;
  symbols: number;
  size: number;
  /** 설명은 없지만 걸린 다른 문서(결정·목표 등) 수. 0이 아니면 "규칙은 있지만 설명은 없음" */
  otherDocs: number;
  /** 추적 해제한 폴더 (path는 폴더) */
  untracked?: true;
}

/** 추적 해제 폴더 안을 보는 코드 화면 (REQ-112). 색인 없이 디스크에서 바로 읽는다 */
export interface CodeUntrackedView {
  kind: 'untracked';
  path: string;
  /** 추적 해제한 폴더 (path 자신이거나 그 위) */
  folder: string;
  /** path가 폴더면 바로 아래 항목(앞쪽 일부)과 전체 수. 파일이면 없다 */
  entries?: DiskEntry[];
  total?: number;
  /** 그 폴더를 통째로 가리키는 문서 연결 */
  docs: CodeLinkInfo[];
  /** 그 폴더를 설명하는 주제·자료가 있나 (설명 비율과 같은 기준). 안쪽 파일에만 건 주제는 아니다 */
  described: boolean;
}

export interface CodeGapsView {
  path: string;
  /** 경로 아래 설명 대상 파일 수 (CodeEntry.describable과 같은 기준) */
  total: number;
  gaps: CodeGap[];
}

/** 사람이 읽을 설명(주제·자료 페이지)이 있는 문서인가. 코드 탭 막대와 "설명 없는 파일"이 같은 기준을 쓴다 */
export const describes = (l: { type: string }) => l.type === 'topic' || l.type === 'reference';

/**
 * 주제 설명 비율의 분모에 드는 파일인가: 이진 파일(그림 등)과 describe.exclude(lock 같은 생성물)만 뺀다.
 * 코드가 아닌 문서·설정과 테스트도 무엇을 위한 것인지 설명이 있어야 하므로 센다. 글자 여부를 아직 모르면(NULL) 센다
 */
const isDescribable = (f: { path: string; text: number | null }, exclude: readonly string[]) => f.text !== 0 && !excludedBy(exclude)(f.path);

// 제외 목록(설정이 다시 읽히면 새 배열)마다 폴더 답을 기억하는 판정기. 답은 패턴과 경로로만 정해져 오래 둬도 된다.
// 코드 탭은 파일마다 describe.exclude를 대 보아, 파일 5000개에서 요청마다 14ms가 들었다
const excludeFilters = new WeakMap<readonly string[], (path: string) => boolean>();
function excludedBy(exclude: readonly string[]): (path: string) => boolean {
  let filter = excludeFilters.get(exclude);
  if (!filter) excludeFilters.set(exclude, (filter = excludeFilter(exclude)));
  return filter;
}

/** 경로(디렉터리, 빈 문자열은 루트) 아래에서 주제·자료 페이지가 설명하지 않는 파일 전부. 경로 아래에 파일이 없으면 undefined */
export function codeGaps(db: Db, path: string, exclude: readonly string[] = [], untracked: readonly string[] = []): CodeGapsView | undefined {
  const clean = path.replace(/^\/+|\/+$/g, '');
  const prefix = clean ? `${clean}/` : '';
  const all = db.all<{ path: string; lang: string | null; size: number; text: number | null }>('SELECT path, lang, size, text FROM files ORDER BY path').filter(f => f.path.startsWith(prefix));
  const folders = foldersUnder(untracked, clean);
  if (!all.length && !folders.length) return undefined;
  const under = all.filter(f => isDescribable(f, exclude));
  const byFile = linksByFile(db, under.map(f => f.path));
  const symbolCount = new Map(db.all<{ file: string; n: number }>('SELECT file, COUNT(*) AS n FROM symbols GROUP BY file').map(r => [r.file, r.n]));
  const gaps = under
    .filter(f => !(byFile.get(f.path) ?? []).some(describes))
    .map(f => ({ path: f.path, lang: f.lang, symbols: symbolCount.get(f.path) ?? 0, size: f.size, otherDocs: new Set((byFile.get(f.path) ?? []).map(l => l.id)).size }));
  const byFolder = folderLinks(db, folders);
  const folderGaps = folders
    .filter(f => !(byFolder.get(f) ?? []).some(describes))
    .map(f => ({ path: f, lang: null, symbols: 0, size: 0, otherDocs: new Set((byFolder.get(f) ?? []).map(l => l.id)).size, untracked: true as const }));
  return { path: clean, total: under.length + folders.length, gaps: [...folderGaps, ...gaps] };
}

/** 경로(빈 문자열은 루트) 아래의 추적 해제 폴더. 경로 자신은 넣지 않는다 */
function foldersUnder(untracked: readonly string[], clean: string): string[] {
  return clean ? untracked.filter(f => f.startsWith(`${clean}/`)) : [...untracked];
}

/** 추적 해제 폴더를 통째로 가리키는 문서 연결 (links.ts의 coversUntrackedFolder와 같은 기준: 폴더 경로 그대로이거나 폴더 전체에 맞는 glob) */
export function folderLinks(db: Db, folders: readonly string[]): Map<string, CodeLinkInfo[]> {
  return linksAt(db, folders.map(f => ({ key: f, probe: `${f}/_` })));
}

/** 파일마다 걸린 문서 연결. 디렉터리·파일 화면이 같이 쓴다 */
export function linksByFile(db: Db, files: readonly string[]): Map<string, CodeLinkInfo[]> {
  return linksAt(db, files.map(f => ({ key: f, probe: f })));
}

/** 경로(key)마다 걸린 문서 연결: 경로가 같은 연결과, probe(파일 경로나 폴더 안 가상 파일)에 맞는 glob 연결 */
function linksAt(db: Db, items: readonly { key: string; probe: string }[]): Map<string, CodeLinkInfo[]> {
  const links = db.all<LinkRowDb & DocBrief>(
    'SELECT l.doc_id, l.target_kind, l.target, l.state, l.source, d.id, d.title, d.type, d.status FROM links l JOIN intent_docs d ON d.id = l.doc_id ORDER BY d.type, d.id',
  );
  // 파일·심볼·glob 없는 구조 연결은 경로 하나에만 걸리므로 경로로 바로 찾고, glob만 파일마다 대본다.
  // 파일마다 연결 전체를 훑으면 파일 1만여 개 × 연결 1천여 개에서 코드 탭 루트가 2초 넘게 걸렸다
  const exact = new Map<string, number[]>();
  const globs = new Map<string, number[]>();
  links.forEach((l, i) => {
    const scope = coverScope(l.target_kind, l.target);
    const index = scope.isGlob ? globs : exact;
    index.set(scope.path, [...(index.get(scope.path) ?? []), i]);
  });
  // glob마다 경로 목록을 한 번에 거른다: 경로마다 후보를 한 번만 만들고 같은 폴더의 답은 다시 대지 않는다 (matchesPattern과 같은 답)
  const probes = items.map(({ probe }) => ({ path: probe }));
  const globHits = probes.map(() => [] as number[]);
  const order = new Map(probes.map((p, i) => [p, i]));
  for (const [pattern, ids] of globs) for (const p of filterByPattern(probes, pattern)) globHits[order.get(p)!]!.push(...ids);
  const out = new Map<string, CodeLinkInfo[]>();
  for (const [n, { key: f }] of items.entries()) {
    const hit = [...(exact.get(f) ?? []), ...globHits[n]!];
    if (!hit.length) continue;
    // SQL 순서(종류·ID)를 지킨다
    out.set(
      f,
      hit.sort((a, b) => a - b).map(i => {
        const l = links[i]!;
        return { id: l.id, title: l.title, type: l.type, status: l.status, target: l.target, state: l.state, source: l.source };
      }),
    );
  }
  return out;
}

/** 경로가 파일이면 파일 화면, 디렉터리(빈 문자열은 루트)면 바로 아래 항목. 없으면 undefined */
/** 이 접두 아래 파일들 (빈 접두는 전부). 글자 파일 여부도 함께 */
function filesUnder(db: Db, prefix: string): { path: string; text: number | null }[] {
  return prefix
    ? db.all<{ path: string; text: number | null }>('SELECT path, text FROM files WHERE substr(path, 1, ?) = ? ORDER BY path', prefix.length, prefix)
    : db.all<{ path: string; text: number | null }>('SELECT path, text FROM files ORDER BY path');
}

/** 파일들을 묶은 항목 하나의 파일·설명·문서·stale 수. byFile은 그 파일들의 연결(여러 항목을 셀 때 한 번만 구한다) */
function tally(
  rows: { path: string; text: number | null }[],
  exclude: readonly string[],
  byFile: Map<string, CodeLinkInfo[]>,
  folders: readonly string[] = [],
  byFolder: Map<string, CodeLinkInfo[]> = new Map(),
): Omit<CodeEntryStats, 'path'> {
  const docIds = new Set<string>();
  const staleKeys = new Set<string>();
  let describable = 0;
  let described = 0;
  // 주제마다 다루는 파일 수와, glob이 아니라 콕 집어 건 연결 수(같은 파일 수면 이것이 많은 주제가 더 그 파일의 설명이다)
  const topics = new Map<string, { title: string; files: number; exact: number }>();
  const count = (links: readonly CodeLinkInfo[], counted: boolean) => {
    if (counted) {
      describable++;
      if (links.some(describes)) described++;
      for (const id of new Set(links.filter(describes).map(l => l.id))) {
        const own = links.filter(l => l.id === id);
        const t = topics.get(id) ?? { title: own[0]!.title, files: 0, exact: 0 };
        topics.set(id, { title: t.title, files: t.files + 1, exact: t.exact + own.filter(l => !/[*?]/.test(l.target)).length });
      }
    }
    for (const l of links) {
      docIds.add(l.id);
      if (l.state === 'stale') staleKeys.add(`${l.id}|${l.target}`);
    }
  };
  for (const f of rows) count(byFile.get(f.path) ?? [], isDescribable(f, exclude));
  // 추적 해제 폴더는 안을 보지 않고 폴더 하나를 설명 대상 하나로 센다
  for (const f of folders) count(byFolder.get(f) ?? [], true);
  const about = [...topics].filter(([, x]) => x.files * 2 >= described).sort(([a, x], [b, y]) => y.files - x.files || y.exact - x.exact || (a < b ? -1 : 1));
  return { files: rows.length, docs: docIds.size, stale: staleKeys.size, describable, described, about: about.slice(0, ABOUT_MAX).map(([id, x]) => ({ id, title: x.title })) };
}

const ABOUT_MAX = 3;

/** 파일마다 그것을 설명하는 주제·자료의 제목들 (코드 탭 목록의 about과 같은 기준). 설명이 없는 파일은 빠진다 */
export function topicsOfFiles(db: Db, paths: readonly string[]): Record<string, string[]> {
  const byFile = linksByFile(db, paths);
  return Object.fromEntries([...byFile.keys()].map(p => [p, tally([{ path: p, text: 1 }], [], byFile).about.map(a => a.title)] as const).filter(([, titles]) => titles.length));
}

/** 코드 화면 디렉터리 항목 하나(그 아래 파일 전부)의 수. 없는 경로면 undefined */
export function codeEntryStats(db: Db, path: string, exclude: readonly string[] = [], untracked: readonly string[] = []): CodeEntryStats | undefined {
  const clean = path.replace(/^\/+|\/+$/g, '');
  if (!clean) return undefined;
  const rows = filesUnder(db, `${clean}/`);
  const folders = foldersUnder(untracked, clean);
  if (!rows.length && !folders.length) return undefined;
  return { path: clean, ...tally(rows, exclude, linksByFile(db, rows.map(f => f.path)), folders, folderLinks(db, folders)) };
}

/**
 * 코드 페이지: 디렉터리면 바로 아래 항목, 파일이면 심볼과 걸린 문서.
 * shallow면 하위 디렉터리 항목은 파일 수만 세고(pending) 문서·설명 수는 codeEntryStats로 따로 받게 한다.
 * 파일이 많은 저장소에서 첫 화면을 빨리 보이고, 서버가 한 번에 오래 붙잡히지 않게 하려는 것이다
 */
export function codeView(
  db: Db,
  path: string,
  exclude: readonly string[] = [],
  options: { shallow?: boolean; untracked?: readonly string[] } = {},
): CodeDirView | CodeFileView | undefined {
  const clean = path.replace(/^\/+|\/+$/g, '');
  const file = db.get<{ path: string; lang: string | null; parse_status: string }>('SELECT path, lang, parse_status FROM files WHERE path = ?', clean);
  if (file) {
    const symbols = db
      .all<{ name: string; qualified_name: string; kind: string; signature: string | null; doc: string | null; exported: number; start_line: number; end_line: number }>(
        'SELECT name, qualified_name, kind, signature, doc, exported, start_line, end_line FROM symbols WHERE file = ? ORDER BY start_line',
        clean,
      )
      .map(s => ({ name: s.name, qualifiedName: s.qualified_name, kind: s.kind, signature: s.signature, doc: s.doc, exported: s.exported === 1, startLine: s.start_line, endLine: s.end_line }));
    const keys = db.all<{ qualifiedName: string; startLine: number; endLine: number }>('SELECT name AS qualifiedName, start_line AS startLine, end_line AS endLine FROM json_keys WHERE file = ? ORDER BY start_line', clean);
    return { kind: 'file', path: clean, lang: file.lang, parseStatus: file.parse_status, symbols, ...(keys.length && { keys }), docs: linksByFile(db, [clean]).get(clean) ?? [], crowded: crowdedSymbols(db, clean).map(c => ({ name: c.target.slice(clean.length + 1), docs: c.docs.length })) };
  }
  const prefix = clean ? `${clean}/` : '';
  const rows = filesUnder(db, prefix);
  const folders = foldersUnder(options.untracked ?? [], clean);
  if (!rows.length && !folders.length) return undefined;
  const groups = new Map<string, { kind: 'dir' | 'file'; name: string; rows: typeof rows; folders: string[] }>();
  const group = (kind: 'dir' | 'file', name: string) => {
    const g = groups.get(`${kind}:${name}`) ?? { kind, name, rows: [], folders: [] };
    groups.set(`${kind}:${name}`, g);
    return g;
  };
  for (const f of rows) {
    const rest = f.path.slice(prefix.length);
    const slash = rest.indexOf('/');
    group(slash < 0 ? 'file' : 'dir', slash < 0 ? rest : rest.slice(0, slash)).rows.push(f);
  }
  // 바로 아래의 추적 해제 폴더는 따로 한 줄로, 더 깊은 것은 그 위 디렉터리 항목의 수에 넣는다
  const direct: string[] = [];
  for (const f of folders) {
    const rest = f.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash < 0) direct.push(f);
    else group('dir', rest.slice(0, slash)).folders.push(f);
  }
  // 얕게 읽으면 바로 아래 파일의 연결만 구한다 (하위 디렉터리는 항목마다 따로)
  const counted = options.shallow ? rows.filter(f => !f.path.slice(prefix.length).includes('/')) : rows;
  const byFile = linksByFile(db, counted.map(f => f.path));
  const byFolder = folderLinks(db, options.shallow ? direct : folders);
  const list: CodeEntry[] = [...groups.values()].map(g =>
    options.shallow && g.kind === 'dir'
      ? { kind: g.kind, path: prefix + g.name, name: g.name, files: g.rows.length, docs: 0, stale: 0, describable: 0, described: 0, about: [], pending: true }
      : { kind: g.kind, path: prefix + g.name, name: g.name, ...tally(g.rows, exclude, byFile, g.folders, byFolder) },
  );
  for (const f of direct) list.push({ kind: 'dir', path: f, name: f.slice(prefix.length), ...tally([], exclude, byFile, [f], byFolder), files: 0, untracked: true });
  list.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1));
  return { kind: 'dir', path: clean, entries: list, docs: clean ? (folderLinks(db, [clean]).get(clean) ?? []) : [] };
}
