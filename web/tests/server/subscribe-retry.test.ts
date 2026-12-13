import { describe, expect, it, vi } from 'vitest';

// A subscriber write that loses a deadlock (for example to a page delete) saved
// nothing, so the route asks the client to send it again instead of failing.
vi.mock('@status-page/core/subscriptions', async (orig) => ({
  ...(await orig<typeof import('@status-page/core/subscriptions')>()),
  requestSubscription: vi.fn(async () => { throw Object.assign(new Error('deadlock detected'), { code: '40P01' }); }),
}));
const { subscribe } = await import('../../src/lib/server/subscribe');

const post = (type: string, payload: string) => new Request('https://status.example/api/v1/subscribe', {
  method: 'POST', headers: { 'content-type': type, accept: type === 'application/json' ? 'application/json' : 'text/html' }, body: payload,
});

describe('subscribe after a lost deadlock', () => {
  it('answers JSON with 503 and Retry-After', async () => {
    const res = (await subscribe({} as never, post('application/json', JSON.stringify({ page: 'p', email: 'a@example.invalid' }))))!;
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('1');
    expect(await res.json()).toEqual({ message: 'Please try again.' });
  });
  it('answers a form with 503 and Retry-After', async () => {
    const res = (await subscribe({} as never, post('application/x-www-form-urlencoded', 'page=p&email=a%40example.invalid')))!;
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('1');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});
