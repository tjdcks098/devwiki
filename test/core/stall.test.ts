// 저장소에 든 파일 하나 때문에 hook·CLI·GUI가 끝나지 않거나 메모리가 터지지 않는다.
// 되돌아가면 끝나지 않는 입력들이라, 자식 프로세스에서 시간과 메모리를 제한해 돌린다
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { updateCodeIndex } from '../../src/core/api.ts';
import { globMatches, isHeavyGlob } from '../../src/core/code/glob.ts';
import { extractSymbols } from '../../src/core/code/languages/index.ts';
import { errorLines, loadParsers, withTree } from '../../src/core/code/parser.ts';
import { readLimit } from '../../src/core/code/treesitter.ts';
import { updateFile } from '../../src/core/fsx.ts';
import { parseRequests } from '../../src/core/requests/requests.ts';
import { setupFixtureWiki, tempDir } from '../helpers.ts';

const SRC = new URL('../../src/', import.meta.url);
/** hook에 주는 시간과 같다 */
const LIMIT_MS = 15_000;

function limited(args: string[], input = ''): { status: number | null; stdout: string } {
  const r = spawnSync(process.execPath, ['--max-old-space-size=1024', ...args], { input, encoding: 'utf8', timeout: LIMIT_MS, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.signal, null, `${LIMIT_MS / 1000}초 안에 끝나지 않았다`);
  return { status: r.status, stdout: r.stdout + (r.status === 0 ? '' : r.stderr.slice(-2000)) };
}

/** code를 자식 프로세스에서 돌리고 out(…)으로 낸 값을 받는다. load는 src 아래의 모듈을 불러온다 */
function child<T>(code: string): T {
  const head = `const load = p => import(${JSON.stringify(SRC.href)} + p); const out = v => console.log(JSON.stringify(v));\n`;
  const r = limited(['--input-type=module', '-e', head + code]);
  assert.equal(r.status, 0, r.stdout);
  return JSON.parse(r.stdout) as T;
}

const cli = (root: string, ...args: string[]) => limited([fileURLToPath(new URL('cli/main.ts', SRC)), ...args, '--root', root]);
const hook = (root: string, event: string) => {
  const r = limited([fileURLToPath(new URL('hooks/main.ts', SRC)), '--root', root], JSON.stringify({ hook_event_name: event, session_id: 's1', prompt: 'hi' }));
  return JSON.parse(r.stdout) as { hookSpecificOutput?: { additionalContext?: string } };
};

test('isHeavyGlob은 끝나지 않을 수 있는 glob만 가려내고 평범한 glob은 그대로 둔다', () => {
  const heavy = [
    '{a,b}'.repeat(18), '{1..3000000}', '{1..9}'.repeat(5), '{'.repeat(20) + '{a,b}'.repeat(12), '*a*a*a*a*b', '[a-z]*'.repeat(6), '?(a)'.repeat(25),
    '+(a|aa)b', '*(a|ab|ba)', '+(a|a)', '+(a*)', '+(+(a))', '+(a|{a,b})', '['.repeat(2000), 'a'.repeat(70_000),
    '*a*a*a*b', `{${Array.from({ length: 60 }, (_, i) => `*a*a*b${i}`).join(',')}}`,
  ];
  for (const g of heavy) assert.equal(isHeavyGlob(g), true, g.slice(0, 60));
  assert.equal(globMatches('a', heavy[0]!), false, '무거운 glob은 어떤 경로와도 맞지 않는다');
  const light = [
    '**/node_modules/**', 'src/**/*.{ts,tsx,js,jsx}', '{src,test}/{core,web}/**/*.{test,spec}.{ts,tsx}', '**/*.+(spec|test).ts', '**/*.+(ts|tsx)', 'db/+([0-9])_*.sql',
    '**/{*.test.ts,*.spec.ts,*.mock.ts,*.gen.ts,*.d.ts,*.min.js}', '*_*_*.sql', '{src,test}/**/*.@(spec|test).@(ts|tsx)', 'v{1..200}/**', 'app/[(]auth[)]/**', 'src/**/a/**/b/**/c/**/d/**', `**/*.{${Array.from({ length: 300 }, (_, i) => `e${i}`).join(',')}}`, 'a{b', '!(dist)/**',
  ];
  for (const g of light) assert.equal(isHeavyGlob(g), false, g.slice(0, 60));
});

test('설정의 무거운 glob은 설정 오류로 알리고, 문서의 covers에서는 경고하고 뺀다', () => {
  for (const [key, glob] of [['exclude', '{a,b}'.repeat(18)], ['exclude', '*a'.repeat(7) + 'b'], ['describe.exclude', '{1..3000000}'], ['review.watch', '+(a|aa)b']] as const) {
    const [top, sub] = key.split('.');
    const yaml = sub ? `${top}:\n  ${sub}:\n    - "${glob}"\n` : `${top}:\n  - "${glob}"\n`;
    const r = child<string[]>(`
      const { loadConfig } = await load('core/config/index.ts');
      const { isExcluded } = await load('core/code/files.ts');
      try {
        const c = loadConfig('config.yaml', ${JSON.stringify(yaml)}).config;
        isExcluded('a'.repeat(120), [...c.exclude, ...c.describe.exclude, ...c.review.watch]);
        out(['read']);
      } catch (e) { out([e.key, e.params.key, e.detail.key]); }`);
    assert.deepEqual(r, ['config.invalid', key, 'config.expected.lightGlob']);
  }
  const doc = child<{ covers: unknown[]; warnings: string[] }>(`
    const { parseIntentDoc } = await load('core/intent/parse.ts');
    const { matchesPattern } = await load('core/code/files.ts');
    const globs = ['{a,b}'.repeat(18), 'structure:src/{1..3000000}', 'src/a.ts'];
    const { doc, warnings } = parseIntentDoc('a.md', '---\\nid: DEC-1\\ntype: decision\\nstatus: accepted\\ncovers:\\n' + globs.map(g => '  - "' + g + '"\\n').join('') + '---\\nx');
    for (const c of doc.covers) if (c.kind !== 'file') matchesPattern('src/a', c.key.replace('structure:', ''));
    out({ covers: doc.covers, warnings: warnings.map(w => w.key) });`);
  assert.deepEqual(doc, { covers: [{ kind: 'file', key: 'src/a.ts' }], warnings: ['intent.warn.badCover', 'intent.warn.badCover'] });
});

test('워크스페이스 목록의 무거운 glob은 manifest 오류로 알리고 나머지 패키지는 읽는다', () => {
  const r = child<{ names: string[]; errors: { path: string }[] }>(`
    const { npmPackages } = await load('core/code/languages/npm.ts');
    const files = { 'package.json': JSON.stringify({ name: 'root', workspaces: ['{a,b}'.repeat(18), 'packages/*'] }), 'pnpm-workspace.yaml': 'packages:\\n  - "' + '{a,b}'.repeat(18) + '"\\n', 'packages/x/package.json': '{"name":"x"}' };
    const r = npmPackages.read(Object.keys(files), p => files[p]);
    out({ names: r.packages.map(p => p.name), errors: r.errors });`);
  assert.deepEqual(r.names, ['root', 'x']);
  assert.deepEqual(r.errors.map(e => e.path), ['package.json', 'pnpm-workspace.yaml'], '적힌 파일마다 알린다');
  const cargo = child<{ path: string }[]>(`
    const { cargoPackages } = await load('core/code/languages/cargo.ts');
    const files = { 'Cargo.toml': '[workspace]\\nmembers = ["' + '{a,b}'.repeat(18) + '"]\\n', 'a/Cargo.toml': '[package]\\nname = "a"\\n' };
    out(cargoPackages.read(Object.keys(files), p => files[p]).errors);`);
  assert.deepEqual(cargo.map(e => e.path), ['Cargo.toml']);
});

test('긴 공백이나 대괄호가 이어진 문서와 요청 목록을 바로 읽는다', () => {
  const r = child<Record<string, unknown>>(`
    const [{ parseRequests }, { extractCodeMentions, quotesNumber }, { bodyImages }, { section }] = await Promise.all(['core/requests/requests.ts', 'core/wiki/refs.ts', 'core/wiki/images.ts', 'core/render/text.ts'].map(load));
    const sp = ' '.repeat(200000);
    out({
      request: parseRequests('- [ ] REQ-1 a' + ' '.repeat(5000) + 'b <!-- devwiki {"at":"t"} -->').map(i => [i.id, i.text.length, i.at]),
      broken: parseRequests('- [ ] a <!--' + ' '.repeat(5000) + 'x').length,
      links: extractCodeMentions('['.repeat(300000) + '\\n[](' + '[]('.repeat(100000) + '\\n[a](/src/a.ts)', 'd/e.md').map(m => m.path),
      images: bodyImages('!['.repeat(150000) + '\\n' + '![]('.repeat(70000) + '\\n![a](/x.png) ![b](data:image/png;base64,' + 'A'.repeat(5000) + ')'),
      number: quotesNumber('\`A_B\`' + sp + 'x', 'A_B'),
      section: section('## a' + sp + 'b\\n## 결정 (지금)\\n\\n글\\n## ' + '('.repeat(200000) + '\\n', 'decision'),
    });`);
  assert.deepEqual(r, { request: [['REQ-1', 5002, 't']], broken: 1, links: ['src/a.ts'], images: ['/x.png', 'data:'], number: false, section: '글' });
});

test('아주 긴 백틱 글은 코드 이름으로 보지 않고, 항목이 십만 개를 넘는 주제 문서도 읽는다', () => {
  const r = child<Record<string, unknown>>(`
    const [{ bodyCodeNames }, { extractConstMentions }, { isCodeName }, { checkPageSize }] = await Promise.all(['core/wiki/codeNames.ts', 'core/wiki/refs.ts', 'core/glossary/glossary.ts', 'core/wiki/size.ts'].map(load));
    const long = 'a.'.repeat(75000) + 'a';
    out({
      names: bodyCodeNames('\`' + long + '\` \`org.acme.app.web.OrderController.list\`'),
      consts: extractConstMentions('\`A_' + 'B'.repeat(150000) + '\` \`A_B\`').map(m => m.name),
      code: isCodeName(long),
      size: checkPageSize({ type: 'topic', title: 't', path: 'a.md', body: '- a\\n'.repeat(150000) }).map(w => w.params.count),
    });`);
  assert.deepEqual(r, { names: ['org.acme.app.web.OrderController.list'], consts: ['A_B'], code: false, size: [150_000] });
});

test('같은 글자가 길게 이어진 문서 ID·적용 영역·워크스페이스 경로·AGENTS.md에서도 갱신과 세션 시작이 끝난다', () => {
  const { root } = setupFixtureWiki();
  const long = (c: string) => c.repeat(150_000);
  const topics = join(root, '.devwiki', 'docs', 'topics');
  for (const dir of [topics, join(topics, '..', 'decisions')]) mkdirSync(dir, { recursive: true });
  for (const n of [1, 2]) writeFileSync(join(topics, `t${n}.md`), `---\nid: TOPIC-${long('1')}${n}x\ntype: topic\ntitle: t${n}\ncovers: []\n---\n\n#${long(' ')}x`);
  writeFileSync(join(root, '.devwiki', 'docs', 'decisions', 'DEC-900.md'), `---\nid: DEC-900\ntype: decision\nstatus: accepted\ntitle: t\ncovers: []\napplicability:\n  - { area: "src${long('/')}x", applies: true }\n---\n\n#${long(' ')}끝`);
  mkdirSync(join(root, 'packages', 'x'), { recursive: true });
  writeFileSync(join(root, 'packages', 'x', 'package.json'), '{"name":"x"}');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'r', workspaces: [`a${long('/')}b`, 'packages/*'] }));
  writeFileSync(join(root, 'AGENTS.md'), `앞${long('\n')}뒤\n\n\n`);
  const r = cli(root, 'update');
  assert.equal(r.status, 0, r.stdout);
  const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  assert.match(agents.slice(agents.indexOf('뒤')), /^뒤\n\n\S/, '끝의 빈 줄은 하나로 줄이고 구역을 덧붙인다');
  assert.ok(hook(root, 'SessionStart').hookSpecificOutput?.additionalContext);
  const page = child<string>(`
    const { openWiki, getWikiPage } = await load('core/api.ts');
    const wiki = openWiki(${JSON.stringify(root)});
    out(await getWikiPage(wiki, 'DEC-900', { source: 'mcp' }));
    wiki.close();`);
  assert.match(page, /끝/);
});

