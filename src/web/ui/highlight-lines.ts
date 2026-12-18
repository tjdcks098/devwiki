// 강조 결과를 줄마다 조각으로 나눈다. 워커에서 돌기 때문에 DOM을 쓰지 않는다.

/** 한 줄 안의 같은 색 조각. cls는 highlight.js의 class(hljs-keyword 등)를 이은 것 */
export interface Segment {
  text: string;
  cls: string;
}

export interface HighlightRequest {
  id: number;
  text: string;
  lang: string | null;
}

export type HighlightResponse = { id: number; lines: Segment[][] } | { id: number; error: string };

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#x27': "'", '#39': "'" };

/**
 * highlight.js의 HTML(이스케이프한 글자와 <span class="..."> 뿐)에서 글자와 hljs- class만 꺼낸다.
 * HTML을 화면에 넣지 않으므로(DEC-020), 다른 태그가 섞여 와도 글자로만 보인다.
 * html이 null이면(모르는 언어) 색 없이 줄만 나눈다.
 */
export function toLines(html: string | null, text: string): Segment[][] {
  const lines: Segment[][] = [[]];
  const push = (chunk: string, cls: string) => {
    chunk.split('\n').forEach((part, k) => {
      if (k > 0) lines.push([]);
      if (part) lines.at(-1)!.push({ text: part, cls });
    });
  };
  if (html === null) push(text, '');
  else {
    const stack: string[] = [];
    const cls = () => stack.filter(Boolean).join(' ');
    for (const token of html.split(/(<span class="[^"]*">|<\/span>)/)) {
      if (!token) continue;
      const open = /^<span class="([^"]*)">$/.exec(token);
      // 'hljs-title function_'처럼 접미 class가 함께 오므로 class 이름 꼴인 것은 모두 둔다
      if (open) stack.push(open[1]!.split(/\s+/).filter(c => /^[\w-]+$/.test(c)).join(' '));
      else if (token === '</span>') stack.pop();
      else push(token.replace(/&(amp|lt|gt|quot|#x27|#39);/g, (_, e: string) => ENTITIES[e]!), cls());
    }
  }
  // 파일 끝의 줄바꿈이 만든 빈 줄은 줄로 치지 않는다 (편집기 줄 수와 맞춘다)
  if (lines.length > 1 && lines.at(-1)!.length === 0) lines.pop();
  return lines;
}
