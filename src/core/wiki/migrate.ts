// 기존 프로젝트 문서를 .devwiki로 옮긴다 (PLAN.md §13.7, W6). 토큰을 쓰지 않는 기계 작업만 한다.
// 두 단계다: plan이 계획 파일(종류·ID·제목·상위)을 만들고, 사람이나 AI가 고친 뒤 apply가 옮긴다.
// 문서 사이 링크를 [[ID]]로 바꾸려면 모든 문서의 ID가 먼저 정해져 있어야 해서 나눴다.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { realInside } from '../code/source.ts';
import { insideRepo, updateFile, writeFileAtomic } from '../fsx.ts';
import { maxSerial, serialId } from '../ids.ts';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { parse, stringify } from 'yaml';
import { DevWikiError } from '../errors.ts';
import type { MessageKey, MessageParams, Translate } from '../i18n/index.ts';
import { renderNewDoc } from '../intent/parse.ts';
import { TYPE_INFO, type IntentDoc } from '../intent/model.ts';
import { acceptedPath } from '../intent/store.ts';
import { toPosix, toRepoRelative, type WikiPaths } from '../paths.ts';
import { loadRequests, requestsFile, saveRequests, type RequestItem } from '../requests/requests.ts';
import { localDate } from '../time.ts';
import { git } from './page.ts';

/** topic·reference는 그 종류로, checklist는 자료로 옮기고 열린 항목을 요청 목록에 더한다. skip은 그 자리에 둔다. */
export const MIGRATE_KINDS = ['topic', 'reference', 'checklist', 'skip'] as const;
export type MigrateKind = (typeof MIGRATE_KINDS)[number];

export interface PlanEntry {
  /** 루트 기준 '/' 표기 */
  source: string;
  kind: MigrateKind;
  /** skip이면 null */
  id: string | null;
  title: string;
  /** 목차의 상위 주제 ID (주제만) */
  parent: string | null;
}

export interface MigratePlan {
  source: string;
  files: PlanEntry[];
}

export interface MigrateWarning {
  key: MessageKey;
  params: MessageParams;
}

export interface MigrateResult {
  written: { id: string; source: string; path: string; lines: number }[];
  /** 체크리스트에서 요청 목록으로 옮긴 열린 항목 수 */
  requests: number;
  /** 옮긴 문서의 옛 경로를 아직 가리키는 바깥 파일 (고치지 않고 알리기만 한다) */
  outsideRefs: { file: string; line: number; source: string; id: string }[];
  warnings: MigrateWarning[];
  dryRun: boolean;
}

/** DEC-042: 본문이 80줄 안팎을 넘으면 하위 주제로 나눈다. 이전 도구는 나누지 않고 알리기만 한다. */
export const LONG_PAGE_LINES = 80;
const MAX_SCAN_BYTES = 1024 * 1024;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|svg|pdf|zip|gz|7z|exe|dll|so|dylib|wasm|ttf|otf|woff2?|mp[34]|wav|ogg|glb|gltf|bin|db|lock)$/i;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** 글자 칸의 '['와 주소 길이는 refs.ts의 MD_LINK와 같은 까닭으로 막는다 */
const MD_LINK = /(!?)\[([^[\]\n]*)\]\(([^)\s]{1,2000})(\s+"[^"]*")?\)/g;
const INLINE_CODE = /(`+)[^`]*?\1/g;

export function planFile(paths: WikiPaths): string {
  return join(paths.dir, 'migrate-plan.yaml');
}

function insideRoot(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep) && !/^[a-z]:/i.test(rel);
}

function walkMarkdown(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMarkdown(full));
    else if (entry.isFile() && /\.md$/i.test(entry.name)) out.push(full);
  }
  return out;
}

/** 펜스 코드 블록 밖의 첫 '# 제목' */
function firstHeading(text: string): string | null {
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const m = FENCE.exec(line);
    if (fence !== null) {
      if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length) fence = null;
    } else if (m) {
      fence = m[1]!;
    } else {
      const title = /^#\s+(\S[^]*)$/.exec(line)?.[1]!.trimEnd();
      // 닫는 '#'까지 정규식 하나로 떼면 제목 가운데의 공백 4,000자에 끝나지 않는다
      if (title) return title.replace(/(?<!#)#+$/, '').trimEnd() || title;
    }
  }
  return null;
}

