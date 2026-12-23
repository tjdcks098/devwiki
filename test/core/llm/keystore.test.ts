import assert from 'node:assert/strict';
import fs, { readFileSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { checkLlm, getLlmSettings, listLlmModels, setLlmModel, setLlmProvider } from '../../../src/core/api.ts';
import { DevWikiError } from '../../../src/core/errors.ts';
import { keyStatus, loadKey, removeKey, saveKey, windowsPowerShellEnv, type Exec } from '../../../src/core/llm/keystore.ts';
import { devwikiHome } from '../../../src/core/registry.ts';
import { setupFixtureWiki as setup } from '../../helpers.ts';

const KEY = 'sk-ant-api03-TESTONLY_0123456789abcdef';
const credentials = () => JSON.parse(readFileSync(join(devwikiHome(), 'credentials.json'), 'utf8')) as Record<string, Record<string, string>>;

/** OS 보관소 흉내. 받은 명령을 적어 두고, 키체인·secret-tool은 메모리에 키를 둔다. dpapi는 글자를 뒤집어 "암호화"한다 */
function fakeOs(opts: { secretTool?: boolean; keyring?: boolean } = {}) {
  const calls: { cmd: string; args: string[]; input?: string }[] = [];
  const vault = new Map<string, string>();
  const exec: Exec = async (cmd, args, input) => {
    calls.push({ cmd, args, ...(input !== undefined && { input }) });
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    if (cmd === 'powershell.exe') return ok([...(input ?? '')].reverse().join(''));
    if (cmd === 'security') {
      if (args[0] === '-i') {
        const m = /-s (\S+) .* -w (\S+)/.exec(input ?? '')!;
        vault.set(m[1]!, m[2]!);
        return ok();
      }
      if (args[0] === 'find-generic-password') return vault.has(args[4]!) ? ok(`${vault.get(args[4]!)}\n`) : { code: 44, stdout: '', stderr: 'not found' };
      vault.delete(args[4]!);
      return ok();
    }
    if (cmd === 'secret-tool') {
      if (!opts.secretTool) return { code: -1, stdout: '', stderr: '' };
      if (opts.keyring === false) return { code: 1, stdout: '', stderr: 'Cannot autolaunch D-Bus without X11 $DISPLAY' };
      const provider = args[args.length - 1]!;
      if (args[0] === 'store') vault.set(provider, input ?? '');
      if (args[0] === 'lookup') return vault.has(provider) ? ok(vault.get(provider)!) : { code: 1, stdout: '', stderr: '' };
      if (args[0] === 'clear') vault.delete(provider);
      return ok();
    }
    return { code: -1, stdout: '', stderr: '' };
  };
  return { exec, calls, vault };
}

const errKey = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof DevWikiError ? e.key : String(e);
  }
  return 'no error';
};

test('Windows: DPAPI로 암호화해 두고, 키는 명령줄이 아니라 표준입력으로만 넘긴다', async () => {
  const os = fakeOs();
  const o = { exec: os.exec, platform: 'win32' as const };
  const s = await saveKey('claude', `  ${KEY}\n`, o);
  assert.deepEqual([s.stored, s.last4, s.backend, s.secureAvailable], [true, 'cdef', 'dpapi', true]);
  const stored = credentials()['claude']!;
  assert.equal(stored['data'], [...KEY].reverse().join(''), '파일에는 암호문만 남는다');
  assert.ok(!JSON.stringify(credentials()).includes(KEY), '키 원문은 파일에 없다');
  assert.ok(os.calls.every(c => !c.args.join(' ').includes(KEY)), '키가 명령줄 인자에 나오지 않는다');
  assert.equal(await loadKey('claude', o), KEY);
  await removeKey('claude', o);
  assert.equal(credentials()['claude'], undefined);
  assert.equal(await loadKey('claude', o), null);
});

