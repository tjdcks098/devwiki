// 서버 JSON API 호출. 쓰기 요청에는 서버가 페이지에 심어 둔 토큰을 붙인다 (다른 사이트가 보낸 요청을 막기 위한 것).
const token = document.querySelector('meta[name="devwiki-token"]')?.getAttribute('content') ?? '';

async function handle<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data as T;
}

export function get<T>(path: string): Promise<T> {
  return fetch(`/api/${path}`).then(r => handle<T>(r));
}

export function post<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
  return fetch(`/api/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-devwiki-token': token },
    body: JSON.stringify(body),
  }).then(r => handle<T>(r));
}

export const enc = encodeURIComponent;

// 서버(core/api)가 돌려주는 모양. UI는 Node 코드를 불러올 수 없어 여기에 다시 적는다.
export interface DocSummary {
  id: string;
  type: string;
  status: string;
  title: string;
  path: string;
}

export interface DocDetail extends DocSummary {
  body: string;
  strength: string | null;
  decidedAt: string | null;
  lastConfirmed: string | null;
  links: { kind: string; target: string; state: string }[];
}

export interface RequestItem {
  id: string;
  text: string;
  status: 'open' | 'done' | 'deferred';
  at: string;
  closedAt?: string;
  note?: string;
  files?: string[];
  by?: 'ai' | 'human';
}

export interface LinkIssue {
  docId: string;
  target: string;
}

export interface Overview {
  vision?: DocSummary;
  goals: DocSummary[];
  nonGoals: DocSummary[];
  open: DocSummary[];
  proposals: DocSummary[];
  stale: LinkIssue[];
  broken: LinkIssue[];
  requests: RequestItem[];
  warnings: number;
}