test('긴 공백이나 대괄호가 든 문서를 옮기고, 고친 문서의 바뀐 절을 읽고, 기록을 덧붙인다', () => {
  const { root } = setupFixtureWiki();
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(root, 'docs', 'a.md'), `# a${' '.repeat(5000)}b ##\n\n[c](../src/a.ts)\n${'['.repeat(300_000)}\n`);
  const plan = cli(root, 'migrate', 'plan', 'docs');
  assert.equal(plan.status, 0, plan.stdout);
  assert.match(readFileSync(join(root, '.devwiki', 'migrate-plan.yaml'), 'utf8').replace(/\s+/g, ' '), /title: "?a b"? /, '닫는 #은 제목이 아니다');
  const apply = cli(root, 'migrate', 'apply');
  assert.equal(apply.status, 0, apply.stdout);
  assert.equal(existsSync(join(root, 'docs', 'a.md')), false);

  const doc = join(root, '.devwiki', 'docs', 'topics', 'TOPIC-900.md');
  const git = (...args: string[]) => assert.equal(spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]).status, 0, args[0]);
  mkdirSync(join(doc, '..'), { recursive: true });
  writeFileSync(doc, `# t\n\n## a${' '.repeat(150_000)}b\n\n글\n`);
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '--no-verify', '-m', 'x');
  writeFileSync(doc, readFileSync(doc, 'utf8') + '더한 줄\n');
  const r = child<unknown[]>(`
    const [{ docEdits }, { appendLog }] = await Promise.all(['core/wiki/page.ts', 'core/intent/doclog.ts'].map(load));
    const edits = await docEdits(${JSON.stringify(root)});
    const log = appendLog('# t\\n\\na' + ' '.repeat(300000) + 'b\\n\\n', '기록', '- 줄');
    out([[...edits.values()].map(e => [e.added, e.sections.map(s => s.replace(/ +/, ' '))]), log.slice(log.indexOf('b'))]);`);
  assert.deepEqual(r, [[[1, ['a b']]], 'b\n\n## 기록\n\n- 줄\n']);
});

