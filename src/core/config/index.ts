import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { insideRepo, writeFileAtomic } from '../fsx.ts';
import { isMap, isScalar, parse, parseDocument, stringify } from 'yaml';
import { isHeavyGlob } from '../code/glob.ts';
import { DevWikiError, type MessageRef } from '../errors.ts';
import { LANGS, type LangSetting, type Translate } from '../i18n/index.ts';
import { isGitDirName } from '../paths.ts';

export interface Config {
  language: LangSetting;
  exclude: string[];
  brief: {
    tokens: number;
    staleTop: number;
    reconfirmTop: number;
  };
  lifecycle: {
    reconfirmDays: number;
    changeRatio: number;
  };
  push: {
    /** inject: 주입·차단을 한다. observe: 판단만 하고 "했어야 할 일"을 기록한다 (검증 기간 관찰 주간용) */
    mode: PushMode;
  };
  describe: {
    /** 주제 설명 비율의 분모에서 뺄 파일 (lock 같은 생성물). 인덱스와 연결에는 남는다 */
    exclude: string[];
  };
  review: {
    /**
     * 주요 코드(glob). AI가 해소한 stale 중 여기에 걸린 것만 사람이 확인한다. 비면 모두 확인한다 (DEC-091).
     * GUI 코드 탭의 '주요 코드' 토글이 고친다
     */
    watch: string[];
  };
  gui: {
    /** GUI 서버 포트. auto면 프로젝트 경로로 정한 고정 포트를 쓴다 (바로가기·북마크 주소가 바뀌지 않게) */
    port: 'auto' | number;
  };
  fallback: {
    /** 관리 구역(지시문과 방향 요약)을 둘 AI 지시 파일 (루트 기준). hook이 없는 AI 도구용이다. 비우면 쓰지 않는다 (DEC-103) */
    files: string[];
  };
  llm: {
    /** 작업 큐를 직접 처리할 LLM 제공자. none이면 실행기가 돌지 않는다: 코드를 밖으로 보내는 일이라 사람이 켠다 (MS-003) */
    provider: LlmProviderName;
    /** 모델 ID. 비우면 제공자의 기본 모델 */
    model: string;
    effort: LlmEffort;
  };
}

export const LLM_PROVIDERS = ['none', 'claude'] as const;
export type LlmProviderName = (typeof LLM_PROVIDERS)[number];
export const LLM_EFFORTS = ['low', 'medium', 'high'] as const;
export type LlmEffort = (typeof LLM_EFFORTS)[number];

export const PUSH_MODES = ['inject', 'observe'] as const;
export type PushMode = (typeof PUSH_MODES)[number];

// 값의 근거는 PLAN.md §3·§7 합의값이다.
export const DEFAULT_CONFIG: Config = {
  language: 'auto',
  // '**/'를 붙여 하위 폴더의 같은 이름도 제외한다. git 저장소에서는 .gitignore가 함께 적용된다.
  exclude: ['**/node_modules/**', '**/dist/**', '**/build/**', '**/coverage/**', '**/.git/**', '.devwiki/**'],
  // 3000은 실측에 맞춘 어림 기준이다. 옛 어림(한국어를 약 35% 적게 셈)의 2000과 실제 분량이 비슷하다
  brief: { tokens: 3000, staleTop: 5, reconfirmTop: 2 },
  lifecycle: { reconfirmDays: 30, changeRatio: 0.3 },
  push: { mode: 'inject' },
  describe: { exclude: ['**/*.lock', '**/package-lock.json', '**/pnpm-lock.yaml', '**/go.sum'] },
  review: { watch: [] },
  gui: { port: 'auto' },
  fallback: { files: ['AGENTS.md'] },
  llm: { provider: 'none', model: '', effort: 'medium' },
};

export interface LoadedConfig {
  config: Config;
  /** 무시된 알 수 없는 키 (점 표기). 동작은 계속하되 사용자에게 알린다. */
  unknownKeys: string[];
  /** 읽은 설정 글. 파일이 없으면 빈 글 */
  text: string;
}

type Check = (value: unknown, key: string) => void;

