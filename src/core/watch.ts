// 위키가 바뀌었는지 지켜본다. GUI 서버가 열린 화면에 바로 알리는 데 쓴다 (서버 푸시).
import { createHash } from 'node:crypto';
import { existsSync, statSync, watch } from 'node:fs';
import type { Db } from './db/adapter.ts';
import { docsFingerprint } from './intent/store.ts';
import type { WikiPaths } from './paths.ts';
import { requestsFile } from './requests/requests.ts';

/** 바뀌어도 화면에 보이는 것이 달라지지 않는 파일 (열람 기록, 세션 상태). 이것까지 보면 화면을 다시 불러올 때마다 또 알리게 된다 */
// 잠금·임시 파일은 저장하는 동안만 생긴다 (DEC-093)
const IGNORED = /^(usage\.log|sessions[\\/])|\.(lock|tmp)$/;

/**
 * 화면에 보이는 위키 상태의 지문: 의도 문서·제안·검토 기록, 요청 목록, 설정, 용어집, 설명, 작업 큐, 연결 상태.
 * 파일 변경 알림은 index.db처럼 내용과 상관없이 바뀌는 파일에서도 오므로, 이 값이 달라졌을 때만 알린다.
 */
export function wikiSignature(paths: WikiPaths, db: Db): string {
  const stat = (file: string) => (existsSync(file) ? `${statSync(file).size}:${statSync(file).mtimeMs}` : '-');
  const links = db.all<{ doc_id: string; target: string; state: string }>('SELECT doc_id, target, state FROM links ORDER BY doc_id, target');
  return createHash('sha1')
    .update(docsFingerprint(paths))
    .update(`\n${stat(requestsFile(paths))}\n${stat(paths.config)}\n${stat(paths.glossary)}\n${stat(paths.explanations)}\n${stat(paths.tasks)}\n${stat(paths.approvals)}\n`)
    .update(links.map(l => `${l.doc_id}|${l.target}|${l.state}`).join('\n'))
    .digest('hex');
}

/**
 * .devwiki 아래가 바뀌면 지문을 다시 구하고, 달라졌을 때만 onChange를 부른다. 연속된 변경은 debounceMs 동안 모아 한 번 본다.
 * @returns 지켜보기를 멈추는 함수
 */
export function watchWiki(paths: WikiPaths, db: Db, onChange: () => void, debounceMs = 300): () => void {
  let last = wikiSignature(paths, db);
  let timer: NodeJS.Timeout | undefined;
  const check = () => {
    try {
      const next = wikiSignature(paths, db);
      if (next === last) return;
      last = next;
      onChange();
    } catch {
      // 문서를 쓰는 도중이면 다음 변경 때 다시 본다
    }
  };
  const watcher = watch(paths.dir, { recursive: true }, (_event, name) => {
    if (name && IGNORED.test(name)) return;
    clearTimeout(timer);
    timer = setTimeout(check, debounceMs);
  });
  // 감시 중 오류(폴더 삭제, inotify 한도)는 감시만 접는다. 리스너가 없으면 프로세스가 죽는다
  watcher.on('error', () => watcher.close());
  return () => {
    clearTimeout(timer);
    watcher.close();
  };
}
