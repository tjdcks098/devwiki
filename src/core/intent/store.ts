import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative } from 'node:path';
import { DevWikiError } from '../errors.ts';
import { guardWikiLinks, readParsed } from '../fsx.ts';
import { maxSerial, serialId } from '../ids.ts';
import { toRepoRelative, type WikiPaths } from '../paths.ts';
import { checkPageSize } from '../wiki/size.ts';
import { checkTree } from '../wiki/tree.ts';
import { TYPE_INFO, type DocType, type IntentDoc } from './model.ts';
import { parseIntentDoc, type DocWarning } from './parse.ts';

export interface LoadedDocs {
  docs: IntentDoc[];
  warnings: DocWarning[];
  /** 읽지 못한 파일 수 (frontmatter 깨짐, id·type 없음). 0이 아니면 검토 기록을 정리하지 않는다 */
  unreadable: number;
  /** 그 파일들의 경로 (루트 기준) */
  lost: string[];
}

/**
 * 그 ID의 문서를 찾지 못했다는 오류. 파일은 있는데 머리가 깨졌으면 "없다"고 하지 않고 읽지 못한 이유를 댄다:
 * 그 결정은 지난번 내용으로 AI에게 계속 나가고 있어(lastVersions), 없다고 하면 앞뒤가 맞지 않는다
 */
export function missingDoc({ lost, warnings }: Pick<LoadedDocs, 'lost' | 'warnings'>, id: string): DevWikiError {
  const path = lost.find(p => basename(p, '.md').toLowerCase() === id.toLowerCase());
  const why = warnings.find(w => w.path === path);
  return why ? new DevWikiError('intent.unreadable', { id }, { key: why.key, params: why.params }) : new DevWikiError('intent.notFound', { id });
}

/** docs/와 proposals/ 아래의 모든 .md (하위 폴더 포함) */
function markdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...markdownFiles(full));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) out.push(full);
  }
  return out;
}

/** docs/와 proposals/의 문서 파일 이름(확장자 뺀 것). 읽히지 않는 문서의 ID도 막으려고 쓴다 */
export function docFileIds(paths: WikiPaths): string[] {
  return [...markdownFiles(paths.docs), ...markdownFiles(paths.proposals)].map(f => basename(f).replace(/\.md$/i, ''));
}

/**
 * 의도 문서와 검토 기록의 지문 (경로·크기·수정 시각). 같으면 문서를 다시 읽지 않아도 된다.
 * 내용을 읽지 않고 stat만 하므로, 문서가 많아도 매 hook마다 Markdown을 파싱하는 것보다 훨씬 싸다.
 */
export function docsFingerprint(paths: WikiPaths): string {
  const files = [...markdownFiles(paths.docs), ...markdownFiles(paths.proposals)].sort();
  if (existsSync(paths.reviews)) files.push(paths.reviews);
  const parts = files.map(file => {
    // 목록을 읽은 뒤 git이 지웠을 수 있다. 던지면 그 순간의 화면 요청과 hook이 실패한다
    const s = statSync(file, { throwIfNoEntry: false });
    return `${toRepoRelative(paths.root, file)}:${s ? `${s.size}:${s.mtimeMs}` : '-'}`;
  });
  return createHash('sha1').update(parts.join('\n')).digest('hex');
}

/**
 * 의도 문서를 모두 읽는다. ID가 겹치면 docs/에 있는 쪽을 남기고 경고한다.
 * 파일 이름이 아니라 frontmatter의 id가 기준이다 (사람이 만든 파일 이름도 받아들이기 위해).
 * 목록을 읽은 뒤 다른 프로세스가 제안을 승인하면 파일이 docs/로 옮겨져 읽기가 실패한다. 그때는 처음부터 다시 읽는다:
 * 문서를 쓴 뒤의 동기화가 실패로 끝나면 AI가 같은 문서를 또 쓴다 (DEC-153)
 */
export function loadDocs(paths: WikiPaths): LoadedDocs {
  for (let tries = 1; ; tries++) {
    try {
      return readDocs(paths);
    } catch (e) {
      // 거듭 사라지면 git이 작업 트리를 바꾸는 중이다. 부른 쪽에 맡긴다
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || tries >= 3) throw e;
    }
  }
}