test('macOS 키체인과 Linux secret-tool은 키를 OS에 두고 파일에는 끝 4자리만 적는다', async () => {
  for (const [platform, secretTool, backend] of [['darwin', false, 'keychain'], ['linux', true, 'secret-tool']] as const) {
    const os = fakeOs({ secretTool });
    const o = { exec: os.exec, platform };
    assert.equal((await saveKey('claude', KEY, o)).backend, backend);
    assert.equal(credentials()['claude']!['data'], undefined, platform);
    assert.equal(os.vault.size, 1);
    assert.equal(await loadKey('claude', o), KEY);
    await removeKey('claude', o);
    assert.equal(os.vault.size, 0, `${platform}: 지우면 OS 보관소에서도 지운다`);
  }
});

test('Linux에 secret-tool이 없으면 사람이 확인할 때만 600 파일에 평문으로 둔다', async () => {
  const o = { exec: fakeOs().exec, platform: 'linux' as const };
  assert.equal((await keyStatus('claude', o)).secureAvailable, false);
  assert.equal(await errKey(saveKey('claude', KEY, o)), 'llm.key.noSecureStore');
  assert.equal(credentials()['claude'], undefined, '확인 없이는 저장하지 않는다');
  const s = await saveKey('claude', KEY, { ...o, allowPlaintext: true });
  assert.equal(s.backend, 'file');
  assert.equal(await loadKey('claude', o), KEY);
  if (process.platform !== 'win32') assert.equal(statSync(join(devwikiHome(), 'credentials.json')).mode & 0o777, 0o600);
  await removeKey('claude', o);
});

test('Linux에 secret-tool이 있어도 키링(Secret Service)에 닿지 못하면 쓸 수 없다고 이유와 함께 알리고, 확인하면 600 파일에 둔다', async () => {
  const os = fakeOs({ secretTool: true, keyring: false });
  const o = { exec: os.exec, platform: 'linux' as const };
  const status = await keyStatus('claude', o);
  assert.deepEqual([status.secureAvailable, status.secureProblem], [false, 'Cannot autolaunch D-Bus without X11 $DISPLAY']);
  assert.equal(await errKey(saveKey('claude', KEY, o)), 'llm.key.noKeyring');
  assert.equal(credentials()['claude'], undefined, '확인 없이는 저장하지 않는다');
  assert.equal((await saveKey('claude', KEY, { ...o, allowPlaintext: true })).backend, 'file');
  assert.ok(!os.calls.some(c => c.args[0] === 'store'), 'secret-tool에 넣으려 하지 않는다');
  assert.ok(os.calls.every(c => !c.args.includes('claude') || c.args[0] !== 'lookup'), '키링을 볼 때 실제 키를 꺼내지 않는다');
  assert.equal(await loadKey('claude', o), KEY);
  await removeKey('claude', o);
  const ok = await keyStatus('claude', { exec: fakeOs({ secretTool: true }).exec, platform: 'linux' });
  assert.deepEqual([ok.secureAvailable, ok.secureProblem], [true, undefined], '키링이 있으면 없는 항목을 찾아도 쓸 수 있다');
});

test('키 형식이 아니면 보관소를 부르지 않고 거절하며, 보관 방식이 바뀌면 옛 자리를 지운다', async () => {
  const os = fakeOs({ secretTool: true });
  assert.equal(await errKey(saveKey('claude', 'short', { exec: os.exec, platform: 'linux' })), 'llm.key.invalid');
  assert.equal(await errKey(saveKey('claude', `${KEY} rm -rf`, { exec: os.exec, platform: 'darwin' })), 'llm.key.invalid', '공백 등 다른 글자는 키체인 명령에 넣지 않는다');
  assert.equal(os.calls.length, 0, '형식이 틀리면 보관소를 묻지도 않는다');
  await saveKey('claude', KEY, { exec: os.exec, platform: 'linux' });
  assert.equal(os.vault.size, 1);
  await saveKey('claude', KEY, { exec: os.exec, platform: 'win32' });
  assert.equal(os.vault.size, 0, 'secret-tool에 있던 키를 지우고 DPAPI로 옮긴다');
  await removeKey('claude', { exec: os.exec, platform: 'win32' });
});

test('보관소가 키를 돌려주지 못하면 다시 넣으라고 알린다', async () => {
  const os = fakeOs();
  await saveKey('claude', KEY, { exec: os.exec, platform: 'win32' });
  const broken: Exec = async () => ({ code: 1, stdout: '', stderr: 'Key not valid for use in specified state.' });
  assert.equal(await errKey(loadKey('claude', { exec: broken })), 'llm.key.unreadable');
  await removeKey('claude', { exec: os.exec, platform: 'win32' });
});

