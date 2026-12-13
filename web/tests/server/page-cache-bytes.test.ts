import { describe, expect, it } from "vitest";
import { PageCache } from "../../src/lib/server/page-cache";

const html = (body: string) => async () =>
  new Response(body, { status: 200, headers: { "content-type": "text/html" } });

describe("page cache size", () => {
  it("holds no more than its byte budget when every request has a new query string", async () => {
    // Characters above U+00FF make V8 keep the page at 2 bytes per character, as on the real home page.
    const render = html("<p>↓</p>" + "x".repeat(500_000));
    const c = new PageCache(5000, Date.now, 200, 30000);
    // 70 pages: more than the 67 the budget holds, so a cache bounded only by count still fails, at a third of the
    // compression work (status-page#51: 200 pages took 3.8 to 5 s on a busy CI runner).
    for (let i = 0; i < 70; i++) await (await c.serve(`/?utm_source=${i}`, render, "br")).arrayBuffer();
    expect(c.size).toBeLessThanOrEqual(67); // 64 MiB at about 1 MB per page
    expect(c.size).toBeGreaterThan(0);
  }, 15_000);

});
