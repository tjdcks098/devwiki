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
    /**
     * 문법이 못 읽는 새 구문을 읽히는 글로 바꾼다. 오류가 난 파일만 바꿔 다시 읽고, 못 읽은 자리가 줄 때만 쓴다.
     * repair와 mask가 바꾼 글은 길이와 줄이 원문과 같아야 한다: 파싱에만 쓰고 노드의 위치와 글자는 원문의 것이다 (parser.ts)
     */
    repair?: (source: string) => string;
    /** 문법이 오류 없이 잘못 읽는 자리(C++ 내보내기 매크로)를 가린다. 오류로 드러나지 않으므로 늘 가리고 읽는다 */
    mask?: (source: string) => string;
    /** 최상위 선언과 그 멤버를 뽑는다. 함수 안의 지역 선언은 뽑지 않는다 (extract.ts의 기준) */
    extract: (root: Node) => ExtractedSymbol[];
    /**
     * 이름이 쓰인 곳 찾기(usages.ts)에서 이름으로 볼 노드 종류. 주석·문자열 안의 같은 글자는 이 종류가 아니라 빠진다.
     * group이 같은 언어끼리 서로 부를 수 있다고 보고 함께 찾는다 (TypeScript·TSX·JavaScript)
     */
    usage: {
      group: string;
      identifierTypes: readonly string[];
      /**
       * 이름이 적힌 꼴을 읽는다 (forms.ts가 이름만 같은 다른 것을 가린다).
       * 메서드를 받는 값 없이 맨 이름으로 부를 수 있는 언어(Java·C#·Kotlin·C++)는 두지 않는다
       */
      forms?: NameForms;
      /** 이 언어를 부를 수 있지만 심볼을 읽지 못하는 파일의 확장자 (.vue → TypeScript). 쓰인 곳을 다 찾은 것처럼 답하지 않게, 이름이 있으면 알린다 */
      unread?: readonly string[];
      sites?: SiteRules;
      /** 생성자의 색인 이름이 'Order.Order'인 언어 (C++·C#). 다른 언어의 'Error.Error'는 타입과 이름이 같은 보통 메서드다 (Go의 error 타입) */
      classNamedConstructors?: true;
    };
    /** 파일 사이 의존 관계(deps.ts). 없으면 그 언어 파일은 의존 관계를 보이지 않는다 */
    deps?: DepsSupport;
    /**
     * 자체 쿼리 없이 문법 패키지의 tags.scm으로 이름과 종류만 뽑는 기본 지원 언어 (DEC-089).
     * copy-grammars.mjs가 tags.scm을 grammars/로 같이 복사하고, 공개 여부를 모르면 코드 화면이 표시한다
     */
    basic?: true;
    /** 기본 지원이지만 공개 여부를 아는 언어. 코드 화면의 기본 지원 표시를 하지 않는다 */
    ratesExported?: true;
  };
  /**
   * 이 언어 생태계의 패키지 읽기 (package.json·Cargo.toml 등). 같은 ecosystem의 훅은 한 번만 돈다
   * (TypeScript·TSX·JavaScript가 npm을 같이 쓴다). 결과는 색인 갱신 때 meta에 담는다 (packages.ts)
   */
  packages?: PackageSupport;
}

/** 이름이 쓰인 자리의 꼴. 무엇이 있는지는 언어가 정한다 (Go: bare·member·pkg, Java·Kotlin: own). 'any'는 가릴 수 없다는 뜻이다 */
export interface Site {
  form: string;
  /** 꼴에 딸린 이름: 패키지로 한정했으면 그 import 경로(Go), 자기 타입의 멤버면 그 심볼 이름(Java·Kotlin) */
  spec?: string;
}

/** 자리의 문법만으로 가리킬 수 없는 정의를 아는 언어의 규칙. 없으면 이름만 맞춘다. 부르는 것과 쓰인 곳이 같은 규칙을 쓴다 */
export interface SiteRules {
  /** 파일 하나를 읽을 준비를 하고, 이름 노드의 꼴을 돌려주는 함수를 만든다 */
  read: (root: Node) => (n: Node) => Site;
  fits: (site: Site, from: string, target: { path: string; kind: string; symbol: string }, ctx: ResolveContext) => boolean;
}

export interface NameForms {
  /** 파일에서 먼저 볼 노드 종류 (import, 구조 분해, 타입 매개변수). 이름 노드를 모을 때 함께 모은다: 나무를 한 번 더 훑으면 그만큼 느리다 */
  from: readonly string[];
  /**
   * from의 노드들로 그 파일의 이름을 읽는 함수를 만든다. undefined는 가릴 수 없다는 뜻이다
   * @param isOutside import 대상(소스에 적힌 그대로)이 저장소 밖의 것인가
   */
  read: (nodes: readonly Node[], isOutside: (spec: string) => boolean) => (n: Node) => NameForm | undefined;
}

