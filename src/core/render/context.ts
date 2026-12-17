import { matchesPattern } from '../code/files.ts';
import type { Db } from '../db/adapter.ts';
import type { Translate } from '../i18n/index.ts';
import { clipText, section } from './text.ts';

interface LinkRow {
  doc_id: string;
  target_kind: 'file' | 'glob' | 'symbol';
  target: string;
  state: 'ok' | 'stale' | 'broken';
}

interface DocRow {
  id: string;
  title: string;
  body: string;
  strength: string | null;
  decided_at: string | null;
  last_confirmed: string | null;
}

export interface FileContext {
  /** 연결된 문서가 없으면 null */
  text: string | null;
  docIds: string[];
}

/** 연결 대상이 이 파일에 해당하는지. 심볼 연결은 그 심볼이 있는 파일에 해당한다. */
function coversPath(link: LinkRow, path: string): boolean {
  switch (link.target_kind) {
    case 'file':
      return link.target === path;
    case 'glob':
      return matchesPattern(path, link.target);
    case 'symbol':
      return link.target.split('#')[0] === path;
  }
}

/**
 * 파일들에 연결된 결정·스펙. 편집 전에 주입한다 (PLAN.md §5.3, §7.1).
 * 결정·이유·기각된 대안 절을 보여준다. 기각된 대안은 AI가 이미 버린 방안을 다시 꺼내지 않게 하기 위해 넣는다.
 * DB만 읽는다 (hook 지연을 작게 유지하기 위해 Markdown을 다시 읽지 않는다).
 */
export function renderFileContext(db: Db, t: Translate, paths: readonly string[]): FileContext {
  const links = db.all<LinkRow>("SELECT doc_id, target_kind, target, state FROM links WHERE state != 'broken'");
  const byDoc = new Map<string, { files: Set<string>; stale: Set<string> }>();
  for (const path of paths) {
    for (const link of links) {
      if (!coversPath(link, path)) continue;
      const entry = byDoc.get(link.doc_id) ?? { files: new Set(), stale: new Set() };
      entry.files.add(path);
      if (link.state === 'stale') entry.stale.add(link.target);
      byDoc.set(link.doc_id, entry);
    }
  }
  if (byDoc.size === 0) return { text: null, docIds: [] };

  const ids = [...byDoc.keys()];
  const docs = db.all<DocRow>(
    `SELECT id, title, body, strength, decided_at, last_confirmed FROM intent_docs
     WHERE status = 'accepted' AND id IN (${ids.map(() => '?').join(', ')})
     ORDER BY strength = 'must' DESC, id`,
    ...ids,
  );

  const lines = [`# ${t('context.title')}`, '', t('brief.rule')];
  for (const d of docs) {
    const entry = byDoc.get(d.id)!;
    const meta = [
      d.strength ?? 'should',
      d.decided_at && t('context.decided', { date: d.decided_at }),
      d.last_confirmed && t('context.confirmed', { date: d.last_confirmed }),
    ].filter(Boolean).join(' · ');
    lines.push('', `## ${d.id} [${meta}] ${d.title}`, `${t('context.appliesTo')}: ${[...entry.files].join(', ')}`);
    const decision = section(d.body, 'decision');
    const reason = section(d.body, 'reason');
    const rejected = section(d.body, 'rejected');
    if (decision) lines.push(`${t('context.decision')}: ${clipText(decision, 500)}`);
    else lines.push(clipText(d.body.replace(/^#.*$/m, ''), 500));
    if (reason) lines.push(`${t('context.reason')}: ${clipText(reason, 300)}`);
    if (rejected) lines.push(`${t('context.rejected')}: ${clipText(rejected, 300)}`);
    for (const target of entry.stale) lines.push(`⚠ ${t('context.stale', { target })}`);
  }
  return { text: lines.join('\n'), docIds: docs.map(d => d.id) };
}
