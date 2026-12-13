import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadSubscriptionPage } from '../../src/lib/server/subscription-page';

// Subscribe ships dark: without STATUS_PAGE_PUBLIC_SUBSCRIBE=1 the public form
// must not exist (404, as before #32), while manage links keep working.
describe('subscribe page gate', () => {
  afterEach(() => vi.unstubAllEnvs());
  const status = async (url: string) => {
    try { await loadSubscriptionPage(new URL(url), 'synthetic'); return 'loaded'; }
    catch (e) { return (e as { status?: number }).status ?? 'threw'; }
  };
  it.each(['', '0'])('is a 404 with the flag %j', async (flag) => {
    vi.stubEnv('STATUS_PAGE_PUBLIC_SUBSCRIBE', flag);
    expect(await status('https://status.example/subscribe')).toBe(404);
    expect(await status('https://status.example/subscribe?mode=follow&incident_id=x')).toBe(404);
  });
  it('lets a manage link through with the flag off', async () => {
    vi.stubEnv('STATUS_PAGE_PUBLIC_SUBSCRIBE', '');
    expect(await status('https://status.example/subscribe?manage=t')).not.toBe(404);
  });
});
