import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { readParsed, updateFile, writeFileAtomic } from '../fsx.ts';
import { createTranslator, LANGS } from '../i18n/index.ts';
import type { WikiPaths } from '../paths.ts';
import { localDate } from '../time.ts';
import { coverToYaml, parseCover, TYPE_INFO, type CoverTarget, type DocType } from './model.ts';
import { splitFrontmatter, updateFrontmatter } from './parse.ts';

/**
 * 승인 기준점 (DEC-095). 사람이 승인한 문서(비전·목표·비목표·결정·마일스톤)의 제목·본문·연결 대상(covers) 해시다.
 * 승인 뒤 파일이 직접 바뀌면(AI든 사람이든) 해시가 달라져 검토 탭에 올라간다. 커밋되는 파일이라 인덱스를 다시 만들어도 남는다.
 */
export interface ApprovalEntry {
  hash: string;
  /** 이 기준점을 잡은 날 */
  at: string;
  /** 해시 판. 없으면 covers를 넣기 전(제목·본문만)의 해시다 */
  v?: number;
}

export type Approvals = Record<string, ApprovalEntry>;

export interface ApprovalChange {
  docId: string;
  title: string;
  type: string;
  /** 기준점을 잡은 날 */
  approvedAt: string;
  /** 기준점의 제목·본문·covers. 인덱스를 다시 만든 뒤라 없으면 null (git 이력에서 봐야 한다). covers를 넣기 전에 담은 것은 covers가 없다 */
  before: ApprovedContent | null;
  after: ApprovedContent;
}

export interface ApprovedContent {
  title: string;
  body: string;
  covers?: string[];
  /** "코드와 무관함" 확인일. 이 칸을 넣기 전에 담은 기준점은 없다(그때는 확인일이 없었다) */
  codeless?: string | null;
}

interface DocRow {
  id: string;
  type: string;
  path: string;
  title: string | null;
  body: string;
  /** CoverTarget[] JSON */
  covers: string;
  codeless: string | null;
}

/**
 * 지금 해시 판: 2부터 covers가 들어간다 (연결을 바꾸는 것도 사람이 승인할 일이라서, DEC-102).
 * 3부터 "코드와 무관함" 확인일이 들어간다: 사람만 적는 칸이라, AI가 직접 적으면 바뀐 문서로 잡혀야 한다
 */
const HASH_VERSION = 3;

const SNAPSHOT = (id: string) => `approved_body:${id}`;
const APPROVAL_TYPES = (Object.keys(TYPE_INFO) as DocType[]).filter(type => TYPE_INFO[type].needsApproval);

// 프로그램이 승인 문서에 덧붙이는 기록 절(재확인·마일스톤 진행). 사람의 승인 대상이 아니라 비교에서 뺀다
const LOG_HEADINGS = new Set(LANGS.flatMap(lang => {
  const t = createTranslator(lang);
  return [t('reconfirm.logHeading'), t('milestone.logHeading')];
}));

/** 프로그램이 덧붙인 기록 절을 뺀 본문 */
export function withoutLogs(body: string): string {
  const out: string[] = [];
  let skipping = false;
  for (const line of body.replace(/\r\n/g, '\n').split('\n')) {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) skipping = LOG_HEADINGS.has(h[1]!);
    if (!skipping) out.push(line);
  }
  return out.join('\n').trim();
}

const coverKeys = (d: DocRow): string[] => (JSON.parse(d.covers) as { key: string }[]).map(c => c.key);

