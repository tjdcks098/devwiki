// 한국어 조사 맞추기: 문서 원문은 코드 이름(`Depot`) 뒤에 그 발음에 맞춘 조사를 붙여 쓰는데,
// 화면은 그 자리를 용어집의 말(창고)로 바꿔 보이므로 조사를 말의 받침에 맞게 다시 고른다.
// 받침이 있는 꼴과 없는 꼴. 긴 것부터 맞춘다 (이나·이랑·이라가 이보다 먼저)
const PAIRS: readonly [withFinal: string, withoutFinal: string][] = [
  ['이나', '나'],
  ['이랑', '랑'],
  ['이라', '라'],
  ['으로', '로'],
  ['이', '가'],
  ['을', '를'],
  ['은', '는'],
  ['과', '와'],
];
/** 으로/로 뒤에 붙어도 조사인 글자 (로서, 로써, 로부터, 로는, 로도, 로만, 로의) */
const AFTER_RO = /^(서|써|부터|는|도|만|의)/;
const HANGUL = /^[가-힣]/;

/** 말의 끝 글자 받침. 한글이 아니면 null (조사를 고르지 않는다) */
function finalOf(word: string): { has: boolean; rieul: boolean } | null {
  const last = word.trim().at(-1);
  if (!last) return null;
  const code = last.charCodeAt(0) - 0xac00;
  if (code < 0 || code > 11171) return null;
  const jong = code % 28;
  return { has: jong !== 0, rieul: jong === 8 };
}

/**
 * word 바로 뒤에 오는 글(rest)의 첫 조사를 word에 맞게 고친다. 조사가 아니면 그대로 돌려준다.
 * 이·가 뒤에 한글이 이어지면(이다, 이고) 서술격 조사라 건드리지 않는다.
 */
export function fixJosa(word: string, rest: string): string {
  const fin = finalOf(word);
  if (!fin || !rest) return rest;
  for (const [a, b] of PAIRS) {
    for (const form of [a, b]) {
      if (!rest.startsWith(form)) continue;
      const after = rest.slice(form.length);
      const isRo = a === '으로';
      if (HANGUL.test(after) && !(isRo && AFTER_RO.test(after))) continue;
      const pick = isRo ? (fin.has && !fin.rieul ? a : b) : fin.has ? a : b;
      return pick + after;
    }
  }
  return rest;
}
