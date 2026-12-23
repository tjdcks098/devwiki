// 위키가 바뀌었는지 지켜본다. GUI 서버가 열린 화면에 바로 알리는 데 쓴다 (서버 푸시).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import { gitWriting } from './code/files.ts';
import type { Db } from './db/adapter.ts';
import { docsFingerprint } from './intent/store.ts';
import type { WikiPaths } from './paths.ts';
import { requestsFile } from './requests/requests.ts';

/** 바뀌어도 화면에 보이는 것이 달라지지 않는 파일 (열람 기록, 세션 상태). 이것까지 보면 화면을 다시 불러올 때마다 또 알리게 된다 */
// 잠금·임시 파일은 저장하는 동안만 생긴다 (DEC-093)
const IGNORED = /^(usage\.log|sessions[\\/])|\.(lock|tmp)$/;

/**
 * 화면에 보이는 위키 상태의 지문: 의도 문서·제안·검토 기록, 연결 제안, 재확인함, 요청 목록, 보고서, 설정, 용어집, 설명, 작업 큐, 연결 상태.
 * 파일 변경 알림은 index.db처럼 내용과 상관없이 바뀌는 파일에서도 오므로, 이 값이 달라졌을 때만 알린다.
 */
export function wikiSignature(paths: WikiPaths, db: Db): string {
  const stat = (file: string) => (existsSync(file) ? `${statSync(file).size}:${statSync(file).mtimeMs}` : '-');
  const dir = join(paths.dir, 'reports');
  const reports = existsSync(dir) ? readdirSync(dir).map(f => `${f}:${stat(join(dir, f))}`) : [];
  const links = db.all<{ doc_id: string; target: string; state: string }>('SELECT doc_id, target, state FROM links ORDER BY doc_id, target');
  return createHash('sha1')
    .update(docsFingerprint(paths))
    .update(`\n${stat(requestsFile(paths))}\n${stat(paths.config)}\n${stat(paths.glossary)}\n${stat(paths.explanations)}\n${stat(paths.tasks)}\n${stat(paths.approvals)}\n${stat(paths.linkProposals)}\n${stat(join(paths.dir, 'reconfirm.yaml'))}\n${reports.join('|')}\n`)
    .update(links.map(l => `${l.doc_id}|${l.target}|${l.state}`).join('\n'))
    .digest('hex');
}

/** 색인한 코드의 지문. AI의 편집은 hook이 다른 프로세스에서 색인하므로, 이 서버의 코드 확인은 바뀐 것을 찾지 못한다. 색인 자체를 봐야 열린 화면에 알릴 수 있다 */
function codeSignature(db: Db): string {
  const hash = createHash('sha1');
  for (const f of db.all<{ path: string; hash: string }>('SELECT path, hash FROM files ORDER BY path')) hash.update(`${f.path}:${f.hash}\n`);
  return hash.digest('hex');
}

export interface WikiWatch {
  /** 지금 지문을 견준다. DB를 열어 둔 프로세스(MCP)가 색인하면 Windows는 폴더 변경을 알리지 않아, 주기 확인 끝에 한 번씩 부른다 */
  check: () => void;
  stop: () => void;
}

/** .devwiki 아래가 바뀌면 지문을 다시 구하고, 달라졌을 때만 onChange를 부른다. 연속된 변경은 debounceMs 동안 모아 한 번 본다. */
export function watchWiki(paths: WikiPaths, db: Db, onChange: () => void, debounceMs = 300): WikiWatch {
  const signature = () => wikiSignature(paths, db) + codeSignature(db);
  let last = signature();
  let timer: NodeJS.Timeout | undefined;
  const check = () => {
    // git이 파일을 바꾸는 중에 알리면 화면은 곧바로 다시 읽어 미룬 동기화의 옛 색인을 받고, 끝난 뒤에는 알릴 변경이 없어 그대로 남는다
    if (gitWriting(paths.root)) {
      clearTimeout(timer);
      timer = setTimeout(check, debounceMs);
      return;
    }
    try {
      const next = signature();
      if (next === last) return;
      last = next;
      onChange();
    } catch {
      // 문서를 쓰는 도중이면 다음 변경 때 다시 본다
    }
  };
  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(paths.dir, { recursive: true }, (_event, name) => {
      if (name && IGNORED.test(name)) return;
      clearTimeout(timer);
      timer = setTimeout(check, debounceMs);
    });
    // 감시 중 오류(폴더 삭제, inotify 한도)는 감시만 접는다. 리스너가 없으면 프로세스가 죽는다
    watcher.on('error', () => watcher?.close());
  } catch {
    // 감시를 못 걸어도(리눅스 inotify 한도 등) 주기 확인 끝의 check로 늦게나마 알린다
  }
  return {
    check,
    stop: () => {
      clearTimeout(timer);
      watcher?.close();
    },
  };
}
