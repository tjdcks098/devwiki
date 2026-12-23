import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { DevWikiError } from '../errors.ts';
import { isMap, parseYaml, updateFile, writeFileAtomic } from '../fsx.ts';
import { maxSerial, serialId } from '../ids.ts';
import type { WikiPaths } from '../paths.ts';
import { localDate } from '../time.ts';
import { coverToYaml, parseCover, TYPE_INFO, type CoverTarget, type IntentDoc } from './model.ts';
import { updateFrontmatter } from './parse.ts';
import { loadDocs, missingDoc } from './store.ts';

/**
 * 연결 제안 (DEC-102). AI가 문서의 연결 대상(covers)을 더하거나 뺀다.
 * 사람이 승인한 문서(승인이 필요한 종류의 accepted)는 사람이 승인할 때 반영하고, 나머지는 바로 반영한다.
 * 대기 중인 제안은 커밋되는 파일(link-proposals.yaml)에 두어 팀이 함께 본다.
 */
export interface LinkProposal {
  id: string;
  doc: string;
  add: string[];
  remove: string[];
  reason: string;
  at: string;
}

export interface LinkChangeInput {
  doc: string;
  add?: readonly string[];
  remove?: readonly string[];
  reason: string;
}

export interface CoverChange {
  doc: IntentDoc;
  add: CoverTarget[];
  remove: CoverTarget[];
  /** 이미 있어 더하지 않은 대상 */
  skipped: string[];
  next: CoverTarget[];
}

const PREFIX = 'LINK';

const nextProposalId = (items: readonly LinkProposal[]) => serialId(PREFIX, maxSerial(PREFIX, items.map(x => x.id)) + 1);
const isProposal = (p: unknown) => isMap(p) && Array.isArray(p['add']) && Array.isArray(p['remove']);

/**
 * 두 브랜치의 제안을 손으로 합치면 같은 번호가 둘일 수 있다. 그대로 두면 뒤의 것을 승인해도 앞의 것이 반영되므로 뒤의 것에 새 번호를 준다:
 * 이 번호는 대기하는 동안만 쓰고 비면 다시 쓰는 것이라 바꿔도 된다
 */
export function loadLinkProposals(file: string): LinkProposal[] {
  if (!existsSync(file)) return [];
  const items = (parseYaml(file, readFileSync(file, 'utf8'), data => Array.isArray(data) && data.every(isProposal)) ?? []) as LinkProposal[];
  for (const [i, item] of items.entries()) if (items.findIndex(x => x.id === item.id) < i) item.id = nextProposalId(items);
  return items;
}

function saveLinkProposals(file: string, items: readonly LinkProposal[], header: string): void {
  const comment = header.split('\n').map(line => `# ${line}`).join('\n') + '\n\n';
  writeFileAtomic(file, comment + (items.length ? stringify(items) : ''));
}

/** 사람이 승인해야 반영되는 문서인가: 승인이 필요한 종류이고 이미 승인된 것 */
export const needsLinkApproval = (doc: IntentDoc) => doc.status === 'accepted' && TYPE_INFO[doc.type].needsApproval;

function findDoc(paths: WikiPaths, id: string): IntentDoc {
  const loaded = loadDocs(paths);
  const doc = loaded.docs.find(d => d.id === id);
  if (!doc) {
    const missing = missingDoc(loaded, id);
    throw missing.key === 'intent.unreadable' ? missing : new DevWikiError('links.noDoc', { id });
  }
  if (doc.status === 'superseded' || doc.status === 'rejected' || doc.status === 'retired') throw new DevWikiError('links.retired', { id, status: doc.status });
  return doc;
}

/**
 * 지금 covers에 더하고 뺄 것을 정한다. 빼는 대상은 지금 covers에 있어야 하고, 이미 있는 대상은 더하지 않는다.
 * strict가 false면(승인 때 다시 계산) 그사이 없어진 대상은 오류 없이 건너뛴다.
 */
