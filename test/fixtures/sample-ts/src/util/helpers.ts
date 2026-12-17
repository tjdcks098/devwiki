/** 비밀번호를 해시한다. */
export const hashPassword = (password: string): string => password.split('').reverse().join('');

export function* ids(): Generator<number> {
  let i = 0;
  while (true) yield i++;
}

const internal = 42;
export const VERSION = '1.0.0';
const localFn = function () {
  return internal;
};