function idCounter(prefix: string, docs: readonly IntentDoc[]): () => string {
  let n = maxSerial(prefix, docs.map(d => d.id));
  return () => serialId(prefix, ++n);
}

/**
 * 계획을 만든다. 종류는 짐작이다: 이름이 checklist.md면 체크리스트, 하위 폴더 문서는 자료, 나머지는 주제.
 * ID는 지금 위키의 다음 번호부터 차례로 붙인다(얕은 폴더 먼저, 이름순). 상위 주제는 비워 둔다.
 */
export function planMigration(paths: WikiPaths, docs: readonly IntentDoc[], sourceDir: string): MigratePlan {
  const abs = resolve(paths.root, sourceDir);
  // 밖을 가리키는 링크면, 옮길 때 밖의 원본을 지우고 그 글을 저장소에 넣게 된다
  insideRepo(paths.root, abs);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new DevWikiError('migrate.sourceMissing', { source: sourceDir });
  if (!insideRoot(paths.root, abs) || abs === paths.dir || abs.startsWith(paths.dir + sep)) throw new DevWikiError('migrate.sourceOutside', { source: sourceDir });
  const base = toRepoRelative(paths.root, abs);
  const files = walkMarkdown(abs)
    .map(f => toRepoRelative(paths.root, f))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  const nextTopic = idCounter(TYPE_INFO.topic.prefix, docs);
  const nextRef = idCounter(TYPE_INFO.reference.prefix, docs);
  return {
    source: base,
    files: files.map(source => {
      const name = posix.basename(source);
      const kind: MigrateKind = name.toLowerCase() === 'checklist.md' ? 'checklist' : posix.dirname(source) !== base ? 'reference' : 'topic';
      const title = firstHeading(readFileSync(join(paths.root, source), 'utf8')) ?? name.replace(/\.md$/i, '');
      return { source, kind, id: kind === 'topic' ? nextTopic() : nextRef(), title, parent: null };
    }),
  };
}

export function renderPlan(plan: MigratePlan, t: Translate): string {
  const header = t('migrate.planHeader')
    .split('\n')
    .map(line => `# ${line}`.trimEnd())
    .join('\n');
  return `${header}\n${stringify(plan, { lineWidth: 0 })}`;
}

export function readPlan(paths: WikiPaths): MigratePlan {
  const file = planFile(paths);
  if (!existsSync(file)) throw new DevWikiError('migrate.noPlan', { path: toRepoRelative(paths.root, file) });
  const raw = parse(readFileSync(file, 'utf8')) as Partial<MigratePlan> | null;
  if (!raw || !Array.isArray(raw.files)) throw new DevWikiError('migrate.badPlanFile', { path: toRepoRelative(paths.root, file) });
  return {
    source: String(raw.source ?? ''),
    files: raw.files.map(f => ({
      source: String(f?.source ?? ''),
      kind: f?.kind as MigrateKind,
      id: f?.id == null ? null : String(f.id),
      title: String(f?.title ?? '').trim(),
      parent: f?.parent == null || f.parent === '' ? null : String(f.parent),
    })),
  };
}

function docTypeOf(kind: MigrateKind): 'topic' | 'reference' {
  return kind === 'topic' ? 'topic' : 'reference';
}

