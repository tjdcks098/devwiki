// 셸 명령 글만 보고 이 명령이 고칠 파일을 알아본다 (DEC-191). 명령을 해석하지 않고 경로와 쓰는 표시만 글자로 본다.
// hook이 core를 불러오기 전에도 부르므로 다른 모듈을 불러오지 않는다.

/** 파일을 고치는 명령. PowerShell의 짧은 별칭은 영어 낱말과 겹쳐 명령 자리(줄 머리·구분자·여는 괄호 뒤)에서만 본다 */
const WRITE_COMMAND = new RegExp(
  [
    String.raw`(?:^|[\n;&|({])\s*(?:tee-object|sc|ac|ri|del|copy|move|ren|ni|mi|cpi|rni)`,
    // sed·perl의 -i는 다른 옵션과 식 뒤에도 온다
    String.raw`(?:^|[\s;&|(` + '`' + String.raw`{])(?:(?:g?sed|perl)(?:[^\S\n]|\\\n)+(?:(?:[^\s'";|&\\]|\\[^\n]|'[^']*'|"(?:[^"\\]|\\[\s\S])*")+(?:[^\S\n]|\\\n)+){0,12}(?:-\w*i(?:\.\S*|''|"")?|--in-place(?:=\S+)?)|tee|mv|cp|rm|patch|truncate|git\s+(?:-c\s+\S+\s+|-(?!c\s)\S+\s+)*(?:apply|am|checkout|restore|stash|mv|rm|cherry-pick|revert|merge|rebase|pull|reset|switch)|set-content|add-content|clear-content|out-file|move-item|copy-item|remove-item|new-item|rename-item)`,
  ].map(part => `(?:${part})(?=\\s|$)`).join('|'),
  'i',
);
/** 파일로 넘겨 쓰기. 2>, &>, =>, ->, >=, >&와 버리는 곳(/dev/null, $null)은 아니다 */
const REDIRECT = /(?<![0-9&=<>-])>>?(?![>&=])[^\S\n]*(?!["']?(?:\/dev\/null|\$null|nul)\b)["']?[$/\w.~%가-힣]/i;
/** 스크립트(heredoc·-e) 안의 파일 쓰기 호출 */
const WRITE_CALL = /\b(?:writeFile|appendFile|writeFileSync|appendFileSync|renameSync|copyFileSync|rmSync|unlinkSync|createWriteStream|write_text|write_bytes|(?:Write|Append)All(?:Text|Lines|Bytes)|replaceInFile)\s*\(|\bopen\s*\((?:(?:[^()\n]|\([^()\n]*\)){0,200},)?\s*(?:mode\s*=\s*)?['"](?:[wax][bt+]*|r[bt]*\+[bt]*)['"]|\b(?:shutil\.(?:copy\w*|move)|os\.(?:replace|rename|remove))\s*\(/;

/** 이 명령이 파일을 고칠 것 같은가. 못 알아본 것은 실행 뒤 감지가 받는다 (DEC-191) */
export function looksLikeWrite(command: string): boolean {
  return WRITE_COMMAND.test(command) || REDIRECT.test(command) || WRITE_CALL.test(command);
}

/** 쓰는 명령(또는 넘겨 쓰기 >)과 그 인자들. 따옴표 안의 ;와 |는 명령을 끊지 않는다. 덧붙이기(>>)는 있던 글을 고치지 않으므로 뺀다 */
const WRITE_ARGS = new RegExp(String.raw`(?:${WRITE_COMMAND.source}|(?<![0-9&=<>-])>(?![>&=]))((?:[^\n;|&<>'"\\]|\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*")*)`, 'gi');
const SHELL_WORD = /(?:'[^']*'|"(?:[^"\\]|\\[\s\S])*"|[^\s'"])+/g;
/** 지우거나 되돌리거나 통째로 새로 쓰는 명령. cp는 뺀다: 시험 삼아 고친 파일을 되돌릴 때 많이 써서, 함께 적은 글이 고치는 자리를 알려 준다 */
const WHOLE = />$|\bgit\s[\s\S]*$|\b(?:rm|ri|del|remove-item|tee|tee-object|truncate|clear-content)$/i;

/** 베끼는 명령이 쓰는 인자: -Destination 뒤의 것, 없으면 옵션과 그 값이 아닌 마지막 것 */
function copiedTo(words: readonly string[]): readonly string[] {
  const at = words.findIndex(w => /^-destination$/i.test(w));
  return at < 0 ? words.filter((w, i) => !w.startsWith('-') && !/^-(?:erroraction|ea)$/i.test(words[i - 1] ?? '')).slice(-1) : words.slice(at + 1, at + 2);
}

/** 쓰는 명령의 인자로 바로 적힌 경로 */
export interface DirectWrite {
  path: string;
  whole: boolean;
}

/** 쓰는 명령의 인자로 바로 적힌 경로들: sed -i '…' a.ts, rm a.ts, cat > a.ts. 베끼기는 대상만 쓴다. for f in a.ts b.ts의 $f는 풀고, 스크립트가 변수로 고치는 파일은 알 수 없다 */
export function directWrites(command: string): DirectWrite[] {
  const loops = [...command.matchAll(/\bfor\s+(\w+)\s+in\s((?:\\\n|[^;\n])*)/g)];
  return [...command.matchAll(WRITE_ARGS)].flatMap(m => {
    // 줄 끝을 LF로 맞추기만 하는 것은 고치는 것으로 치지 않는다 (DEC-198)
    if (/^\s*(["'])s\/\\r\$?\/\/g?\1/.test(m[1]!)) return [];
    const looped = (word: string) => loops.findLast(l => l.index < m.index && l[1] === /^"?\$\{?(\w+)\}?"?$/.exec(word)?.[1])?.[2]!.match(SHELL_WORD);
    // 2>/dev/null의 2는 인자가 아니다
    const args = command[m.index + m[0].length] === '>' ? m[1]!.replace(/\s\d$/, '') : m[1]!;
    const words = (args.match(SHELL_WORD) ?? []).flatMap(w => looped(w) ?? [w]);
    const head = m[0].slice(0, m[0].length - m[1]!.length);
    return (/(?:cp|copy|copy-item|cpi)$/i.test(head) ? copiedTo(words) : words).map(w => ({ path: w.replace(/^["']|["']$/g, '').replaceAll('\\', '/').replace(/^\.\//, ''), whole: WHOLE.test(head) }));
  });
}

/** 이 파일이 그 가운데 있는가. whole이면 통째로 바꾸거나 지운다 */
export function writesDirectly(writes: readonly DirectWrite[], file: string): boolean | 'whole' {
  // 폴더를 옮겨 가 짧게 적었거나 절대 경로로 적었다
  const found = writes.filter(w => w.path && (`/${file}`.endsWith(`/${w.path}`) || w.path.endsWith(`/${file}`)));
  return found.some(w => w.whole) ? 'whole' : found.length > 0;
}

/** 경로로 볼 낱말. 드라이브(C:/, C:\)와 역슬래시 경로도 받는다 */
const PATH_TOKEN = /(?:[A-Za-z]:)?[^\s"'`<>|;&(){}\[\]$=,:*?!]+/g;
/** 따옴표 안의 글. 공백이나 괄호가 든 경로는 낱말로 끊기므로 통째로도 본다. 글자를 소비하지 않아 겹친 따옴표도 모두 본다 */
const QUOTED_PATH = /(?<=(["']))(?=((?:(?!\1)[^\n]){3,300})\1)/g;
/** 바로 앞이 이러면 불러오기만 하는 경로다: import … from '…', import('…'), require('…'), createRequire('…'), git show HEAD:… */
const IMPORTED = /(?:\bfrom|\bimport|\b(?:createR|r)equire)\s*\(?\s*['"`][^'"`\s]*$|\bgit\s[^\n;|&]*\bshow\s[^\n;|&]*:$/;
/** 베끼는 명령의 원본: 뒤에 다른 인자가 더 오는 경로 */
const COPIED = /(?:^|[\n;&|(])\s*(?:cp|copy-item)\s(?:[^\n;|&>'"]|'[^'\n]*'|"[^"\n]*")*["']?$/i;
const MORE = /^["']?[^\S\n]+(?:-destination\s|(?!-|\d?>)[^\s;&|)])/i;
/** 바로 앞이 이러면 실행하는 스크립트나 시험이다: node x.ts, npx tsx x.ts, python x.py. 닫히지 않은 따옴표 안(node -e "…)은 아니다 */
const EXECUTED = /(?:^|[\s;&|(])(?:node|deno|bun|npx|tsx|ts-node|python3?|py|bash|sh|pwsh|powershell|pytest|vitest|jest)\s+(?:[^\n;|&>'"]|'[^'\n]*'|"[^"\n]*")*["']?$/;
/** 바로 앞이 이러면 읽기만 하는 경로다: grep … x.ts, awk … x.ts, git diff x.ts. 닫히지 않은 따옴표 안(grep -n "x.ts…)도 본다. 넘겨 쓰기(>) 뒤는 아니고, sed와 awk는 제자리 고치기가 아닐 때만이다 */
const READ = /(?:^|[\n;&|(])\s*(?:(?:if|then|else|do|while|until|!)\s+)*(?:cat|head|tail|less|nl|wc|ls|stat|file|diff|cmp|(?:e|f)?grep|rg|jq|cut|awk(?!\s+-i\s*inplace)|(?:md5|sha\d+)sum|tar\s+-?c\w*|test|\[|(?<sed>g?sed)(?!(?:[^\n;|&'"]|'[^']*'|"(?:[^"\\]|\\[\s\S])*")*\s-(?:\w*i|-in-place))|git\s+(?:-(?:C|c)\s+\S+\s+|--no-pager\s+)*(?:diff|log|show|status|blame|grep|ls-files|archive|reset|restore\s+--staged(?!\s+--worktree))|get-content|select-string|get-childitem|test-path)\s(?:[^\n;|&>'"]|'[^'\n]*'|"[^"\n]*")*(?:["'][^"'\n]*)?$/i;
/** 파일 뒤에 적은 제자리 고치기: sed 's/a/b/' x.ts -i */
const IN_PLACE = /^[^\n;|&>]*\s-(?:i|-in-place)/;
/** 스크립트가 읽기만 하는 경로: readFileSync('x.ts'), open('x.ts'). open은 뒤에 쓰는 방식을 적지 않았을 때만이다 */
const READ_CALL = /\b(?:readFile|readFileSync|(?<open>open))\s*\(\s*["'`]$/;
const READ_MODE = /^["'`]\s*(?:\)|,\s*(?:["']r[bt]?["']|encoding\b))/;
/** 백틱으로 감싼 바로 뒤가 글이면 문서 글 속의 경로다: "`src/a.ts`가 만든다". JS의 템플릿 글(`src/a.ts`, …)은 뒤에 쉼표나 괄호가 온다 */
const PROSE = /^`(?:[가-힣]| [가-힣A-Za-z])/;
/** 폴더 옮기기 */
const MOVE = /(?:^\s*|[;&|({]\s*|\n[^\S\n]*)(?:popd|(?:cd|pushd|set-location)\s+(?:-(?:Literal)?Path\s+)?(?:"([^"\n]*)"|'([^'\n]*)'|([^\s;&|)]+)))/gi;

/** 명령 글에 적힌 경로 같은 낱말 (적힌 순서). dir은 그 앞에서 옮겨 간 폴더이고, 옮기지 않았으면 빈 글이다 */
export function mentionedPaths(command: string, max = 400): { path: string; dir: string }[] {
  // 괄호로 연 cd는 그 괄호까지만 듣는다. "cd -"·popd는 처음 폴더로 돌아온 것으로 본다. 변수나 ~로 옮겨 간 뒤의 상대 경로는 어디인지 몰라 뺀다:
  // 사본 폴더에서 일하는 명령을 프로젝트 파일로 보고 막는 일이 진짜 편집보다 많았다
  const moves = [...command.matchAll(MOVE)].map(m => ({ at: m.index, end: m[0].startsWith('(') ? command.indexOf(')', m.index) : -1, to: m[1] ?? m[2] ?? m[3] ?? '' }));
  const absolute = (path: string) => /^(?:[A-Za-z]:|[\\/])/.test(path);
  const dirAt = (at: number) =>
    moves.filter(m => m.at < at && (m.end < 0 || at < m.end)).reduce<string | null>((dir, m) => {
      if (/^(?:$|-$)/.test(m.to)) return '';
      if (/^[$~`]/.test(m.to)) return null;
      if (absolute(m.to)) return m.to;
      return dir === null ? null : dir ? `${dir}/${m.to}` : m.to;
    }, '');

  // 읽은 결과를 xargs나 git apply로 넘기면 그 경로가 고칠 파일일 수 있다. 스크립트나 패치를 돌린 뒤에 읽는 파일은 대개 방금 고친 것을 확인하는 것이라 뺄 수 없다
  const piped = /\bxargs\b|\|\s*(?:git\s+apply|patch)\b/.test(command);
  const ran = command.search(/(?:^|[\s;&|(])(?:(?:node|deno|bun|tsx|python3?|py|perl)\s+(?!-)[^\s;&|]|git\s+(?:apply|am)\b)/);
  // 쓰기 호출이 함께 있으면, 읽은 파일을 변수에 적힌 경로로 고쳐 쓰는 것일 수 있다
  const scripted = WRITE_CALL.test(command);
  const out = new Map<string, { path: string; dir: string }>();
  const words = [
    ...[...command.matchAll(PATH_TOKEN)].map(m => ({ word: m[0], at: m.index })),
    ...[...command.matchAll(QUOTED_PATH)].filter(m => /[\s()[\]{}$,=!]/.test(m[2]!)).map(m => ({ word: m[2]!, at: m.index })),
  ];
  for (const { word, at } of words) {
    const path = word.replace(/^PWD[\\/]+/, '').replace(/(?<![.\\/])[.\\/]+$/, '');
    // 폴더 없이 적은 이름은 확장자가 있거나 Dockerfile·Makefile·LICENSE 꼴일 때만 경로로 본다
    if (path.length < 3 || path.length > 300 || !/[./\\]|^(?:\w+file|LICENSE)$/i.test(path)) continue;
    // 줄의 처음부터 본다: 파일을 여럿 늘어놓은 읽기 명령의 뒤쪽 파일도 알아본다
    const before = command.slice(Math.max(0, command.lastIndexOf('\n', at - 1), at - 600), at);
    const after = command.slice(at + word.length, at + word.length + 200);
    if (before.endsWith('`') && PROSE.test(after)) continue;
    const call = scripted ? null : READ_CALL.exec(before);
    if (call && (!call.groups!['open'] || READ_MODE.test(after))) continue;
    if (IMPORTED.test(before) || EXECUTED.test(before) || (COPIED.test(before) && MORE.test(after))) continue;
    const read = !piped && (ran < 0 || at < ran) ? READ.exec(before) : null;
    if (read && !(read.groups!['sed'] && IN_PLACE.test(after))) continue;
    const dir = absolute(path) ? '' : dirAt(at);
    if (dir === null) continue;
    out.set(`${dir}\n${path}`, { path, dir });
    if (out.size >= max) break;
  }
  return [...out.values()];
}
