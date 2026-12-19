// Go 생태계: 저장소 안의 go.mod마다 모듈 하나다 (go.work로 묶인 여러 모듈, 하위 폴더의 중첩 모듈 포함).
// import 경로 'example.com/m/sub'는 모듈 경로가 가장 길게 맞는 모듈의 하위 디렉터리로 푼다 (go.ts).
import { dirOf } from './paths.ts';
import type { PackageIndex, PackageSupport } from './types.ts';

/** go.mod의 module 지시문. 주석과 따옴표를 뗀다 */
export function goModulePath(text: string): string | null {
  for (const raw of text.replace(/^\uFEFF/, '').split('\n')) {
    const m = /^\s*module\s+("?)([^\s"]+)\1\s*$/.exec(raw.replace(/\/\/.*$/, ''));
    if (m) return m[2]!;
  }
  return null;
}

export const goPackages: PackageSupport = {
  ecosystem: 'go',
  isManifest: p => /(^|\/)go\.mod$/.test(p),
  read(files, readText) {
    const out: PackageIndex = { packages: [], aliases: [], errors: [] };
    for (const f of files) {
      if (!/(^|\/)go\.mod$/.test(f)) continue;
      const text = readText(f);
      if (text === null) continue;
      const name = goModulePath(text);
      if (!name) {
        out.errors.push({ path: f, message: 'no module directive' });
        continue;
      }
      // 모듈에는 진입점 파일이 없다 (패키지는 디렉터리다)
      out.packages.push({ ecosystem: 'go', dir: dirOf(f), name, manifest: f, entries: [] });
    }
    return out;
  },
};
