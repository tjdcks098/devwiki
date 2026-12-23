// 고치려는 것과 걸린 결정이 얼마나 가까운지 본다. 고치기 전에는 가까운 결정만 본문을 보인다 (DEC-219).
// 글자만 본다: 파서를 부르지 않고, 파일도 DB도 읽지 않는다. 고칠 때마다 도는 hook이라 빨라야 하고, 언어를 가리지 않아야 한다.
import type { CoverTarget } from '../intent/model.ts';

/** 글 하나를 바꾸는 편집. old가 null이면 파일 전체를 새로 쓴다 */
export interface TextEdit {
  old: string | null;
  new: string;
}

/** 파일 하나를 고치려는 내용: 편집들, 또는 그 파일이 적힌 셸 명령 글. 모르는 도구면 undefined */
export type Change = readonly TextEdit[] | string | undefined;

export interface EditedFile {
  path: string;
  change: Change;
  /** 셸 명령이 이 파일을 고치는 것이 분명하다 (sed -i의 인자 등). whole이면 통째로 바꾸거나 지운다. 그 밖의 명령에 적힌 파일은 읽기만 할 때가 많다 */
  direct?: boolean | 'whole';
  /** 고치기 전의 글 (줄 끝은 LF). 새 파일이면 null */
  text: string | null;
  /** name은 짧은 이름, id는 연결에 적는 한정 이름. 색인이 본 글과 달라 줄 번호를 쓸 수 없으면 null */
  symbols: readonly { name: string; id: string; start: number; end: number }[] | null;
}

export interface BoundDoc {
  id: string;
  /** 미결이다 */
  open: boolean;
  /** 고치려는 파일들에 걸린 연결 */
  links: readonly { kind: CoverTarget['kind']; target: string }[];
  /** 고치려는 파일들의 상수 가운데 본문이 값을 숫자로 적은 것 ('파일#이름') */
  quotes?: readonly string[];
}

/**
 * 결정이 가까운 까닭. 앞의 것이 더 가깝다.
 * - here: 고치는 심볼에 걸렸거나, 본문이 숫자로 적은 상수를 고친다
 * - whole: 파일 전체·glob·구조에 걸려 어디를 고쳐도 해당한다. 미결도 그렇다: 정하지 않은 것은 걸린 코드 밖에서도 정해 버릴 수 있다 (DEC-015)
 * - unsure: 심볼에 걸렸는데, 그 파일에서 고치는 곳 가운데 어디인지 모르는 것이 있다. 바로 그 심볼일 수 있어 이름만 이어진 것보다 가깝게 본다
 * - named: 걸린 심볼의 이름이 고치는 글에 나오거나, 걸린 심볼이 고치는 심볼의 이름을 쓴다
 */
export const NEARNESS = ['here', 'whole', 'unsure', 'named'] as const;
export type Near = (typeof NEARNESS)[number];

/** 이보다 짧은 따옴표 글은 파일에 우연히 있을 수 있어 자리로 보지 않는다 */
const PIECE_MIN = 12;
/** 명령 하나에서 찾아볼 따옴표 글의 수. 데이터를 통째로 적은 명령에 hook이 오래 걸리지 않게 한다 */
const PIECES_MAX = 300;
/** 고치는 파일들에 이보다 많이 나오는 이름은 두루 쓰는 것이라, 이름이 나온다는 것만으로는 가깝지 않다 */
const COMMON_USES = 10;
/** 편집 하나가 이보다 많은 곳에 맞으면 처음부터 끝까지 고치는 것으로 본다. 큰 파일의 글자 하나를 모두 바꾸는 편집에 오래 걸리지 않게 한다 */
const PLACES_MAX = 1000;

