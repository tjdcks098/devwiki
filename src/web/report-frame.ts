// 보고서 본문을 격리된 페이지로 만든다 (DEC-048, DEC-020의 보고서 예외).
// AI가 쓴 HTML은 앱 페이지에 섞지 않는다. 이 페이지는 응답 헤더의 CSP로
//  - sandbox allow-scripts: 출처가 없는(opaque) 문서가 되어 앱의 저장소·쿠키·토큰에 닿지 못한다 (주소로 바로 열어도 같다)
//  - default-src 'none': 바깥으로 요청을 보내지 못한다 (GUI의 읽기 API에도). 문서 이동(location=…)은 CSP로 막지 못하고,
//    헤더 sandbox는 넘어간 새 문서에 이어지지 않는다. 그래서 앱이 iframe의 다음 로드를 보고 본문으로 되돌린다 (main.tsx ReportFrame)
// 로 가둔다. 앱은 iframe으로 보여주되 iframe의 sandbox 속성에 기대지 않는다 (일부 내장 브라우저가 그런 프레임을 막는다). 문서로 가는 링크와 높이는 postMessage로 바깥에 알린다.

/** 본문 페이지의 응답 헤더 CSP */
export const REPORT_FRAME_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join('; ');

export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** 문서 ID로 볼 수 있는 글자만. 바깥(앱)도 같은 형식을 다시 확인한다 */
const DOC_ID = /^[A-Za-z][A-Za-z0-9_-]*$/;

/**
 * 본문의 [[ID]]·[[ID#절]]·[[ID|글자]]를 문서 링크로 바꾼다. 누르면 바깥 앱이 그 문서를 연다.
 * 코드 블록 안까지 가리지는 않는다 (보고서에 [[..]]를 예시로 적을 일은 드물다).
 */
export function linkDocRefs(html: string): string {
  return html.replace(/\[\[([^[\]\n|#]+)(?:#([^[\]\n|]*))?(?:\|([^[\]\n]*))?\]\]/g, (whole, rawId: string, section: string | undefined, label: string | undefined) => {
    const id = rawId.trim();
    if (!DOC_ID.test(id)) return whole;
    const text = label?.trim() || (section ? `${id} § ${section.replace(/-/g, ' ')}` : id);
    return `<a class="dw-doc" href="#" data-doc="${escapeHtml(id)}" data-section="${escapeHtml(section?.trim() ?? '')}">${escapeHtml(text)}</a>`;
  });
}

// 앱과 같은 색·글꼴. AI는 의미 태그만 써도 앱과 모양이 맞는다.
const BASE_CSS = `
:root { --bg: #ffffff; --text: #1f2328; --muted: #6b7280; --border: #e5e7eb; --accent: #2563eb; --code-bg: #f3f4f6; --ok: #15803d; --warn: #b45309; --danger: #b91c1c; color-scheme: light dark; }
@media (prefers-color-scheme: dark) { :root { --bg: #1e2126; --text: #e6e8eb; --muted: #9aa0a8; --border: #2f343b; --accent: #60a5fa; --code-bg: #262a30; --ok: #4ade80; --warn: #fbbf24; --danger: #f87171; } }
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--bg); color: var(--text); }
body { font-family: system-ui, -apple-system, 'Segoe UI', 'Malgun Gothic', sans-serif; line-height: 1.65; padding: 20px 24px; word-break: keep-all; overflow-wrap: anywhere; }
h1, h2, h3, h4 { line-height: 1.35; margin: 1.4em 0 0.5em; }
h1 { font-size: 1.5rem; } h2 { font-size: 1.2rem; border-bottom: 1px solid var(--border); padding-bottom: 4px; } h3 { font-size: 1.05rem; }
body > :first-child { margin-top: 0; }
a { color: var(--accent); text-decoration: none; }
code, pre { font-family: ui-monospace, 'Cascadia Code', Consolas, 'Malgun Gothic', monospace; font-size: 0.88em; background: var(--code-bg); border-radius: 4px; }
code { padding: 1px 5px; }
pre { padding: 12px 14px; overflow-x: auto; }
pre code { padding: 0; background: none; }
table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 0.92rem; }
th, td { border: 1px solid var(--border); padding: 6px 10px; text-align: left; vertical-align: top; }
th { background: var(--code-bg); font-weight: 600; }
blockquote { margin: 12px 0; padding: 4px 14px; border-left: 3px solid var(--border); color: var(--muted); }
img, svg { max-width: 100%; height: auto; }
details { border: 1px solid var(--border); border-radius: 8px; padding: 6px 12px; margin: 10px 0; }
summary { cursor: pointer; font-weight: 600; }
hr { border: none; border-top: 1px solid var(--border); margin: 20px 0; }
.ok { color: var(--ok); } .warn { color: var(--warn); } .danger { color: var(--danger); } .muted { color: var(--muted); }
a.dw-doc { display: inline-flex; align-items: center; gap: 6px; padding: 0 8px; border: 1px solid var(--border); border-radius: 6px; color: var(--text); font-size: 0.94em; }
a.dw-doc::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: var(--accent); }
a.dw-doc:hover { border-color: var(--muted); }
`;

// 문서 링크를 누르면 바깥에 알리고, 높이가 바뀔 때마다 알린다 (iframe이 내용 길이만큼 늘어나게).
const BRIDGE = `
(function () {
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[data-doc]') : null;
    if (!a) return;
    e.preventDefault();
    parent.postMessage({ devwiki: 'doc', id: a.getAttribute('data-doc'), section: a.getAttribute('data-section') || '' }, '*');
  });
  // 문서 전체(scrollHeight)는 프레임 높이보다 작아지지 않아, 그 값을 돌려주면 높이가 반올림만큼씩 계속 커진다.
  // 그래서 내용(body) 높이를 잰다. body는 여백 없이 padding만 있어 자식 margin이 밖으로 새지 않는다.
  var last = 0;
  function report() {
    var h = Math.ceil(document.body.getBoundingClientRect().height);
    if (h !== last) { last = h; parent.postMessage({ devwiki: 'height', h: h }, '*'); }
  }
  if (window.ResizeObserver) new ResizeObserver(report).observe(document.body);
  window.addEventListener('load', report);
  report();
})();
`;

/** 보고서 본문 페이지. html은 AI가 쓴 그대로 넣는다 (가두는 것은 CSP와 iframe sandbox의 몫이다) */
export function reportFramePage(title: string, html: string, lang: string): string {
  return `<!doctype html>
<html lang="${escapeHtml(lang)}">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(title)}</title>
<style>${BASE_CSS}</style>
</head>
<body>
${linkDocRefs(html)}
<script>${BRIDGE}</script>
</body>
</html>`;
}
