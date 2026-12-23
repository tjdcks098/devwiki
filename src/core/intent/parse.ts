import { Document, parseDocument } from 'yaml';
import { sha1 } from '../code/extract.ts';
import type { MessageKey, MessageParams } from '../i18n/index.ts';
import { withoutEndSlash } from '../paths.ts';
import {
  ALIAS_TYPES, CODELESS_TYPES,
  cleanAliases,
  DOC_STATUSES,
  DOC_TYPES,
  ENDED_STATUSES,
  IMPLEMENTATIONS,
  MILESTONE_PROGRESS,
  TYPE_INFO,
  parseCover,
  type Applicability,
  type DocStatus,
  type DocType,
  type Implementation,
  type MilestoneInfo,
  type MilestoneProgress,
  type IntentDoc,
  type Strength,
} from './model.ts';

export interface DocWarning {
  path: string;
  key: MessageKey;
  params: MessageParams;
}

// Windows 편집기(메모장 등)가 붙이는 BOM이 앞에 있어도 frontmatter로 본다. 없으면 문서가 조용히 색인에서 빠진다
const FRONTMATTER = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function splitFrontmatter(text: string): { frontmatter: string | null; body: string } {
  const m = FRONTMATTER.exec(text);
  if (!m) return { frontmatter: null, body: text };
  return { frontmatter: m[1] ?? '', body: text.slice(m[0].length) };
}

export interface ParseResult {
  /** id나 type이 없으면 색인할 수 없어 undefined다 */
  doc: IntentDoc | undefined;
  warnings: DocWarning[];
}

/** 문서를 색인에서 빠지게 한 경고인가 (parseIntentDoc이 doc 없이 돌려준 경우) */
export const isUnreadable = (w: DocWarning): boolean =>
  w.key === 'intent.warn.noFrontmatter' || w.key === 'intent.warn.badFrontmatter' ||
  ((w.key === 'intent.warn.missingField' || w.key === 'intent.warn.badValue') && (w.params['field'] === 'id' || w.params['field'] === 'type'));

/**
 * 의도 문서 하나를 읽는다. 필수 필드가 빠져도 오류가 아니라 경고다 (PLAN.md §3 "문서 템플릿").
 * 사람이 손으로 쓴 문서도 최대한 받아들이기 위해서다.
 */
