// LLM API 키 보관 (사용자 전체, 위키 밖). 키 값은 OS의 암호화 보관소에 두고, 위키(.devwiki)나 환경변수에는 쓰지 않는다.
// Windows는 사용자 계정에 묶인 DPAPI, macOS는 키체인, Linux는 secret-tool이다. Linux에 secret-tool이 없으면
// 사람이 확인했을 때만 내 계정만 읽는 파일(600)에 평문으로 둔다. 어디에 무엇을 두었는지는 ~/.devwiki-hub/credentials.json에 적는다.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DevWikiError } from '../errors.ts';
import { writeFileAtomic } from '../fsx.ts';
import { devwikiHome } from '../registry.ts';

export type KeyBackend = 'dpapi' | 'keychain' | 'secret-tool' | 'file';

interface StoredKey {
  backend: KeyBackend;
  /** 화면에 보일 끝 4자리 */
  last4: string;
  saved_at: string;
  /** dpapi는 암호문, file은 키 자체. 키체인·secret-tool은 OS가 들고 있어 비어 있다 */
  data?: string;
}

export interface KeyStatus {
  stored: boolean;
  last4?: string;
  backend?: KeyBackend;
  /** 이 OS에서 암호화 보관소를 쓸 수 있는지. 없으면 파일 보관은 사람의 확인을 받는다 */
  secureAvailable: boolean;
  /** secret-tool은 있지만 키링(Secret Service)에 닿지 못했을 때 그 이유 */
  secureProblem?: string;
  /** 환경변수에 인증 정보가 있으면 SDK가 그것을 먼저 쓴다 */
  env: string | null;
  /** 환경변수가 바꿔 둔 보낼 곳. 코드와 보관한 키가 그리로 간다. 기본 주소면 null */
  endpoint: string | null;
}

/** 외부 명령 실행. 시험은 가짜로 바꿔 OS 보관소를 건드리지 않는다 */
export type Exec = (cmd: string, args: string[], input?: string) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface KeyStoreOptions {
  exec?: Exec;
  platform?: NodeJS.Platform;
}

/**
 * Windows PowerShell 5.1에 넘길 환경. PowerShell 7(pwsh)에서 실행하면 PSModulePath에 7용 모듈 경로가 들어 있어,
 * 5.1이 그 Microsoft.PowerShell.Security를 불러오다 실패한다. 빼면 5.1이 자기 기본 경로를 다시 만든다.
 */
export function windowsPowerShellEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath')), ...extra };
}

