// LLM 제공자 (MS-003): 심볼 설명 작업 글을 보내고 심볼별 설명을 받는다.
// 제공자마다 모듈 하나를 두고, 어떤 제공자가 있는지는 이 파일의 목록 한 곳만 본다 (언어 모듈과 같은 방식, DEC-057).
// 제공자 SDK는 선택 의존성이라 실행기가 돌 때만 불러온다. 실행기를 쓰지 않는 설치에는 영향이 없다.
import type { Config } from '../config/index.ts';
import { DevWikiError } from '../errors.ts';
import { CLAUDE_DEFAULT_MODEL, claudeProvider } from './claude.ts';

/** 작업 하나를 보낼 때의 글. id는 작업 ID라 묶음 결과를 작업에 되돌려 붙이는 열쇠로도 쓴다 */
export interface ExplainRequest {
  id: string;
  system: string;
  /** 모든 작업에 똑같이 붙는 참고 자료(용어집). 작업 글과 달리 바뀌지 않아 제공자가 캐시할 수 있다 */
  reference?: string;
  prompt: string;
}

export interface LlmUsage {
  /** 입력 토큰 전체 (캐시에서 읽거나 캐시에 쓴 것 포함) */
  input: number;
  output: number;
  /** 그중 캐시에서 읽은 것 */
  cacheRead?: number;
  /** 그중 캐시에 쓴 것 */
  cacheWrite?: number;
}

/** 고를 수 있는 모델 하나 */
export interface LlmModel {
  id: string;
  name: string;
}

export interface ExplainReply {
  /** 심볼(qualified_name) → 설명 */
  explanations: Record<string, string>;
  usage: LlmUsage;
}

/** 묶음(batch)의 결과. 끝나지 않았으면 replies는 비어 있다 */
export interface BatchCollect {
  ended: boolean;
  replies: Map<string, ExplainReply | { error: Error | string }>;
}

export interface LlmProvider {
  name: string;
  model: string;
  explain(req: ExplainRequest): Promise<ExplainReply>;
  /** 인증과 연결만 확인한다. 요금이 들지 않는 호출을 쓴다 */
  check?(): Promise<void>;
  /** 키 없이도 보일 모델 목록. 조회가 안 될 때 쓴다 */
  knownModels?: readonly LlmModel[];
  /** 이 인증으로 쓸 수 있는 모델을 묻는다 (요금 없음) */
  listModels?(): Promise<LlmModel[]>;
  /** 묶음 처리를 지원하는 제공자만. 묶음 ID를 돌려준다 */
  submitBatch?(reqs: readonly ExplainRequest[]): Promise<string>;
  collectBatch?(batchId: string): Promise<BatchCollect>;
}

/**
 * 제공자가 돌려줄 모양. 심볼 이름을 키로 하는 객체 대신 목록으로 받는다:
 * 키가 정해지지 않은 객체는 구조화 출력 스키마로 묶기 어렵다
 */
const ExplainOutput = (z: typeof import('zod').z) =>
  z.object({
    explanations: z.array(z.object({ symbol: z.string(), text: z.string() })),
  });

let explainOutput: Promise<ReturnType<typeof ExplainOutput>> | undefined;

/** 출력 스키마. zod는 실행기가 LLM을 부를 때만 불러온다: 정적 import면 hook·CLI 프로세스마다 50ms쯤 더 든다 */
export const explainOutputSchema = () => (explainOutput ??= import('zod').then(m => ExplainOutput(m.z)));

export const toExplanations = (out: { explanations: readonly { symbol: string; text: string }[] }): Record<string, string> =>
  Object.fromEntries(out.explanations.map(e => [e.symbol, e.text]));

/** 설정이 고른 제공자. none이면 실행하지 않는다. SDK는 처음 부를 때 불러온다 */
export function loadProvider(config: Config['llm']): LlmProvider {
  switch (config.provider) {
    case 'claude':
      return claudeProvider(config);
    case 'none':
      throw new DevWikiError('llm.disabled');
  }
}

/** 설정에 모델이 비었을 때 쓰는 모델 (화면에 보이려고) */
export function effectiveModel(config: Config['llm']): string {
  if (config.model) return config.model;
  return config.provider === 'claude' ? CLAUDE_DEFAULT_MODEL : '';
}
