// 요청 목록 (PLAN.md §12.1). 원본은 사람이 읽는 체크리스트 .devwiki/requests.md다.
// 받은 시각·완료 근거 같은 메타데이터는 줄 끝 HTML 주석에 숨겨, Markdown으로 볼 때는 깔끔한 체크리스트로 보이게 한다.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DevWikiError } from '../errors.ts';
import { hasConflictMarkers } from '../format.ts';
import { guardWikiLinks, updateFile, writeFileAtomic } from '../fsx.ts';
import { maxSerial, serialId } from '../ids.ts';
import type { Translate } from '../i18n/index.ts';
import type { WikiPaths } from '../paths.ts';

export type RequestStatus = 'open' | 'done' | 'deferred';
export type Closer = 'ai' | 'human';

export interface RequestItem {
  id: string;
  text: string;
  status: RequestStatus;
  /** 받은 시각 (ISO). Stop에서 "이번 세션에 받은 요청"을 가리는 데 쓴다 */
  at: string;
  closedAt?: string;
  /** 완료: 무엇을 했는지 / 보류: 왜 미뤘는지 */
  note?: string;
  /** 받은 뒤 바뀐 파일 (완료 근거, DevWiki가 자동으로 붙인다) */
  files?: string[];
  by?: Closer;
  /** 이 요청이 속한 마일스톤 ID (선택) */
  milestone?: string;
}

interface Meta {
  at?: string;
  closedAt?: string;
  note?: string;
  files?: string[];
  by?: Closer;
  milestone?: string;
}

const ARCHIVE_DAYS = 7;
const LINE = /^\s*[-*]\s*\[( |x|X|-)\]\s*(?:(REQ-\d+)\s+)?([^]*)$/;
/** 줄 끝의 메타데이터 주석. 본문과 한 정규식으로 찾으면 공백이 길게 든 한 줄(4KB)에 십몇 초를 되짚는다 */
const META = /<!--\s*devwiki\s*(\{[^]*\})\s*-->$/;
const MARK: Record<RequestStatus, string> = { open: ' ', done: 'x', deferred: '-' };

export function requestsFile(paths: WikiPaths): string {
  return join(paths.dir, 'requests.md');
}

function archiveFile(paths: WikiPaths): string {
  return join(paths.dir, 'requests-archive.md');
}

/**
 * 체크리스트 줄만 읽는다. ID가 없는 줄(사람이 직접 적은 요청)은 다음 저장 때 ID를 붙인다.
 * 사람이 체크박스를 직접 바꾼 경우도 받아들인다.
 */
export function parseRequests(text: string): RequestItem[] {
  const items: RequestItem[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = LINE.exec(line);
    if (!m) continue;
    const [, mark, id] = m;
    const rest = m[3]!.trimEnd();
    const tail = META.exec(rest);
    const metaJson = tail?.[1];
    const visible = (tail ? rest.slice(0, tail.index) : rest).trimEnd();
    let meta: Meta = {};
    try {
      meta = metaJson ? (JSON.parse(metaJson) as Meta) : {};
    } catch {
      meta = {};
    }
    const status: RequestStatus = mark === ' ' ? 'open' : mark === '-' ? 'deferred' : 'done';
    // 닫힌 항목의 " — 완료: ..." 꼬리는 저장할 때 메타데이터로 다시 만드므로 본문에서 뗀다.
    // 본문에도 " — "가 있을 수 있어, 메모로 끝나는 마지막 꼬리만 뗀다.
    const textPart = status !== 'open' && meta.note !== undefined ? stripTail(visible, meta.note) : visible;
    if (!textPart.trim()) continue;
    items.push({
      id: id ?? '',
      text: textPart.trim(),
      status,
      at: meta.at ?? '',
      ...(meta.closedAt !== undefined && { closedAt: meta.closedAt }),
      ...(meta.note !== undefined && { note: meta.note }),
      ...(meta.files !== undefined && { files: meta.files }),
      ...(meta.by !== undefined && { by: meta.by }),
      ...(meta.milestone !== undefined && { milestone: meta.milestone }),
    });
  }
  return items;
}

/** 요청 한 줄에 들어갈 글. 줄바꿈이 있으면 체크리스트 줄이 깨져 메타가 사라지므로 " / "로 잇는다 (DEC-093) */
const oneLine = (s: string) => s.split('\n').map(line => line.trim()).filter(Boolean).join(' / ');

