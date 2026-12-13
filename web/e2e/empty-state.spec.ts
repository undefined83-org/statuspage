/**
 * Arms that need the BARE SEED -- no incidents, no maintenance, no
 * observations. They cannot share a database with populated.spec.ts: this file
 * asserts the active-incidents heading is ABSENT and that one asserts it is
 * PRESENT. Opposite fixtures, so a fresh process and a fresh database, which is
 * @product-lead's "fresh process-level state" rather than a limiter exemption.
 */
import { test, expect, SLUG, renderedGroupedComponent, setStatus } from './harness';

test.describe('the active-incidents update target', () => {
  test('renders even with no active incident, and carries no heading', async ({ shared: page }) => {
    await page.goto(`/${SLUG}`);

    // UNCONDITIONAL. It is the swap target for the `incidents` event, so
    // omitting it in the empty state looks identical on a first load and makes
    // live incident delivery impossible until a reload. Only a browser can
    // catch that; the payload carries `active: []` either way.
    await expect(page.locator('#active-incidents')).toHaveCount(1);
    await expect(page.getByRole('heading', { name: /active incidents/i })).toHaveCount(0);
  });
});
