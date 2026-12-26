/**
 * Arms that need db/states.sql applied: s3 s4 s5 s6 and the three
 * s4_past_* blocks. Run by scripts/run-acceptance.sh against a workload
 * started fresh for this state.
 */
import { test, expect, SLUG, renderedGroupedComponent, setStatus } from './harness';

test.describe('server-rendered first load', () => {
  test('renders the page with JavaScript disabled', async ({ browser }) => {
    // The no-JavaScript document is the load-bearing one: this is a status
    // page, read during outages, and a client-rendered shell would show
    // nothing exactly when it matters.
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto(`/${SLUG}`);

    await expect(page.locator('#current-status .banner')).toBeVisible();
    await expect(page.locator('.comp-row')).not.toHaveCount(0);
    await expect(page.locator('.site-footer')).toBeVisible();

    await context.close();
  });

  test('the stylesheet is loaded and its rules apply', async ({ shared: page }) => {
    await page.goto(`/${SLUG}`);

    // A COMPUTED STYLE, not the presence of a <link>. The failure this catches
    // is an image that ships the markup and omits public/static/status.css:
    // the document is structurally perfect, returns 200, and is unreadable.
    // Any assertion over markup alone passes on it.
    const bg = await page
      .locator('.page')
      .evaluate((el) => getComputedStyle(el).getPropertyValue('--color-bg').trim());
    expect(bg, 'no --color-bg: status.css did not load').not.toBe('');

    const padding = await page
      .locator('.wrap')
      .first()
      .evaluate((el) => getComputedStyle(el).paddingLeft);
    expect(padding, '.wrap has no padding: status.css did not load').not.toBe('0px');

    // The banner's text is white (status.css) and its background is the
    // rollup's own colour. Without that background the overall status was
    // white on the page background: present in the DOM, unreadable on screen.
    const bannerBg = await page
      .locator('#current-status .banner')
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(bannerBg, 'the overall banner has no background: its white text is unreadable').not.toMatch(
      /^(transparent|rgba\(0, 0, 0, 0\))$/,
    );
  });
});

test('incident feeds work without mail and respect the page path', async ({ shared: page }) => {
  await page.goto(`/${SLUG}`);
  await page.getByText('Get updates', { exact: true }).click();
  const link = page.getByRole('link', { name: 'RSS feed' });
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', `/${SLUG}/history.rss`);
  await expect(page.getByRole('link', { name: 'Atom feed' })).toHaveAttribute('href', `/${SLUG}/history.atom`);
  await page.keyboard.press('Escape');
  await expect(link).toBeHidden();
});

test.describe('deliberate absences', () => {
  // Subscribe ships behind STATUS_PAGE_PUBLIC_SUBSCRIBE=1, set only once mail
  // is really delivered. CI leaves it unset, so the CTA must not render.
  test('no subscription CTA, form, or /api/v1/subscriptions reference', async ({ shared: page }) => {
    await page.goto(`/${SLUG}`);
    // Arrival first: the assertions below all pass on a blank page.
    await expect(page.locator('#current-status')).toBeVisible();

    const html = await page.content();
    expect(html).not.toContain('/api/v1/subscriptions');
    await expect(page.getByRole('button', { name: /subscribe/i })).toHaveCount(0);
    await expect(page.locator('form')).toHaveCount(0);
  });
});

test.describe('daily uptime bars (status-page#20)', () => {
  test('ninety server-supplied days per component, and unmeasured days are not green', async ({ shared: page }) => {
    await page.goto(`/${SLUG}`);
    await expect(page.locator('#current-status')).toBeVisible();

    // The bars came back in #20 because the server now sends a real per-day
    // series. They were removed in #10 as a picture of data the page did not
    // have; this arm is what keeps them from becoming that again.
    const rows = page.locator('.comp-row');
    const rowCount = await rows.count();
    expect(rowCount, 'no component rows rendered').toBeGreaterThan(0);
    for (let i = 0; i < rowCount; i++) {
      await expect(rows.nth(i).locator('.ub')).toHaveCount(90);
    }

    // s6 seeds ONE observation per component per day. That cannot cover a
    // completed day. Today's elapsed window can still fit within the source's
    // observation horizon just after UTC midnight, so exclude the final bar
    // from this coverage assertion. Unmeasured bars must never be green.
    await expect(page.locator('.ub[data-status="operational"]:not(:last-child)')).toHaveCount(0);
    await expect(page.locator('.ub[data-status="operational"][data-measured="none"]')).toHaveCount(0);
    // Website's two bad days were OBSERVED bad, so they say so.
    const website = page.locator('.comp-row', { hasText: 'Website' });
    await expect(website.locator('.ub[data-status="major_outage"]')).toHaveCount(2);

    // Unknown is VISIBLY distinct: no fill, not the operational green.
    const unknown = website.locator('.ub[data-status="unknown"]').first();
    const fill = await unknown.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(fill).toBe('rgba(0, 0, 0, 0)');
  });
});