test('요청 줄의 메타데이터는 줄 끝의 주석 하나에서만 읽고, 특수 줄 나눔 글자가 든 요청도 잃지 않는다', () => {
  const [a, b, c, d] = parseRequests([
    '- [x] REQ-1 글 <!-- 사람이 쓴 주석 --> 뒤 — done: n <!-- devwiki {"at":"t","note":"n"} -->  ',
    '- [ ] 사람이 적은 줄   ',
    '* [-] REQ-2 앞\u2028뒤 <!-- devwiki {"at":"u"} -->',
    '- [ ] REQ-3 a <!-- devwiki {"at":"t"} --> 뒤에 글',
  ].join('\n'));
  assert.deepEqual([a!.id, a!.text, a!.at, a!.note], ['REQ-1', '글 <!-- 사람이 쓴 주석 --> 뒤', 't', 'n']);
  assert.deepEqual([b!.id, b!.text], ['', '사람이 적은 줄']);
  assert.deepEqual([c!.id, c!.text, c!.status, c!.at], ['REQ-2', '앞\u2028뒤', 'deferred', 'u']);
  assert.deepEqual([d!.text, d!.at], ['a <!-- devwiki {"at":"t"} --> 뒤에 글', '']);
});

test('점으로 이은 이름이 끝없이 긴 코드가 있어도 문서 경고를 만든다', async () => {
  const { root, wiki } = setupFixtureWiki();
  writeFileSync(join(root, 'src', 'chain.ts'), `export const x = ${Array.from({ length: 3000 }, (_, i) => `n${i}`).join('.')};\n`);
  mkdirSync(join(root, '.devwiki', 'docs', 'topics'), { recursive: true });
  writeFileSync(join(root, '.devwiki', 'docs', 'topics', 'TOPIC-001.md'), '---\nid: TOPIC-001\ntype: topic\ntitle: t\ncovers: []\n---\n\n`n7.n8.n9`와 `noSuchName`\n');
  await updateCodeIndex(wiki);
  const r = cli(root, 'status');
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /noSuchName/);
  assert.doesNotMatch(r.stdout, /`n7\.n8\.n9`/, '사슬 안의 이름은 여전히 찾는다');
});

