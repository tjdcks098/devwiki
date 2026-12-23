import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { updateFile, writeFileAtomic } from '../fsx.ts';
import { dirname, join } from 'node:path';
import { DevWikiError } from '../errors.ts';
import { toRepoRelative, type WikiPaths } from '../paths.ts';
import { localDate } from '../time.ts';
import { ALIAS_TYPES, cleanAliases, coverToYaml, DOC_TYPES, MILESTONE_PROGRESS, parseCover, TYPE_INFO, type DocType, type MilestoneProgress, type Strength } from './model.ts';
import { renderNewDoc, updateFrontmatter } from './parse.ts';
import { acceptedPath, docFileIds, loadDocs, missingDoc, nextId, proposalPath } from './store.ts';

export interface DocInput {
  type: DocType;
  title: string;
  body?: string;
  /** 문자열(경로·glob·'path#Name') 또는 { symbol } */
  covers?: readonly unknown[];
  supersedes?: string;
  strength?: Strength;
  /**
   * 미결 결정으로 기록한다 (결정만 가능). 승인 없이 docs/에 바로 쓴다.
   * "미뤘다"는 사실을 적는 데 승인을 요구하면 아무도 적지 않기 때문이다 (PLAN.md §12.2).
   */
  open?: boolean;
  /** 목차 트리의 상위 주제 ID (주제 페이지만) */
  parent?: string;
  /** 검색용 별칭 (주제·자료만, ALIAS_TYPES) */
  aliases?: readonly string[];
  /** 마일스톤만: 로드맵 순서, 목표 날짜(YYYY-MM-DD), 처음 진행 (기본 planned, 완료는 사람이 확정하므로 done·review는 받지 않는다) */
  order?: number;
  due?: string;
  progress?: MilestoneProgress;
  /** 초기 적재 작업이 만든 제안이면 'bootstrap'. 제안함에 출처 태그로 보인다 (DEC-087) */
  origin?: 'bootstrap';
}

export interface WrittenDoc {
  id: string;
  /** 루트 기준 '/' 표기 */
  path: string;
  status: 'proposed' | 'accepted' | 'open';
}

/**
 * 의도 문서를 만든다. 승인이 필요한 종류(비전·목표·비목표·결정)는 proposals/에 제안으로,
 * 나머지(스펙·용어·메모)와 미결 결정은 docs/에 바로 기록한다 (PLAN.md §3 "의도 문서 승인", §12.2).
 */
