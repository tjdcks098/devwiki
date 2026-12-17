/** 사용자 PC 현지 시각 기준의 'YYYY-MM-DD'. 문서의 날짜 필드는 사람이 읽는 값이라 UTC가 아닌 현지 날짜를 쓴다. */
export function localDate(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
