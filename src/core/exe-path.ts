// Windows는 이름만으로 띄운 프로그램(git·claude·powershell.exe 등)을 지금 폴더에서 먼저 찾는다. 받은 저장소에 든 git.exe가 돌지 않게
// PATH에서만 찾게 한다. 자식 프로세스도 물려받는다. 진입점(cli/main, hooks/main)이 맨 먼저 불러온다. 다른 OS에서는 뜻이 없는 값이다
const EXE_PATH_ENV = 'NoDefaultCurrentDirectoryInExePath';
/** 위 값을 사용자가 아니라 DevWiki가 넣었다는 표시 (사용자가 직접 넣은 값과 가른다). 허브·서버도 물려받고, devwiki.cmd도 같은 값을 넣는다 */
const EXE_PATH_ADDED_ENV = 'DEVWIKI_EXE_PATH';

if (process.env[EXE_PATH_ENV] === undefined) process.env[EXE_PATH_ADDED_ENV] = '1';
process.env[EXE_PATH_ENV] = '1';

/**
 * 사용자의 프로그램(브라우저)을 띄울 때 줄 환경. DevWiki가 넣은 값을 물려주면, 그 브라우저가 띄운 편집기의 cmd에서
 * 지금 폴더의 명령(`gradlew` 등)이 돌지 않는다
 */
export function userEnv(): NodeJS.ProcessEnv {
  const { [EXE_PATH_ADDED_ENV]: added, ...env } = process.env;
  if (added) delete env[EXE_PATH_ENV];
  return env;
}
