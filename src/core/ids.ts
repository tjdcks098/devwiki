// 위키의 일련번호 ID(DEC-001, REQ-012, RPT-003 등). 번호는 세 자리 이상으로 채운다.

/** ids 가운데 PREFIX-NNN 꼴의 가장 큰 번호. 없으면 0 */
export function maxSerial(prefix: string, ids: Iterable<string>): number {
  const pattern = new RegExp(`^${prefix}-(\\d+)$`);
  let max = 0;
  for (const id of ids) max = Math.max(max, Number(pattern.exec(id)?.[1] ?? 0));
  return max;
}

export function serialId(prefix: string, n: number): string {
  return `${prefix}-${String(n).padStart(3, '0')}`;
}
