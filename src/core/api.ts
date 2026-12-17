// 모든 인터페이스(CLI·MCP·hook·GUI)가 쓰는 단일 진입점. 인터페이스 계층에는 로직을 두지 않는다.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { DEFAULT_CONFIG, loadConfig, renderConfigTemplate, type Config } from './config/index.ts';
import { Db } from './db/adapter.ts';
import { migrate } from './db/schema.ts';
import { DevWikiError } from './errors.ts';
import { createTranslator, resolveLang, type Lang, type Translate } from './i18n/index.ts';
import { wikiPaths, type WikiPaths } from './paths.ts';

export const INIT_MODES = ['full', 'light', 'code-only'] as const;
export type InitMode = (typeof INIT_MODES)[number];

export interface Wiki {
  root: string;
  paths: WikiPaths;
  config: Config;
  /** 설정 파일에서 무시된 알 수 없는 키 */
  unknownConfigKeys: string[];
  lang: Lang;
  t: Translate;
  db: Db;
  close(): void;
}

/** 대상 프로젝트의 .gitignore와 무관하게 재생성 가능한 산출물이 커밋되지 않도록 .devwiki/ 안에 둔다. */
const WIKI_GITIGNORE = ['index.db', 'index.db-*', 'usage.log', 'sessions/', ''].join('\n');

export interface InitResult {
  created: string[];
  kept: string[];
}

/** .devwiki/ 골격을 만든다. 이미 있는 파일은 건드리지 않는다. */
export function initWiki(root: string): InitResult {
  const paths = wikiPaths(root);
  const result: InitResult = { created: [], kept: [] };
  // 설정 파일이 아직 없으므로 언어는 환경 변수나 시스템 로캘로 정한다.
  const t = createTranslator(resolveLang(DEFAULT_CONFIG.language));

  mkdirSync(paths.dir, { recursive: true });
  const writeOnce = (file: string, content: string) => {
    if (existsSync(file)) {
      result.kept.push(file);
      return;
    }
    writeFileSync(file, content, 'utf8');
    result.created.push(file);
  };
  writeOnce(paths.config, renderConfigTemplate(t));
  writeOnce(paths.gitignore, WIKI_GITIGNORE);

  const hadDb = existsSync(paths.db);
  const wiki = openWiki(root);
  wiki.close();
  (hadDb ? result.kept : result.created).push(paths.db);
  return result;
}

export function openWiki(root: string): Wiki {
  const paths = wikiPaths(root);
  if (!existsSync(paths.dir)) throw new DevWikiError('wiki.notInitialized', { root });

  const { config, unknownKeys } = loadConfig(paths.config);
  const lang = resolveLang(config.language);
  const db = new Db(paths.db);
  try {
    migrate(db);
  } catch (e) {
    db.close();
    throw e;
  }
  return {
    root,
    paths,
    config,
    unknownConfigKeys: unknownKeys,
    lang,
    t: createTranslator(lang),
    db,
    close: () => db.close(),
  };
}
