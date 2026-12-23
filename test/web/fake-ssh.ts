// 시험용 가짜 ssh (DEVWIKI_SSH로 바꿔 끼운다). 받은 인자를 FAKE_SSH_LOG에 한 줄씩 남기고:
// - `-N -L 127.0.0.1:내포트:127.0.0.1:원격포트`: 그 포트를 잇는 TCP 중계를 연다 (터널)
// - `bash -lic …`: FAKE_SSH_PROBE의 글을 그대로 찍는다 (원격에서 찾은 결과)
// - FAKE_SSH_POUR가 있으면 표준오류에 그만큼(글자)을 한 줄로 쏟고 255로 끝난다
// - 그 밖(원격 serve): 명령을 sh 낱말로 풀고, 이 프로세스 안에서 FAKE_SSH_ROOT의 위키로 GUI 서버를 띄운다.
//   node 경로가 FAKE_SSH_BAD_NODE와 같으면 sh처럼 "not found"로 127을 내고 끝난다 (옮겨진 node)
import { appendFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';

const args = process.argv.slice(2);
if (process.env['FAKE_SSH_LOG']) appendFileSync(process.env['FAKE_SSH_LOG'], JSON.stringify(args) + '\n');

const valued = new Set(['-o', '-L', '-p', '-i', '-l']);
let forward: string | undefined;
let rest: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === '--') {
    rest = args.slice(i + 1);
    break;
  }
  if (valued.has(a)) {
    if (a === '-L') forward = args[i + 1];
    i++;
  } else if (!a.startsWith('-')) {
    rest = args.slice(i);
    break;
  }
}
const [, ...commandWords] = rest;
const command = commandWords.join(' ');

if (process.env['FAKE_SSH_UNREACHABLE']) {
  process.stderr.write('ssh: connect to host example port 22: Connection refused\n');
  process.exit(255);
}

if (process.env['FAKE_SSH_POUR']) {
  await new Promise(done => process.stderr.write('x'.repeat(Number(process.env['FAKE_SSH_POUR'])), done));
  process.exit(255);
}

if (forward) {
  const [, local, , remote] = forward.split(':');
  const server = createServer(socket => {
    const upstream = connect(Number(remote), '127.0.0.1');
    socket.pipe(upstream).pipe(socket);
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  server.on('error', e => {
    process.stderr.write(`bind [127.0.0.1]:${local}: ${e.message}\n`);
    process.exit(255);
  });
  server.listen(Number(local), '127.0.0.1');
} else if (command.startsWith('bash -lic ')) {
  process.stdout.write(process.env['FAKE_SSH_PROBE'] ?? '');
} else {
  const words = shellWords(command);
  if (words[0] === process.env['FAKE_SSH_BAD_NODE']) {
    process.stderr.write(`sh: 1: ${words[0]}: not found\n`);
    process.exit(127);
  }
  const opt = (name: string) => words[words.indexOf(name) + 1];
  const { openWiki } = await import('../../src/core/api.ts');
  const { startServer } = await import('../../src/web/server.ts');
  const wiki = openWiki(process.env['FAKE_SSH_ROOT']!);
  const handle = await startServer(wiki, { port: Number(opt('--port')), hubUrl: opt('--hub-url')! });
  process.stdout.write(`DevWiki GUI: ${handle.url}\n`);
}

/** sh가 하듯 작은따옴표 낱말을 푼다 ('\'' 포함). 이 시험이 만드는 명령에 필요한 만큼만 */
function shellWords(text: string): string[] {
  const out: string[] = [];
  let word = '';
  let has = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      word += text.slice(i + 1, end);
      i = end;
      has = true;
    } else if (c === '\\') {
      word += text[++i] ?? '';
      has = true;
    } else if (c === ' ') {
      if (has) out.push(word);
      word = '';
      has = false;
    } else {
      word += c;
      has = true;
    }
  }
  if (has) out.push(word);
  return out;
}