test.describe('disclosure state', () => {
  test('component groups render open and can be closed and reopened', async ({ shared: page }) => {
    await page.goto(`/${SLUG}`);

    const group = page.locator('details.group').first();
    await expect(group).toHaveAttribute('open', '');

    await group.locator('summary').click();
    await expect(group).not.toHaveAttribute('open', '');

    await group.locator('summary').click();
    await expect(group).toHaveAttribute('open', '');
  });
});

test.describe('live updates over SSE', () => {
  test('two consecutive transitions update component, group and banner without reload', async ({ shared: page, request }) => {
    const { id, row } = await renderedGroupedComponent(page);

    // Pin the document so a reload cannot masquerade as a live update. If the
    // page navigated, this handle is destroyed and the assertions below fail.
    await page.evaluate(() => {
      (window as unknown as { __noReload: symbol }).__noReload = Symbol('sentinel');
    });

    const banner = page.locator('#current-status .banner');
    const group = page.locator('details.group').first();

    await setStatus(request, id, 'degraded');
    // data-status carries the RAW severity; the visible pill carries the
    // display label. Asserting the raw value keeps the test independent of
    // copy, and the label is pinned separately by the markup port.
    await expect(row).toHaveAttribute('data-status', 'degraded');
    await expect(group).toHaveAttribute('data-status', 'degraded');
    // status-page#31: the fixture's unresolved `major` incident floors the
    // banner at partial_outage, so a degraded component must not lower it.
    await expect(banner).toHaveAttribute('data-status', 'partial_outage');

    // THE SECOND TRANSITION IS THE POINT. A subscription that delivers the
    // first update and then goes deaf — a listener bound inside a render, or a
    // source replaced per event — passes a one-transition test perfectly.
    //
    // It also has to be a transition where `overall.key` does NOT move:
    // measured on the wire, degraded and major_outage both carry
    // key="incident", and only `status` changes. A banner keyed on `key` would
    // sit still here while the stream delivered the update correctly.
    await setStatus(request, id, 'major_outage');
    await expect(row).toHaveAttribute('data-status', 'major_outage');
    await expect(banner).toHaveAttribute('data-status', 'major_outage');
    await expect(group).toHaveAttribute('data-status', 'major_outage');

    const survived = await page.evaluate(
      () => typeof (window as unknown as { __noReload?: symbol }).__noReload !== 'undefined',
    );
    expect(survived, 'the page reloaded — this proves nothing about live updates').toBe(true);

    await setStatus(request, id, 'operational');
  });
});

test.describe('mobile layout', () => {
  test('fits a 320px viewport without horizontal overflow', async ({ shared: page }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto(`/${SLUG}`);
    await expect(page.locator('#current-status')).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow, 'the document scrolls horizontally at 320px').toBeLessThanOrEqual(0);
  });
});

test.describe('keyboard access', () => {
  test('the skip link is the first stop and reaches the main region', async ({ shared: page }) => {
    await page.goto(`/${SLUG}`);
    // NO FOCUS RESET. Both attempts at one made this worse and each looked
    // like a page defect:
    //
    //   click at (1,1)   focus landed wherever that coordinate was  -> BODY
    //   explicit blur    focus advanced PAST the skip link          -> SUMMARY
    //
    // Measured directly: on a freshly navigated page the first Tab reaches
    // `a.skip-link`, which is first in DOM order and focusable (status.css
    // moves it offscreen with `transform`, not `display: none`). The harness
    // was the problem twice over, and each time the arm reported it as missing
    // keyboard access.
    await page.keyboard.press('Tab');

    const focused = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return el ? { tag: el.tagName, href: el.getAttribute('href'), text: el.textContent?.trim() } : null;
    });
    expect(focused?.tag).toBe('A');
    expect(focused?.href).toBe('#main-content');
    // The target must exist, or the skip link is decorative.
    await expect(page.locator('#main-content')).toHaveCount(1);
  });
});