/** 계획을 검사한다. 하나라도 틀리면 아무것도 쓰지 않도록 먼저 부른다. */
function validatePlan(paths: WikiPaths, docs: readonly IntentDoc[], plan: MigratePlan): void {
  const ids = new Set<string>();
  const sources = new Set<string>();
  const existing = new Set(docs.map(d => d.id));
  const plannedTopics = new Set(plan.files.filter(f => f.kind === 'topic' && f.id).map(f => f.id!));
  const topics = new Set([...docs.filter(d => d.type === 'topic').map(d => d.id), ...plannedTopics]);
  for (const f of plan.files) {
    if (!MIGRATE_KINDS.includes(f.kind)) throw new DevWikiError('migrate.badKind', { source: f.source, kind: String(f.kind), kinds: MIGRATE_KINDS.join(', ') });
    const abs = join(paths.root, f.source);
    insideRepo(paths.root, abs);
    // 계획 파일은 받은 저장소에 들어 있던 것일 수 있다. .git 안(config의 토큰)도 원본으로 받지 않는다
    if (!f.source || !insideRoot(paths.root, abs) || realInside(paths.root, relative(paths.root, abs)) === null) throw new DevWikiError('migrate.sourceMissing', { source: f.source });
    // 같은 원본을 두 번 옮기면 두 번째 지우기에서 실패해 반쯤 옮긴 상태가 남는다
    const source = toRepoRelative(paths.root, abs);
    if (sources.has(source)) throw new DevWikiError('migrate.sourceTwice', { source: f.source });
    sources.add(source);
    if (f.kind === 'skip') continue;
    const prefix = TYPE_INFO[docTypeOf(f.kind)].prefix;
    if (!f.id || !new RegExp(`^${prefix}-\\d+$`).test(f.id)) throw new DevWikiError('migrate.badId', { source: f.source, id: String(f.id), prefix });
    if (ids.has(f.id) || existing.has(f.id)) throw new DevWikiError('migrate.idTaken', { id: f.id });
    ids.add(f.id);
    if (!f.title) throw new DevWikiError('migrate.titleRequired', { source: f.source });
    if (f.parent !== null && (f.kind !== 'topic' || !topics.has(f.parent) || f.parent === f.id)) {
      throw new DevWikiError('migrate.badParent', { source: f.source, parent: f.parent });
    }
    if (existsSync(acceptedPath(paths, docTypeOf(f.kind), f.id))) throw new DevWikiError('intent.targetExists', { path: toRepoRelative(paths.root, acceptedPath(paths, docTypeOf(f.kind), f.id)) });
  }
}

const encodeLinkPath = (p: string) => p.replace(/[ ()]/g, c => encodeURIComponent(c));

/** 링크 대상(문서 위치 기준 상대 또는 '/'로 시작하는 루트 기준)을 루트 기준 경로와 '#' 뒤로 나눈다. URL과 루트 밖이면 null */
function resolveTarget(fromFile: string, target: string): { path: string; fragment: string | null } | null {
  if (URL_SCHEME.test(target) || target.startsWith('//')) return null;
  let raw = target;
  try {
    raw = decodeURI(target);
  } catch {
    // 잘못된 퍼센트 인코딩은 적힌 그대로 쓴다
  }
  const hash = raw.indexOf('#');
  const pathPart = hash < 0 ? raw : raw.slice(0, hash);
  const fragment = hash < 0 ? null : raw.slice(hash + 1) || null;
  if (!pathPart) return { path: fromFile, fragment };
  const joined = pathPart.startsWith('/') ? pathPart.replace(/^\/+/, '') : posix.join(posix.dirname(fromFile), pathPart);
  const path = posix.normalize(joined);
  if (path === '..' || path.startsWith('../')) return null;
  return { path, fragment };
}

/**
 * 펜스 코드 블록 밖의 줄에 fn을 적용한다. 인라인 코드는 잠시 자리표시로 바꿔 두어 그 안은 바꾸지 않되,
 * 링크 글자에 든 인라인 코드(`[\`a\`](x.md)`)는 링크째 읽히게 한다.
 */
function mapOutsideCode(text: string, fn: (segment: string) => string): string {
  let fence: string | null = null;
  return text
    .split('\n')
    .map(line => {
      const m = FENCE.exec(line);
      if (fence !== null) {
        if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length) fence = null;
        return line;
      }
      if (m) {
        fence = m[1]!;
        return line;
      }
      const spans: string[] = [];
      const masked = line.replace(INLINE_CODE, code => `\u0000${spans.push(code) - 1}\u0000`);
      return fn(masked).replace(/\u0000(\d+)\u0000/g, (_, i: string) => spans[Number(i)]!);
    })
    .join('\n');
}

/**
 * 링크를 새 자리에 맞게 고친다.
 * - 옮기는 문서로 가는 링크 → [[ID#절|원래 글자]]
 * - 그 밖의 저장소 파일(코드·이미지 등) → 루트 기준 '/경로' (문서가 어디로 가도 깨지지 않는다)
 * - URL은 그대로, 저장소 밖을 가리키면 그대로 두고 알린다
 */
