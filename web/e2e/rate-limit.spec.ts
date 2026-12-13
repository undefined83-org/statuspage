/**
 * The reload-tolerance arm, ALONE and against a freshly started workload.
 *
 * It measures the production limiter, so it cannot share a token bucket with
 * fifteen other arms -- and pacing it or exempting the limiter were both ruled
 * out. A fresh process gives it the whole burst, which is the condition a real
 * visitor arrives in.
 */
import { test, expect, SLUG, renderedGroupedComponent, setStatus } from './harness';

test.describe('rate limit and reload tolerance', () => {
  /**
   * @product-lead's tolerance, pinned: one cold navigation then ten immediate
   * reloads in the same browser context, all eleven completing without a 429,
   * each opening one SSE connection. Production limiter unchanged — no
   * exemption, no pacing.
   *
   * ## THE CACHE CONDITION IS PART OF THE TEST, NOT THE ENVIRONMENT
   *
   * Recorded here so it cannot drift, not because it caused the discrepancy
   * this arm was born from. Two arms measured the same `status.css`, served by
   * the same `ServeDir` from the same bytes, and reported 1 request versus 11.
   * The harnesses turned out to be IDENTICAL — both had caching on. One arm
   * counted at the server and the other counted browser responses, and
   * `Network.responseReceived` fires for memory-cache hits with
   * `fromDiskCache: false`, so the browser count included requests that were
   * never sent.
   *
   *   cache ENABLED   (this arm)   36 requests reach Rust across 11 navigations
   *   cache DISABLED               74
   *
   * A run with the cache off is a valid functional arm and a worthless
   * rate-limit arm: it measures a browser nobody uses. So this arm uses a
   * default context (cache on) and `page.reload()`, and says so, because the
   * condition drifting is indistinguishable from the page getting worse.
   *
   * ## What this arm can and cannot see
   *
   * It asserts the user-facing outcome — no 429, eleven documents, eleven SSE
   * connections. It CANNOT count what reached the server: the browser cannot
   * report what it did not send, and `fromDiskCache` is false for memory-cache
   * hits, which is how both @qa and I published wrong cache counts today.
   * Request cost is measured server-side, out of band, and compared against
   * @qa's baseline arm.
   */
  test('one cold navigation and ten reloads complete without a 429', async ({ browser }) => {
    const context = await browser.newContext(); // default: browser caching ON
    const page = await context.newPage();

    const statuses: number[] = [];
    const sse: string[] = [];
    page.on('response', (r) => {
      if (r.url().includes('/sse/page/')) sse.push(r.url());
      if (r.status() === 429) statuses.push(429);
    });

    for (let i = 0; i <= 10; i++) {
      const res = i === 0 ? await page.goto(`/${SLUG}`) : await page.reload();
      expect(res?.status(), `navigation ${i} did not serve the document`).toBe(200);
      await expect(page.locator('#current-status .banner')).toBeVisible();
    }

    // One SSE connection per navigation, and no mid-session reconnects: a
    // reconnect storm would spend tokens invisibly and is the failure mode a
    // status count alone would miss.
    // The last reload's SSE response can land after its banner renders, so
    // wait for it; anything beyond eleven still fails (status-page#43).
    await expect.poll(() => sse.length, { message: 'SSE connections across eleven navigations' }).toBeGreaterThanOrEqual(11);
    expect(sse).toHaveLength(11);
    // After the wait, so a 429 on the eleventh SSE response is still seen.
    expect(statuses, 'the limiter rejected a request during eleven navigations').toEqual([]);

    await context.close();
  });
});