/** 글자 위치 [from, to) */
interface Span {
  from: number;
  to: number;
}
/** 고치는 자리. 끼워 넣기만 하면 from과 to가 같고, 그때 indent는 넣는 첫 줄의 들여쓰기다. adorned는 넣는 마지막 줄이 꾸밈이나 주석일 때 그것을 다는 아래 줄의 자리이고, 아니면 NaN이다 */
interface Place extends Span {
  indent: number;
  adorned: number;
}
/**
 * 그 자리가 심볼 안인가. 바로 앞뒤에 끼워 넣는 것은 그 심볼을 고치는 것이 아니다. 예외는 둘이다.
 * - 바로 위에 빈 줄 없이 넣는 꾸밈이나 주석은 그 심볼에 다는 것이다 (ADORNS)
 * - 끝을 닫는 줄이 없는 언어(Python)에서는 마지막 줄 뒤에 더 깊게 들여 쓴 줄을 더하면 그 심볼에 더하는 것이다
 */
const inside = (text: string, s: Span & { indent: number }, p: Place) =>
  (p.from < s.to && p.to > s.from) || p.adorned === s.from || (p.from === p.to && p.from >= s.to && p.indent > s.indent && !text.slice(s.to, p.from).trim());
const indentOf = (line: string) => line.search(/\S|$/);
/** 바로 아래에 다는 줄: 주석, @cached, #[inline], [[nodiscard]], __attribute__((…)), template <…> */
const ADORNS = /^\s*(?:[@#/*[]|__\w+\s*\(|template\s*<)/;
/** 아래에 다는 줄이 아니라 앞의 코드가 끝났거나 블록을 여는 줄: }, }); foo(); class A { */
const APART = /^\s*\}|^\s*(?![/*#@["'\s]).*[;{]\s*$|^\s*(?:class|public|protected|private)\b.*:\s*$/;

/** 공백과 기호로 끊은 이름. \p{…}는 ICU를 띄워 hook이 느려질 수 있어 쓰지 않는다 (DEC-172) */
const WORD = /[^\s!-#%-/:-@[-^`{-~]+/g;
const isWord = (c: string | undefined) => c !== undefined && /[^\s!-#%-/:-@[-^`{-~]/.test(c);
const lf = (text: string) => text.replaceAll('\r\n', '\n').replace(/^\uFEFF/, '');

/** 결정마다 가까운 까닭. 답에 없는 결정은 이 파일들의 다른 심볼에만 걸린 것이다 */
export function nearDocs(edited: readonly EditedFile[], docs: readonly BoundDoc[]): Map<string, Near> {
  const words = new Set<string>();
  const read = (written: string) => {
    for (const w of written.match(WORD) ?? []) words.add(w);
  };
  // 명령 하나가 파일 수백 개를 적어도 그 글은 한 번만 훑는다
  const pieces = new Map<string, string[]>();
  for (const { change } of edited) if (typeof change === 'string' && !pieces.has(change)) {
    pieces.set(change, [...quoted(lf(change))].slice(0, PIECES_MAX));
    // 명령에 적힌 파일 이름은 심볼을 말한 것이 아니다 (Rows.java의 Rows)
    read(edited.reduce((command, f) => command.replaceAll(f.path.slice(f.path.lastIndexOf('/') + 1), ''), change));
  }
  const files = new Map(edited.map(f => {
    const text = f.text ?? '';
    const { places, lost, written } = locate(f, pieces);
    read(written);
    const symbols = withSpans(f);
    const located = places.length > 0;
    // 셸 명령에 적힌 파일은 읽기만 할 때가 많다. 자리가 안 보인다고 모두 가깝게 보면 되돌려 본 기록에서 글이 43% 늘었다
    const unsure = lost || (!f.symbols && (located || typeof f.change !== 'string'));
    return [f.path, { text, unsure, located, symbols, changed: new Set(symbols.filter(s => places.some(p => inside(text, s, p)))) }];
  }));
  const changedNames = new Set([...files.values()].flatMap(f => [...f.changed].map(s => s.name)));

  /** 고치는 파일들에 나오지만 두루 쓰지는 않는 이름인가 */
  const rare = new Map<string, boolean>();
  const isRare = (name: string): boolean => {
    let known = rare.get(name);
    if (known === undefined) {
      const uses = edited.reduce((n, f) => n + countWord(f.text ?? '', name), 0);
      rare.set(name, (known = uses > 0 && uses <= COMMON_USES));
    }
    return known;
  };
  // 고치는 이름마다 파일을 훑지 않고 걸린 심볼의 글만 본다: 큰 파일을 통째로 쓰면 고치는 이름이 수천 개다
  const usesChanged = (text: string) => changedNames.size > 0 && (text.match(WORD) ?? []).some(w => changedNames.has(w) && isRare(w));

  const ofSymbol = (target: string): Near | undefined => {
    const hash = target.indexOf('#');
    const file = files.get(target.slice(0, hash))!;
    const linked = file.symbols.filter(s => s.id === target.slice(hash + 1));
    if (linked.some(s => file.changed.has(s))) return 'here';
    // 심볼 표에 없는 이름에 건 연결은 그 자리가 어디인지 모른다
    if (file.unsure || (file.located && !linked.length)) return 'unsure';
    return linked.some(s => (words.has(s.name) && isRare(s.name)) || usesChanged(file.text.slice(s.from, s.to))) ? 'named' : undefined;
  };
  const near = new Map<string, Near>();
  for (const d of docs) {
    const why: (Near | undefined)[] = d.links.map(l => (l.kind === 'symbol' && !d.open ? ofSymbol(l.target) : 'whole'));
    if (d.quotes?.some(q => ofSymbol(q) === 'here')) why.push('here');
    const closest = NEARNESS.find(n => why.includes(n));
    if (closest) near.set(d.id, closest);
  }
  return near;
}

/** 심볼마다 글자 위치. 빈 줄 없이 바로 위에 붙은 줄(설명 주석, Rust의 #[…])은 색인의 줄 범위에 없어도 그 심볼의 것으로 본다. 다른 심볼의 줄이나 다른 코드의 줄(APART)에서 그친다 */
function withSpans({ text, symbols }: EditedFile) {
  if (text === null || !symbols) return [];
  const lines = text.split('\n');
  const starts = lineStarts(text);
  const edges = new Set(symbols.flatMap(s => [s.start, s.end]));
  return symbols.map(s => {
    let first = s.start;
    while (first > 1 && lines[first - 2]?.trim() && !edges.has(first - 1) && !APART.test(lines[first - 2]!)) first--;
    return { ...s, from: starts[first - 1] ?? 0, to: starts[s.end] ?? Infinity, indent: indentOf(lines[s.start - 1] ?? '') };
  });
}

/** 고치는 자리들과, 어디인지 못 찾은 것이 있는지(lost), 편집이 적은 글. pieces: 명령마다 따옴표 안 글 */
function locate({ change, text, direct }: EditedFile, pieces: ReadonlyMap<string, readonly string[]>): { places: Place[]; lost: boolean; written: string } {
  const places: Place[] = [];
  const add = (from: number, to: number, indent = 0, adorned = NaN) => places.push({ from, to, indent, adorned });
  if (typeof change === 'string') {
    // 지우거나 되돌리는 명령이면 함께 적은 글은 고치는 자리가 아니다
    const located = text !== null && direct !== 'whole';
    if (located) for (const piece of pieces.get(change)!) {
      const at = text.indexOf(piece);
      // 여러 곳에 있으면 어디인지 모른다
      if (at >= 0 && text.indexOf(piece, at + 1) < 0) add(at, at + piece.length);
    }
    if (located && direct && /\b(?:sed|perl)\s/.test(change)) for (const s of inPlace(lf(change), text)) add(s.from, s.to);
    return { places, lost: !!direct && !places.length, written: '' };
  }
  const written: string[] = [];
  // 하나라도 못 찾으면 모르는 것이다: 찾은 것만 믿으면 못 찾은 편집이 고치는 심볼의 결정이 제목으로 밀린다
  let lost = text === null || change === undefined;
  for (const edit of change ?? []) {
    // 파일 전체를 쓸 때 끝 줄바꿈만 다른 것은 고친 것이 아니다
    const old = edit.old === null ? (text ?? '').trimEnd() : lf(edit.old);
    const part = changedPart(old, edit.old === null ? lf(edit.new).trimEnd() : lf(edit.new));
    const found: number[] = [];
    if (text !== null && old) for (let at = text.indexOf(old); at >= 0; at = text.indexOf(old, at + old.length)) found.push(at);
    if (found.length > PLACES_MAX) add(found[0]! + part.from, found.at(-1)! + part.to);
    else for (const at of found) add(at + part.from, at + part.to, part.indent, at + part.adorned);
    // 앞 편집이 적은 글을 다시 고치는 것이면 그 자리다
    if (!found.length && !(old && written.some(w => w.includes(old)))) lost = true;
    written.push(part.text);
  }
  return { places, lost, written: written.join('\n') };
}

/** 앞뒤의 같은 줄을 뗀, 정말 바뀌는 부분. AI는 자리를 짚으려고 바뀌지 않는 줄을 함께 적는다 */
function changedPart(before: string, after: string): Place & { text: string } {
  const a = before.split('\n');
  const b = after.split('\n');
  const max = Math.min(a.length, b.length);
  let head = 0;
  while (head < max && a[head] === b[head]) head++;
  // 줄바꿈으로 끝난 글의 마지막 빈 조각은 줄이 아니다. 줄로 치면 자리가 다음 줄의 첫 글자로 넘어간다
  if (head === a.length && !a[head - 1]) head--;
  let tail = 0;
  while (tail < max - head && a.at(-1 - tail) === b.at(-1 - tail)) tail++;
  const from = a.slice(0, head).reduce((n, line) => n + line.length + 1, 0);
  const gone = a.slice(head, a.length - tail).join('\n');
  const added = b.slice(head, b.length - tail);
  const to = from + gone.length;
  // 줄을 없애거나 바꾼 자리는 그 줄의 끝이므로, 아래 줄은 줄바꿈 하나 뒤에서 시작한다
  const below = to + (head + tail < a.length ? 1 : 0);
  return { from, to, indent: indentOf(added.find(l => l.trim()) ?? ''), adorned: ADORNS.test(added.at(-1) ?? '') ? below : NaN, text: `${gone}\n${added.join('\n')}` };
}

/** 따옴표마다 따로 훑어, 셸 따옴표 안에 든 스크립트의 따옴표도 잡는다. 여러 줄 글은 닫지 않았으면 끝까지로 친다: 여는 것마다 끝까지 다시 훑지 않게. 맨 앞 갈래는 따옴표 밖의 \"를 건너뛴다: 수천 개면 하나마다 줄 끝까지 다시 훑는다 */
const QUOTED = [
  /'''([\s\S]*?)'''/g,
  /"""([\s\S]*?)"""/g,
  /@'\n([\s\S]*?)(?:\n'@|$)/g,
  /@"\n([\s\S]*?)(?:\n"@|$)/g,
  /\\[\s\S]|'([^'\\\n]*(?:\\[\s\S][^'\\\n]*)*)'/g,
  /\\[\s\S]|"([^"\\\n]*(?:\\[\s\S][^"\\\n]*)*)"/g,
  /\\[\s\S]|`([^`\\]*(?:\\[\s\S][^`\\]*)*)`/g,
];
/** 셸의 "…" 안에 적은 스크립트의 따옴표: node -e "s.replace(\"옛 글\", …)" */
const SHELL_QUOTED = /\\"((?:[^"\\\n]|\\\\\\"|\\[^"])*)\\"/g;
const UNESCAPED: Record<string, string> = { n: '\n', t: '\t', '\n': '' };

/** 명령 글의 따옴표 안 글: 스크립트가 바꾸려고 적은 옛 글이 여기 있다. 어느 언어의 따옴표인지 몰라 이스케이프는 적힌 그대로와 푼 것을 모두 낸다 */
function quoted(command: string): Set<string> {
  const pieces = new Set<string>();
  const add = (raw: string | undefined) => {
    if (!raw || raw.trim().length < PIECE_MIN) return;
    pieces.add(raw);
    if (raw.includes('\\')) pieces.add(raw.replace(/\\([\s\S])/g, (_, c: string) => UNESCAPED[c] ?? c));
  };
  for (const quote of QUOTED) for (const [, raw] of command.matchAll(quote)) add(raw);
  for (const [, raw] of command.matchAll(SHELL_QUOTED)) add(raw!.replace(/\\(["\\$`])/g, '$1'));
  return pieces;
}

/**
 * sed·perl 식이 고치는 자리: 12s/…/…/나 3,5d의 줄과, s/옛 글/새 글/의 옛 글이나 /무늬/d의 무늬가 있는 곳 모두.
 * 정규식을 돌리지 않고(hook이 오래 걸릴 수 있다) 옛 글에서 글자 그대로인 가장 긴 조각을 찾는다. 너무 많이 나오는 조각이면 모르는 것으로 둔다
 */
function inPlace(command: string, text: string): Span[] {
  const spans: Span[] = [];
  // 끝을 무늬나 $로 적은 범위(/a/,/b/d, 12,$d)는 어디까지인지 모른다
  if (/(?<=["';{])(?:\/(?:\\.|[^/\\\n])+\/,|[1-9]\d*,[/$+])/.test(command)) return spans;
  const starts = lineStarts(text);
  const all = (re: RegExp) => [...command.matchAll(re)].slice(0, PIECES_MAX);
  for (const [, from, to = from, insert] of all(/(?<=["'\s;])(\d{1,6})(?:,(\d{1,6}))?(?:([ai])(?=[\\\s])|(?=[sacdi{][^\w\s]|c\s|[di]["';]))/g)) {
    // i는 그 줄의 앞에, a는 뒤에 넣는다. 두 줄 사이라 양쪽 줄을 모두 본다
    const first = Math.max(1, +from! - (insert === 'i' ? 1 : 0));
    if (starts[+from! - 1] !== undefined) spans.push({ from: starts[first - 1]!, to: starts[+to! + (insert === 'a' ? 1 : 0)] ?? Infinity });
  }
  for (const [, , find, address] of all(/(?<=["'\s;\d{])s([/|#@,!~])((?:\\[\s\S]|(?!\1)[^\\\n])+)\1|(?<=["'{,]|;\s*)\/((?:\\[\s\S]|[^/\\\n])+)\/(?=d["';\s}]|[aic][\\\s]|s[/|#@,!~]|\{)/g)) {
    const pieces = (find ?? address)!.replace(/\\([^\w(){}|+?<>])|\\.|[.*+?()[\]{}^$|]/g, (_, literal?: string) => literal ?? '\n').split('\n');
    const piece = pieces.reduce((a, b) => (b.length > a.length ? b : a));
    const at: number[] = [];
    if (piece.trim().length > 2) for (let i = text.indexOf(piece); i >= 0 && at.length <= COMMON_USES; i = text.indexOf(piece, i + piece.length)) at.push(i);
    if (at.length <= COMMON_USES) spans.push(...at.map(i => ({ from: i, to: i + piece.length })));
  }
  return spans;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) starts.push(at + 1);
  return starts;
}

/** 이름이 낱말 통째로 나오는 수. 두루 쓰는 이름인지만 알면 되므로 COMMON_USES를 넘으면 그친다 */
function countWord(text: string, name: string): number {
  let count = 0;
  for (let at = text.indexOf(name); at >= 0 && count <= COMMON_USES; at = text.indexOf(name, at + name.length)) if (!isWord(text[at - 1]) && !isWord(text[at + name.length])) count++;
  return count;
}
