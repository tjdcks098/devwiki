// 소스 강조 워커. 큰 파일의 강조가 화면(메인 스레드)을 멈추지 않게 따로 돈다.
import hljs from 'highlight.js/lib/core';
import { HIGHLIGHT_LANGUAGES } from './highlight-languages.ts';
import { toLines, type HighlightRequest, type HighlightResponse } from './highlight-lines.ts';

const loaded = new Map<string, Promise<boolean>>();

/** 처음 쓰는 언어의 문법만 받는다. 모르는 언어는 false (색 없이) */
function ensureLanguage(lang: string): Promise<boolean> {
  let p = loaded.get(lang);
  if (!p) {
    const load = HIGHLIGHT_LANGUAGES[lang];
    // 조각 받기가 한 번 실패해도 다음 요청에서 다시 받는다 (실패한 약속을 남겨 두지 않는다)
    p = load
      ? load().then(
          m => { hljs.registerLanguage(lang, m.default); return true; },
          // 다음 요청에서 다시 받되, 이번에는 색 없이 글자만 보인다
          () => { loaded.delete(lang); return false; },
        )
      : Promise.resolve(false);
    loaded.set(lang, p);
  }
  return p;
}

self.onmessage = async (e: MessageEvent<HighlightRequest>) => {
  const { id, text, lang } = e.data;
  let reply: HighlightResponse;
  try {
    const known = lang !== null && (await ensureLanguage(lang));
    reply = { id, lines: toLines(known ? hljs.highlight(text, { language: lang!, ignoreIllegals: true }).value : null, text) };
  } catch (err) {
    reply = { id, error: err instanceof Error ? err.message : String(err) };
  }
  postMessage(reply);
};