export function planCoverChange(doc: IntentDoc, add: readonly string[], remove: readonly string[], strict = true): CoverChange {
  const parse = (raw: string) => {
    const c = parseCover(raw);
    if (!c) throw new DevWikiError('links.badTarget', { target: raw });
    return c;
  };
  const have = new Set(doc.covers.map(c => c.key));
  const removing = remove.map(parse).filter(c => {
    if (have.has(c.key)) return true;
    if (strict) throw new DevWikiError('links.notCovered', { id: doc.id, target: c.key });
    return false;
  });
  const gone = new Set(removing.map(c => c.key));
  const skipped: string[] = [];
  const adding: CoverTarget[] = [];
  for (const c of add.map(parse)) {
    if ((have.has(c.key) && !gone.has(c.key)) || adding.some(x => x.key === c.key)) skipped.push(c.key);
    else adding.push(c);
  }
  const next = [...doc.covers.filter(c => !gone.has(c.key)), ...adding.filter(c => !have.has(c.key) || gone.has(c.key))];
  return { doc, add: adding, remove: removing, skipped, next };
}

/** 문서 파일의 covers를 바꾼다. 다른 frontmatter와 본문은 그대로 둔다 */
export function writeCovers(paths: WikiPaths, doc: IntentDoc, covers: readonly CoverTarget[]): void {
  const file = join(paths.root, doc.path);
  writeFileAtomic(file, updateFrontmatter(readFileSync(file, 'utf8'), { covers: covers.length ? covers.map(coverToYaml) : undefined }));
}

/** 연결 변경을 받는다. 승인된 문서면 제안으로 담고, 아니면 바로 반영한다 */
export function changeLinks(paths: WikiPaths, input: LinkChangeInput, now: Date, header: string): { change: CoverChange; proposal?: LinkProposal } {
  if (!input.reason.trim()) throw new DevWikiError('links.noReason');
  const doc = findDoc(paths, input.doc);
  const change = planCoverChange(doc, input.add ?? [], input.remove ?? []);
  if (!change.add.length && !change.remove.length) throw new DevWikiError('links.nothing', { id: doc.id });
  if (!needsLinkApproval(doc)) {
    writeCovers(paths, doc, change.next);
    return { change };
  }
  const proposal = updateFile(paths.linkProposals, () => {
    const items = loadLinkProposals(paths.linkProposals);
    const item: LinkProposal = {
      id: nextProposalId(items),
      doc: doc.id,
      add: change.add.map(c => c.key),
      remove: change.remove.map(c => c.key),
      reason: input.reason.trim(),
      at: localDate(now),
    };
    // 끊긴 연결은 사람이 승인할 때까지 세션마다 알려, 같은 제안이 되풀이해 온다
    const what = (p: LinkProposal) => JSON.stringify([p.doc, p.add.toSorted(), p.remove.toSorted()]);
    const waiting = items.find(p => what(p) === what(item));
    if (waiting) return waiting;
    saveLinkProposals(paths.linkProposals, [...items, item], header);
    return item;
  });
  return { change, proposal };
}

/** 대기 중인 제안을 꺼내 목록에서 뺀다 */
export function takeLinkProposal(paths: WikiPaths, id: string, header: string): LinkProposal {
  return updateFile(paths.linkProposals, () => {
    const items = loadLinkProposals(paths.linkProposals);
    const item = items.find(x => x.id === id);
    if (!item) throw new DevWikiError('links.noProposal', { id });
    saveLinkProposals(paths.linkProposals, items.filter(x => x !== item), header);
    return item;
  });
}

/** 승인할 때 지금 문서에 다시 맞춘 변경. 문서가 대체·거절됐으면 오류다 */
export function planAccept(paths: WikiPaths, item: LinkProposal): CoverChange {
  return planCoverChange(findDoc(paths, item.doc), item.add, item.remove, false);
}
