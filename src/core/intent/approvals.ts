import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { updateFile, writeFileAtomic } from '../fsx.ts';
import { createTranslator, LANGS } from '../i18n/index.ts';
import type { WikiPaths } from '../paths.ts';
import { localDate } from '../time.ts';
import { TYPE_INFO, type DocType } from './model.ts';
import { splitFrontmatter, updateFrontmatter } from './parse.ts';

/**
 * 승인 기준점 (DEC-095). 사람이 승인한 문서(비전·목표·비목표·결정·마일스톤)의 제목·본문 해시다.
 * 승인 뒤 파일이 직접 바뀌면(AI든 사람이든) 해시가 달라져 검토 탭에 올라간다. 커밋되는 파일이라 인덱스를 다시 만들어도 남는다.
 */
export interface ApprovalEntry {
  hash: string;
  /** 이 기준점을 잡은 날 */
  at: string;
}

export type Approvals = Record<string, ApprovalEntry>;

export interface ApprovalChange {
  docId: string;
  title: string;
  type: string;
  /** 기준점을 잡은 날 */
  approvedAt: string;
  /** 기준점의 제목·본문. 인덱스를 다시 만든 뒤라 없으면 null (git 이력에서 봐야 한다) */
  before: { title: string; body: string } | null;
  after: { title: string; body: string };
}

interface DocRow {
  id: string;
  type: string;
  path: string;
  title: string | null;
  body: string;
}

const SNAPSHOT = (id: string) => `approved_body:${id}`;
const APPROVAL_TYPES = (Object.keys(TYPE_INFO) as DocType[]).filter(type => TYPE_INFO[type].needsApproval);

// 프로그램이 승인 문서에 덧붙이는 기록 절(재확인·마일스톤 진행). 사람의 승인 대상이 아니라 비교에서 뺀다
const LOG_HEADINGS = new Set(LANGS.flatMap(lang => {
  const t = createTranslator(lang);
  return [t('reconfirm.logHeading'), t('milestone.logHeading')];
}));

function withoutLogs(body: string): string {
  const out: string[] = [];
  let skipping = false;
  for (const line of body.replace(/\r\n/g, '\n').split('\n')) {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) skipping = LOG_HEADINGS.has(h[1]!);
    if (!skipping) out.push(line);
  }
  return out.join('\n').trim();
}

function hashOf(title: string, body: string): string {
  return createHash('sha256').update(`${title}\n${withoutLogs(body)}`).digest('hex').slice(0, 16);
}

export function loadApprovals(file: string): Approvals {
  if (!existsSync(file)) return {};
  const data = parse(readFileSync(file, 'utf8')) as unknown;
  return data && typeof data === 'object' ? (data as Approvals) : {};
}

function saveApprovals(file: string, approvals: Approvals, header: string): void {
  const sorted = Object.fromEntries(Object.keys(approvals).sort().map(id => [id, approvals[id]!]));
  const comment = header.split('\n').map(line => `# ${line}`).join('\n') + '\n\n';
  writeFileAtomic(file, comment + (Object.keys(sorted).length ? stringify(sorted) : ''));
}

function approvedDocs(db: Db): DocRow[] {
  return db.all<DocRow>(
    `SELECT id, type, path, title, body FROM intent_docs WHERE status = 'accepted' AND type IN (${APPROVAL_TYPES.map(() => '?').join(', ')})`,
    ...APPROVAL_TYPES,
  );
}

function snapshot(db: Db, d: DocRow): void {
  db.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', SNAPSHOT(d.id), JSON.stringify({ title: d.title ?? '', body: d.body }));
}

function snapshotOf(db: Db, id: string): { title: string; body: string } | null {
  const row = db.get<{ value: string }>('SELECT value FROM meta WHERE key = ?', SNAPSHOT(id));
  return row ? (JSON.parse(row.value) as { title: string; body: string }) : null;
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
      const hash = hashOf(d.title ?? '', d.body);
      const entry = approvals[d.id];
      if (!entry) {
        approvals[d.id] = { hash, at: localDate(now) };
        changed = true;
      }
      if (!entry || entry.hash === hash) snapshot(ctx.db, d);
    }
    if (changed) saveApprovals(ctx.paths.approvals, approvals, ctx.header);
  });
}

/** 승인 뒤 제목·본문이 바뀐 문서 */
export function approvalChanges(ctx: ApprovalCtx): ApprovalChange[] {
  const approvals = loadApprovals(ctx.paths.approvals);
  return approvedDocs(ctx.db)
    .filter(d => approvals[d.id] && approvals[d.id]!.hash !== hashOf(d.title ?? '', d.body))
    .map(d => ({ docId: d.id, title: d.title ?? d.id, type: d.type, approvedAt: String(approvals[d.id]!.at), before: snapshotOf(ctx.db, d.id), after: { title: d.title ?? '', body: d.body } }))
    .sort((a, b) => a.docId.localeCompare(b.docId, undefined, { numeric: true }));
}

function changedDoc(ctx: ApprovalCtx, id: string): DocRow {
  const d = approvedDocs(ctx.db).find(x => x.id === id);
  const entry = loadApprovals(ctx.paths.approvals)[id];
  if (!d || !entry || entry.hash === hashOf(d.title ?? '', d.body)) throw new DevWikiError('approvals.notChanged', { id });
  return d;
}

/** 사람이 바뀐 내용을 받아들인다: 지금 내용이 새 기준점이 된다 */
export function confirmApprovalChange(ctx: ApprovalCtx, id: string, now: Date): void {
  const d = changedDoc(ctx, id);
  updateFile(ctx.paths.approvals, () => {
    const approvals = loadApprovals(ctx.paths.approvals);
    approvals[id] = { hash: hashOf(d.title ?? '', d.body), at: localDate(now) };
    saveApprovals(ctx.paths.approvals, approvals, ctx.header);
  });
  snapshot(ctx.db, d);
}

/**
 * 사람이 바뀐 내용을 되돌린다: 파일의 제목·본문을 기준점 때로 다시 쓴다. frontmatter의 다른 값(상태·확인일)은 지금 것을 둔다.
 * 기준점 뒤에 프로그램이 덧붙인 기록 줄도 함께 사라진다(허용하는 한계).
 */
export function revertApprovalChange(ctx: ApprovalCtx, id: string): void {
  const d = changedDoc(ctx, id);
  const before = snapshotOf(ctx.db, id);
  if (!before) throw new DevWikiError('approvals.noSnapshot', { id });
  const file = join(ctx.paths.root, d.path);
  const { frontmatter } = splitFrontmatter(readFileSync(file, 'utf8'));
  writeFileAtomic(file, updateFrontmatter(`---\n${frontmatter ?? ''}\n---\n\n${before.body}\n`, { title: before.title || undefined }));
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
