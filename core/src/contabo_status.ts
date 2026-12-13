// Reads https://contabo-status.com/, a static HTML page with one section per state
// (status-page#39). Resolved interruptions stay listed, so an entry only counts while it
// was updated recently. Its Atom feed keeps the first publication time and misses the
// "[UPDATE …]" lines, so the page is the source.
import type { ProbeStatus } from './http_assertion.ts';

export type ContaboAssertion = {
  kind: 'contabo_status_page';
  region_terms: string[];
  other_region_terms: string[];
  recent_hours: number;
  on_invalid: ProbeStatus;
};

export type ContaboEntry = { id: string | null; title: string; updated: string | null };
export type ContaboVerdict = {
  status: ProbeStatus;
  reason?: string;
  interruptions: ContaboEntry[];
  running: ContaboEntry[];
};

/** Bigger than any real status page; beyond it the page is treated as unrecognised. */
export const MAX_PAGE_BYTES = 1_000_000;

const TIME =
  /(\d{2})\.(\d{2})\.(\d{4})\s+(\d{1,2}):(\d{2})\s*(am|pm)\s*\(UTC\s*([+-])(\d{1,2})(?::?(\d{2}))?\)/gi;
/** "[UPDATE 20.11.2026 04:07 pm (UTC+1)]", read from decoded text. */
const UPDATE = /\[\s*UPDATE\s+([^\]]{0,60})\]/gi;

/** Every "DD.MM.YYYY hh:mm am (UTC+1)" in the text, as epoch milliseconds. */
export function times(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(TIME)) {
    const [, d, mo, y, h, mi, ap, sign, oh, om] = m;
    let hour = Number(h) % 12;
    if (ap!.toLowerCase() === 'pm') hour += 12;
    const offset = (Number(oh) * 60 + Number(om ?? 0)) * (sign === '-' ? -1 : 1);
    const ms =
      Date.UTC(Number(y), Number(mo) - 1, Number(d), hour, Number(mi)) - offset * 60_000;
    const check = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
    if (check.getUTCDate() === Number(d) && check.getUTCMonth() === Number(mo) - 1 && Number(h) >= 1 && Number(h) <= 12 && Number(mi) < 60)
      out.push(ms);
  }
  return out;
}

/** The entry's posted times: the header's and each "[UPDATE …]" line's. "Next update: …" prose does not count. */
export function posted(head: string, body: string, now: number): number | null {
  let latest: number | null = null;
  // A time after now is not a post yet (e.g. a mistyped date); it cannot keep an entry fresh.
  const consider = (t: number): void => {
    if (t <= now && (latest === null || t > latest)) latest = t;
  };
  for (const t of times(head)) consider(t);
  for (const m of body.matchAll(UPDATE)) for (const t of times(m[1]!)) consider(t);
  return latest;
}

const ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const codePoint = (n: number): string =>
  Number.isInteger(n) && n >= 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '�';