export function createDoc(paths: WikiPaths, input: DocInput, now: Date): WrittenDoc {
  if (!DOC_TYPES.includes(input.type)) throw new DevWikiError('intent.badType', { type: String(input.type), types: DOC_TYPES.join(', ') });
  if (input.open && input.type !== 'decision') throw new DevWikiError('intent.openDecisionOnly');
  const isMilestone = input.type === 'milestone';
  if (!isMilestone && (input.order !== undefined || input.due !== undefined || input.progress !== undefined)) throw new DevWikiError('intent.milestoneOnly');
  if (input.due !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(input.due)) throw new DevWikiError('intent.badDue', { value: input.due });
  if (input.progress !== undefined && (!MILESTONE_PROGRESS.includes(input.progress) || input.progress === 'done' || input.progress === 'review')) {
    throw new DevWikiError('intent.badProgress', { value: String(input.progress) });
  }
  // 제목은 한 줄이다: 줄바꿈이 들어오면 머리(# 제목)가 본문으로 갈라진다
  const title = input.title?.replace(/\s+/g, ' ').trim();
  if (!title) throw new DevWikiError('intent.titleRequired');
  const aliases = cleanAliases(input.aliases ?? []);
  if (aliases.length && !ALIAS_TYPES.includes(input.type)) throw new DevWikiError('intent.aliasesNotForType', { id: input.type, types: ALIAS_TYPES.join(', ') });
  const covers = (input.covers ?? []).map(raw => {
    const cover = parseCover(raw);
    if (!cover) throw new DevWikiError('intent.badCover', { value: JSON.stringify(raw) });
    return cover;
  });

  // 두 세션이 동시에 써도 같은 ID를 받지 않게, ID를 정하고 파일을 쓰기까지 잠근다
  return updateFile(paths.proposals, () => {
    const loaded = loadDocs(paths);
    const { docs } = loaded;
    const replaced = input.supersedes ? docs.find(d => d.id === input.supersedes) : undefined;
    if (input.supersedes && !replaced) throw missingDoc(loaded, input.supersedes);
    // 승인이 필요 없는 문서는 쓰는 순간 대체를 반영하므로, 승인이 필요한 문서(결정 등)를 사람 승인 없이 밀어내지 못하게 한다
    if (replaced && !TYPE_INFO[input.type].needsApproval && !input.open && TYPE_INFO[replaced.type].needsApproval) {
      throw new DevWikiError('intent.supersedeNeedsApproval', { id: replaced.id, type: input.type });
    }
    // 비전은 하나다. 승인된 비전이 있으면 새 제안은 그 개정이 되고, 승인하면 VISION의 본문을 바꾼다 (DEC-094)
    const pendingVision = input.type === 'vision' ? docs.find(d => d.type === 'vision' && d.status === 'proposed') : undefined;
    if (pendingVision) throw new DevWikiError('intent.visionPending', { id: pendingVision.id });
    const supersedes = input.supersedes ?? (input.type === 'vision' ? docs.find(d => d.type === 'vision' && d.status === 'accepted')?.id : undefined);
    // 지금 비전의 머리가 깨졌으면 비전이 없는 줄 알고 같은 번호로 또 만든다. 고치고 나면 새 제안이 겹친 번호로 빠진다
    const unread = input.type === 'vision' && !supersedes ? missingDoc(loaded, TYPE_INFO.vision.prefix) : undefined;
    if (unread?.key === 'intent.unreadable') throw unread;

    const info = TYPE_INFO[input.type];
    const id = nextId(input.type, docs, docFileIds(paths));
    const status: WrittenDoc['status'] = input.open ? 'open' : info.needsApproval ? 'proposed' : 'accepted';
    const today = localDate(now);
    const file = status === 'proposed' ? proposalPath(paths, id) : acceptedPath(paths, input.type, id);
    if (existsSync(file)) throw new DevWikiError('intent.targetExists', { path: toRepoRelative(paths.root, file) });

    const dateField = { proposed: 'proposed_at', open: 'deferred_at', accepted: 'created_at' }[status];
    const content = renderNewDoc(
      {
        id,
        type: input.type,
        status,
        title,
        parent: input.type === 'topic' ? input.parent : undefined,
        aliases: aliases.length ? aliases : undefined,
        order: isMilestone ? input.order : undefined,
        due: isMilestone ? input.due : undefined,
        progress: isMilestone ? (input.progress ?? 'planned') : undefined,
        covers: covers.length ? covers.map(coverToYaml) : undefined,
        supersedes,
        origin: input.origin,
        strength: info.lifecycle && status !== 'open' ? (input.strength ?? 'should') : undefined,
        [dateField]: today,
      },
      `# ${title}\n\n${input.body?.trim() ?? ''}`,
    );
    mkdirSync(dirname(file), { recursive: true });
    writeFileAtomic(file, content);
    // 승인이 필요 없는 문서(노트·스펙 등)는 쓰는 순간 효력이 생기므로, 대체도 바로 반영한다
    if (status === 'accepted' && supersedes) markSuperseded(paths, supersedes, id);
    return { id, path: toRepoRelative(paths.root, file), status };

  });
}

/** 대체된 문서의 상태를 superseded로 바꾸고 대체한 문서를 적는다 */
function markSuperseded(paths: WikiPaths, oldId: string, newId: string): void {
  const old = loadDocs(paths).docs.find(d => d.id === oldId);
  if (!old) return;
  const oldFile = join(paths.root, old.path);
  writeFileAtomic(oldFile, updateFrontmatter(readFileSync(oldFile, 'utf8'), { status: 'superseded', superseded_by: newId }));
}

