// Public pages are the same for every visitor, so each URL is rendered at most once per `ttl` and the stored
// response is replayed until then (status-page#44: one render costs about 0.25 s of CPU, which capped the page
// at about 3 requests a second). Every page_events notification clears the store, so an incident or a status
// change shows at once; the ttl only bounds what no notification announces, such as the daily bars.
// Concurrent misses for one URL share a single render. Each replay gets a fresh CSP nonce when the page uses one;
// the app uses hash-based CSP, so a stored body never changes and is compressed once, when it is stored (brotli and
// gzip), instead of on every replay: uncompressed, the 470 KB home page capped a pod at about 35 requests a second
// on network alone (status-page#44 note 130252).
// For `stale` ms after the ttl an entry is still replayed while one render refreshes it in the background, so a
// visitor never waits for a render (about 3 s under load) merely because the ttl ran out. A clear drops entries
// outright, so nothing stale is served after a notified change.
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import { LRUCache } from "lru-cache";

const br = promisify(brotliCompress);
const gz = promisify(gzip);

interface Entry {
  at: number;
  status: number;
  headers: [string, string][];
  body: string;
  nonce: string | null;
  // Precompressed bodies; null when the body is too small to gain or changes per replay (nonce).
  br: Uint8Array<ArrayBuffer> | null;
  gzip: Uint8Array<ArrayBuffer> | null;
}
type Flight = Promise<{ own: Response | null; entry: Entry | null }>;

const NONCE = /'nonce-([^']+)'/;
const STORABLE = /^(text\/html|application\/json)\b/;

export class PageCache {
  // Bounded by bytes as well as count: one home page is about 494 K characters, which V8 keeps at 2 bytes each,
  // so 200 entries for 200 query strings held 191 MiB (status-page#49). Least recently used entries go first, and
  // an expired one counts against the budget until it is next read or pushed out.
  private entries: LRUCache<string, Entry>;
  private flights = new Map<string, Flight>();
  private generation = 0;
  constructor(
    readonly ttl: number,
    private now: () => number = Date.now,
    private max = 200,
    readonly stale = 0,
    maxBytes = 64 * 1024 * 1024,
  ) {
    this.entries = new LRUCache<string, Entry>({
      max,
      maxSize: maxBytes,
      sizeCalculation: entryBytes,
      ttl: ttl > 0 ? ttl + stale : 1,
      perf: { now },
      // Same clock as the age checks, read on every check (a cached reading would hide time a test clock advanced).
      ttlResolution: 0,
    });
  }

  clear() {
    this.entries.clear();
    // Renders already running may predate the change: later requests must not join them.
    this.flights.clear();
    this.generation++;
  }

  get size() {
    return this.entries.size;
  }

  async serve(key: string, render: () => Promise<Response>, acceptEncoding: string | null = null): Promise<Response> {
    if (!(this.ttl > 0)) return render();
    const enc = encoding(acceptEncoding);
    const hit = this.entries.get(key);
    const age = hit ? this.now() - hit.at : Infinity;
    if (hit && age < this.ttl) return this.replay(hit, false, enc);
    const shared = this.flights.get(key);
    if (hit && age < this.ttl + this.stale) {
      if (!shared && this.flights.size < this.max) this.refresh(key, render);
      return this.replay(hit, true, enc);
    }
    if (!shared && this.flights.size >= this.max) return render();
    if (shared) {
      // A failed or unstorable render is not shared: this request renders for itself.
      const r = await shared.catch(() => null);
      return r?.entry ? this.replay(r.entry, false, enc) : render();
    }
    const flight = this.fill(key, render);
    this.flights.set(key, flight);
    try {
      const r = await flight;
      return r.own ?? this.replay(r.entry!, false, enc);
    } finally {
      if (this.flights.get(key) === flight) this.flights.delete(key);
    }
  }

  private refresh(key: string, render: () => Promise<Response>) {
    const flight = this.fill(key, render);
    this.flights.set(key, flight);
    // Nobody waits on this render: a failure keeps the old entry until it expires, and a non-storable reply is
    // discarded.
    void flight
      .then(
        (r) => void r.own?.body?.cancel().catch(() => {}),
        () => {},
      )
      .finally(() => {
        if (this.flights.get(key) === flight) this.flights.delete(key);
      });
  }