/** 색인에 담긴 파일마다의 상태와 심볼 수 */
function indexed(root: string): Record<string, string> {
  const db = new DatabaseSync(join(root, '.devwiki', 'index.db'), { readOnly: true });
  const rows = db.prepare('SELECT path, parse_status AS s, (SELECT count(*) FROM symbols WHERE file = path) AS n FROM files').all() as { path: string; s: string; n: number }[];
  db.close();
  return Object.fromEntries(rows.map(r => [r.path, `${r.s} ${r.n}`]));
}

test('읽는 데 너무 오래 걸리는 코드 파일은 심볼 없이 일부만 파싱된 것으로 알리고, 다른 파일은 그대로 읽는다', () => {
  assert.ok(readLimit(20 * 1024 * 1024) < LIMIT_MS, '한도가 크기만큼 끝없이 늘면 큰 파일 하나가 hook 시간을 넘긴다');
  // 파싱이 느린 것과, 선언을 품은 노드를 거슬러 오르는 것이 느린 것
  const nest = '{'.repeat(50_000);
  for (const [name, text] of [['paren.ts', '('.repeat(150_000)], ['nest.c', `${nest}\nint g(int a) { return a; }\n${'}'.repeat(50_000)}`], ['local.c', `void f() ${nest}int a();${'}'.repeat(50_000)}`], ['amp.cpp', '&'.repeat(100_000)]] as const) {
    const { root } = setupFixtureWiki();
    writeFileSync(join(root, 'src', name), text);
    writeFileSync(join(root, 'src', `z${name.slice(name.indexOf('.'))}`), name.endsWith('.ts') ? 'export function f(): void {}\n' : 'int f(int a) { return a; }\n');
    const r = cli(root, 'update');
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, new RegExp(`src/${name}`));
    const files = indexed(root);
    assert.equal(files[`src/${name}`], 'partial 0');
    assert.equal(files[`src/z${name.slice(name.indexOf('.'))}`], 'ok 1');
  }
});