function hashOf(d: DocRow, version = HASH_VERSION): string {
  const base = `${d.title ?? ''}\n${withoutLogs(d.body)}`;
  let text = version >= 2 ? `${base}\n\ncovers:\n${[...coverKeys(d)].sort().join('\n')}` : base;
  if (version >= 3) text += `\n\ncodeless: ${d.codeless ?? ''}`;
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** 기준점과 지금 문서가 같은가. 기준점을 잡을 때의 해시 판으로 비교한다 */
const matches = (entry: ApprovalEntry, d: DocRow) => entry.hash === hashOf(d, entry.v ?? 1);
const entryFor = (d: DocRow, at: string): ApprovalEntry => ({ hash: hashOf(d), at, v: HASH_VERSION });

export function loadApprovals(file: string): Approvals {
  if (!existsSync(file)) return {};
  // 동기화마다 잠금 안에서 읽는다. 글자가 같으면 parse를 건너뛴다 (9KB에 6ms쯤 든다)
  return readParsed(file, 'approvals', text => {
    const data = parse(text) as unknown;
    return data && typeof data === 'object' ? (data as Approvals) : {};
  });
}

function saveApprovals(file: string, approvals: Approvals, header: string): void {
  const sorted = Object.fromEntries(Object.keys(approvals).sort().map(id => [id, approvals[id]!]));
  const comment = header.split('\n').map(line => `# ${line}`).join('\n') + '\n\n';
  writeFileAtomic(file, comment + (Object.keys(sorted).length ? stringify(sorted) : ''));
}

function approvedDocs(db: Db): DocRow[] {
  return db.all<DocRow>(
    `SELECT id, type, path, title, body, covers, codeless FROM intent_docs WHERE status = 'accepted' AND type IN (${APPROVAL_TYPES.map(() => '?').join(', ')})`,
    ...APPROVAL_TYPES,
  );
}

const contentOf = (d: DocRow): ApprovedContent => ({ title: d.title ?? '', body: d.body, covers: coverKeys(d), codeless: d.codeless });

function snapshot(db: Db, d: DocRow): void {
  db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', SNAPSHOT(d.id), JSON.stringify(contentOf(d)));
}

function snapshotOf(db: Db, id: string): ApprovedContent | null {
  const row = db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', SNAPSHOT(id));
  return row ? (JSON.parse(row.value) as ApprovedContent) : null;
}

export interface ApprovalCtx {
  db: Db;
  paths: WikiPaths;
  header: string;
}

/**
 * 인덱스의 승인 문서와 기준점을 맞춘다. 기준점이 없는 문서(새로 승인했거나 이 기능 전에 승인한 것)는 지금 내용으로 잡고,
 * 효력이 끝난 문서의 기준점은 지운다. 기준점과 같은 문서는 되돌리기에 쓸 본문을 인덱스에 남긴다.
 * 기준점과 다른 문서는 그대로 둔다 (사람이 확인하거나 되돌릴 때까지).
 * 옛 판(covers 없음)의 기준점이 지금 문서와 맞으면 새 판으로 다시 잡는다: 판이 바뀌었다고 모든 문서가 바뀐 것으로 오르지 않게.
 */
export function syncApprovals(ctx: ApprovalCtx, now: Date): void {
  const docs = approvedDocs(ctx.db);
  updateFile(ctx.paths.approvals, () => {
    const approvals = loadApprovals(ctx.paths.approvals);
    let changed = false;
    const live = new Set(docs.map(d => d.id));
    for (const id of Object.keys(approvals)) {
      if (live.has(id)) continue;
      delete approvals[id];
      changed = true;
    }
    for (const d of docs) {
      const entry = approvals[d.id];
      const same = !!entry && matches(entry, d);
      if (!entry || (same && (entry.v ?? 1) < HASH_VERSION)) {
        approvals[d.id] = entryFor(d, entry ? String(entry.at) : localDate(now));
        changed = true;
      }
      if (!entry || same) snapshot(ctx.db, d);
    }
    if (changed) saveApprovals(ctx.paths.approvals, approvals, ctx.header);
  });
}

/** 승인 뒤 제목·본문·covers가 바뀐 문서 */
export function approvalChanges(ctx: ApprovalCtx): ApprovalChange[] {
  const approvals = loadApprovals(ctx.paths.approvals);
  return approvedDocs(ctx.db)
    .filter(d => approvals[d.id] && !matches(approvals[d.id]!, d))
    .map(d => ({ docId: d.id, title: d.title ?? d.id, type: d.type, approvedAt: String(approvals[d.id]!.at), before: snapshotOf(ctx.db, d.id), after: contentOf(d) }))
    .sort((a, b) => a.docId.localeCompare(b.docId, undefined, { numeric: true }));
}

function changedDoc(ctx: ApprovalCtx, id: string): DocRow {
  const d = approvedDocs(ctx.db).find(x => x.id === id);
  const entry = loadApprovals(ctx.paths.approvals)[id];
  if (!d || !entry || matches(entry, d)) throw new DevWikiError('approvals.notChanged', { id });
  return d;
}

/** 승인 뒤 직접 바뀌어 사람의 확인을 기다리는 문서인가 */
export function hasApprovalChange(ctx: ApprovalCtx, id: string): boolean {
  const d = approvedDocs(ctx.db).find(x => x.id === id);
  const entry = loadApprovals(ctx.paths.approvals)[id];
  return !!d && !!entry && !matches(entry, d);
}

/**
 * 기준점과 같던 문서를 프로그램이 사람의 승인을 받아 고친 뒤 기준점을 옮긴다 (연결 제안 승인).
 * 파일을 고친 뒤 인덱스를 동기화하고 나서 부른다
 */
export function rebaseApproval(ctx: ApprovalCtx, id: string, now: Date): void {
  const d = approvedDocs(ctx.db).find(x => x.id === id);
  if (!d) return;
  updateFile(ctx.paths.approvals, () => {
    const approvals = loadApprovals(ctx.paths.approvals);
    approvals[id] = entryFor(d, localDate(now));
    saveApprovals(ctx.paths.approvals, approvals, ctx.header);
  });
  snapshot(ctx.db, d);
}

/** 사람이 바뀐 내용을 받아들인다: 지금 내용이 새 기준점이 된다 */
export function confirmApprovalChange(ctx: ApprovalCtx, id: string, now: Date): void {
  const d = changedDoc(ctx, id);
  updateFile(ctx.paths.approvals, () => {
    const approvals = loadApprovals(ctx.paths.approvals);
    approvals[id] = entryFor(d, localDate(now));
    saveApprovals(ctx.paths.approvals, approvals, ctx.header);
  });
  snapshot(ctx.db, d);
}

/**
 * 사람이 바뀐 내용을 되돌린다: 파일의 제목·본문·covers를 기준점 때로 다시 쓴다. frontmatter의 다른 값(상태·확인일)은 지금 것을 둔다.
 * covers를 넣기 전에 담은 기준점이면 covers는 지금 것을 둔다.
 * 기준점 뒤에 프로그램이 덧붙인 기록 줄도 함께 사라진다(허용하는 한계).
 */
export function revertApprovalChange(ctx: ApprovalCtx, id: string): void {
  const d = changedDoc(ctx, id);
  const before = snapshotOf(ctx.db, id);
  if (!before) throw new DevWikiError('approvals.noSnapshot', { id });
  const file = join(ctx.paths.root, d.path);
  const { frontmatter } = splitFrontmatter(readFileSync(file, 'utf8'));
  const covers = before.covers && (JSON.parse(d.covers) as CoverTarget[]).length + before.covers.length > 0
    ? { covers: before.covers.length ? before.covers.flatMap(raw => parseCover(raw) ?? []).map(coverToYaml) : undefined }
    : {};
  // 확인일을 담기 전의 기준점이면 그때는 확인일이 없었다
  const codeless = { codeless_confirmed: before.codeless ?? undefined };
  writeFileAtomic(file, updateFrontmatter(`---\n${frontmatter ?? ''}\n---\n\n${before.body}\n`, { title: before.title || undefined, ...covers, ...codeless }));
}

/** 기준점을 지운다. 다음 동기화에서 지금 내용으로 다시 잡힌다 (제안을 승인해 내용이 바뀔 때) */
export function forgetApprovals(ctx: ApprovalCtx, ids: readonly string[]): void {
  updateFile(ctx.paths.approvals, () => {
    const approvals = loadApprovals(ctx.paths.approvals);
    const present = ids.filter(id => id in approvals);
    for (const id of present) delete approvals[id];
    if (present.length) saveApprovals(ctx.paths.approvals, approvals, ctx.header);
  });
}