/** 키 값을 명령줄에 넣지 않고 표준입력으로 넘긴다 (다른 프로세스가 명령줄을 볼 수 있다). 없는 명령은 code -1 */
const defaultExec: Exec = (cmd, args, input) =>
  new Promise(resolve => {
    const env = cmd === 'powershell.exe' ? windowsPowerShellEnv() : process.env;
    const child = execFile(cmd, args, { windowsHide: true, timeout: 30_000, env }, (err, stdout, stderr) => {
      const code = err ? ((err as NodeJS.ErrnoException).code === 'ENOENT' ? -1 : typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
    child.stdin?.end(input ?? '');
  });

/** 환경변수 쪽 인증 정보. SDK의 인증 순서에서 맨 앞이다 */
export const ENV_CREDENTIALS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const;

export function envCredential(): string | null {
  return ENV_CREDENTIALS.find(name => !!process.env[name]) ?? null;
}

/**
 * ANTHROPIC_BASE_URL로 바꿔 둔 보낼 곳. SDK는 보관한 키도 이 주소로 보내므로 사람에게 알린다.
 * 주소에 인증 정보가 들어 있을 수 있어 출처(호스트·포트)만 돌려준다
 */
export function envEndpoint(): string | null {
  const raw = process.env['ANTHROPIC_BASE_URL']?.trim();
  if (!raw) return null;
  const origin = URL.parse(raw)?.origin ?? '?';
  return origin === 'https://api.anthropic.com' ? null : origin;
}

const credentialsFile = () => join(devwikiHome(), 'credentials.json');
/** 키체인·secret-tool에서 이 키를 찾는 이름 */
const SERVICE = 'devwiki';
/** API 키 글자: 영문·숫자·-·_ 만. 키체인 명령줄에 끼워 넣기 전에 다른 글자를 막는다 */
const KEY_PATTERN = /^[A-Za-z0-9_-]{20,400}$/;

/**
 * 보관 정보. 파일이 깨졌으면 JSON 오류를 그대로 내지 않는다: Node가 처리 안 된 JSON 오류에 그 줄(평문 키)을 찍는다.
 * 상태를 보거나 새로 넣을 때(orEmpty)는 없는 것으로 보아 다시 넣을 수 있게 한다
 */
function readCredentials(orEmpty = false): Record<string, StoredKey> {
  const file = credentialsFile();
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<string, StoredKey>;
  } catch {
    if (orEmpty) return {};
    throw new DevWikiError('llm.key.unreadable', { detail: file });
  }
}

function writeCredentials(all: Record<string, StoredKey>): void {
  mkdirSync(devwikiHome(), { recursive: true });
  // file 보관이면 키가 평문으로 들어 있다. Windows에서는 권한 비트가 뜻이 없지만 해가 없다
  writeFileAtomic(credentialsFile(), `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
}

const fail = (detail: string) => new DevWikiError('llm.key.storeFailed', { detail: detail.trim().slice(0, 300) });

function secureBackendOf(platform: NodeJS.Platform): KeyBackend | null {
  if (platform === 'win32') return 'dpapi';
  if (platform === 'darwin') return 'keychain';
  return 'secret-tool';
}

const PS = ['-NoProfile', '-NonInteractive', '-Command'];
const DPAPI_ENCRYPT = '$k=[Console]::In.ReadToEnd().Trim(); ConvertTo-SecureString $k -AsPlainText -Force | ConvertFrom-SecureString';
const DPAPI_DECRYPT =
  '$b=[Console]::In.ReadToEnd().Trim(); $s=ConvertTo-SecureString $b; [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))';

/** 키링에 닿는지 볼 때 찾는 없는 항목 이름 (실제 키를 꺼내지 않으려고 따로 둔다) */
const KEYRING_PROBE = '__devwiki_probe__';

/**
 * 암호화 보관소를 쓸 수 있는지. Linux는 secret-tool이 깔려 있어도 Secret Service(D-Bus 세션과 키링)가 없으면 쓸 수 없다.
 * 데스크톱 로그인 없이 SSH로만 쓰는 서버가 흔히 그렇다. 그래서 없는 항목을 실제로 찾아 본다:
 * 닿으면 0(있음)이나 오류 글 없는 1(없음)로 끝나고, 닿지 못하면 오류 글과 함께 끝난다
 */
async function probeSecure(exec: Exec, platform: NodeJS.Platform): Promise<{ available: boolean; problem?: string }> {
  const backend = secureBackendOf(platform);
  if (backend !== 'secret-tool') return { available: backend !== null };
  const r = await exec('secret-tool', ['lookup', 'service', SERVICE, 'provider', KEYRING_PROBE]);
  if (r.code === -1) return { available: false };
  if (r.code === 0 || (r.code === 1 && !r.stderr.trim())) return { available: true };
  return { available: false, problem: (r.stderr.trim() || `exit ${r.code}`).slice(0, 300) };
}

/** 저장된 키의 상태. 키 값은 돌려주지 않는다 */
export async function keyStatus(provider: string, options: KeyStoreOptions = {}): Promise<KeyStatus> {
  const exec = options.exec ?? defaultExec;
  const platform = options.platform ?? process.platform;
  const entry = readCredentials(true)[provider];
  const probe = await probeSecure(exec, platform);
  return {
    stored: !!entry,
    ...(entry && { last4: entry.last4, backend: entry.backend }),
    secureAvailable: probe.available,
    ...(probe.problem && { secureProblem: probe.problem }),
    env: envCredential(),
    endpoint: envEndpoint(),
  };
}

/**
 * 키를 보관한다. 암호화 보관소가 없으면 allowPlaintext일 때만 600 파일에 두고, 아니면 llm.key.noSecureStore로 멈춰
 * 사람에게 secret-tool을 권하고 그래도 저장할지 묻게 한다. secret-tool은 있는데 키링에 닿지 못하면 llm.key.noKeyring으로 멈춘다
 */
export async function saveKey(provider: string, rawKey: string, options: KeyStoreOptions & { allowPlaintext?: boolean } = {}): Promise<KeyStatus> {
  const exec = options.exec ?? defaultExec;
  const platform = options.platform ?? process.platform;
  const key = rawKey.trim();
  if (!KEY_PATTERN.test(key)) throw new DevWikiError('llm.key.invalid');
  const probe = await probeSecure(exec, platform);
  const secure = probe.available ? secureBackendOf(platform) : null;
  if (!secure && !options.allowPlaintext) throw probe.problem ? new DevWikiError('llm.key.noKeyring', { detail: probe.problem }) : new DevWikiError('llm.key.noSecureStore');
  const backend: KeyBackend = secure ?? 'file';
  // 보관 방식이 바뀌면 옛 자리에 남은 키를 먼저 지운다
  await removeFromBackend(provider, readCredentials(true)[provider], exec);
  let data: string | undefined;
  if (backend === 'dpapi') {
    const r = await exec('powershell.exe', [...PS, DPAPI_ENCRYPT], key);
    if (r.code !== 0 || !r.stdout.trim()) throw fail(r.stderr || 'powershell');
    data = r.stdout.trim();
  } else if (backend === 'keychain') {
    const r = await exec('security', ['-i'], `add-generic-password -U -a ${SERVICE} -s ${SERVICE}.${provider} -l "DevWiki ${provider}" -w ${key}\n`);
    if (r.code !== 0) throw fail(r.stderr || 'security');
  } else if (backend === 'secret-tool') {
    const r = await exec('secret-tool', ['store', `--label=DevWiki ${provider}`, 'service', SERVICE, 'provider', provider], key);
    if (r.code !== 0) throw fail(r.stderr || 'secret-tool');
  } else {
    data = key;
  }
  const all = readCredentials(true);
  all[provider] = { backend, last4: key.slice(-4), saved_at: new Date().toISOString(), ...(data !== undefined && { data }) };
  writeCredentials(all);
  return keyStatus(provider, options);
}

async function removeFromBackend(provider: string, entry: StoredKey | undefined, exec: Exec): Promise<void> {
  // 지우는 것은 없어도 실패가 아니다. dpapi·file은 credentials.json에서 빼면 끝이다
  if (entry?.backend === 'keychain') await exec('security', ['delete-generic-password', '-a', SERVICE, '-s', `${SERVICE}.${provider}`]);
  if (entry?.backend === 'secret-tool') await exec('secret-tool', ['clear', 'service', SERVICE, 'provider', provider]);
}

export async function removeKey(provider: string, options: KeyStoreOptions = {}): Promise<KeyStatus> {
  const all = readCredentials();
  await removeFromBackend(provider, all[provider], options.exec ?? defaultExec);
  if (all[provider]) {
    delete all[provider];
    writeCredentials(all);
  }
  return keyStatus(provider, options);
}

/** 보관한 키 값. 없으면 null, 보관소에서 읽지 못하면(다른 사용자·다른 PC로 옮긴 파일 등) llm.key.unreadable */
export async function loadKey(provider: string, options: KeyStoreOptions = {}): Promise<string | null> {
  const exec = options.exec ?? defaultExec;
  const entry = readCredentials()[provider];
  if (!entry) return null;
  const unreadable = (detail: string) => new DevWikiError('llm.key.unreadable', { detail: detail.trim().slice(0, 300) });
  if (entry.backend === 'file') return entry.data ?? null;
  const r =
    entry.backend === 'dpapi' ? await exec('powershell.exe', [...PS, DPAPI_DECRYPT], entry.data ?? '')
    : entry.backend === 'keychain' ? await exec('security', ['find-generic-password', '-a', SERVICE, '-s', `${SERVICE}.${provider}`, '-w'])
    : await exec('secret-tool', ['lookup', 'service', SERVICE, 'provider', provider]);
  const key = r.stdout.trim();
  if (r.code !== 0 || !key) throw unreadable(r.stderr || entry.backend);
  return key;
}