test('파서를 죽이는 파일이 있어도 뒤의 파일을 새 파서로 읽고, 세션 시작이 위키를 보인다', () => {
  const { root } = setupFixtureWiki();
  // 깊게 쌓이는 글에 WASM의 스택이 넘친다. 죽은 WASM은 그 뒤의 어떤 글도 읽지 못한다
  writeFileSync(join(root, 'src', 'A.java'), 'a<'.repeat(20_000));
  writeFileSync(join(root, 'src', 'A2.java'), 'b<'.repeat(20_000));
  writeFileSync(join(root, 'src', 'B.java'), 'class B { void f() {} }\n');
  mkdirSync(join(root, '.devwiki', 'docs', 'decisions'), { recursive: true });
  writeFileSync(join(root, '.devwiki', 'docs', 'decisions', 'DEC-001.md'), '---\nid: DEC-001\ntype: decision\nstatus: accepted\ntitle: 정한 것\nstrength: must\ncovers: [src/B.java]\n---\n\n글\n');
  assert.match(hook(root, 'SessionStart').hookSpecificOutput?.additionalContext ?? '', /정한 것/);
  const files = indexed(root);
  assert.deepEqual([files['src/A.java'], files['src/A2.java'], files['src/B.java']], ['partial 0', 'partial 0', 'ok 2']);
  // 코드 화면은 그 파일을 다시 파싱한다. 거듭 열어도 되고, 버린 파서를 치우다 프로세스가 끝나지 않는다
  const view = child<unknown[]>(`
    const { openWiki, getCodeView } = await load('core/api.ts');
    const wiki = openWiki(${JSON.stringify(root)});
    const seen = [];
    for (const p of ['src/A.java', 'src/A.java', 'src/B.java']) seen.push((await getCodeView(wiki, p)).symbols.length);
    (await import('node:v8')).setFlagsFromString('--expose-gc');
    (await import('node:vm')).runInNewContext('gc')();
    await new Promise(r => setTimeout(r, 50));
    out(seen);
    wiki.close();`);
  assert.deepEqual(view, [0, 0, 2]);
});

