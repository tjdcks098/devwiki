// 코드 화면의 호출 그래프: 심볼 하나를 부르는 심볼과 그 심볼이 부르는 심볼(한 단계). 화면은 노드를 펼칠 때마다 그 노드로 다시 부른다.
// "이름이 같은 곳"(usages.ts)과 "부르는 것"(calls.ts)을 심볼 단위로 묶을 뿐 새로 색인하지 않는다. 둘 다 이름으로 맞추므로
// 정의 파일을 import한 파일에서 쓴 것(부르는 쪽)과 후보가 하나로 정해지는 것(불리는 쪽)만, 그것도 적힌 자리가 어긋나지 않고(forms.ts) 부르는 꼴이 있을 때만 확인된 연결로 표시한다.
import type { Db } from '../db/adapter.ts';
import { DevWikiError } from '../errors.ts';
import { findCalls } from './calls.ts';
import type { Parsers } from './parser.ts';
import { findUsages } from './usages.ts';

/** 한쪽(부르는 쪽·불리는 쪽)에 그리는 최대 노드 수. 흔한 함수는 수백 곳에서 불려 다 그리면 읽을 수 없다 */
export const CALL_GRAPH_SIDE_LIMIT = 40;

/** 부르고 불리는 심볼. 나머지(타입 선언·상수·변수·모듈)는 쓰이는 것일 뿐이라 화면이 스위치로만 더한다. 클래스는 생성 호출로 불린다 */
export const CALLABLE_KINDS: ReadonlySet<string> = new Set(['function', 'method', 'macro', 'class']);

export interface CallNode {
  path: string;
  symbol: string;
  line: number;
  kind: string;
  /** 함수·메서드처럼 부르고 불리는 것인가 (CALLABLE_KINDS) */
  callable: boolean;
  /** 용어집의 사람이 읽는 말 */
  term: string | null;
  /** 이 심볼(또는 파일 전체)에 걸린 결정·스펙 ID */
  docs: string[];
}

export interface CallLink {
  node: CallNode;
  /** 부르는 쪽: 상대 파일에서 이름이 쓰인 줄. 불리는 쪽: 가운데 심볼 파일에서 이름이 쓰인 줄 */
  lines: number[];
  /** 부르는 쪽은 정의 파일을 import한 파일인가, 불리는 쪽은 후보가 그 심볼 하나로 정해지는 자리가 있는가 (CallTarget.certain). 대상이 함수·클래스면 부르는 꼴도 한 번은 있어야 한다 */
  confirmed: boolean;
}

export interface CallNeighbors {
  center: CallNode;
  /** 이 언어가 이름 찾기와 의존 관계를 지원하는가 */
  supported: boolean;
  callers: CallLink[];
  callees: CallLink[];
  /** 한도(CALL_GRAPH_SIDE_LIMIT, 함수와 나머지에 따로 건다)에 걸려 그리지 않은 수 */
  callersMore: SideMore;
  calleesMore: SideMore;
  /** 함수 밖(import 줄·최상위 문장)에서 이름이 쓰인 줄 수. import 줄과 섞여 노드로 그리지 않는다 */
  topLevel: number;
  /** "이름이 같은 곳"이 한도에 걸려 부르는 쪽이 덜 보일 수 있는가 */
  truncated: boolean;
}

export interface SideMore {
  callable: number;
  other: number;
}

export interface CallLookups {
  docs: (path: string, symbol: string) => string[];
  term: (path: string, symbol: string) => string | null;
}

/** 'A'가 'A.m'·'A::m'을 품는가 (같은 이름이면 참) */
const contains = (outer: string, inner: string) => inner === outer || inner.startsWith(`${outer}.`) || inner.startsWith(`${outer}::`);

/** 시험 코드의 경로: 시험 폴더 아래이거나 파일 이름이 시험 꼴 (x.test.ts, x_test.go, test_x.py) */
const TEST_PATH = /(^|\/)(tests?|__tests__|specs?|e2e)\/|[._](test|spec)\.[^/]+$|(^|\/)test_[^/]+$/i;

// 시험은 뒤로 보낸다: 흔한 함수는 시험 수십 곳에서 불려, 한도를 시험이 채우면 정작 제품 코드의 부르는 쪽이 빠진다
const order = (a: CallLink, b: CallLink) =>
  Number(b.confirmed) - Number(a.confirmed) || Number(TEST_PATH.test(a.node.path)) - Number(TEST_PATH.test(b.node.path)) || b.lines.length - a.lines.length || a.node.path.localeCompare(b.node.path) || a.node.symbol.localeCompare(b.node.symbol);

