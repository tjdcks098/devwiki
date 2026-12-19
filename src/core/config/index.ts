import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parse, parseDocument } from 'yaml';
import { DevWikiError, type MessageRef } from '../errors.ts';
import { LANGS, type LangSetting, type Translate } from '../i18n/index.ts';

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
}

export const PUSH_MODES = ['inject', 'observe'] as const;
export type PushMode = (typeof PUSH_MODES)[number];

// 값의 근거는 PLAN.md §3·§7 합의값이다.
export const DEFAULT_CONFIG: Config = {
  language: 'auto',
  // '**/'를 붙여 하위 폴더의 같은 이름도 제외한다. git 저장소에서는 .gitignore가 함께 적용된다.
  exclude: ['**/node_modules/**', '**/dist/**', '**/build/**', '**/coverage/**', '**/.git/**', '.devwiki/**'],
  brief: { tokens: 2000, staleTop: 5, reconfirmTop: 2 },
  lifecycle: { reconfirmDays: 30, changeRatio: 0.3 },
  push: { mode: 'inject' },
  describe: { exclude: ['**/*.lock', '**/package-lock.json', '**/pnpm-lock.yaml', '**/go.sum'] },
  review: { watch: [] },
  gui: { port: 'auto' },
};

export interface LoadedConfig {
  config: Config;
  /** 무시된 알 수 없는 키 (점 표기). 동작은 계속하되 사용자에게 알린다. */
  unknownKeys: string[];
}

type Check = (value: unknown, key: string) => void;

export function loadConfig(file: string): LoadedConfig {
  if (!existsSync(file)) return { config: structuredClone(DEFAULT_CONFIG), unknownKeys: [] };

  let raw: unknown;
  try {
    raw = parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new DevWikiError('config.parseError', { file, detail: (e as Error).message });
  }
  // 빈 파일은 기본값으로 본다.
  if (raw === null || raw === undefined) return { config: structuredClone(DEFAULT_CONFIG), unknownKeys: [] };

  const fail = (key: string, problem: MessageRef): never => {
    throw new DevWikiError('config.invalid', { file, key }, problem);
  };
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  const isInt = (v: unknown): v is number => Number.isInteger(v);

  const checks: Record<string, Check> = {
    language: (v, k) => {
      if (v !== 'auto' && !LANGS.includes(v as never)) fail(k, { key: 'config.expected.oneOf', params: { values: ['auto', ...LANGS].join(', ') } });
    },
    exclude: (v, k) => { if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) fail(k, { key: 'config.expected.stringArray' }); },
    'brief.tokens': (v, k) => { if (!isInt(v) || v <= 0) fail(k, { key: 'config.expected.positiveInt' }); },
    'brief.staleTop': (v, k) => { if (!isInt(v) || v < 0) fail(k, { key: 'config.expected.nonNegativeInt' }); },
    'brief.reconfirmTop': (v, k) => { if (!isInt(v) || v < 0) fail(k, { key: 'config.expected.nonNegativeInt' }); },
    'lifecycle.reconfirmDays': (v, k) => { if (!isInt(v) || v <= 0) fail(k, { key: 'config.expected.positiveInt' }); },
    'lifecycle.changeRatio': (v, k) => { if (typeof v !== 'number' || !(v > 0 && v <= 1)) fail(k, { key: 'config.expected.ratio' }); },
    'push.mode': (v, k) => {
      if (!PUSH_MODES.includes(v as never)) fail(k, { key: 'config.expected.oneOf', params: { values: PUSH_MODES.join(', ') } });
    },
    'describe.exclude': (v, k) => { if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) fail(k, { key: 'config.expected.stringArray' }); },
    'review.watch': (v, k) => { if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) fail(k, { key: 'config.expected.stringArray' }); },
    'gui.port': (v, k) => { if (v !== 'auto' && !(isInt(v) && v > 0 && v <= 65535)) fail(k, { key: 'config.expected.port' }); },
  };

  if (!isObject(raw)) fail('(root)', { key: 'config.expected.object' });
  const config = structuredClone(DEFAULT_CONFIG) as unknown as Record<string, unknown>;
  const unknownKeys: string[] = [];

  // 기본값의 모양을 따라 내려가며 덮어쓴다. 목록은 합치지 않고 통째로 바꾼다.
  const merge = (target: Record<string, unknown>, source: Record<string, unknown>, prefix: string) => {
    for (const [k, v] of Object.entries(source)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (!(k in target)) { unknownKeys.push(key); continue; }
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
  return { config: config as unknown as Config, unknownKeys };
}

/** init이 쓰는 설정 파일 본문. 주석은 현재 언어로 쓴다. */
export function renderConfigTemplate(t: Translate): string {
  const d = DEFAULT_CONFIG;
  return [
    `# ${t('config.template.header')}`,
    '',
    `# ${t('config.template.language')}`,
    `language: ${d.language}`,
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
  ].join('\n');
}

/**
 * 설정 파일의 값 하나를 바꾼다. 사람이 적은 주석과 다른 값은 그대로 둔다 (GUI가 고치는 설정용).
 * 파일이 없으면 템플릿으로 만든 뒤 바꾼다
 */
export function writeConfigValue(file: string, path: readonly string[], value: unknown, t: Translate): void {
  const doc = parseDocument(existsSync(file) ? readFileSync(file, 'utf8') : renderConfigTemplate(t));
  doc.setIn(path, value);
  writeFileSync(file, doc.toString());
}
