// Claude 제공자: 공식 SDK(@anthropic-ai/sdk, 선택 의존성)로 부른다.
// 인증 순서: 환경변수(ANTHROPIC_API_KEY 등) → 설정 화면에서 OS 보관소에 넣은 키(keystore.ts) → SDK 기본(`ant auth login` 프로필).
// 키는 위키에 저장하지 않는다.
import type Anthropic from '@anthropic-ai/sdk';
import type { Config } from '../config/index.ts';
import { DevWikiError } from '../errors.ts';
import { envCredential, loadKey } from './keystore.ts';
import { explainOutputSchema, toExplanations, type LlmModel, type BatchCollect, type ExplainReply, type ExplainRequest, type LlmProvider } from './provider.ts';
// provider.ts가 이 파일을 불러오고 이 파일은 provider.ts의 값(explainOutputSchema)을 쓴다. 둘 다 함수 안에서만 쓰여 순환이 문제되지 않는다

export const CLAUDE_DEFAULT_MODEL = 'claude-sonnet-5-5';
/** 키가 없거나 모델 조회가 안 될 때 보일 목록 (현행 모델) */
export const CLAUDE_MODELS: readonly LlmModel[] = [
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
  { id: 'claude-fable-5-2', name: 'Claude Fable 5.2' },
];
const MAX_TOKENS = 16000;
/** 거절(refusal)되면 서버가 다른 모델로 이어 처리한다. 이 기능을 받는 모델에만 붙인다(Haiku 등은 400) */
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const FALLBACK_MODELS = /^claude-(sonnet-5-5|opus-5|fable-5)/;

type Sdk = typeof import('@anthropic-ai/sdk');

async function loadSdk(): Promise<Sdk> {
  try {
    return await import('@anthropic-ai/sdk');
  } catch {
    throw new DevWikiError('llm.sdkMissing', { pkg: '@anthropic-ai/sdk' });
  }
}

/** SDK 오류를 사람이 고칠 수 있는 말로 바꾼다. 인증 문제는 안내를 붙인다 */
function wrap(sdk: Sdk, e: unknown): never {
  if (e instanceof DevWikiError) throw e;
  if (e instanceof sdk.default.AuthenticationError || e instanceof sdk.default.PermissionDeniedError) throw new DevWikiError('llm.auth', { detail: e.message });
  if (e instanceof sdk.default.APIError) throw new DevWikiError('llm.apiError', { status: String(e.status ?? ''), detail: e.message });
  // 인증 정보가 하나도 없으면 SDK는 API 오류가 아닌 일반 오류를 낸다(요청 전에 멈춤)
  if (e instanceof Error && /authentication method/i.test(e.message)) throw new DevWikiError('llm.noAuth');
  throw new DevWikiError('llm.apiError', { status: '', detail: e instanceof Error ? e.message : String(e) });
}

function usageOf(u: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }) {
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const cacheWrite = u.cache_creation_input_tokens ?? 0;
  return { input: u.input_tokens + cacheRead + cacheWrite, output: u.output_tokens, cacheRead, cacheWrite };
}

/**
 * 참고 자료(용어집)는 시스템 끝에 두고 그 블록에 캐시 표시를 붙인다. 작업마다 달라지는 것은 그 뒤의 작업 글뿐이라
 * 둘째 작업부터 앞부분을 캐시에서 읽는다(5분). 모델별 최소 길이보다 짧으면 API가 오류 없이 캐시하지 않는다
 */
function systemOf(req: ExplainRequest) {
  if (!req.reference) return req.system;
  return [
    { type: 'text' as const, text: req.system },
    { type: 'text' as const, text: req.reference, cache_control: { type: 'ephemeral' as const } },
  ];
}

/** 응답 본문의 JSON을 모양에 맞춰 읽는다 (묶음 결과는 SDK가 대신 읽어 주지 않는다) */
async function parseText(content: readonly { type: string; text?: string }[]): Promise<Record<string, string>> {
  const text = content.find(b => b.type === 'text')?.text ?? '';
  const parsed = (await explainOutputSchema()).safeParse((() => { try { return JSON.parse(text); } catch { return null; } })());
  if (!parsed.success) throw new DevWikiError('llm.badOutput', { detail: text.slice(0, 200) });
  return toExplanations(parsed.data);
}