export function callNeighbors(db: Db, root: string, parsers: Parsers, path: string, symbol: string, look: CallLookups): CallNeighbors {
  const nodeOf = (p: string, s: string): CallNode | null => {
    const row = db.get<{ start_line: number; kind: string }>('SELECT start_line, kind FROM symbols WHERE file = ? AND qualified_name = ? ORDER BY start_line LIMIT 1', p, s);
    return row ? { path: p, symbol: s, line: row.start_line, kind: row.kind, callable: CALLABLE_KINDS.has(row.kind), term: look.term(p, s), docs: look.docs(p, s) } : null;
  };
  const center = nodeOf(path, symbol);
  if (!center) throw new DevWikiError('code.notFound', { path: `${path}#${symbol}` });

  const usages = findUsages(db, root, parsers, path, symbol, { unread: false });
  const calls = findCalls(db, root, parsers, path, symbol);

  const callerMap = new Map<string, { path: string; symbol: string; lines: number[]; confirmed: boolean; sure: boolean }>();
  let topLevel = 0;
  for (const u of usages.usages) {
    if (u.inside === null) {
      topLevel++;
      continue;
    }
    // 자기 안(재귀·자기 멤버)이나 자기를 품은 것(클래스 본문)에서 쓴 것은 부르는 쪽이 아니다
    if (u.path === path && (contains(symbol, u.inside) || contains(u.inside, symbol))) continue;
    const key = `${u.path}#${u.inside}`;
    const c = callerMap.get(key) ?? { path: u.path, symbol: u.inside, lines: [], confirmed: false, sure: u.confirmed };
    // 확인된 줄이 먼저 온다. 그것이 있으면 이름만 같은 줄은 섞지 않는다
    if (c.sure && !u.confirmed) continue;
    c.lines.push(u.line);
    c.confirmed ||= u.confirmed && (u.called || !center.callable);
    callerMap.set(key, c);
  }

  const calleeMap = new Map<string, { path: string; symbol: string; lines: Set<number>; confirmed: boolean }>();
  for (const call of calls.calls) {
    for (const target of call.targets) {
      if (target.path === path && (contains(symbol, target.symbol) || contains(target.symbol, symbol))) continue;
      const key = `${target.path}#${target.symbol}`;
      const c = calleeMap.get(key) ?? { path: target.path, symbol: target.symbol, lines: new Set<number>(), confirmed: false };
      call.lines.forEach(l => c.lines.add(l));
      // 같은 심볼을 가리키는 이름 중 하나라도 이 심볼로 정해지면 확인된 것이다
      c.confirmed ||= target.certain && (call.called || !nodeOf(target.path, target.symbol)?.callable);
      calleeMap.set(key, c);
    }
  }

  const links = (raw: { path: string; symbol: string; lines: Iterable<number>; confirmed: boolean }[]) =>
    raw.flatMap(r => {
      const node = nodeOf(r.path, r.symbol);
      return node ? [{ node, lines: [...new Set(r.lines)].sort((a, b) => a - b), confirmed: r.confirmed }] : [];
    }).sort(order);
  // 함수와 나머지에 한도를 따로 건다: 흔히 쓰는 타입이 함수 자리를 채우지 않게
  const capped = (all: CallLink[]): [CallLink[], SideMore] => {
    const callable = all.filter(l => l.node.callable);
    const other = all.filter(l => !l.node.callable);
    return [
      [...callable.slice(0, CALL_GRAPH_SIDE_LIMIT), ...other.slice(0, CALL_GRAPH_SIDE_LIMIT)],
      { callable: Math.max(0, callable.length - CALL_GRAPH_SIDE_LIMIT), other: Math.max(0, other.length - CALL_GRAPH_SIDE_LIMIT) },
    ];
  };
  const [callers, callersMore] = capped(links([...callerMap.values()]));
  const [callees, calleesMore] = capped(links([...calleeMap.values()]));
  return {
    center,
    supported: calls.supported,
    callers,
    callees,
    callersMore,
    calleesMore,
    topLevel,
    truncated: usages.total > usages.usages.length,
  };
}
