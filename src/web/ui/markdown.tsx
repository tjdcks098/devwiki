// 의도 문서용 작은 Markdown 렌더러: 제목, 문단, 목록, 인용, 코드 블록, 인라인 코드·굵게·링크, 위키 링크([[..]]).
// HTML 문자열을 만들지 않고 Preact 요소를 직접 만든다. 그래서 문서에 어떤 글자가 들어 있어도 스크립트로 실행되지 않는다.
import type { ComponentChildren, VNode } from 'preact';

const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[\[[^[\]\n]+\]\])|(\[[^\]]+\]\([^)\s]+\))/g;

/** 본문 링크를 화면 링크로 바꾸는 데 필요한 것. 없으면 글자 그대로 보여준다 */
export interface LinkContext {
  /** [[대상]] → 찾은 문서 (못 찾으면 null) */
  refs?: ReadonlyMap<string, { id: string; title: string } | null>;
  /** 코드 페이지로 이을 파일 경로 (이 문서가 연결한 파일) */
  codeFiles?: ReadonlySet<string>;
}

const encPath = (path: string) => path.split('/').map(encodeURIComponent).join('/');

function inline(text: string, ctx: LinkContext): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const token = m[0];
    if (m[1]) {
      const code = token.slice(1, -1);
      const file = code.split('#')[0]!.replace(/^\.\//, '');
      out.push(ctx.codeFiles?.has(file) ? <a href={`#/code/${encPath(file)}`}><code>{code}</code></a> : <code>{code}</code>);
    } else if (m[2]) {
      out.push(<strong>{token.slice(2, -2)}</strong>);
    } else if (m[3]) {
      const [target, label] = token.slice(2, -2).split('|').map(s => s.trim()) as [string, string | undefined];
      const doc = ctx.refs?.get(target);
      out.push(
        doc ? <a class="wikilink" href={`#/docs/${encodeURIComponent(doc.id)}`} title={doc.id}>{label || doc.title}</a>
          : <span class="wikilink missing" title={target}>{label || target}</span>,
      );
    } else {
      const [, label, href] = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token) ?? [];
      // http(s) 링크만 건다. 나머지(상대 경로, javascript: 등)는 이름만 보여주고 주소는 툴팁에 둔다.
      out.push(href && /^https?:\/\//.test(href) ? <a href={href} target="_blank" rel="noreferrer">{label}</a> : <span title={href}>{label}</span>);
    }
    last = m.index + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** 표의 한 줄을 칸으로 나눈다. 앞뒤 '|'는 떼고, '\|'는 칸 구분이 아니다 */
function cells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
}

export function Markdown({ source, links = {} }: { source: string; links?: LinkContext }): VNode {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: VNode[] = [];
  const il = (text: string) => inline(text, links);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    if (line.startsWith('```')) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith('```')) code.push(lines[i++]!);
      i++;
      blocks.push(<pre><code>{code.join('\n')}</code></pre>);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      // 문서 제목(#)은 페이지 머리에 따로 보이므로, 본문 안의 제목은 한 단계씩 낮춰 h2부터 쓴다.
      const level = Math.min(heading[1]!.length + 1, 6);
      const Tag = `h${level}` as 'h2';
      blocks.push(<Tag>{il(heading[2]!)}</Tag>);
      i++;
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i]!)) {
        let item = lines[i++]!.replace(/^\s*([-*]|\d+\.)\s+/, '');
        // 다음 줄이 들여쓴 이어지는 줄이면 같은 항목으로 붙인다.
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]!) && !/^\s*([-*]|\d+\.)\s+/.test(lines[i]!)) item += ' ' + lines[i++]!.trim();
        items.push(item);
      }
      const children = items.map(item => <li>{il(item)}</li>);
      blocks.push(ordered ? <ol>{children}</ol> : <ul>{children}</ul>);
      continue;
    }
    // GFM 표: 머리 줄 다음에 구분 줄(---)이 와야 표다
    if (line.trim().startsWith('|') && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1]!)) {
      const head = cells(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('|')) rows.push(cells(lines[i++]!));
      blocks.push(
        <table class="md-table">
          <thead><tr>{head.map(c => <th>{il(c)}</th>)}</tr></thead>
          <tbody>{rows.map(row => <tr>{head.map((_, k) => <td>{il(row[k] ?? '')}</td>)}</tr>)}</tbody>
        </table>,
      );
      continue;
    }
    if (line.startsWith('>')) {
      const quote: string[] = [];
      while (i < lines.length && lines[i]!.startsWith('>')) quote.push(lines[i++]!.replace(/^>\s?/, ''));
      blocks.push(<blockquote>{il(quote.join(' '))}</blockquote>);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,6}\s|```|>|\s*\||\s*([-*]|\d+\.)\s)/.test(lines[i]!)) para.push(lines[i++]!.trim());
    blocks.push(<p>{il(para.join(' '))}</p>);
  }
  return <div class="markdown">{blocks}</div>;
}
