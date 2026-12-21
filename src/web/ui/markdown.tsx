// 의도 문서용 작은 Markdown 렌더러: 제목, 문단, 목록, 인용, 코드 블록, 인라인 코드·굵게·링크, 위키 링크([[..]]).
// 인라인 코드가 용어집에 있는 코드 이름이면 사람이 읽는 말로 바꿔 보이고(형광펜 배경, 호버하면 정의), 뒤 조사를 그 말에 맞춘다.
// HTML 문자열을 만들지 않고 Preact 요소를 직접 만든다. 그래서 문서에 어떤 글자가 들어 있어도 스크립트로 실행되지 않는다.
import { createContext, type ComponentChildren, type VNode } from 'preact';
import { useContext } from 'preact/hooks';
import type { GlossaryItem } from './api.ts';
import { DocChip } from './chip.tsx';
import { fixJosa } from './josa.ts';

/** 용어집 (App이 불러와 넣는다). 없으면 코드 이름을 그대로 보인다 */
export interface GlossaryView {
  terms: ReadonlyMap<string, GlossaryItem>;
  /** 호버 카드의 "코드 보기" 글자 (markdown.tsx는 문구 카탈로그를 모른다) */
  gotoLabel: string;
  /** `old:이름`(이 저장소의 옛 코드)·`ext:이름`(이 저장소 밖 이름)에 붙는 설명 */
  markLabels: { old: string; ext: string };
}
export const GlossaryContext = createContext<GlossaryView>({ terms: new Map(), gotoLabel: '', markLabels: { old: '', ext: '' } });

/**
 * 용어: 말을 형광펜 배경으로 보이고, 호버·초점을 받으면 정의·코드 이름·코드 보기 링크를 띄운다.
 * 원문은 코드 이름이라 복사하거나 검색할 때를 위해 title에 코드 이름을 둔다
 */
export function TermText({ item, gotoLabel }: { item: GlossaryItem; gotoLabel: string }) {
  const loc = item.locations[0];
  return (
    <span class="term" tabIndex={0}>
      {item.term}
      <span class="term-card" role="tooltip">
        <strong>{item.term}</strong> <code>{item.code}</code>
        <span class="term-def">{item.def}</span>
        {loc && <a class="code-link small" href={`#/code/${encPath(loc.path)}#${encodeURIComponent(loc.symbol)}`}>{gotoLabel}</a>}
      </span>
    </span>
  );
}

const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\[\[[^[\]\n]+\]\])|(!\[[^\]]*\]\([^)\s]+\))|(\[[^\]]+\]\([^)\s]+\))/g;
/** 서버가 내주는 이미지 종류 (src/web/server.ts IMAGE_TYPES와 같게). SVG는 스크립트를 품을 수 있어 뺀다 */
/** 서버가 내주는 그림 종류 (core/wiki/images.ts의 DOC_IMAGE_TYPES와 같게 둔다) */
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg)$/i;

/** 본문 링크를 화면 링크로 바꾸는 데 필요한 것. 없으면 글자 그대로 보여준다 */
export interface LinkContext {
  /** [[대상]] → 찾은 문서 (못 찾으면 null) */
  refs?: ReadonlyMap<string, { id: string; title: string } | null>;
  /** 코드 페이지로 이을 파일 경로 (이 문서가 연결한 파일) */
  codeFiles?: ReadonlySet<string>;
  /** 이 문서 파일의 루트 기준 경로. 상대 경로 링크·이미지를 풀 때 쓴다 */
  docPath?: string;
}

/** 링크 대상을 저장소 루트 기준 경로로 푼다. '/'로 시작하면 루트 기준, 아니면 문서 위치 기준. URL·루트 밖이면 null */
function repoPath(href: string, docPath: string | undefined): string | null {
  // 역슬래시는 경로 구분자로 본다. 그대로 두면 '/\\host\share' 같은 UNC 경로가 저장소 경로처럼 서버로 간다
  href = href.replace(/\\/g, '/');
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//') || href.startsWith('#')) return null;
  let raw = href.split('#')[0]!;
  try {
    raw = decodeURI(raw);
  } catch {
    // 잘못된 퍼센트 인코딩은 적힌 그대로 쓴다
  }
  const base = raw.startsWith('/') ? [] : (docPath ?? '').split('/').slice(0, -1);
  const parts = [...base];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}

/** 문서 화면 주소. [[ID#절]]의 절은 주소 뒤에 붙이고 화면이 그 제목으로 옮겨 간다 */
export function docHref(id: string, section?: string | null): string {
  return `#/docs/${encodeURIComponent(id)}${section ? `#${encodeURIComponent(section)}` : ''}`;
}