function stripTail(visible: string, note: string): string {
  const at = visible.lastIndexOf(`: ${oneLine(note)}`);
  const dash = at < 0 ? -1 : visible.lastIndexOf(' — ', at);
  return dash < 0 ? visible : visible.slice(0, dash);
}

function renderLine(item: RequestItem, t: Translate): string {
  const meta: Meta = { at: item.at };
  if (item.closedAt) meta.closedAt = item.closedAt;
  if (item.note) meta.note = item.note;
  if (item.files?.length) meta.files = item.files;
  if (item.by) meta.by = item.by;
  if (item.milestone) meta.milestone = item.milestone;
  let tail = '';
  if (item.status !== 'open' && item.note) {
    const label = t(item.status === 'done' ? 'requests.done' : 'requests.deferred');
    const files = item.files?.length ? ` (${t('requests.files', { files: item.files.join(', ') })})` : '';
    tail = ` — ${label}: ${oneLine(item.note)}${files}`;
  }
  // 메모의 "-->"가 주석을 일찍 닫지 않게 한다 (JSON.parse는 \u003e를 그대로 읽는다)
  const metaJson = JSON.stringify(meta).replace(/-->/g, '--\\u003e');
  return `- [${MARK[item.status]}] ${item.id} ${oneLine(item.text)}${tail} <!-- devwiki ${metaJson} -->`;
}

function nextRequestId(items: readonly RequestItem[], archived: readonly RequestItem[]): string {
  return serialId('REQ', maxSerial('REQ', [...items, ...archived].map(i => i.id)) + 1);
}

/**
 * 요청을 읽는다. 병합 충돌 표시가 남아 있으면 멈춘다: 줄 단위로 읽으면 양쪽 줄이 모두 읽혀, 다시 쓰는 순간 표시만 사라지고
 * 닫은 요청이 되살아나며 같은 번호가 둘이 된다. 고치는 쪽(기록·닫기·다시 열기)도 모두 이 함수로 먼저 읽으므로 함께 멈춘다
 */
export function loadRequests(paths: WikiPaths): RequestItem[] {
  const file = requestsFile(paths);
  if (!existsSync(file)) return [];
  const text = readFileSync(file, 'utf8');
  if (hasConflictMarkers(text)) throw new DevWikiError('wiki.conflicted', { file });
  // UTF-16으로 다시 쓴 파일(PowerShell 5.1의 `>`)은 한 줄도 읽히지 않는다. 빈 목록으로 보면 요청을 더하는 순간 나머지가 지워진다
  if (text.includes('\0')) throw new DevWikiError('config.parseError', { file }, { key: 'wiki.notText' });
  return parseRequests(text);
}

export function loadArchived(paths: WikiPaths): RequestItem[] {
  const file = archiveFile(paths);
  return existsSync(file) ? parseRequests(readFileSync(file, 'utf8')) : [];
}

/**
 * 저장한다. ID가 없는 항목에 ID를 붙이고, 닫힌 지 7일 지난 항목은 보관 파일로 옮겨 목록을 짧게 유지한다.
 */
export function saveRequests(paths: WikiPaths, items: RequestItem[], t: Translate, now: Date): RequestItem[] {
  const archived = loadArchived(paths);
  for (const item of items) {
    if (!item.id) item.id = nextRequestId(items, archived);
    if (!item.at) item.at = now.toISOString();
    if (item.status !== 'open' && !item.closedAt) {
      item.closedAt = now.toISOString();
      item.by ??= 'human';
    }
  }
  const cutoff = now.getTime() - ARCHIVE_DAYS * 24 * 60 * 60 * 1000;
  const old = items.filter(i => i.status !== 'open' && i.closedAt && Date.parse(i.closedAt) < cutoff);
  const keep = items.filter(i => !old.includes(i));
  if (old.length) {
    const file = archiveFile(paths);
    guardWikiLinks(file);
    if (!existsSync(file)) writeFileSync(file, `# ${t('requests.archiveTitle')}\n\n`, 'utf8');
    appendFileSync(file, old.map(i => renderLine(i, t)).join('\n') + '\n', 'utf8');
  }
  // 열린 요청을 위에, 닫힌 요청을 아래에 둔다.
  const ordered = [...keep.filter(i => i.status === 'open'), ...keep.filter(i => i.status !== 'open')];
  const body = [`# ${t('requests.title')}`, '', `<!-- ${t('requests.header')} -->`, '', ...ordered.map(i => renderLine(i, t)), ''].join('\n');
  writeFileAtomic(requestsFile(paths), body);
  return ordered;
}

