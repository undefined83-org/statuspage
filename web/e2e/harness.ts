import { expect, test as base, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';

/**
 * ONE BROWSER CONTEXT FOR THE WHOLE FILE.
 *
 * Playwright's default `page` fixture builds a fresh context per test, so every
 * navigation is a COLD load -- 16 requests through Rust, every time. Sixteen
 * arms then cost ~250 requests against a production limiter whose burst is 60,
 * and the suite 429s on itself.
 *
 * Pacing it would hide the finding inside the instrument. Exempting the limiter
 * was ruled out. The honest fix is that a fresh context per test was never
 * realistic in the first place: a visitor reading a status page has one browser
 * with one cache. Sharing the context makes a warm reload cost 2 requests
 * instead of 16 -- measured server-side -- which is what @qa's and my paired
 * protocol found a real session costs.
 *
 * Each test still navigates, so DOM state (an opened <details>) does not leak.
 * The no-JavaScript arm and the rate-limit arm build their own contexts on
 * purpose, because for those the context IS the subject.
 */
const test = base.extend<{ shared: Page }, { sharedContext: BrowserContext }>({
  // WORKER-SCOPED: created once and reused by every test in the worker, so the
  // browser cache persists across arms exactly as it does across a visitor's
  // navigations. With `workers: 1` that is one context for the whole file.
  sharedContext: [
    async ({ browser }, use) => {
      const context = await browser.newContext();
      // status-page#43: every page holds an SSE stream. Closing a page without
      // leaving it first left Playwright tracking one in-flight request per
      // page into context teardown, and on an overloaded CI node that teardown
      // ran past its 30 s limit. Name anything still open instead of hanging.
      const inFlight = new Map<object, string>();
      context.on('request', (r) => inFlight.set(r, r.url()));
      context.on('requestfinished', (r) => inFlight.delete(r));
      context.on('requestfailed', (r) => inFlight.delete(r));
      await use(context);
      try {
        await expect
          .poll(() => [...inFlight.values()], { message: 'requests still open at context teardown', timeout: 5000 })
          .toEqual([]);
      } finally {
        await context.close();
      }
    },
    { scope: 'worker' },
  ],
  // A fresh PAGE per test, so DOM state (an opened <details>) cannot leak,
  // inside the shared context, so the cache does.
  shared: async ({ sharedContext }, use) => {
    const page = await sharedContext.newPage();
    await use(page);
    // Leaving the page ends its SSE stream, so nothing stays open into teardown.
    try {
      await page.goto('about:blank', { timeout: 5000 });
    } finally {
      await page.close();
    }
  },
});

/**
 * Browser acceptance for the migrated public page (status-page#21).
 *
 * Runs against an externally started stack — locally two processes behind
 * Rust, in CI the release image under its own launcher. Never against a bare
 * `vite preview`, because that arrangement ships nowhere.
 *
 * ## The state-dependent arms need db/states.sql applied
 *
 * `seed.sql` alone seeds zero incidents, zero maintenances and zero
 * observations — @qa's finding, and I confirmed it on the rendered document:
 * `uptime-text` and `past-inc` occurred zero times. Arms written against that
 * fixture pass by finding nothing, which is indistinguishable from passing by
 * finding the right thing.
 *
 * So every state-dependent arm below opens by asserting its state ARRIVED.
 * A run against the bare seed must fail loudly rather than report success.
 */

const SLUG = process.env.PUBLIC_PAGE_SLUG ?? 'demo';
const ADMIN_TOKEN = process.env.STATUS_PAGE_ADMIN_TOKEN;

/**
 * Take the component id from THE RENDERED PAGE, not from the admin API.
 *
 * `GET /api/v1/pages/{id}/components` is 405 — that path is POST-only — but the
 * better reason is that the page is the subject. An id read from the DOM is
 * one the page actually rendered, so a transition addressed to it is a
 * transition the page had a row for. An id from the API could name a component
 * the page never displayed, and the assertion would fail for the wrong reason.
 */
async function renderedGroupedComponent(page: Page) {
  await page.goto(`/${SLUG}`);
  const row = page.locator('details.group .comp-row').first();
  await expect(row, 'the fixture rendered no grouped components').toBeVisible();
  const id = (await row.getAttribute('id'))!.replace('component-', '');
  return { id, row };
}

async function setStatus(request: APIRequestContext, componentId: string, status: string) {
  const res = await request.post(`/api/v1/components/${componentId}/status`, {
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
    data: { status },
  });
  expect(res.ok(), `setting status ${status} failed: ${res.status()}`).toBeTruthy();
}

export { test, expect, SLUG, ADMIN_TOKEN, renderedGroupedComponent, setStatus };