test('환경변수에 인증 정보가 있으면 상태에 알린다', async () => {
  const before = process.env['ANTHROPIC_API_KEY'];
  process.env['ANTHROPIC_API_KEY'] = 'x';
  try {
    assert.equal((await keyStatus('claude', { exec: fakeOs().exec, platform: 'win32' })).env, 'ANTHROPIC_API_KEY');
  } finally {
    if (before === undefined) delete process.env['ANTHROPIC_API_KEY'];
    else process.env['ANTHROPIC_API_KEY'] = before;
  }
});

test('보낼 주소를 환경변수가 바꿔 두었으면 상태에 알리고, 주소에 든 인증 정보는 보이지 않는다', async () => {
  const before = process.env['ANTHROPIC_BASE_URL'];
  const endpoint = async (url: string) => {
    process.env['ANTHROPIC_BASE_URL'] = url;
    return (await keyStatus('claude', { exec: fakeOs().exec, platform: 'win32' })).endpoint;
  };
  try {
    assert.equal(await endpoint('https://user:secret@gateway.test:8443/v1?token=x'), 'https://gateway.test:8443');
    assert.equal(await endpoint('https://api.anthropic.com/'), null);
    assert.equal(await endpoint(''), null);
  } finally {
    if (before === undefined) delete process.env['ANTHROPIC_BASE_URL'];
    else process.env['ANTHROPIC_BASE_URL'] = before;
  }
});

test('실제 DPAPI로 암호화하고 되읽는다 (Windows만)', { skip: process.platform !== 'win32' }, async () => {
  const s = await saveKey('claude', KEY);
  assert.equal(s.backend, 'dpapi');
  assert.ok(!readFileSync(join(devwikiHome(), 'credentials.json'), 'utf8').includes(KEY));
  assert.equal(await loadKey('claude'), KEY);
  await removeKey('claude');
});