export function rewriteLinks(
  body: string,
  source: string,
  selfId: string,
  moved: ReadonlyMap<string, string>,
  warn: (target: string) => void,
): string {
  return mapOutsideCode(body, segment =>
    segment.replace(MD_LINK, (whole, bang: string, label: string, target: string, title: string | undefined) => {
      if (URL_SCHEME.test(target) || target.startsWith('//')) return whole;
      const r = resolveTarget(source, target);
      if (!r) {
        warn(target);
        return whole;
      }
      const frag = r.fragment ? `#${r.fragment}` : '';
      const docId = r.path === source ? selfId : moved.get(r.path);
      if (docId && !bang) {
        // 파일 이름을 그대로 글자로 쓴 링크([resources.md](resources.md))는 옮기면 뜻이 없어 글자를 빼고 문서 제목을 보이게 한다.
        const plain = label.replace(/`/g, '').trim();
        const named = plain === posix.basename(r.path) || plain === r.path || plain === target;
        const text = named ? '' : label.replace(/\|/g, '/').replace(/\[\[|\]\]/g, '').trim();
        return `[[${docId}${frag}${text ? `|${text}` : ''}]]`;
      }
      return `${bang}[${label}](/${encodeLinkPath(r.path)}${frag}${title ?? ''})`;
    }),
  );
}

/** 체크리스트의 맨 바깥 열린 항목('- [ ]', 물어볼 것 '- [?]'). 들여쓴 이어지는 줄은 붙이고 하위 항목은 뺀다. */
export function openChecklistItems(body: string): { text: string; question: boolean }[] {
  const lines = body.split(/\r?\n/);
  const out: { text: string; question: boolean }[] = [];
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = FENCE.exec(line);
    if (fence !== null) {
      if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (m) {
      fence = m[1]!;
      continue;
    }
    const item = /^[-*] \[( |\?)\]\s+(.*)$/.exec(line);
    if (!item) continue;
    let text = item[2]!.trim();
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]!) && !/^\s+([-*]|\d+\.)\s/.test(lines[i + 1]!)) text += ' ' + lines[++i]!.trim();
    if (text) out.push({ text, question: item[1] === '?' });
  }
  return out;
}

/** 파일별로 git에 처음 들어온 시각. 커밋된 적 없으면 없다 */
function addedTimes(root: string, files: readonly string[]): Map<string, Date> {
  const out = new Map<string, Date>();
  if (!files.length) return out;
  const log = git(root, ['log', '--relative', '--diff-filter=A', '--format=%x00%aI', '--name-only', '--', ...files.map(f => `:(literal)${f}`)]);
  if (!log) return out;
  // 최신 커밋부터 나오므로 마지막에 본 것이 처음 들어온 때다.
  for (const chunk of log.split('\0').filter(Boolean)) {
    const [when, ...names] = chunk.trim().split('\n');
    const at = new Date(when!.trim());
    if (Number.isNaN(at.getTime())) continue;
    for (const name of names) if (name.trim()) out.set(name.trim(), at);
  }
  return out;
}

/**
 * 옮긴 문서의 옛 경로를 가리키는 바깥 파일을 찾는다. Markdown 링크는 그 파일 기준으로 풀고, 나머지는 경로 문자열로 찾는다.
 * .devwiki 안에서는 Markdown(결정의 covers, 요청 목록 등)만 본다. 결정이 옛 문서 경로를 covers로 적었으면 옮긴 뒤 끊긴 연결이 된다.
 */
function findOutsideRefs(paths: WikiPaths, moved: ReadonlyMap<string, string>): MigrateResult['outsideRefs'] {
  const listed = git(paths.root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  const files = listed ? listed.split('\0').filter(Boolean).map(toPosix) : [];
  const out: MigrateResult['outsideRefs'] = [];
  for (const file of files) {
    if (moved.has(file) || (file.startsWith('.devwiki/') && !/\.md$/i.test(file)) || BINARY_EXT.test(file)) continue;
    const abs = realInside(paths.root, file);
    // git 목록에는 폴더로 가는 링크와 서브모듈도 있다
    const stat = abs === null ? undefined : statSync(abs);
    if (abs === null || !stat?.isFile() || stat.size > MAX_SCAN_BYTES) continue;
    const lines = readFileSync(abs, 'utf8').split(/\r?\n/);
    const isMd = /\.md$/i.test(file);
    lines.forEach((line, i) => {
      const hits = new Set<string>();
      for (const source of moved.keys()) if (line.includes(source)) hits.add(source);
      if (isMd) {
        for (const m of line.matchAll(MD_LINK)) {
          const r = resolveTarget(file, m[3]!);
          if (r && moved.has(r.path)) hits.add(r.path);
        }
      }
      for (const source of hits) out.push({ file, line: i + 1, source, id: moved.get(source)! });
    });
  }
  return out;
}

/**
 * 계획대로 옮긴다. 검사를 먼저 다 하고 나서 쓴다. dryRun이면 쓰지 않고 결과만 돌려준다.
 * 원본 Markdown은 지운다(원본이 둘이면 AI가 어느 쪽을 고칠지 헷갈린다). 이미지 등 다른 파일은 그 자리에 둔다.
 */
export function applyMigration(
  paths: WikiPaths,
  docs: readonly IntentDoc[],
  plan: MigratePlan,
  t: Translate,
  now: Date,
  dryRun: boolean,
): MigrateResult {
  validatePlan(paths, docs, plan);
  const entries = plan.files.filter(f => f.kind !== 'skip');
  const moved = new Map(entries.map(f => [f.source, f.id!]));
  const added = addedTimes(paths.root, entries.map(f => f.source));
  const warnings: MigrateWarning[] = [];
  const outputs: { file: string; content: string; entry: PlanEntry; lines: number }[] = [];
  const requests: RequestItem[] = [];

  for (const entry of entries) {
    const original = readFileSync(join(paths.root, entry.source), 'utf8').replace(/\r\n/g, '\n');
    let body = rewriteLinks(original, entry.source, entry.id!, moved, target => warnings.push({ key: 'migrate.linkOutside', params: { source: entry.source, target } }));
    if (firstHeading(body) === null) body = `# ${entry.title}\n\n${body}`;
    const type = docTypeOf(entry.kind);
    const since = added.get(entry.source);
    const content = renderNewDoc(
      { id: entry.id, type, status: 'accepted', title: entry.title, parent: type === 'topic' ? (entry.parent ?? undefined) : undefined, created_at: localDate(since ?? now) },
      body,
    );
    const lines = body.trim().split('\n').length;
    if (lines > LONG_PAGE_LINES) warnings.push({ key: 'migrate.longPage', params: { id: entry.id!, source: entry.source, lines } });
    outputs.push({ file: acceptedPath(paths, type, entry.id!), content, entry, lines });
    if (entry.kind === 'checklist') {
      // 받은 시각은 체크리스트가 생긴 때로 둔다. 지금으로 두면 Stop이 "이번 세션에 받은 요청"으로 보고 모두 처리하라고 막는다.
      const at = (since ?? statSync(join(paths.root, entry.source)).birthtime).toISOString();
      for (const item of openChecklistItems(original)) {
        const text = `${item.question ? `${t('migrate.question')} ` : ''}${item.text} ${t('migrate.requestFrom', { id: entry.id! })}`.replace(/\s+/g, ' ').trim();
        requests.push({ id: '', text, status: 'open', at });
      }
    }
  }

  const result: MigrateResult = {
    written: outputs.map(o => ({ id: o.entry.id!, source: o.entry.source, path: toRepoRelative(paths.root, o.file), lines: o.lines })),
    requests: requests.length,
    outsideRefs: findOutsideRefs(paths, moved),
    warnings,
    dryRun,
  };
  if (dryRun) return result;

  for (const o of outputs) {
    mkdirSync(dirname(o.file), { recursive: true });
    writeFileAtomic(o.file, o.content);
  }
  if (requests.length) {
    updateFile(requestsFile(paths), () => {
      const items = loadRequests(paths);
      const fresh = requests.filter(r => !items.some(i => i.status === 'open' && i.text === r.text));
      result.requests = fresh.length;
      if (fresh.length) saveRequests(paths, [...items, ...fresh], t, now);
    });
  }
  for (const o of outputs) unlinkSync(join(paths.root, o.entry.source));
  return result;
}
