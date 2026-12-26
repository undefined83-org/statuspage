/** Route contracts. State-independent: true of any fixture. */
import { test, expect, SLUG, renderedGroupedComponent, setStatus } from './harness';

test.describe('route contracts', () => {
  test('an unknown slug keeps main\'s plain-text 404', async ({ request }) => {
    const res = await request.get('/no-such-page-exists');
    expect(res.status()).toBe(404);
    expect(res.headers()['content-type']).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toBe('page not found');
    expect(res.headers()['etag']).toBeUndefined();
    expect(res.headers()['content-security-policy'] ?? '').not.toContain('nonce-');
  });

  test('the page-state route is not reachable from outside', async ({ request }) => {
    for (const path of [`/data/page/${SLUG}`, '/data/page/no-such-page']) {
      const res = await request.get(path);
      expect(res.status(), path).toBe(404);
      expect(await res.text(), path).toBe('');
      expect(res.headers()['content-type'], path).toBeUndefined();
    }
  });

  test('the removed browser scripts are gone', async ({ request }) => {
    for (const f of ['htmx.min.js', 'sse.js', 'live-state.js']) {
      expect((await request.get(`/static/${f}`)).status(), f).toBe(404);
    }
    // Paired arrival: the directory is served, so the 404s above are the files
    // being absent rather than the whole mount being gone.
    expect((await request.get('/static/status.css')).status()).toBe(200);
  });
});
