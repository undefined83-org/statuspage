import { describe, expect, it } from "vitest";
import { PageCache, encoding } from "../../src/lib/server/page-cache";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { Broadcaster } from "../../src/lib/server/realtime";

const page = (n: number, nonce = "abc123", init: { status?: number; type?: string; cookie?: boolean } = {}) => {
  const headers = new Headers({
    "content-type": init.type ?? "text/html",
    "content-security-policy": `script-src 'self' 'nonce-${nonce}'`,
  });
  if (init.cookie) headers.set("set-cookie", "a=b");
  return new Response(`<script nonce="${nonce}">render ${n}</script>`, { status: init.status ?? 200, headers });
};

describe("public page cache", () => {
  it("renders a URL once per ttl and replays it with a fresh nonce each time", async () => {
    let t = 0, renders = 0;
    const c = new PageCache(5000, () => t);
    const render = async () => page(++renders);
    const a = await c.serve("GET /", render);
    const b = await c.serve("GET /", render);
    expect(renders).toBe(1);
    const [ha, hb] = [await a.text(), await b.text()];
    expect(ha).toContain("render 1");
    expect(hb).toContain("render 1");
    const nonce = (r: Response) => r.headers.get("content-security-policy")!.match(/'nonce-([^']+)'/)![1];
    expect(nonce(a)).not.toBe("abc123");
    expect(nonce(a)).not.toBe(nonce(b));
    expect(ha).toContain(`nonce="${nonce(a)}"`);
    expect(hb).toContain(`nonce="${nonce(b)}"`);
    expect(b.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=5");
    t = 5000;
    expect(await (await c.serve("GET /", render)).text()).toContain("render 2");
  });

  it("shares one render between concurrent misses", async () => {
    let renders = 0, release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const c = new PageCache(5000);
    const render = async () => {
      renders++;
      await gate;
      return page(renders);
    };
    const all = Promise.all([1, 2, 3, 4].map(() => c.serve("GET /", render)));
    release();
    const bodies = await Promise.all((await all).map((r) => r.text()));
    expect(renders).toBe(1);
    expect(bodies.every((b) => b.includes("render 1"))).toBe(true);
  });

  it("does not keep errors, cookies or other content types", async () => {
    const c = new PageCache(5000);
    let renders = 0;
    for (const init of [{ status: 503 }, { cookie: true }, { type: "text/event-stream" }]) {
      const r = () => Promise.resolve(page(++renders, "n", init));
      await c.serve(`GET /${renders}`, r);
      await c.serve(`GET /${renders - 1}`, r);
    }
    expect(c.size).toBe(0);
  });

  it("drops a render that a clear overtook, and clears on any broadcast", async () => {
    let renders = 0, release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const c = new PageCache(5000);
    const slow = c.serve("GET /", async () => {
      renders++;
      await gate;
      return page(renders);
    });
    c.clear();
    release();
    expect(await (await slow).text()).toContain("render 1");
    expect(c.size).toBe(0);

    const b = new Broadcaster();
    b.onAny(() => c.clear());
    await c.serve("GET /", async () => page(++renders));
    expect(c.size).toBe(1);
    b.publish({ page_id: "p", kind: "incident", id: "i", slug: "s", op: "update" } as never);
    expect(c.size).toBe(0);
    await c.serve("GET /", async () => page(++renders));
    b.resync();
    expect(c.size).toBe(0);
  });

  it("starts a new render for requests after a clear instead of joining the old one", async () => {
    let renders = 0, release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const c = new PageCache(5000);
    const old = c.serve("/", async () => {
      const n = ++renders;
      await gate;
      return page(n);
    });
    c.clear();
    const fresh = c.serve("/", async () => page(++renders));
    release();
    expect(await (await old).text()).toContain("render 1");
    expect(await (await fresh).text()).toContain("render 2");
    expect(await (await c.serve("/", async () => page(++renders))).text()).toContain("render 2");
  });

  it("drops the render's ETag and advertises only the time an entry has left", async () => {
    let t = 0;
    const c = new PageCache(5000, () => t);
    const render = async () => {
      const r = page(1);
      r.headers.set("etag", '"abc"');
      return r;
    };
    expect((await c.serve("/", render)).headers.has("etag")).toBe(false);
    t = 3500;
    expect((await c.serve("/", render)).headers.get("cache-control")).toBe("public, max-age=0, s-maxage=1");
    const own = async () => {
      const r = page(2);
      r.headers.set("cache-control", "public, max-age=15");
      return r;
    };
    expect((await c.serve("/uptime", own)).headers.get("cache-control")).toBe("public, max-age=15");
  });

  it("renders without caching once too many renders are pending", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const c = new PageCache(5000, Date.now, 2);
    let renders = 0;
    const slow = async () => {
      renders++;
      await gate;
      return page(renders);
    };
    const pending = [c.serve("/a", slow), c.serve("/b", slow)];
    await c.serve("/c", async () => page(++renders));
    expect(c.size).toBe(0);
    release();
    await Promise.all(pending);
    expect(c.size).toBe(2);
  });

  it("replays an expired entry while one background render refreshes it", async () => {
    let t = 0, renders = 0, release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const c = new PageCache(5000, () => t, 200, 30000);
    await c.serve("/", async () => page(++renders));
    t = 6000;
    const slow = async () => {
      const n = ++renders;
      await gate;
      return page(n);
    };
    const a = await c.serve("/", slow);
    const b = await c.serve("/", slow);
    expect(await a.text()).toContain("render 1");
    expect(await b.text()).toContain("render 1");
    expect(a.headers.get("cache-control")).toBe("public, max-age=0, s-maxage=0");
    expect(renders).toBe(2);
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(await (await c.serve("/", slow)).text()).toContain("render 2");
    expect(renders).toBe(2);
  });

  it("keeps the old entry when the background render fails, and stops replaying it after the stale window", async () => {
    let t = 0, renders = 0;
    const c = new PageCache(5000, () => t, 200, 30000);
    await c.serve("/", async () => page(++renders));
    t = 6000;
    const failing = async () => {
      renders++;
      return page(renders, "n", { status: 503 });
    };
    expect(await (await c.serve("/", failing)).text()).toContain("render 1");
    await new Promise((r) => setTimeout(r, 0));
    expect(await (await c.serve("/", failing)).text()).toContain("render 1");
    t = 35000;
    const r = await c.serve("/", async () => page(++renders));
    expect(await r.text()).toContain(`render ${renders}`);
    expect(renders).toBeGreaterThan(1);
  });

  it("never replays a stale entry after a clear", async () => {
    let t = 0, renders = 0;
    const c = new PageCache(5000, () => t, 200, 30000);
    await c.serve("/", async () => page(++renders));
    t = 6000;
    c.clear();
    expect(await (await c.serve("/", async () => page(++renders))).text()).toContain("render 2");
  });

  it("tells caches not to keep stale replays, even for pages with their own policy", async () => {
    let t = 0;
    const c = new PageCache(5000, () => t, 200, 30000);
    const own = async () => {
      const r = page(1);
      r.headers.set("cache-control", "public, max-age=15");
      return r;
    };
    await c.serve("/uptime", own);
    t = 34000;
    expect((await c.serve("/uptime", own)).headers.get("cache-control")).toBe("public, max-age=0, s-maxage=0");
  });

  it("does not keep a data response that carries a failed load", async () => {
    const c = new PageCache(5000);
    const failed = async () =>
      new Response('{"type":"data","nodes":[{"type":"error","error":{"message":"Internal Error"}}]}', {
        headers: { "content-type": "application/json" },
      });
    expect((await c.serve("/__data.json", failed)).status).toBe(200);
    expect(c.size).toBe(0);
  });

  it("compresses a hash-CSP page once and serves the encoding the client accepts", async () => {
    let renders = 0;
    const c = new PageCache(5000);
    const big = "<p>" + "uptime bar ".repeat(500) + "</p>";
    const render = async () => {
      renders++;
      return new Response(big, {
        headers: { "content-type": "text/html", "content-security-policy": "script-src 'self' 'sha256-abc'", vary: "Cookie" },
      });
    };
    const b = await c.serve("/", render, "gzip, deflate, br;q=1");
    expect(b.headers.get("content-encoding")).toBe("br");
    expect(b.headers.get("vary")).toBe("Cookie, Accept-Encoding");
    expect(brotliDecompressSync(Buffer.from(await b.arrayBuffer())).toString()).toBe(big);
    const g = await c.serve("/", render, "gzip");
    expect(g.headers.get("content-encoding")).toBe("gzip");
    const gb = Buffer.from(await g.arrayBuffer());
    expect(gb.length).toBeLessThan(big.length / 5);
    expect(gunzipSync(gb).toString()).toBe(big);
    const plain = await c.serve("/", render, null);
    expect(plain.headers.has("content-encoding")).toBe(false);
    expect(plain.headers.get("vary")).toBe("Cookie, Accept-Encoding");
    expect(await plain.text()).toBe(big);
    expect(renders).toBe(1);
  });

  it("leaves small pages and per-replay nonce pages uncompressed", async () => {
    const c = new PageCache(5000);
    const small = await c.serve("/s", async () => page(1, "x"), "br");
    expect(small.headers.has("content-encoding")).toBe(false);
    const noncey = async () => page(1, "n".repeat(8)).text().then((t) => new Response(t + "x".repeat(4000), {
      headers: { "content-type": "text/html", "content-security-policy": "script-src 'nonce-nnnnnnnn'" },
    }));
    const r = await c.serve("/n", noncey, "br");
    expect(r.headers.has("content-encoding")).toBe(false);
    expect(await r.text()).not.toContain("nnnnnnnn");
  });

  it("passes an already encoded render through without storing it", async () => {
    const c = new PageCache(5000);
    const { gzipSync } = await import("node:zlib");
    const packed = gzipSync("<p>" + "x".repeat(3000) + "</p>");
    const r = await c.serve("/", async () =>
      new Response(packed, { headers: { "content-type": "text/html", "content-encoding": "gzip" } }), "br");
    expect(r.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(Buffer.from(await r.arrayBuffer())).toString()).toContain("xxx");
    expect(c.size).toBe(0);
  });

  it("reads Accept-Encoding with q-values and wildcards", () => {
    expect(encoding(null)).toBeNull();
    expect(encoding("identity")).toBeNull();
    expect(encoding("gzip, br;q=0")).toBe("gzip");
    expect(encoding("br;q=0, gzip;q=0")).toBeNull();
    expect(encoding("*")).toBe("br");
    expect(encoding("*;q=0, gzip")).toBe("gzip");
    expect(encoding("GZIP")).toBe("gzip");
    expect(encoding("gzip;q=1, br;q=0.1")).toBe("gzip");
    expect(encoding("identity;q=1, br;q=0.5, gzip;q=0.5")).toBeNull();
    // What browsers send: gzip first at the same weight still gets brotli.
    expect(encoding("gzip, deflate, br, zstd")).toBe("br");
    expect(encoding("gzip;q=0.5, br;q=0.5")).toBe("br");
  });

  it("passes straight through when disabled", async () => {
    const c = new PageCache(0);
    let renders = 0;
    await c.serve("GET /", async () => page(++renders));
    await c.serve("GET /", async () => page(++renders));
    expect(renders).toBe(2);
  });
});