/** 이름이 적힌 꼴 */
export type NameForm =
  /**
   * 앞에 아무것도 없다: f(). imported는 이 파일이 그 이름을 import했다(또는 모두 가져와 알 수 없다)는 뜻이다. 아니면 이 파일의 것이다.
   * unpacked는 구조 분해로 꺼낸 이름이라 메서드일 수 있다는 뜻이다 (const { pick } = box; pick())
   */
  | { kind: 'bare'; imported: boolean; unpacked?: boolean }
  /** 이름표라 쓰인 것이 아니다: 객체의 키({ f: 1 }), 이름 붙인 인자(g(f=1)) */
  | { kind: 'label' }
  /** 지금 타입의 것: this.f(), self.f(), Self::f() */
  | { kind: 'own' }
  /** 윗 타입의 것: super.f() */
  | { kind: 'super' }
  /** 모듈의 것: ns.f(), food::f(), import하는 자리의 이름. name은 앞 이름이 소문자로 지은 타입일 수도 있을 때(Rust f32x4::splat) 그 이름 */
  | { kind: 'module'; name?: string }
  /** 타입 매개변수나 연관 타입의 것: T::f(). 실제 타입은 모른다 */
  | { kind: 'abstract' }
  /** 저장소 밖의 것: /x/.exec(), Promise.all(), 바깥 패키지에서 import한 이름 */
  | { kind: 'outside' }
  /** 값이나 클래스의 것: x.f(). name은 바로 앞 이름(이름 하나가 아니면 null), imported는 그 값이 import한 이름에서 시작해 모듈일 수도 있다는 뜻이다 */
  | { kind: 'value'; name: string | null; imported: boolean }
  /** 타입의 것: Vec::f() */
  | { kind: 'type'; name: string };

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
  /** npm: package.json의 imports ('#lib/*') → 후보 경로. 이 패키지 안에서만 쓴다 */
  imports?: Record<string, string[]>;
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
  /** 파서가 일부만 읽은 파일인가. 정의가 있는데 심볼이 빠졌을 수 있다 */
  partial: (path: string) => boolean;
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
  /** 추출 판 5까지가 이 자리에서 담던 대상들 (보지 않던 자리면 빈 목록). 없으면 spec과 같다. 구조 연결의 옛 기준점을 알아보는 데만 쓴다 (links.ts) */
  older?: readonly string[];
}

/** 다른 파일과 이어질 수 있는 함수의 선언이나 정의 하나 (DepsSupport.functions) */
export interface LinkedFunction {
  /** 색인의 이름 (qualified_name). 한 헤더에 'open'과 'File.open'이 함께 있으면 이것으로 가린다 */
  symbol: string;
  /** 바깥 이름 공간과 클래스까지 점으로 이은 이름 ('sim.World.tick') */
  path: string;
  /** 앞에 이름 공간이나 클래스를 적지 않은 정의인가. 그러면 path가 전부이고, 아니면 using으로 줄여 적었을 수 있다 */
  exact: boolean;
  hasBody: boolean;
}

export interface DepsSupport {
  imports: (root: Node) => ImportRef[];
  /**
   * spec에 가져온 이름까지 들어가는 언어(Rust 'crate::food::Store', Python '.food.Store', Java 'a.food.Store')만 둔다: 저장소 밖을 가리키는 spec에서 이름을 뗀 모듈.
   * 구조 연결은 이름을 뺀 것을 본다 (links.ts)
   */
  moduleOf?: (spec: string) => string;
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
  /** 같은 패키지라도 from이 to의 것을 쓸 수 있는가. 없으면 늘 쓸 수 있다 (Go는 _test.go가 아닌 파일이 _test.go의 것을 쓰지 못한다) */
  sees?: (from: string, to: string) => boolean;
  /** 한 패키지 안에서 이름이 하나뿐인 언어에서, 같은 패키지의 다른 파일이 같은 이름을 정의하면 빌드마다 하나만 쓰는 한 심볼로 볼 파일인가 (Go의 운영체제별 파일) */
  uniqueNames?: (path: string) => boolean;
  /**
   * import하지도, 같은 패키지에 있지도 않지만 보이는 파일: 건너 include한 헤더(C·C++), 바깥 namespace(C#).
   * 이렇게 보이는 클래스의 멤버는 그 클래스 이름이 쓰는 파일에 나올 때만 확인된 것으로 본다:
   * 파일이 많이 걸려, 그러지 않으면 표준 라이브러리의 size()·clear()까지 저장소의 것으로 확인된다
   * @param targetsOf 색인에 담긴 그 파일의 import 대상
   */
  reachable?: (path: string, ctx: ResolveContext, targetsOf: (path: string) => ReadonlySet<string>) => ReadonlySet<string>;
  /**
   * 선언(헤더의 원형)과 정의(.c·.cpp의 본문)를 다른 파일에 나눠 두는 언어만 둔다: 이 파일의 함수 선언과 정의.
   * 정의 파일은 아무도 import하지 않으므로, 쓰인 곳·부르는 것은 정의와 그 파일이 import한 원형을 한 심볼로 본다 (deps.ts의 declarationPairs).
   * 다른 파일에서 부를 수 없는 함수(static, 이름 없는 이름 공간)는 넣지 않는다
   */
  functions?: (root: Node) => LinkedFunction[];
  /**
   * 이 파일을 쓰는 파일을 찾을 때, 파싱하기 전에 글자로 거를 낱말들 (하나라도 있어야 후보).
   * 다른 파일이 이 파일을 가리키려면 이 중 하나를 적어야 한다
   */
  needles: (target: string) => string[];
}

/** 파싱하지 않고 이름만 기록하는 언어 (status 집계와 소스 강조용) */
export const named = (id: string, ...extensions: string[]): LanguageModule => ({ id, extensions });
