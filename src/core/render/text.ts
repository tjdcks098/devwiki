// AI에게 주입할 텍스트를 만드는 공통 함수들.

const WIDE = /[ᄀ-ᇿ⺀-鿿가-힯豈-﫿＀-￯]/g;

const ASCII = /[\x00-\x7f]/g;

/**
 * 토큰 수 어림. Claude 토큰 세기 API(claude-opus-5-5)로 잰 값에 맞췄다(2026-12-20): 한글·한자·가나는 1글자에 약 1.4토큰,
 * ASCII(코드·영어)는 2글자에 약 1토큰, 그 밖의 글자(·, → 등)는 1글자에 약 1토큰. 코드와 한국어가 섞인 글에서 실제와 ±10% 안팎이다.
 * 정확한 토크나이저 없이 예산·비용을 어림하려는 근사라, 모델의 토크나이저가 바뀌면 다시 잰다
 */
export function estimateTokens(text: string): number {
  const wide = text.match(WIDE)?.length ?? 0;
  const ascii = text.match(ASCII)?.length ?? 0;
  return Math.ceil(wide * 1.4 + ascii / 2 + (text.length - wide - ascii));
}

export function clipText(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxChars ? flat.slice(0, maxChars - 1) + '…' : flat;
}

/** 목록 모양을 살려 자른다. 화면이 Markdown으로 그릴 요약용이다(clipText는 줄을 이어 목록 기호가 글 중간에 박힌다) */
export function clipLines(text: string, maxChars: number): string {
  const lines = text.trim();
  if (lines.length <= maxChars) return lines;
  // 기호나 굵은 이름표만 남은 마지막 줄("- ", "- **저장:**")은 빈 항목으로 보이므로 뺀다. \s*를 잇달아 두면 공백 400자에도 되짚기가 길다
  return `${lines.slice(0, maxChars - 1).replace(/\n\s*(?:(?:[-*+]|\d+[.)])\s*)?(?:\*\*[^*\n]*\*{0,2}:?\s*)?$/, '')}…`;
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

/**
 * '## 결정' 같은 절의 본문. 없으면 null.
 * '## 결정 (현재 값)'처럼 괄호 설명이 붙은 제목도 같은 절로 본다 (CivilSim 세션이 실제로 이렇게 썼다).
 */
export function section(body: string, name: SectionName): string | null {
  const names: readonly string[] = SECTION_NAMES[name];
  const lines = body.split('\n');
  let collecting = false;
  const out: string[] = [];
  for (const line of lines) {
    const heading = /^#{2,6}\s+([^]+)$/.exec(line);
    if (heading) {
      if (collecting) break;
      // 절 이름은 짧다. 긴 줄에 괄호 정규식을 대면 여는 괄호마다 끝까지 훑는다
      const title = heading[1]!.trimEnd().toLowerCase();
      collecting = title.length <= 300 && names.includes(title.replace(/\s*[(（].*[)）]$/, ''));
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