function readDocs(paths: WikiPaths): LoadedDocs {
  const files = [...markdownFiles(paths.docs), ...markdownFiles(paths.proposals)].sort((a, b) => {
    // docs/를 먼저 읽어 중복 시 docs/가 이기게 한다.
    const rank = (p: string) => (p.startsWith(paths.docs) ? 0 : 1);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  const docs: IntentDoc[] = [];
  const warnings: DocWarning[] = [];
  const byId = new Map<string, IntentDoc>();
  const lost: string[] = [];
  for (const file of files) {
    const rel = toRepoRelative(paths.root, file);
    const result = readParsed(file, 'intentDoc', text => parseIntentDoc(rel, text));
    warnings.push(...result.warnings);
    if (!result.doc) {
      lost.push(rel);
      continue;
    }
    const other = byId.get(result.doc.id);
    if (other) {
      warnings.push({ path: rel, key: 'intent.warn.duplicateId', params: { path: rel, id: result.doc.id, title: result.doc.title, status: result.doc.status, other: other.path } });
      continue;
    }
    byId.set(result.doc.id, result.doc);
    docs.push(result.doc);
  }
  for (const doc of docs) {
    if (doc.supersedes && !byId.has(doc.supersedes)) {
      warnings.push({ path: doc.path, key: 'intent.warn.unknownRef', params: { path: doc.path, field: 'supersedes', id: doc.supersedes } });
    }
  }
  warnings.push(...checkTree(docs));
  for (const doc of docs) warnings.push(...checkPageSize(doc));
  return { docs, warnings, unreadable: lost.length, lost };
}

/** 같은 종류의 가장 큰 번호 + 1. 거절된 제안의 번호도 다시 쓰지 않는다 (이력 혼동 방지). */
/**
 * 새 문서의 ID. 읽은 문서의 ID와, taken(문서 파일 이름 등 이미 쓰인 이름) 가운데 가장 큰 번호의 다음이다.
 * frontmatter가 잠시 깨져 읽히지 않는 문서도 파일 이름으로 번호를 지킨다.
 */
export function nextId(type: DocType, docs: readonly IntentDoc[], taken: Iterable<string> = []): string {
  const { prefix } = TYPE_INFO[type];
  // 비전의 첫 제안은 VISION, 그 뒤의 개정 제안은 VISION-001부터 번호를 붙인다 (DEC-094)
  if (type === 'vision' && !docs.some(d => d.id === prefix)) return prefix;
  return serialId(prefix, maxSerial(prefix, [...docs.map(d => d.id), ...taken]) + 1);
}

export function acceptedPath(paths: WikiPaths, type: DocType, id: string): string {
  // id는 문서 머리에 적힌 글자다. 'DEC-1/../../..' 같은 id의 제안을 승인하면 docs/ 밖(사용자 전체 AI 지시 폴더 등)에 문서가 써진다
  if (/[\\/]/.test(id)) throw new DevWikiError('intent.badId', { id });
  const { folder } = TYPE_INFO[type];
  const file = type === 'vision' ? join(paths.docs, 'vision.md') : join(paths.docs, folder, `${id}.md`);
  // 부르는 쪽은 쓰기 전에 있는지부터 묻는다. 종류 폴더가 네트워크로 가는 링크면 묻기만 해도 접속한다
  guardWikiLinks(file);
  return file;
}

export function proposalPath(paths: WikiPaths, id: string): string {
  return join(paths.proposals, `${id}.md`);
}

/** 색인에 적힌 경로의 문서 파일을 고치기 전에 부른다. index.db는 받은 저장소가 커밋해 둔 것일 수 있어, 위키 폴더 밖을 적어 두었으면 멈춘다 */
export function indexedDocFile(root: string, path: string): string {
  const file = join(root, path);
  const rel = relative(join(root, '.devwiki'), file);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new DevWikiError('intent.notFound', { id: path });
  return file;
}