/** saved를 주면 파일 대신 그 글을 읽는다 (전에 읽어 둔 설정). 오류에는 file을 적는다 */
export function loadConfig(file: string, saved?: string): LoadedConfig {
  // CLI와 허브는 위키를 열기 전에 설정만 읽기도 하므로, 밖을 가리키는 링크인지 여기서도 본다
  if (saved === undefined) insideRepo(dirname(dirname(file)), file);
  if (saved === undefined && !existsSync(file)) return { config: structuredClone(DEFAULT_CONFIG), unknownKeys: [], text: '' };

  let raw: unknown;
  let text = '';
  try {
    text = saved ?? readFileSync(file, 'utf8');
    raw = parse(text);
  } catch (e) {
    throw new DevWikiError('config.parseError', { file, detail: (e as Error).message });
  }
  // 빈 파일은 기본값으로 본다.
  if (raw === null || raw === undefined) return { config: structuredClone(DEFAULT_CONFIG), unknownKeys: [], text };

  const fail = (key: string, problem: MessageRef): never => {
    throw new DevWikiError('config.invalid', { file, key }, problem);
  };
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  const isInt = (v: unknown): v is number => Number.isInteger(v);

  const globs: Check = (v, k) => {
    if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) fail(k, { key: 'config.expected.stringArray' });
    const heavy = (v as string[]).find(isHeavyGlob);
    if (heavy !== undefined) fail(k, { key: 'config.expected.lightGlob', params: { glob: heavy.slice(0, 80) } });
  };

  const checks: Record<string, Check> = {
    language: (v, k) => {
      if (v !== 'auto' && !LANGS.includes(v as never)) fail(k, { key: 'config.expected.oneOf', params: { values: ['auto', ...LANGS].join(', ') } });
    },
    exclude: globs,
    'brief.tokens': (v, k) => { if (!isInt(v) || v <= 0) fail(k, { key: 'config.expected.positiveInt' }); },
    'brief.staleTop': (v, k) => { if (!isInt(v) || v < 0) fail(k, { key: 'config.expected.nonNegativeInt' }); },
    'brief.reconfirmTop': (v, k) => { if (!isInt(v) || v < 0) fail(k, { key: 'config.expected.nonNegativeInt' }); },
    'lifecycle.reconfirmDays': (v, k) => { if (!isInt(v) || v <= 0) fail(k, { key: 'config.expected.positiveInt' }); },
    'lifecycle.changeRatio': (v, k) => { if (typeof v !== 'number' || !(v > 0 && v <= 1)) fail(k, { key: 'config.expected.ratio' }); },
    'push.mode': (v, k) => {
      if (!PUSH_MODES.includes(v as never)) fail(k, { key: 'config.expected.oneOf', params: { values: PUSH_MODES.join(', ') } });
    },
    'describe.exclude': globs,
    'review.watch': globs,
    'gui.port': (v, k) => { if (v !== 'auto' && !(isInt(v) && v > 0 && v <= 65535)) fail(k, { key: 'config.expected.port' }); },
    // 루트 밖 파일을 고치지 않게 루트 기준 상대 경로만 받는다
    'fallback.files': (v, k) => {
      if (!Array.isArray(v) || v.some(x => typeof x !== 'string' || !x || /^([a-zA-Z]:)?[\\/]/.test(x) || x.split(/[\\/]/).some(p => p === '..' || isGitDirName(p)))) fail(k, { key: 'config.expected.relativePaths' });
    },
    'llm.provider': (v, k) => {
      if (!LLM_PROVIDERS.includes(v as never)) fail(k, { key: 'config.expected.oneOf', params: { values: LLM_PROVIDERS.join(', ') } });
    },
    'llm.model': (v, k) => { if (typeof v !== 'string') fail(k, { key: 'config.expected.string' }); },
    'llm.effort': (v, k) => {
      if (!LLM_EFFORTS.includes(v as never)) fail(k, { key: 'config.expected.oneOf', params: { values: LLM_EFFORTS.join(', ') } });
    },
  };

  // 맵이 아니면 값 하나가 틀린 것이 아니라 파일이 깨진 것이다 (UTF-16으로 다시 씀, 키 가운데서 잘림)
  if (!isObject(raw)) throw new DevWikiError('config.parseError', { file }, { key: 'config.expected.object' });
  const config = structuredClone(DEFAULT_CONFIG) as unknown as Record<string, unknown>;
  const unknownKeys: string[] = [];

  // 기본값의 모양을 따라 내려가며 덮어쓴다. 목록은 합치지 않고 통째로 바꾼다.
  const merge = (target: Record<string, unknown>, source: Record<string, unknown>, prefix: string) => {
    for (const [k, v] of Object.entries(source)) {
      const key = prefix ? `${prefix}.${k}` : k;
      // in으로 보면 __proto__가 통과해, 설정 파일 하나가 이 프로세스의 모든 객체를 바꾼다
      if (!Object.hasOwn(target, k)) { unknownKeys.push(key); continue; }
      const current = target[k];
      if (isObject(current)) {
        if (!isObject(v)) fail(key, { key: 'config.expected.object' });
        merge(current, v as Record<string, unknown>, key);
        continue;
      }
      checks[key]?.(v, key);
      target[k] = v;
    }
  };
  merge(config, raw as Record<string, unknown>, '');
  const out = config as unknown as Config;
  // glob은 루트 기준 경로('data/x')와 맞추므로 앞의 './'가 붙으면 아무것과도 맞지 않는다. 같은 뜻으로 고쳐 읽는다
  const noDot = (patterns: string[]) => patterns.map(p => p.replace(/^(\.\/)+/, ''));
  out.exclude = noDot(out.exclude);
  out.describe.exclude = noDot(out.describe.exclude);
  return { config: out, unknownKeys, text };
}

