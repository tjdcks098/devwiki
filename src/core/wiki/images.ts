// 문서 본문의 그림 (![설명](경로)). GUI 서버가 내주는 종류와 본문 검사(깨진 그림 경고)가 같은 규칙을 쓴다
import { existsSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import type { DocWarning } from '../intent/parse.ts';
import { ENDED_STATUSES, type IntentDoc } from '../intent/model.ts';

/** 문서 그림으로 내주는 종류. SVG는 서버가 스크립트를 막는 헤더(sandbox)를 붙여 준다 */
export const DOC_IMAGE_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

/** AI가 그린 그림을 두는 자리 (루트 기준). 문서마다 <문서ID> 폴더를 둔다 */
export const DOC_ASSETS_DIR = '.devwiki/assets';

/** 본문의 그림 주소. 코드 블록과 인라인 코드 안은 예시라 뺀다. GUI(markdown.tsx)의 그림 토큰과 같은 모양이다 */
export function bodyImages(body: string): string[] {
  const prose = body.replace(/^```[\s\S]*?^```/gm, '').replace(/`[^`\n]+`/g, '');
  return [...new Set([...prose.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)].map(m => m[1]!))];
}

/**
 * 그림 주소를 루트 기준 경로로 바꾼다. '/'로 시작하면 루트 기준, 아니면 문서 위치 기준이다.
 * 바깥 주소(http: 등)는 'external', 루트 밖으로 나가면 null. GUI의 repoPath와 같은 규칙이다
 */
export function imagePath(href: string, docPath: string): string | 'external' | null {
  href = href.replace(/\\/g, '/');
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) return 'external';
  let raw = href.split('#')[0]!;
  try {
    raw = decodeURI(raw);
  } catch {
    // 잘못된 퍼센트 인코딩은 적힌 그대로 쓴다
  }
  const parts = raw.startsWith('/') ? [] : docPath.split('/').slice(0, -1);
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}

/** 루트 안의 실제 파일인지 (링크로 루트 밖을 가리키면 서버가 내주지 않으므로 없는 것으로 본다) */
export function repoFileInside(root: string, rel: string): boolean {
  const real = realpathSync(root);
  const prefix = real.endsWith(sep) ? real : real + sep;
  const file = resolve(real, rel);
  if (!file.toLowerCase().startsWith(prefix.toLowerCase()) || !existsSync(file)) return false;
  const target = realpathSync(file);
  return target.startsWith(prefix) && statSync(target).isFile();
}

/**
 * 깨진 그림 경고: 바깥 주소, 루트 밖, 받지 않는 종류, 없는 파일. checked는 확인한 저장소 경로로,
 * 경고 캐시가 그 파일들의 있고 없음이 바뀌었는지 볼 때 쓴다
 */
export function imageWarnings(root: string, docs: readonly IntentDoc[]): { warnings: DocWarning[]; checked: string[] } {
  const warnings: DocWarning[] = [];
  const checked = new Set<string>();
  for (const doc of docs) {
    if (ENDED_STATUSES.includes(doc.status)) continue;
    for (const href of bodyImages(doc.body)) {
      const path = imagePath(href, doc.path);
      const params = { path: doc.path, image: href };
      if (path === 'external') warnings.push({ path: doc.path, key: 'intent.warn.imageExternal', params });
      else if (path === null) warnings.push({ path: doc.path, key: 'intent.warn.imageOutside', params });
      else if (!DOC_IMAGE_TYPES[extname(path).toLowerCase()]) warnings.push({ path: doc.path, key: 'intent.warn.imageType', params: { ...params, types: imageTypeList() } });
      else {
        checked.add(path);
        if (!repoFileInside(root, path)) warnings.push({ path: doc.path, key: 'intent.warn.imageMissing', params });
      }
    }
  }
  return { warnings, checked: [...checked].sort() };
}

/** 캐시 열쇠용: 확인한 그림 파일들이 지금 있는지 */
export function imageState(root: string, checked: readonly string[]): string {
  return checked.map(p => (repoFileInside(root, p) ? '1' : '0')).join('');
}

export const imageTypeList = (): string => Object.keys(DOC_IMAGE_TYPES).map(e => e.slice(1)).join(', ');