  private async fill(key: string, render: () => Promise<Response>): Flight {
    const generation = this.generation;
    const at = this.now();
    const res = await render();
    if (
      res.status !== 200 ||
      res.headers.has("set-cookie") ||
      res.headers.has("content-encoding") ||
      !STORABLE.test(res.headers.get("content-type") ?? "")
    )
      return { own: res, entry: null };
    // The body changes with every nonce, so the render's strong ETag would let a conditional request revalidate a
    // body it never saw (and SvelteKit's 304 drops the nonce-bearing CSP).
    const body = await res.text();
    // SvelteKit answers a __data.json request whose load threw with a 200 that carries an error node. A JSON string
    // escapes its quotes, so this sequence cannot come from page content.
    if (body.includes('{"type":"error"'))
      return { own: new Response(body, { status: res.status, headers: res.headers }), entry: null };
    const nonce = res.headers.get("content-security-policy")?.match(NONCE)?.[1] ?? null;
    const compress = !nonce && Buffer.byteLength(body) >= MIN_COMPRESS;
    const [b, g] = compress
      ? await Promise.all([
          br(body, {
            params: {
              [constants.BROTLI_PARAM_QUALITY]: 5,
              [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
              [constants.BROTLI_PARAM_SIZE_HINT]: Buffer.byteLength(body),
            },
          }),
          gz(body, { level: 6 }),
        ])
      : [null, null];
    const entry: Entry = {
      at,
      status: res.status,
      headers: [...res.headers].filter(([k]) => k !== "etag" && k !== "content-length"),
      body,
      nonce,
      // Copied once into plain ArrayBuffers, which a Response body accepts.
      br: b && new Uint8Array(b),
      gzip: g && new Uint8Array(g),
    };
    // A notification during the render may have made it stale: serve it to this request, do not keep it.
    if (generation === this.generation) {
      this.entries.set(key, entry);
    }
    return { own: null, entry };
  }

  private replay(e: Entry, stale = false, enc: "br" | "gzip" | null = null): Response {
    const headers = new Headers(e.headers);
    let body: string | Uint8Array<ArrayBuffer> = e.body;
    if (e.nonce) {
      const fresh = randomBytes(16).toString("base64");
      body = body.replaceAll(e.nonce, fresh);
      headers.set("content-security-policy", headers.get("content-security-policy")!.replaceAll(e.nonce, fresh));
    }
    // A downstream cache may keep the reply only as long as this entry has left. A page that set its own policy
    // (the uptime pages) keeps it.
    // A stale reply must not outlive the server's own window in any cache, whatever the page asked for.
    if (stale) headers.set("cache-control", "public, max-age=0, s-maxage=0");
    else if (!headers.has("cache-control")) {
      const left = Math.floor((this.ttl - (this.now() - e.at)) / 1000);
      headers.set("cache-control", `public, max-age=0, s-maxage=${Math.max(0, left)}`);
    }
    if (e.br || e.gzip) {
      // The reply now depends on Accept-Encoding, compressed or not, so every cache must key on it.
      const vary = headers.get("vary");
      if (!vary?.toLowerCase().split(/\s*,\s*/).includes("accept-encoding"))
        headers.set("vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
      const packed = enc === "br" ? e.br : enc === "gzip" ? e.gzip : null;
      if (packed) {
        headers.set("content-encoding", enc!);
        body = packed;
      }
    }
    return new Response(body, { status: e.status, headers });
  }
}

const MIN_COMPRESS = 1024;

/** Memory an entry holds: the body at V8's 2 bytes per character (the page has characters above U+00FF), plus its
 * compressed copies. */
const entryBytes = (e: Entry) => 2 * e.body.length + (e.br?.byteLength ?? 0) + (e.gzip?.byteLength ?? 0) + 1;

/**
 * The encoding to send for an Accept-Encoding header: the accepted coding with the highest q, brotli on a tie, or
 * none. A q of 0 refuses a coding. When the client refuses identity too, it still gets identity rather than a 406.
 */
export function encoding(header: string | null): "br" | "gzip" | null {
  if (!header) return null;
  const q = new Map<string, number>();
  for (const part of header.toLowerCase().split(",")) {
    const [name, ...params] = part.trim().split(";");
    if (!name) continue;
    const qp = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const value = qp ? Number(qp.slice(2)) : 1;
    q.set(name.trim(), Number.isFinite(value) ? value : 0);
  }
  const weight = (c: string) => q.get(c) ?? q.get("*") ?? 0;
  const [b, g] = [weight("br"), weight("gzip")];
  if (b <= 0 && g <= 0) return null;
  return b >= g ? "br" : "gzip";
}

const ms = (value: string | undefined, fallback: number) => {
  const n = Number(value ?? fallback);
  return Number.isFinite(n) && n > 0 ? n : 0;
};
export const pageCache = new PageCache(
  ms(process.env.STATUS_PAGE_PAGE_CACHE_MS, 5000),
  Date.now,
  200,
  ms(process.env.STATUS_PAGE_PAGE_CACHE_STALE_MS, 30000),
);