/** 요청을 기록한다. 같은 내용의 열린 요청이 이미 있으면 새로 만들지 않고 그것을 돌려준다. */
/** milestone은 부르는 쪽(api)이 마일스톤인지 확인한 ID다 */
export function addRequest(paths: WikiPaths, text: string, t: Translate, now: Date, milestone?: string): RequestItem {
  const clean = oneLine(text).replace(/\s+/g, ' ');
  if (!clean) throw new DevWikiError('requests.textRequired');
  // ID를 고르는 일까지 잠금 안에서 해야 동시에 기록한 두 요청이 같은 ID를 받지 않는다
  return updateFile(requestsFile(paths), () => {
    const items = loadRequests(paths);
    const existing = items.find(i => i.status === 'open' && i.text === clean);
    if (existing) return existing;
    const item: RequestItem = { id: '', text: clean, status: 'open', at: now.toISOString(), ...(milestone ? { milestone } : {}) };
    items.push(item);
    saveRequests(paths, items, t, now);
    return item;
  });
}

export interface CloseInput {
  status: 'done' | 'deferred';
  /** 완료: 무엇을 했는지 / 보류: 왜 미뤘는지. AI는 필수다 */
  note?: string;
  by: Closer;
  /** 완료 근거로 붙일 바뀐 파일 (호출하는 쪽이 세션 기록에서 구한다) */
  files?: string[];
}

/**
 * 번호로 요청 하나를 고른다. 두 사람의 목록을 합치며 양쪽 줄을 모두 남기면 같은 번호가 둘이 된다. 앞의 것을 고르면 다른 사람의 요청이
 * 닫히므로, 짐작하지 않고 멈춰 알린다 (DEC-224)
 * @param status 먼저 찾을 쪽: 닫을 것은 열린 것(open)에서, 다시 열 것은 닫힌 것(closed)에서
 */
function pickRequest(items: readonly RequestItem[], id: string, status: 'open' | 'closed'): RequestItem {
  const same = items.filter(i => i.id === id);
  const fit = same.filter(i => (i.status === 'open') === (status === 'open'));
  if (fit.length > 1) throw new DevWikiError('requests.duplicateId', { id, items: fit.map(i => `- ${i.text}`).join('\n') });
  const item = fit[0] ?? same[0];
  if (!item) throw new DevWikiError('requests.notFound', { id });
  return item;
}

/** 요청을 완료하거나 보류한다. AI는 근거(note) 없이 닫을 수 없다 (DEC-014, A2b 미결 2). */
export function closeRequest(paths: WikiPaths, id: string, input: CloseInput, t: Translate, now: Date): RequestItem {
  const note = input.note?.trim();
  if (input.by === 'ai' && !note) throw new DevWikiError(input.status === 'done' ? 'requests.doneNoteRequired' : 'requests.deferReasonRequired');
  return updateFile(requestsFile(paths), () => {
    const items = loadRequests(paths);
    const item = pickRequest(items, id, 'open');
    if (item.status !== 'open') throw new DevWikiError('requests.notOpen', { id, status: item.status });
    item.status = input.status;
    item.closedAt = now.toISOString();
    item.by = input.by;
    if (note) item.note = note;
    if (input.files?.length) item.files = input.files;
    saveRequests(paths, items, t, now);
    return item;
  });
}

/** 닫힌 요청을 다시 연다. 사람만 쓴다 (AI용 도구에는 열지 않는다). */
export function reopenRequest(paths: WikiPaths, id: string, t: Translate, now: Date): RequestItem {
  return updateFile(requestsFile(paths), () => {
    const items = loadRequests(paths);
    const item = pickRequest(items, id, 'closed');
    item.status = 'open';
    delete item.closedAt;
    delete item.note;
    delete item.files;
    delete item.by;
    saveRequests(paths, items, t, now);
    return item;
  });
}