/** 제목 비교용 이름: GitHub 앵커처럼 소문자, 공백은 '-', 글자·숫자·'-'·'_' 밖은 뺀다 */
export function slug(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s+/g, '-');
}

const encPath = (path: string) => path.split('/').map(encodeURIComponent).join('/');

function inline(text: string, ctx: LinkContext, glossary: GlossaryView): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  let last = 0;
  // 바로 앞이 용어로 바꾼 코드 이름이면, 이어지는 글의 첫 조사를 그 말에 맞춘다
  let termBefore: string | null = null;
  const plain = (s: string) => {
    out.push(termBefore ? fixJosa(termBefore, s) : s);
    termBefore = null;
  };
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) plain(text.slice(last, m.index));
    termBefore = null;
    const token = m[0];
    // 코드에 없는 이름이라고 표시한 백틱: 접두어를 떼고 옛 코드는 취소선, 바깥 이름은 흐리게 보인다
    const mark = m[1] ? /^(old|ext):(.+)$/.exec(token.slice(1, -1)) : null;
    const termItem = m[1] && !mark ? glossary.terms.get(token.slice(1, -1)) : undefined;
    if (mark) {
      const kind = mark[1] as 'old' | 'ext';
      out.push(<code class={`code-${kind}`} title={glossary.markLabels[kind]}>{mark[2]}</code>);
    } else if (termItem) {
      out.push(<TermText item={termItem} gotoLabel={glossary.gotoLabel} />);
      termBefore = termItem.term;
    } else if (m[1]) {
      const code = token.slice(1, -1);
      const file = code.split('#')[0]!.replace(/^\.\//, '');
      out.push(ctx.codeFiles?.has(file) ? <a class="code-link" href={`#/code/${encPath(file)}`}><code>{code}</code></a> : <code>{code}</code>);
    } else if (m[2]) {
      out.push(<strong>{token.slice(2, -2)}</strong>);
    } else if (m[3]) {
      const [target, label] = token.slice(2, -2).split('|').map(s => s.trim()) as [string, string | undefined];
      const hash = target.indexOf('#');
      const docPart = (hash < 0 ? target : target.slice(0, hash)).trim();
      const section = hash < 0 ? null : target.slice(hash + 1).trim() || null;
      const doc = ctx.refs?.get(docPart);
      // 절은 앵커 표기(공백 → '-')로 적혀 오므로 보일 때는 공백으로 되돌린다
      const sectionText = section?.replace(/-/g, ' ');
      const text = label || (doc ? (section ? `${doc.title} § ${sectionText}` : doc.title) : target);
      // [[ID|글자]]처럼 글자를 직접 적었으면 그 글자만, 아니면 ID와 제목을 칩에 넣는다
      out.push(
        <DocChip id={doc?.id ?? docPart} href={doc ? docHref(doc.id, section) : null} label={text} showId={!label && !!doc} missing={!doc} title={doc ? (section ? `${doc.id} § ${section}` : doc.id) : target} />,
      );
    } else if (m[4]) {
      const [, alt, href] = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(token) ?? [];
      const path = href ? repoPath(href, ctx.docPath) : null;
      // 저장소 안의 이미지만 서버(/files/)에서 불러온다. 외부 이미지는 불러오지 않고 이름만 보여준다.
      out.push(path && IMAGE_EXT.test(path) ? <img class="md-image" src={`/files/${encPath(path)}`} alt={alt ?? ''} title={alt || path} loading="lazy" />
        : <span title={href}>{alt || href}</span>);
    } else {
      const [, label, href] = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token) ?? [];
      // http(s) 링크와, 이 문서가 연결한 코드 파일(코드 페이지)만 건다. 나머지(javascript: 등)는 이름만 보여주고 주소는 툴팁에 둔다.
      const path = href ? repoPath(href, ctx.docPath) : null;
      out.push(href && /^https?:\/\//.test(href) ? <a href={href} target="_blank" rel="noreferrer">{label}</a>
        : path && ctx.codeFiles?.has(path) ? <a class="code-link" href={`#/code/${encPath(path)}`}><code>{label}</code></a>
        : path && IMAGE_EXT.test(path) ? <a href={`/files/${encPath(path)}`} target="_blank" rel="noreferrer">{label}</a>
        : <span title={href}>{label}</span>);
    }
    last = m.index + token.length;
  }
  if (last < text.length) plain(text.slice(last));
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
  const glossary = useContext(GlossaryContext);
  const il = (text: string) => inline(text, links, glossary);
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
