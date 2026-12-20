import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { readParsed } from '../fsx.ts';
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
    const s = statSync(file);
    return `${toRepoRelative(paths.root, file)}:${s.size}:${s.mtimeMs}`;
  });
  return createHash('sha1').update(parts.join('\n')).digest('hex');
}

/**
 * 의도 문서를 모두 읽는다. ID가 겹치면 docs/에 있는 쪽을 남기고 경고한다.
 * 파일 이름이 아니라 frontmatter의 id가 기준이다 (사람이 만든 파일 이름도 받아들이기 위해).
 */
export function loadDocs(paths: WikiPaths): LoadedDocs {
  const files = [...markdownFiles(paths.docs), ...markdownFiles(paths.proposals)].sort((a, b) => {
    // docs/를 먼저 읽어 중복 시 docs/가 이기게 한다.
    const rank = (p: string) => (p.startsWith(paths.docs) ? 0 : 1);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  const docs: IntentDoc[] = [];
  const warnings: DocWarning[] = [];
  const byId = new Map<string, IntentDoc>();
  let unreadable = 0;
  for (const file of files) {
    const rel = toRepoRelative(paths.root, file);
    const result = readParsed(file, 'intentDoc', text => parseIntentDoc(rel, text));
    warnings.push(...result.warnings);
    if (!result.doc) {
      unreadable++;
      continue;
    }
    const other = byId.get(result.doc.id);
    if (other) {
      warnings.push({ path: rel, key: 'intent.warn.duplicateId', params: { path: rel, id: result.doc.id, other: other.path } });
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
  return { docs, warnings, unreadable };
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
  const { folder } = TYPE_INFO[type];
  return type === 'vision' ? join(paths.docs, 'vision.md') : join(paths.docs, folder, `${id}.md`);
}

export function proposalPath(paths: WikiPaths, id: string): string {
  return join(paths.proposals, `${id}.md`);
}
