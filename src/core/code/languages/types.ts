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
}

/** 다른 파일이나 패키지를 가리키는 자리 하나 (import·use·mod) */
export interface ImportRef {
  /** 소스에 적힌 대로의 대상 ('./x.ts', 'crate::sim::food::Store') */
  spec: string;
  line: number;
}

export interface DepsSupport {
  imports: (root: Node) => ImportRef[];
  /** spec이 가리키는 저장소 안 파일. 외부 패키지이거나 찾지 못하면 null. has는 인덱스에 있는 경로인지 */
  resolve: (from: string, spec: string, has: (path: string) => boolean) => string | null;
  /**
   * 이 파일을 쓰는 파일을 찾을 때, 파싱하기 전에 글자로 거를 낱말들 (하나라도 있어야 후보).
   * 다른 파일이 이 파일을 가리키려면 이 중 하나를 적어야 한다
   */
  needles: (target: string) => string[];
}

/** 파싱하지 않고 이름만 기록하는 언어 (status 집계와 소스 강조용) */
export const named = (id: string, ...extensions: string[]): LanguageModule => ({ id, extensions });