export function claudeProvider(config: Config['llm']): LlmProvider {
  const model = config.model || CLAUDE_DEFAULT_MODEL;
  let client: Anthropic | undefined;
  let sdk: Sdk | undefined;
  const ready = async () => {
    sdk ??= await loadSdk();
    if (!client) {
      // 환경변수가 있으면 SDK가 그것을 먼저 쓴다. 보관한 키는 전역 환경변수로 풀지 않고 이 클라이언트에만 넘긴다
      const apiKey = envCredential() ? null : await loadKey('claude');
      try {
        client = apiKey ? new sdk.default({ apiKey }) : new sdk.default();
      } catch (e) {
        // 인증 정보가 하나도 없으면 SDK가 만들 때 실패한다
        if (e instanceof Error && /authentication method/i.test(e.message)) throw new DevWikiError('llm.noAuth');
        throw new DevWikiError('llm.auth', { detail: e instanceof Error ? e.message : String(e) });
      }
    }
    return { sdk, client };
  };

  return {
    name: 'claude',
    model,
    knownModels: CLAUDE_MODELS,
    async listModels(): Promise<LlmModel[]> {
      const { sdk, client } = await ready();
      const out: LlmModel[] = [];
      try {
        for await (const m of client.models.list()) {
          // 실행기는 구조화 출력과 effort를 늘 보낸다. 받지 않는다고 알려진 모델(옛 Haiku 등)은 빼고, 기능 정보가 없으면 둔다
          const caps = m.capabilities;
          if (caps && (!caps.structured_outputs.supported || !caps.effort.supported)) continue;
          out.push({ id: m.id, name: m.display_name });
        }
      } catch (e) {
        wrap(sdk, e);
      }
      return out;
    },
    async check(): Promise<void> {
      const { sdk, client } = await ready();
      try {
        await client.models.list({ limit: 1 });
      } catch (e) {
        wrap(sdk, e);
      }
    },
    async explain(req: ExplainRequest): Promise<ExplainReply> {
      const { sdk, client } = await ready();
      const { betaZodOutputFormat } = await import('@anthropic-ai/sdk/helpers/beta/zod');
      try {
        const r = await client.beta.messages.parse({
          model,
          max_tokens: MAX_TOKENS,
          system: systemOf(req),
          messages: [{ role: 'user', content: req.prompt }],
          output_config: { effort: config.effort, format: betaZodOutputFormat(await explainOutputSchema()) },
          ...(FALLBACK_MODELS.test(model) && { betas: [FALLBACK_BETA], fallbacks: 'default' as const }),
        });
        if (r.stop_reason === 'refusal') throw new DevWikiError('llm.refused', { id: req.id });
        if (r.stop_reason === 'max_tokens') throw new DevWikiError('llm.truncated', { id: req.id });
        if (!r.parsed_output) throw new DevWikiError('llm.badOutput', { detail: '' });
        return { explanations: toExplanations(r.parsed_output), usage: usageOf(r.usage) };
      } catch (e) {
        wrap(sdk, e);
      }
    },
    // 묶음은 서버 쪽 fallbacks를 받지 않는다. 거절된 작업은 오류로 돌아와 큐에 남는다
    async submitBatch(reqs: readonly ExplainRequest[]): Promise<string> {
      const { sdk, client } = await ready();
      const { zodOutputFormat } = await import('@anthropic-ai/sdk/helpers/zod');
      const format = zodOutputFormat(await explainOutputSchema());
      try {
        const batch = await client.messages.batches.create({
          requests: reqs.map(req => ({
            custom_id: req.id,
            params: { model, max_tokens: MAX_TOKENS, system: systemOf(req), messages: [{ role: 'user' as const, content: req.prompt }], output_config: { effort: config.effort, format } },
          })),
        });
        return batch.id;
      } catch (e) {
        wrap(sdk, e);
      }
    },
    async collectBatch(batchId: string): Promise<BatchCollect> {
      const { sdk, client } = await ready();
      const replies: BatchCollect['replies'] = new Map();
      try {
        const batch = await client.messages.batches.retrieve(batchId);
        if (batch.processing_status !== 'ended') return { ended: false, replies };
        for await (const item of await client.messages.batches.results(batchId)) {
          const res = item.result;
          if (res.type !== 'succeeded') {
            replies.set(item.custom_id, { error: res.type === 'errored' ? res.error.error.message : res.type });
            continue;
          }
          try {
            if (res.message.stop_reason === 'refusal') throw new DevWikiError('llm.refused', { id: item.custom_id });
            replies.set(item.custom_id, { explanations: await parseText(res.message.content), usage: usageOf(res.message.usage) });
          } catch (e) {
            replies.set(item.custom_id, { error: e instanceof Error ? e : String(e) });
          }
        }
        return { ended: true, replies };
      } catch (e) {
        wrap(sdk, e);
      }
    },
  };
}
