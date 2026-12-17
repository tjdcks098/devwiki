// AI에게 주입할 텍스트를 만드는 공통 함수들.

const WIDE = /[ᄀ-ᇿ⺀-鿿가-힯豈-﫿＀-￯]/g;

/**
 * 토큰 수 추정. 한글·한자·가나는 1글자를 약 1토큰으로, 나머지는 4글자를 약 1토큰으로 센다.
 * 정확한 토크나이저 없이 예산을 지키기 위한 보수적 근사다.
 */
export function estimateTokens(text: string): number {
  const wide = text.match(WIDE)?.length ?? 0;
  return Math.ceil(wide + (text.length - wide) / 4);
}

export function clipText(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxChars ? flat.slice(0, maxChars - 1) + '…' : flat;
}

/** 결정 문서의 절 이름. 한국어·영어 문서를 모두 받는다. */
const SECTION_NAMES = {
  decision: ['결정', 'decision'],
  reason: ['이유', 'rationale', 'why'],
  rejected: ['기각된 대안', 'rejected alternatives', 'alternatives'],
  background: ['배경', 'context', 'background'],
  // 미결 결정의 절
  question: ['질문', 'question'],
  options: ['선택지', 'options'],
  deferral: ['미룬 이유', 'why deferred', 'deferral'],
} as const;

export type SectionName = keyof typeof SECTION_NAMES;

/** '## 결정' 같은 절의 본문. 없으면 null. */
export function section(body: string, name: SectionName): string | null {
  const names: readonly string[] = SECTION_NAMES[name];
  const lines = body.split('\n');
  let collecting = false;
  const out: string[] = [];
  for (const line of lines) {
    const heading = /^#{2,6}\s+(.+?)\s*$/.exec(line);
    if (heading) {
      if (collecting) break;
      collecting = names.includes(heading[1]!.toLowerCase());
      continue;
    }
    if (collecting) out.push(line);
  }
  const text = out.join('\n').trim();
  return text || null;
}

/**
 * 문서를 한 줄로 요약할 때 쓸 본문. '결정' 절이 있으면 그것을, 없으면 제목 줄을 뺀 첫 문단을 쓴다.
 */
export function summaryOf(body: string): string {
  const decision = section(body, 'decision');
  if (decision) return decision.split(/\n\s*\n/)[0]!;
  const paragraphs = body.split(/\n\s*\n/).map(p => p.trim()).filter(p => p && !p.startsWith('#'));
  return paragraphs[0] ?? '';
}
