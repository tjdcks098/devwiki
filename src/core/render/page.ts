// wiki_page: 위키 페이지 하나를 AI가 읽을 글로 만든다 (PLAN.md §13.6 "전문").
// 서술(Markdown 본문)에 인덱스에서 합성한 자동 부분(정한 것, 하위 주제, 역링크, 연결 코드)을 붙인다.
import type { Db } from '../db/adapter.ts';
import type { Translate } from '../i18n/index.ts';
import { pageExtras, type DocBrief } from '../wiki/page.ts';
import { clipText } from './text.ts';

export function renderWikiPage(db: Db, t: Translate, id: string): string | null {
  const doc = db.get<DocBrief & { body: string; implementation: string | null; path: string }>(
    'SELECT id, title, type, status, body, implementation, path FROM intent_docs WHERE id = ?',
    id,
  );
  if (!doc) return null;
  const extras = pageExtras(db, doc.id);
  const links = db.all<{ target: string; state: string; source: string }>('SELECT target, state, source FROM links WHERE doc_id = ? ORDER BY source, target', doc.id);
  const line = (d: DocBrief) => `- ${d.id} ${d.title} (${d.type} · ${d.status})`;

  const lines = [`# ${doc.id} ${doc.title}`, t('page.meta', { type: doc.type, status: doc.status }) + (doc.implementation ? ` · ${doc.implementation}` : '') + ` · ${doc.path}`];
  if (extras.parent) lines.push(t('page.parent', { id: extras.parent.id, title: extras.parent.title }));
  lines.push('', doc.body.replace(/^#\s+(?:\S.*)?(\r?\n)+/, '').trim());

  // 같은 문서를 ID와 제목으로 각각 링크하면([[ID]], [[제목]]) 두 줄이 되므로, 목록에는 문서마다 처음 것만 둔다
  const listed = extras.refs.filter((r, i) => r.doc && extras.refs.findIndex(x => x.doc?.id === r.doc!.id) === i);
  const decided = listed.filter(r => r.doc!.type === 'decision');
  const otherRefs = listed.filter(r => r.doc!.type !== 'decision');
  const missing = extras.refs.filter(r => !r.doc);
  const part = (heading: string, body: string[]) => {
    if (body.length) lines.push('', `## ${heading}`, ...body);
  };
  lines.push('', '---', t('page.auto'));
  part(
    t('page.decided'),
    decided.map(r => {
      const d = r.doc!;
      const meta = [d.status, d.strength, d.implementation].filter(Boolean).join(' · ');
      return `- ${d.id} [${meta}] ${d.title}${d.summary ? ` — ${clipText(d.summary, 300)}` : ''}`;
    }),
  );
  part(t('page.children'), extras.children.map(line));
  part(t('page.refs'), otherRefs.map(r => line(r.doc!)));
  if (missing.length) lines.push('', t('page.missing', { targets: missing.map(r => r.target).join(', ') }));
  part(t('page.backlinks'), extras.backlinks.map(line));
  part(t('page.related'), extras.related.map(line));
  part(t('page.code'), links.map(l => `- ${l.target} (${l.state}${l.source === 'body' ? ` · ${t('page.fromBody')}` : ''})`));
  return lines.join('\n');
}
