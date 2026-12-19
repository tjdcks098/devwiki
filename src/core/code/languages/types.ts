import type { Node } from 'web-tree-sitter';
import type { ExtractedSymbol } from '../extract.ts';

/**
 * 언어 하나가 DevWiki에 주는 것. 새 언어는 이 꼴의 모듈 하나를 만들어 languages/index.ts 목록에 넣으면 된다.
 * 색인·파서·문법 복사 스크립트가 모두 이 목록만 읽는다.
 */
export interface LanguageModule {
  /** 인덱스(files.lang)와 GUI(소스 강조)가 같이 쓰는 언어 이름 */
  id: string;
  /** 소문자, 점 포함 ('.rs') */
  extensions: readonly string[];
  /** tree-sitter로 심볼을 뽑는 언어만 둔다. 없으면 언어 이름만 기록하고 파싱하지 않는다 */
  parse?: {
    /** 문법 wasm이 든 npm 패키지 (개발 의존성, scripts/copy-grammars.mjs가 wasm만 grammars/로 복사) */
    package: string;
    wasm: string;
    /** 최상위 선언과 그 멤버를 뽑는다. 함수 안의 지역 선언은 뽑지 않는다 (extract.ts의 기준) */
    extract: (root: Node) => ExtractedSymbol[];
    /**
     * 이름이 쓰인 곳 찾기(usages.ts)에서 이름으로 볼 노드 종류. 주석·문자열 안의 같은 글자는 이 종류가 아니라 빠진다.
     * group이 같은 언어끼리 서로 부를 수 있다고 보고 함께 찾는다 (TypeScript·TSX·JavaScript)
     */
    usage: { group: string; identifierTypes: readonly string[] };
    /** 파일 사이 의존 관계(deps.ts). 없으면 그 언어 파일은 의존 관계를 보이지 않는다 */
    deps?: DepsSupport;
    /**
     * 자체 쿼리 없이 문법 패키지의 tags.scm으로 이름과 종류만 뽑는 기본 지원 언어 (DEC-089).
     * 공개 여부와 문서 주석이 없다. copy-grammars.mjs가 tags.scm을 grammars/로 같이 복사하고, 코드 화면이 표시한다
     */
    basic?: true;
  };
  /**
   * 이 언어 생태계의 패키지 읽기 (package.json·Cargo.toml 등). 같은 ecosystem의 훅은 한 번만 돈다
   * (TypeScript·TSX·JavaScript가 npm을 같이 쓴다). 결과는 색인 갱신 때 meta에 담는다 (packages.ts)
   */
  packages?: PackageSupport;
}

/** 저장소 안의 패키지 하나 (npm 패키지, Cargo 패키지) */
export interface PackageInfo {
  /** 'npm' | 'cargo'. 같은 생태계 언어의 import만 이 패키지로 푼다 */
  ecosystem: string;
  /** 패키지 디렉터리 (루트는 '') */
  dir: string;
  /** manifest의 이름. 없으면 '' (import로 가리킬 수 없다) */
  name: string;
  manifest: string;
  version?: string;
  description?: string;
  /** 진입점 후보 (저장소 경로, 앞의 것부터). 확장자 규칙을 거쳐 색인에 있는 첫 파일이 진입점이다 */
  entries: string[];
  /** npm exports의 하위 경로 ('./sub', './*') → 후보 경로 ('*'는 그대로) */
  subpaths?: Record<string, string[]>;
  /** Cargo: use에 쓰는 크레이트 이름 (- → _) */
  crate?: string;
  /** Cargo: 의존 이름을 바꾼 것 (use에 쓰는 이름 → 패키지 이름) */
  renames?: Record<string, string>;
}

/** tsconfig.json의 paths 별칭. dir 아래 파일에 가장 깊은 것 하나가 적용된다 */
export interface PathAliases {
  /** tsconfig가 있는 디렉터리 (적용 범위) */
  dir: string;
  /** paths 대상의 기준 디렉터리 (baseUrl, 없으면 paths를 적은 설정의 디렉터리) */
  base: string;
  paths: Record<string, string[]>;
  config: string;
}

export interface PackageIndex {
  packages: PackageInfo[];
  aliases: PathAliases[];
  /** 읽지 못한 manifest (형식 오류 등). 그 패키지만 빠진다 */
  errors: { path: string; message: string }[];
}

/** import 해석에 주는 맥락: 인덱스에 있는 경로인지와 저장소의 패키지·별칭. 뒤의 셋은 처음 부를 때 색인에서 읽는다 */
export interface ResolveContext {
  has: (path: string) => boolean;
  packages: PackageIndex;
  /** 디렉터리 바로 아래 파일 (하위 디렉터리 제외) */
  inDir: (dir: string) => readonly string[];
  /** 파일 이름이 같은 파일 ('b.h' → 'a/b.h', 'c/b.h') */
  named: (fileName: string) => readonly string[];
  /** 이 언어 묶음(usage.group) 파일 가운데 이 이름의 package·namespace를 선언한 파일 (색인의 module 심볼) */
  declaring: (group: string, name: string) => readonly string[];
  /** 이 파일이 선언한 package·namespace 이름 */
  declaredBy: (path: string) => readonly string[];
  /** 이 파일의 심볼 이름 (qualified_name) */
  symbolsOf: (path: string) => ReadonlySet<string>;
}

export interface PackageSupport {
  ecosystem: string;
  /** 이 파일이 바뀌면 패키지를 다시 읽는다 */
  isManifest: (path: string) => boolean;
  /** 진입점 후보 중 색인에 있는 파일 (확장자 규칙이 있는 생태계만 둔다. 없으면 후보와 정확히 같은 경로) */
  entry?: (p: PackageInfo, has: (path: string) => boolean) => string | null;
  /** files는 인덱스의 모든 경로, readText는 저장소 경로의 글 (못 읽으면 null) */
  read: (files: readonly string[], readText: (path: string) => string | null) => PackageIndex;
}

/** 다른 파일이나 패키지를 가리키는 자리 하나 (import·use·mod) */
export interface ImportRef {
  /** 소스에 적힌 대로의 대상 ('./x.ts', 'crate::sim::food::Store') */
  spec: string;
  line: number;
}

export interface DepsSupport {
  imports: (root: Node) => ImportRef[];
  /**
   * spec이 가리키는 저장소 안 파일. 외부 패키지이거나 찾지 못하면 null.
   * 패키지 하나를 가리키는 import(Go import, Java 'a.b.*', C# using)는 그 패키지의 파일 전부다
   */
  resolve: (from: string, spec: string, ctx: ResolveContext) => string | readonly string[] | null;
  /**
   * import 없이 서로 쓰는 같은 패키지의 파일 (자기 포함). 쓰인 곳·부르는 것에서 import한 파일처럼 확인된 것으로 본다.
   * 없으면 같은 패키지라는 개념이 없는 언어다 (TS·Rust·Python은 파일마다 import한다)
   */
  packageMates?: (path: string, ctx: ResolveContext) => readonly string[];
  /**
   * 이 파일을 쓰는 파일을 찾을 때, 파싱하기 전에 글자로 거를 낱말들 (하나라도 있어야 후보).
   * 다른 파일이 이 파일을 가리키려면 이 중 하나를 적어야 한다
   */
  needles: (target: string) => string[];
}

/** 파싱하지 않고 이름만 기록하는 언어 (status 집계와 소스 강조용) */
export const named = (id: string, ...extensions: string[]): LanguageModule => ({ id, extensions });
