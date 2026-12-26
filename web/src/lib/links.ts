/**
 * Incident update text with links (status-page#36).
 *
 * Update bodies are plain text written by people and by the NextAO reporter.
 * Two link forms become anchors: Markdown `[label](url)` and a bare URL.
 * Everything else, including any HTML, stays text: the result is a list of
 * segments rendered as Svelte text and attribute bindings, never as HTML.
 *
 * A URL becomes a link only when it parses as absolute http(s) without
 * credentials. Anything else (`javascript:`, `data:`, relative paths,
 * `https://user@host`) is left exactly as written.
 */
export type Segment = { kind: 'text'; text: string } | { kind: 'link'; text: string; href: string };

// Unbounded classes keep matching linear; overlong URLs are then left as text
// rather than linked truncated.
const LINK = /\[([^\[\]\n]{1,300})\]\(([^\s()<>]+)\)|\bhttps?:\/\/[^\s<>"'`]+/gi;
const MAX_URL = 2048;

/** GFM-style: drop trailing punctuation, and a `)` only when it is unbalanced. */
function trimBare(url: string): string {
  let end = url.length;
  let opens = 0, closes = 0;
  for (const c of url) { if (c === '(') opens++; else if (c === ')') closes++; }
  while (end > 0) {
    const c = url[end - 1];
    if ('.,;:!?\'"]'.includes(c)) end--;
    else if (c === ')' && closes > opens) { end--; closes--; }
    else break;
  }
  return url.slice(0, end);
}

export function safeHref(raw: string): string | null {
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (!/^https?:\/\//i.test(raw)) return null;
  return url.href;
}

export function linkSegments(body: string): Segment[] {
  const out: Segment[] = [];
  const text = (t: string) => {
    if (!t) return;
    const last = out[out.length - 1];
    if (last?.kind === 'text') last.text += t; else out.push({ kind: 'text', text: t });
  };
  let at = 0;
  for (const m of body.matchAll(LINK)) {
    const start = m.index!;
    let whole = m[0];
    let label: string, raw: string;
    if (m[1] !== undefined) { label = m[1]; raw = m[2]!; }
    else {
      whole = trimBare(whole);
      label = raw = whole;
    }
    const href = raw.length <= MAX_URL ? safeHref(raw) : null;
    text(body.slice(at, start));
    if (href && label.trim()) out.push({ kind: 'link', text: label, href });
    else text(whole);
    at = start + whole.length;
  }
  text(body.slice(at));
  return out;
}