test('못 읽는 구문이 많아 첫 파싱이 한도를 넘겨도, 고친 글로 읽히면 심볼을 잃지 않는다', async () => {
  const parsers = await loadParsers(['kotlin']);
  const source = Array.from({ length: 3000 }, (_, i) => `context(a: A)\nfun f${i}(x: Int): Int { return x + ${i} }\n`).join('');
  assert.equal(withTree(parsers, 'kotlin', source, root => extractSymbols(root, 'kotlin')).length, 3000);
});

test('긴 공백이 든 시그니처·주석과 십만 줄이 넘는 주석에서도 심볼을 뽑는다', () => {
  const r = child<Record<string, unknown[]>>(`
    const { loadParsers } = await load('core/code/parser.ts');
    const { extractSymbols } = await load('core/code/languages/index.ts');
    const p = await loadParsers(['typescript', 'go', 'rust', 'python']);
    const sym = (lang, src) => { const t = p.parse(lang, src); const s = extractSymbols(t.rootNode, lang)[0]; t.delete(); return [s.name, s.signature, s.doc?.length]; };
    const sp = ' '.repeat(100000), lines = 'a\\n'.repeat(150000);
    out({
      params: sym('typescript', 'export function f(a = 1,' + sp + 'b = 2) {}\\n'),
      jsdoc: sym('typescript', '/** a' + sp + 'b */\\nexport function f(): void {}\\n'),
      go: sym('go', 'package a\\n\\n/*' + lines + '*/\\nfunc f() {}\\n'),
      rust: sym('rust', '/**' + lines + '*/\\nfn f() {}\\n'),
      python: sym('python', 'def f():\\n    """a\\n' + '    b\\n'.repeat(150000) + '    """\\n'),
    });`);
  assert.deepEqual(r['params'], ['f', 'function f(a = 1, b = 2)', null]);
  assert.deepEqual(r['jsdoc'], ['f', 'function f(): void', 500]);
  for (const lang of ['go', 'rust', 'python']) assert.deepEqual([r[lang]![0], r[lang]![2]], ['f', 500], lang);
});

test('깊이 겹친 괄호 안의 오류 줄도 스택이 넘치지 않고 찾는다', async () => {
  const parsers = await loadParsers(['typescript']);
  assert.deepEqual(withTree(parsers, 'typescript', `\nconst x = ${'['.repeat(20_000)}1 1${']'.repeat(20_000)};\n`, errorLines), [2]);
});

test('받은 저장소가 커밋해 둔 색인에 모르는 뷰나 트리거가 있으면 열지 않고, 세션 시작에 까닭을 알린다', async () => {
  for (const sql of [
    'ALTER TABLE meta RENAME TO meta2; CREATE VIEW meta AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT key, value FROM meta2, c WHERE x < 0',
    'CREATE TRIGGER t AFTER INSERT ON files BEGIN DELETE FROM files; END',
    // SQLite는 type의 대소문자를 가리지 않는다
    "CREATE VIEW v AS SELECT 1; PRAGMA writable_schema = ON; UPDATE sqlite_schema SET type = 'View' WHERE name = 'v'",
  ]) {
    const { root, wiki } = setupFixtureWiki();
    await updateCodeIndex(wiki);
    wiki.close();
    const db = new DatabaseSync(join(root, '.devwiki', 'index.db'), { defensive: false });
    db.exec(sql);
    db.close();
    assert.deepEqual(hook(root, 'UserPromptSubmit'), {}, '명령마다 도는 hook은 바로 끝난다');
    assert.match(hook(root, 'SessionStart').hookSpecificOutput?.additionalContext ?? '', /not created by DevWiki/);
    const status = cli(root, 'status');
    assert.equal(status.status, 1);
    assert.match(status.stdout, /index\.db was not created by DevWiki/);
  }
});

test('잠금 파일 자리에 폴더가 커밋돼 있어도 오래된 잠금처럼 치우고 쓴다', () => {
  const file = join(tempDir(), 'reviews.yaml');
  mkdirSync(`${file}.lock`);
  writeFileSync(join(`${file}.lock`, 'x'), '');
  utimesSync(`${file}.lock`, new Date('2020-01-01'), new Date('2020-01-01'));
  assert.equal(updateFile(file, () => 'ran'), 'ran');
  assert.equal(existsSync(`${file}.lock`), false);
});