export function parseIntentDoc(path: string, text: string): ParseResult {
  const warnings: DocWarning[] = [];
  const warn = (key: MessageKey, params: MessageParams = {}) => warnings.push({ path, key, params: { path, ...params } });

  const { frontmatter, body } = splitFrontmatter(text);
  if (frontmatter === null) {
    warn('intent.warn.noFrontmatter');
    return { doc: undefined, warnings };
  }
  const parsed = parseDocument(frontmatter);
  const data = parsed.errors.length === 0 ? (parsed.toJS() as unknown) : undefined;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    warn('intent.warn.badFrontmatter', { detail: parsed.errors[0]?.message ?? '' });
    return { doc: undefined, warnings };
  }
  const fm = data as Record<string, unknown>;
  const str = (key: string): string | null => (typeof fm[key] === 'string' && fm[key] !== '' ? (fm[key] as string) : null);

  const id = str('id');
  const type = str('type');
  if (!id) warn('intent.warn.missingField', { field: 'id' });
  if (!type) warn('intent.warn.missingField', { field: 'type' });
  else if (!DOC_TYPES.includes(type as DocType)) warn('intent.warn.badValue', { field: 'type', value: type, allowed: DOC_TYPES.join(', ') });
  if (!id || !type || !DOC_TYPES.includes(type as DocType)) return { doc: undefined, warnings };
  const docType = type as DocType;
  const info = TYPE_INFO[docType];

  if (docType === 'vision' ? !new RegExp(`^${info.prefix}(-\\d+)?$`).test(id) : !id.startsWith(`${info.prefix}-`)) warn('intent.warn.idPrefix', { id, prefix: info.prefix });

  let status = str('status') as DocStatus | null;
  if (!status) {
    // 승인이 필요 없는 문서(주제 페이지, 메모 등)는 AI가 바로 쓰므로 status가 없으면 그대로 유효한 문서로 본다.
    if (info.needsApproval) warn('intent.warn.missingField', { field: 'status' });
    status = 'accepted';
  } else if (!DOC_STATUSES.includes(status)) {
    warn('intent.warn.badValue', { field: 'status', value: status, allowed: DOC_STATUSES.join(', ') });
    status = 'accepted';
  }

  const covers = [];
  if (fm['covers'] === undefined) {
    // 대체·거절된 문서는 효력이 없어 코드를 걸지 따질 이유가 없다. 코드와 무관한 유효 문서는 covers: []로 적어 경고를 끈다.
    if (info.expectsCovers && !ENDED_STATUSES.includes(status)) warn('intent.warn.missingField', { field: 'covers' });
  } else if (!Array.isArray(fm['covers'])) {
    warn('intent.warn.badCover', { value: JSON.stringify(fm['covers']) });
  } else {
    for (const raw of fm['covers']) {
      const cover = parseCover(raw);
      if (cover) covers.push(cover);
      else warn('intent.warn.badCover', { value: JSON.stringify(raw) });
    }
  }

  const strengthRaw = str('strength');
  let strength: Strength | null = null;
  if (strengthRaw === 'must' || strengthRaw === 'should') strength = strengthRaw;
  else if (strengthRaw) warn('intent.warn.badValue', { field: 'strength', value: strengthRaw, allowed: 'must, should' });

  // 종류에 맞지 않는 필드는 읽지 않고 경고한다. 엉뚱한 문서가 목차에 끼거나 구현 상태를 갖지 않게 하기 위해서다.
  const onlyFor = (key: string, allowed: DocType): string | null => {
    const v = str(key);
    if (v && docType !== allowed) {
      warn('intent.warn.notForType', { field: key, type: allowed });
      return null;
    }
    return v;
  };
  const parent = onlyFor('parent', 'topic');
  let aliases: string[] = [];
  if (fm['aliases'] !== undefined) {
    const raw = fm['aliases'];
    if (!ALIAS_TYPES.includes(docType)) warn('intent.warn.notForType', { field: 'aliases', type: ALIAS_TYPES.join(', ') });
    else if (!Array.isArray(raw) || raw.some(a => typeof a !== 'string')) warn('intent.warn.badValue', { field: 'aliases', value: JSON.stringify(raw), allowed: '[alias, …]' });
    else aliases = cleanAliases(raw);
  }
  const implRaw = onlyFor('implementation', 'decision');
  let implementation: Implementation | null = null;
  if (implRaw && IMPLEMENTATIONS.includes(implRaw as Implementation)) implementation = implRaw as Implementation;
  else if (implRaw) warn('intent.warn.badValue', { field: 'implementation', value: implRaw, allowed: IMPLEMENTATIONS.join(', ') });

  const date = (key: string): string | null => {
    const v = str(key);
    if (v && !DATE.test(v)) warn('intent.warn.badDate', { field: key, value: v });
    return v;
  };

  const applicability: Applicability[] = [];
  if (fm['applicability'] !== undefined) {
    const raw = fm['applicability'];
    if (!info.lifecycle) warn('intent.warn.notForType', { field: 'applicability', type: 'decision' });
    else if (!Array.isArray(raw)) warn('intent.warn.badValue', { field: 'applicability', value: String(raw), allowed: '[{ area, applies, reason }]' });
    else for (const e of raw as unknown[]) {
      const r = e && typeof e === 'object' ? (e as Record<string, unknown>) : {};
      if (typeof r['area'] !== 'string' || typeof r['applies'] !== 'boolean') {
        warn('intent.warn.badValue', { field: 'applicability', value: JSON.stringify(e), allowed: '{ area, applies, reason }' });
        continue;
      }
      const at = typeof r['at'] === 'string' ? r['at'] : r['at'] instanceof Date ? r['at'].toISOString().slice(0, 10) : null;
      applicability.push({ area: withoutEndSlash(r['area']), applies: r['applies'], reason: typeof r['reason'] === 'string' ? r['reason'] : '', at });
    }
  }

  let codelessConfirmed: string | null = null;
  if (fm['codeless_confirmed'] !== undefined) {
    if (!CODELESS_TYPES.includes(docType)) warn('intent.warn.notForType', { field: 'codeless_confirmed', type: CODELESS_TYPES.join(', ') });
    else codelessConfirmed = date('codeless_confirmed');
  }

  let milestone: MilestoneInfo | null = null;
  if (docType === 'milestone') {
    const orderRaw = fm['order'];
    let order: number | null = null;
    if (typeof orderRaw === 'number' && Number.isFinite(orderRaw)) order = orderRaw;
    else if (orderRaw !== undefined && orderRaw !== null) warn('intent.warn.badValue', { field: 'order', value: String(orderRaw), allowed: '1, 2, 3…' });
    let progress = (str('progress') ?? 'planned') as MilestoneProgress;
    if (!MILESTONE_PROGRESS.includes(progress)) {
      warn('intent.warn.badValue', { field: 'progress', value: progress, allowed: MILESTONE_PROGRESS.join(', ') });
      progress = 'planned';
    }
    milestone = { order, due: date('due'), progress, doneAt: date('done_at') };
  } else {
    for (const key of ['order', 'due', 'progress']) if (fm[key] !== undefined) warn('intent.warn.notForType', { field: key, type: 'milestone' });
  }

  return {
    doc: {
      id,
      type: docType,
      status,
      title: str('title') ?? firstHeading(body) ?? id,
      body: body.trim(),
      covers,
      supersedes: str('supersedes'),
      decidedAt: date('decided_at'),
      lastConfirmed: date('last_confirmed'),
      strength,
      rejectedReason: str('rejected_reason'),
      parent,
      aliases,
      implementation,
      milestone,
      applicability,
      codelessConfirmed,
      path,
      fileHash: sha1(text),
    },
    warnings,
  };
}

function firstHeading(body: string): string | null {
  return /^#\s+(.+)$/m.exec(body)?.[1]!.trimEnd() || null;
}

/** 새 문서 본문. frontmatter 키는 사람이 읽기 좋은 순서로 쓴다. */
export function renderNewDoc(fields: Record<string, unknown>, body: string): string {
  const clean = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== null));
  const fm = new Document(clean).toString();
  return `---\n${fm}---\n\n${body.trim()}\n`;
}

/**
 * frontmatter의 일부 필드만 바꾼다. 사람이 단 주석과 키 순서는 그대로 둔다.
 * 값이 undefined면 그 필드를 지운다.
 */
export function updateFrontmatter(text: string, updates: Record<string, unknown>): string {
  const m = FRONTMATTER.exec(text);
  if (!m) throw new Error('no frontmatter');
  const doc = parseDocument(m[1] ?? '');
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) doc.delete(key);
    else doc.set(key, value);
  }
  return `---\n${doc.toString()}---\n${text.slice(m[0].length)}`;
}