test.describe('uptime: check-based arithmetic and wording', () => {
  test('the percentage is the recorded-check fraction, and its title names the denominator', async ({ shared: page }) => {
    await page.goto(`/${SLUG}`);

    const figures = page.locator('.uptime-pct');
    // ARRIVAL. Without db/states.sql there are no observations and every
    // figure reads "No data yet" -- the assertions below would pass on nothing.
    await expect(figures.first(), 'no uptime figure: db/states.sql s6 was not applied').toBeVisible();

    const all = (await figures.allTextContents()).map((t) => t.trim()).join('\n');

    // `uptime_fraction` is count(operational checks) / count(checks) in the
    // window -- NOT a fraction of time. The approved design shows "XX% uptime"
    // under the bar; the denominator is spelled out in its title so the figure
    // is never mistaken for a time-based SLA.
    const title = await figures.first().getAttribute('title');
    expect(title).toContain('recorded checks');
    expect(title).toContain('90 days');

    // The arithmetic, not a pinned string: s6 seeds 90 days for each component
    // and makes Website bad on exactly two of them. 88/90 = 97.78%.
    expect(all, 'expected 88/90 for the component s6 degrades').toContain('97.78% uptime');
    expect(all, 'expected 100% for the components s6 leaves clean').toContain('100.00% uptime');
  });
});

test.describe('maintenance inclusion matches main', () => {
  /**
   * Four cells, seeded TOGETHER. Two of them assert an absence, so they are
   * worthless apart: "past scheduled does not render" is satisfied by a page
   * with no maintenance section at all. Seeding all four means the absences are
   * measured on a page that demonstrably renders maintenance.
   *
   * Inclusion is window-and-status filtered; the DISPLAYED status is the
   * operator's and is never derived from the clock.
   */
  test('future scheduled and past in-progress render; past scheduled and completed do not', async ({ shared: page }) => {
    await page.goto(`/${SLUG}`);

    const region = page.locator('#scheduled-maintenances');
    await expect(region).toHaveCount(1);

    const body = await region.textContent();
    expect(body, 'no maintenance rendered: db/states.sql s4 was not applied').toContain(
      'Database failover rehearsal',
    );

    // RENDERS
    expect(body).toContain('Database failover rehearsal'); // future, scheduled
    expect(body).toContain('Past window, in progress');    // past window, in_progress

    // DOES NOT — and the arrival above proves the region was populated.
    expect(body).not.toContain('Past window, still scheduled'); // past, scheduled
    expect(body).not.toContain('Past window, completed');       // past, completed
  });
});

test.describe('past-incident disclosures', () => {
  test('every past incident renders CLOSED, and the first is openable and closable', async ({ shared: page }) => {
    await page.goto(`/${SLUG}`);

    const past = page.locator('details.past-inc');
    // TWO, deliberately. With one, "the first renders closed" and "all render
    // closed" are the same observation, and the criterion is about the first.
    await expect(past, 'expected two past incidents from db/states.sql s5').toHaveCount(2);

    // `open` is SERVER-DECIDED and the server always says closed:
    // api/src/contract.rs holds a hardcoded `open: false` as the only
    // assignment. public/README.md claimed the first renders open; it never
    // did, and porting that claim would have been a visible behaviour change.
    await expect(past.nth(0)).not.toHaveAttribute('open', '');
    await expect(past.nth(1)).not.toHaveAttribute('open', '');

    // The open state is reachable by interaction, and only by interaction.
    const first = past.nth(0);
    await first.locator('summary').click();
    await expect(first).toHaveAttribute('open', '');
    await first.locator('summary').click();
    await expect(first).not.toHaveAttribute('open', '');
  });
});

test.describe('the active-incidents heading', () => {
  test('renders when an active incident exists', async ({ shared: page }) => {
    // The complement of the empty-state arm above: that one asserts the
    // container is present and the heading absent with no incident. Together
    // they pin "container always, heading conditionally" -- either alone is
    // satisfied by a heading that is always present or always absent.
    await page.goto(`/${SLUG}`);
    await expect(page.locator('#active-incidents')).toHaveCount(1);
    await expect(page.getByRole('heading', { name: /active incidents/i })).toBeVisible();
  });
});