export function text(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#\d{1,8}|#x[0-9a-f]{1,8}|[a-z]{1,10});/gi, (all, e: string) =>
      e[0] === '#'
        ? codePoint(e[1]?.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
        : (ENTITIES[e.toLowerCase()] ?? all),
    )
    .replace(/\s+/g, ' ')
    .trim();
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** All-caps terms (EU, US, UK) match case-sensitively so "us" in a sentence is not a region. */
const mentions = (haystack: string, terms: string[]): boolean =>
  terms.some((t) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${escape(t)}(?![\\p{L}\\p{N}])`, t === t.toUpperCase() ? 'u' : 'iu').test(haystack),
  );

/**
 * An entry about other regions only does not change our component. The region is read
 * from the entry's own label (title or "Affected systems") when that names any region,
 * otherwise from the whole entry, so "EU services are unaffected" in prose does not count.
 */
export function concerns_us(label: string, all: string, a: ContaboAssertion): boolean {
  const named = (s: string): boolean => mentions(s, a.region_terms) || mentions(s, a.other_region_terms);
  const scope = named(label) ? label : all;
  return mentions(scope, a.region_terms) || !mentions(scope, a.other_region_terms);
}

// One pass over the markup: a start tag consumes its quoted attribute values (which may
// contain ">" or "<div"), so nothing inside them is scanned again.
const TOKEN = /<([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|<|[^<]+/g;
const attr = (attrs: string, name: string): string | null => {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null;
};
const hasClass = (attrs: string, cls: string): boolean =>
  (attr(attrs, 'class') ?? '').split(/\s+/).includes(cls);

type Tag = { name: string; attrs: string; at: number; end: number };
function tags(html: string): Tag[] {
  const out: Tag[] = [];
  for (const m of html.matchAll(TOKEN)) {
    const name = m[1]?.toLowerCase();
    if (name === 'div' || name === 'table') out.push({ name, attrs: m[2]!, at: m.index!, end: m.index! + m[0].length });
  }
  return out;
}

/** The HTML between a tab_area start tag and the next tab_area start tag. */
function section(html: string, all: Tag[], id: string): string | null {
  const i = all.findIndex((t) => attr(t.attrs, 'id') === id);
  if (i < 0) return null;
  const next = all.slice(i + 1).find((t) => (attr(t.attrs, 'id') ?? '').startsWith('tab_area_'));
  return html.slice(all[i]!.end, next ? next.at : html.length);
}

type Block = { id: string | null; table: boolean; head: string; label: string; body: string; all: string };
/** Entries are `div.content_inner_head` (with an id) followed by their body, or `table.maintenance`. */
function blocks(sectionHtml: string): Block[] {
  const starts = tags(sectionHtml).filter(
    (t) => (t.name === 'div' && hasClass(t.attrs, 'content_inner_head')) || (t.name === 'table' && hasClass(t.attrs, 'maintenance')),
  );
  return starts.map((t, i) => {
    const to = i + 1 < starts.length ? starts[i + 1]!.at : sectionHtml.length;
    const raw = sectionHtml.slice(t.at, to);
    const table = t.name === 'table';
    const close = raw.search(/<\/div>/i);
    const head = table ? '' : text(close < 0 ? raw : raw.slice(0, close));
    const body = text(table || close < 0 ? raw : raw.slice(close));
    const all = text(raw);
    const affected = table ? /Affected systems\s+(.*?)(?:\s+(?:Description|Start|Estimated duration)\b|$)/i.exec(all)?.[1] ?? '' : '';
    // An interruption's region is read from the whole entry, so an update that extends it
    // to our region counts; a maintenance table names its region under "Affected systems".
    return { id: attr(t.attrs, 'id'), table, head, label: affected, body, all };
  });
}

const entry = (b: Block, latest: number | null): ContaboEntry => ({
  id: b.id,
  title: (b.table ? b.label || b.all : b.head.replace(TIME, '')).trim().slice(0, 200),
  updated: latest === null ? null : new Date(latest).toISOString(),
});

export function evaluate(a: ContaboAssertion, html: string, now: number): ContaboVerdict {
  const invalid = (reason: string): ContaboVerdict => ({ status: a.on_invalid, reason, interruptions: [], running: [] });
  if (html.length > MAX_PAGE_BYTES) return invalid('page too large');
  try {
    // Commented-out markup is not on the page.
    html = html.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
    const all = tags(html);
    const interruption = section(html, all, 'tab_area_interruption');
    const runningHtml = section(html, all, 'tab_area_running');
    if (interruption === null || runningHtml === null) return invalid('unrecognised status page');
    const since = now - a.recent_hours * 3_600_000;
    const interruptions: ContaboEntry[] = [];
    for (const b of blocks(interruption)) {
      if (b.table || b.id === null) continue;
      const latest = posted(b.head, b.body, now);
      // An undated entry cannot be shown to be old, so it counts.
      if ((latest === null || latest >= since) && concerns_us(b.label, b.all, a)) interruptions.push(entry(b, latest));
    }
    const running: ContaboEntry[] = [];
    for (const b of blocks(runningHtml)) {
      // "No running maintenance" is a head without an id.
      if (!b.table && b.id === null) continue;
      if (concerns_us(b.label, b.all, a)) running.push(entry(b, null));
    }
    if (interruptions.length || running.length)
      return {
        status: 'degraded',
        reason: interruptions.length ? 'recent interruption' : 'maintenance running',
        interruptions,
        running,
      };
    return { status: 'operational', interruptions, running };
  } catch {
    return invalid('unrecognised status page');
  }
}