/** init이 쓰는 설정 파일 본문. 주석은 현재 언어로 쓴다. */
export function renderConfigTemplate(t: Translate, language: LangSetting = DEFAULT_CONFIG.language): string {
  const d = DEFAULT_CONFIG;
  return [
    `# ${t('config.template.header')}`,
    '',
    `# ${t('config.template.language')}`,
    `language: ${language}`,
    '',
    `# ${t('config.template.exclude')}`,
    'exclude:',
    ...d.exclude.map(p => `  - "${p}"`),
    '',
    `# ${t('config.template.brief')}`,
    'brief:',
    `  tokens: ${d.brief.tokens}        # ${t('config.template.briefTokens')}`,
    `  staleTop: ${d.brief.staleTop}        # ${t('config.template.staleTop')}`,
    `  reconfirmTop: ${d.brief.reconfirmTop}    # ${t('config.template.reconfirmTop')}`,
    '',
    `# ${t('config.template.lifecycle')}`,
    'lifecycle:',
    `  reconfirmDays: ${d.lifecycle.reconfirmDays}   # ${t('config.template.reconfirmDays')}`,
    `  changeRatio: ${d.lifecycle.changeRatio}    # ${t('config.template.changeRatio')}`,
    '',
    `# ${t('config.template.push')}`,
    'push:',
    `  mode: ${d.push.mode}    # ${t('config.template.pushMode')}`,
    '',
    `# ${t('config.template.describe')}`,
    'describe:',
    '  exclude:',
    ...d.describe.exclude.map(p => `    - "${p}"`),
    '',
    `# ${t('config.template.review')}`,
    'review:',
    '  watch: []',
    '',
    `# ${t('config.template.gui')}`,
    'gui:',
    `  port: ${d.gui.port}    # ${t('config.template.guiPort')}`,
    '',
    `# ${t('config.template.fallback')}`,
    'fallback:',
    '  files:',
    ...d.fallback.files.map(p => `    - "${p}"`),
    '',
    `# ${t('config.template.llm')}`,
    'llm:',
    `  provider: ${d.llm.provider}    # ${t('config.template.llmProvider')}`,
    `  model: ""    # ${t('config.template.llmModel')}`,
    `  effort: ${d.llm.effort}    # ${t('config.template.llmEffort')}`,
    '',
  ].join('\n');
}

/**
 * 설정 파일의 최상위 절 하나를 바꾼다 (GUI가 고치는 설정용). 그 절의 글자만 갈아 끼워,
 * 다른 절의 줄 끝 주석 정렬과 빈 줄은 사람이 쓴 그대로 둔다 (yaml로 통째로 다시 쓰면 정렬이 무너진다).
 * 절이 없으면 템플릿처럼 빈 줄과 설명 주석을 붙여 끝에 더하고, 파일이 없으면 템플릿으로 만든 뒤 바꾼다
 */
export function writeConfigSection(file: string, section: keyof Config, value: unknown, t: Translate): void {
  const raw = existsSync(file) ? readFileSync(file, 'utf8') : renderConfigTemplate(t);
  const text = raw.replace(/\r\n/g, '\n');
  // 원래 줄바꿈(CRLF)을 지킨다. 한 절 때문에 파일 전체가 diff에 오르지 않게
  const save = (out: string) => writeFileAtomic(file, raw.includes('\r\n') ? out.replace(/\n/g, '\r\n') : out);
  const rendered = stringify({ [section]: value });
  const doc = parseDocument(text);
  const pair = isMap(doc.contents) ? doc.contents.items.find(p => isScalar(p.key) && p.key.value === section) : undefined;
  const start = isScalar(pair?.key) ? pair.key.range?.[0] : undefined;
  let end = (pair?.value as { range?: [number, number, number] } | null | undefined)?.range?.[1] ?? (isScalar(pair?.key) ? pair.key.range?.[2] : undefined);
  if (start === undefined || end === undefined) {
    const base = text === '' || text.endsWith('\n') ? text : `${text}\n`;
    save(`${base}\n# ${t(`config.template.${section}`)}\n${rendered}`);
    return;
  }
  // 값 끝이 줄 가운데면(스칼라 값 등) 그 줄 끝까지 바꾼다
  if (end > 0 && text[end - 1] !== '\n') end = text.indexOf('\n', end) < 0 ? text.length : text.indexOf('\n', end) + 1;
  save(text.slice(0, start) + rendered + text.slice(end));
}
