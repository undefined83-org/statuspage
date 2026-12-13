import { expect, it, vi } from 'vitest';
import { resolveWebhook } from '../../core/src/webhook.ts';
import { sendWebhook, webhookRequest } from '../src/webhook.ts';

const { lookup, request } = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup }));
vi.mock('node:https', () => ({ request }));

const row = {
  id: 'd1',
  kind: 'incident_resolved',
  payload: { page: { id: 'p1' }, incident: { id: 'i1', status: 'resolved' } },
};

it('serializes the event and signs the exact JSON bytes', () => {
  const { body, headers } = webhookRequest(row, 'test-key', 1700000000);
  expect(body).toBe('{"id":"d1","event":"incident_resolved","page":{"id":"p1"},"incident":{"id":"i1","status":"resolved"}}');
  expect(headers).toEqual({
    'content-type': 'application/json',
    'content-length': 101,
    'X-Status-Timestamp': '1700000000',
    'X-Status-Signature': 'sha256=19536792c45ba28bf9f1a968fb5faf26a3761af59be8e71796ae046813ab5dd0',
  });
});

it.each([
  'http://1.1.1.1', 'https://127.1', 'https://10.1.2.3', 'https://192.168.1.1',
  'https://169.254.169.254', 'https://[::1]', 'https://[::ffff:127.0.0.1]',
  'https://[fc00::1]', 'https://[fe80::1]',
])('rejects unsafe receiver %s', async (url) => {
  await expect(resolveWebhook(url)).rejects.toThrow(/HTTPS|public addresses/);
});

it('checks all DNS answers again on send and never opens a connection for a mixed result', async () => {
  const url = 'https://receiver.example/hook';
  const publicIp = { address: '1.1.1.1', family: 4 };
  lookup.mockResolvedValueOnce([publicIp]);
  await expect(resolveWebhook(url)).resolves.toMatchObject(publicIp);
  lookup.mockResolvedValueOnce([publicIp, { address: '127.0.0.1', family: 4 }]);
  expect(await sendWebhook(row, { url, signing_secret: 'test-key' })).toMatch(/public addresses/);
  expect(request).not.toHaveBeenCalled();
});

it('pins the HTTPS connection and treats a redirect as a delivery failure', async () => {
  lookup.mockResolvedValueOnce([{ address: '1.1.1.1', family: 4 }]);
  const write = vi.fn();
  request.mockImplementationOnce((url, options, onResponse) => {
    expect(url.hostname).toBe('receiver.example');
    expect(options.method).toBe('POST');
    const resolved = vi.fn();
    options.lookup(url.hostname, {}, resolved);
    expect(resolved).toHaveBeenCalledWith(null, '1.1.1.1', 4);
    onResponse({ statusCode: 302, destroy: vi.fn() });
    return { on: vi.fn(), end: write };
  });
  const receiver = { url: 'https://receiver.example/hook', signing_secret: 'test-key' };
  expect(await sendWebhook(row, receiver)).toBe('Webhook returned HTTP 302');
  expect(request).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledWith(webhookRequest(row, receiver.signing_secret).body);
});