function findProposal(paths: WikiPaths, id: string) {
  const loaded = loadDocs(paths);
  const doc = loaded.docs.find(d => d.id === id);
  if (!doc) throw missingDoc(loaded, id);
  // 대체할 문서의 머리가 깨졌으면 대체 표시를 적을 수 없다. 지나치면 그 파일을 고친 뒤 두 결정이 모두 유효해진다
  const old = doc.supersedes && !loaded.docs.some(d => d.id === doc.supersedes) ? missingDoc(loaded, doc.supersedes) : undefined;
  if (old?.key === 'intent.unreadable') throw old;
  if (doc.status !== 'proposed') throw new DevWikiError('intent.notProposed', { id, status: doc.status });
  return doc;
}

/**
 * 제안을 승인한다: 상태를 바꾸고 docs/로 옮긴다. 수명 관리 대상이면 결정일·확인일을 오늘로 기록한다.
 * supersedes가 있으면 대체된 문서를 superseded로 바꾼다.
 */
export function acceptProposal(paths: WikiPaths, id: string, now: Date): WrittenDoc {
  const doc = findProposal(paths, id);
  const today = localDate(now);
  if (doc.type === 'vision' && doc.id !== TYPE_INFO.vision.prefix) return acceptVisionRevision(paths, doc, today);
  const from = join(paths.root, doc.path);
  const to = acceptedPath(paths, doc.type, doc.id);
  if (existsSync(to) && to !== from) throw new DevWikiError('intent.targetExists', { path: toRepoRelative(paths.root, to) });

  const lifecycle = TYPE_INFO[doc.type].lifecycle;
  const updated = updateFrontmatter(readFileSync(from, 'utf8'), {
    status: 'accepted',
    accepted_at: today,
    decided_at: lifecycle ? (doc.decidedAt ?? today) : undefined,
    last_confirmed: lifecycle ? today : undefined,
    // "코드와 무관함" 확인은 승인된 문서에 사람이 버튼으로만 적는다. 제안 파일은 AI가 고칠 수 있어 적힌 것을 믿지 않는다
    codeless_confirmed: undefined,
  });
  mkdirSync(dirname(to), { recursive: true });
  writeFileAtomic(to, updated);
  if (to !== from) unlinkSync(from);

  if (doc.supersedes) markSuperseded(paths, doc.supersedes, doc.id);
  return { id, path: toRepoRelative(paths.root, to), status: 'accepted' };
}

/**
 * 비전 개정을 승인한다: 제안 본문으로 docs/vision.md를 바꾸고 ID는 VISION 그대로 둔다([[VISION]] 링크 유지).
 * 옛 글은 git 이력에 남고, 제안 파일은 VISION에 합쳐진 것(superseded)으로 proposals/에 남아 번호가 다시 쓰이지 않는다.
 */
function acceptVisionRevision(paths: WikiPaths, doc: { id: string; path: string }, today: string): WrittenDoc {
  const id = TYPE_INFO.vision.prefix;
  const from = join(paths.root, doc.path);
  const text = readFileSync(from, 'utf8');
  const to = acceptedPath(paths, 'vision', id);
  mkdirSync(dirname(to), { recursive: true });
  writeFileAtomic(to, updateFrontmatter(text, { id, status: 'accepted', accepted_at: today, supersedes: undefined, revision: doc.id }));
  writeFileAtomic(from, updateFrontmatter(text, { status: 'superseded', superseded_by: id }));
  return { id, path: toRepoRelative(paths.root, to), status: 'accepted' };
}

/** 제안을 거절한다. 이유는 필수이고, 제안 파일은 이력으로 proposals/에 남긴다. */
export function rejectProposal(paths: WikiPaths, id: string, reason: string, now: Date): void {
  if (!reason.trim()) throw new DevWikiError('intent.reasonRequired');
  const doc = findProposal(paths, id);
  const file = join(paths.root, doc.path);
  writeFileAtomic(file, updateFrontmatter(readFileSync(file, 'utf8'), { status: 'rejected', rejected_reason: reason.trim(), rejected_at: localDate(now) }));
}