test('Windows PowerShell 환경은 물려받은 PSModulePath(대소문자 무관)를 빼고 덧붙인 값은 넣는다', () => {
  const saved = { ...process.env };
  try {
    process.env['PSModulePath'] = 'C:\\Program Files\\PowerShell\\7\\Modules';
    process.env['psmodulepath_extra_not'] = 'keep';
    const env = windowsPowerShellEnv({ DW_FILES: 'a' });
    assert.ok(!Object.keys(env).some(k => k.toLowerCase() === 'psmodulepath'), 'PowerShell 7의 모듈 경로를 넘기지 않는다');
    assert.equal(env['psmodulepath_extra_not'], 'keep');
    assert.equal(env['DW_FILES'], 'a');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('실행기 켜기·끄기는 이 프로젝트 설정에 쓰고, 연결 확인은 제공자의 check만 부른다', async () => {
  const { wiki } = setup();
  const o = { exec: fakeOs().exec, platform: 'win32' as const };
  assert.equal((await getLlmSettings(wiki, o)).provider, 'none');
  setLlmProvider(wiki, 'claude', 'cli');
  assert.match(readFileSync(wiki.paths.config, 'utf8'), /provider: claude/);
  const s = await getLlmSettings(wiki, o);
  assert.deepEqual([s.provider, s.model, s.key.stored], ['claude', 'claude-sonnet-5-5', false]);
  assert.equal(await errKey(Promise.resolve().then(() => setLlmProvider(wiki, 'openai', 'cli'))), 'llm.unknownProvider');
  setLlmProvider(wiki, 'none', 'gui');
  assert.equal(wiki.config.llm.provider, 'none');
  let checked = 0;
  const r = await checkLlm(wiki, { name: 'fake', model: 'fake-1', explain: async () => ({ explanations: {}, usage: { input: 0, output: 0 } }), check: async () => void checked++ });
  assert.deepEqual([r.model, checked], ['fake-1', 1], '실행기가 꺼져 있어도 켜기 전에 확인할 수 있다');
});

test('모델 목록은 조회하고, 안 되면 제공자가 아는 목록과 이유를 돌려준다', async () => {
  const { wiki } = setup();
  const base = { name: 'fake', model: 'fake-1', explain: async () => ({ explanations: {}, usage: { input: 0, output: 0 } }), knownModels: [{ id: 'm-known', name: 'Known' }] };
  const api = await listLlmModels(wiki, { ...base, listModels: async () => [{ id: 'm-live', name: 'Live' }] });
  assert.deepEqual([api.source, api.models.map(m => m.id)], ['api', ['m-live']]);
  const down = await listLlmModels(wiki, { ...base, listModels: async () => { throw new DevWikiError('llm.auth', { detail: 'no key' }); } });
  assert.deepEqual([down.source, down.models.map(m => m.id)], ['builtin', ['m-known']]);
  assert.match(down.error ?? '', /no key/);
  assert.equal((await listLlmModels(wiki, base)).source, 'builtin');
});

test('모델·effort는 이 프로젝트 설정에 쓰고, 빈 모델은 기본으로 되돌린다', async () => {
  const { wiki } = setup();
  const o = { exec: fakeOs().exec, platform: 'win32' as const };
  setLlmModel(wiki, { model: 'claude-opus-5-5', effort: 'high' }, 'gui');
  assert.match(readFileSync(wiki.paths.config, 'utf8'), /model: claude-opus-5-5/);
  const s = await getLlmSettings(wiki, o);
  assert.deepEqual([s.model, s.configuredModel, s.defaultModel, s.effort], ['claude-opus-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'high']);
  setLlmModel(wiki, { model: '' }, 'cli');
  assert.deepEqual([(await getLlmSettings(wiki, o)).model, wiki.config.llm.effort], ['claude-sonnet-5-5', 'high'], '모델만 바꾸면 effort는 그대로');
  assert.equal(await errKey(Promise.resolve().then(() => setLlmModel(wiki, { model: 'Bad Model' }, 'cli'))), 'llm.badModel');
  assert.equal(await errKey(Promise.resolve().then(() => setLlmModel(wiki, { effort: 'max' }, 'cli'))), 'llm.badEffort');
  assert.equal(wiki.config.llm.effort, 'high', '거절하면 바꾸지 않는다');
});

test('평문 보관: 키가 든 임시 파일부터 권한 600으로 만든다 (쓴 뒤 바꾸면 그 사이 다른 계정이 읽는다)', async () => {
  const os = fakeOs();
  const real = fs.writeFileSync;
  const modes: unknown[] = [];
  // Windows는 권한 비트를 돌려주지 않아, 만들 때 넘긴 값을 본다
  fs.writeFileSync = ((file: fs.PathOrFileDescriptor, data: string, options?: fs.WriteFileOptions) => {
    if (String(data).includes(KEY)) modes.push(typeof options === 'object' ? options?.mode : undefined);
    real(file, data, options);
  }) as typeof fs.writeFileSync;
  syncBuiltinESMExports();
  try {
    await saveKey('claude', KEY, { exec: os.exec, platform: 'linux', allowPlaintext: true });
  } finally {
    fs.writeFileSync = real;
    syncBuiltinESMExports();
  }
  assert.deepEqual(modes, [0o600]);
  await removeKey('claude', { exec: os.exec, platform: 'linux' });
});

test('보관 파일이 깨져도 그 안의 키를 오류로 내보내지 않고, 키를 다시 넣을 수 있다', async () => {
  const os = fakeOs();
  const o = { exec: os.exec, platform: 'linux' as const, allowPlaintext: true };
  const file = join(devwikiHome(), 'credentials.json');
  writeFileSync(file, `{"claude":{"backend":"file","data":"${KEY}}}`);
  assert.equal((await keyStatus('claude', o)).stored, false);
  await assert.rejects(loadKey('claude', o), (e: unknown) => e instanceof DevWikiError && e.key === 'llm.key.unreadable' && !JSON.stringify(e.params).includes(KEY) && !String(e.cause).includes(KEY));
  assert.equal((await saveKey('claude', KEY, o)).stored, true);
  assert.equal(await loadKey('claude', o), KEY);
  await removeKey('claude', o);
});
