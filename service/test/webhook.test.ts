import { Webhook } from 'standardwebhooks';
import { expect, it, vi } from 'vitest';
import { chatReceiver, receiverSummary, resolveWebhook } from '../../core/src/webhook.ts';
import { sendWebhook, standardSignature, webhookRequest } from '../src/webhook.ts';

const { lookup, request } = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup }));
vi.mock('node:https', () => ({ request }));

const row = {
  id: 'd1',
  kind: 'incident_resolved',
  payload: { page: { id: 'p1' }, incident: { id: 'i1', status: 'resolved' } },
};

// The public test vector of the Standard Webhooks spec and libraries, not a secret.
const KEY = ['whsec_', 'MfKQ9r8GKYqrTwjU', 'PD8ILPZIo2LaLaSw'].join('');
// What a receiver does with the standardwebhooks library; verify() throws on any failure.
const verify = (secret: string, body: string, headers: Record<string, unknown>, now: number) => {
  vi.useFakeTimers({ now: now * 1000 });
  try {
    new Webhook(secret).verify(body, {
      'webhook-id': String(headers['webhook-id']),
      'webhook-timestamp': String(headers['webhook-timestamp']),
      'webhook-signature': String(headers['webhook-signature']),
    });
  } finally {
    vi.useRealTimers();
  }
};
const b64 = (s: string) => 'whsec_' + Buffer.from(s, 'utf8').toString('base64');

it('matches the Standard Webhooks reference vector', () => {
  expect(standardSignature([KEY], 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}'))
    .toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
});

it('serializes the event and signs it with Standard Webhooks headers bound to the delivery id', () => {
  const { body, headers } = webhookRequest(row, KEY, 1700000000);
  expect(body).toBe('{"id":"d1","event":"incident_resolved","page":{"id":"p1"},"incident":{"id":"i1","status":"resolved"}}');
  expect(Object.keys(headers).sort()).toEqual(
    ['content-length', 'content-type', 'webhook-id', 'webhook-signature', 'webhook-timestamp'],
  );
  expect(headers['webhook-id']).toBe('d1');
  expect(headers['webhook-timestamp']).toBe('1700000000');
  expect(() => verify(KEY, body, headers, 1700000000)).not.toThrow();
  // A retry keeps the id and body and signs the new attempt time.
  const retry = webhookRequest(row, KEY, 1700000060);
  expect(retry.headers['webhook-id']).toBe('d1');
  expect(retry.headers['webhook-signature']).not.toBe(headers['webhook-signature']);
  // The signature binds the id: the same body under another id fails.
  expect(() => verify(KEY, body, { ...headers, 'webhook-id': 'd2' }, 1700000000)).toThrow();
});

it('is rejected as a replay more than five minutes later', () => {
  const { body, headers } = webhookRequest(row, KEY, 1700000000);
  expect(() => verify(KEY, body, headers, 1700000000 + 299)).not.toThrow();
  expect(() => verify(KEY, body, headers, 1700000000 + 301)).toThrow();
});

it('signs with both keys during a rotation, so either verifies', () => {
  const old = 'whsec_' + Buffer.alloc(24, 1).toString('base64');
  const { body, headers } = webhookRequest(row, KEY, 1700000000, undefined, old);
  const parts = String(headers['webhook-signature']).split(' ');
  expect(parts).toHaveLength(2);
  expect(parts.every((p) => p.startsWith('v1,'))).toBe(true);
  expect(() => verify(KEY, body, headers, 1700000000)).not.toThrow();
  expect(() => verify(old, body, headers, 1700000000)).not.toThrow();
  const other = 'whsec_' + Buffer.alloc(24, 2).toString('base64');
  expect(() => verify(other, body, headers, 1700000000)).toThrow();
});

it('signs a plain configured secret as its UTF-8 bytes', () => {
  const { body, headers } = webhookRequest(row, 'test-key', 1700000000);
  expect(() => verify(b64('test-key'), body, headers, 1700000000)).not.toThrow();
});

it('falls back to UTF-8 bytes when a whsec_-prefixed secret is not valid base64', () => {
  for (const suffix of ['mysecret123', 'ab==', 'AAAA=']) {
    const secret = ['whsec', suffix].join('_');
    const { body, headers } = webhookRequest(row, secret, 1700000000);
    expect(() => verify(b64(secret), body, headers, 1700000000)).not.toThrow();
  }
});

it('sends no signature headers to Slack incoming webhooks', () => {
  const slack = new URL('https://hooks.slack.com/services/example/only/test');
  const r = { ...row, payload: { page: { name: 'P' }, incident: { name: 'I', status: 'resolved', impact: 'none', incident_updates: [] } } };
  expect(Object.keys(webhookRequest(r, KEY, 1700000000, slack).headers).sort()).toEqual(['content-length', 'content-type']);
});

it.each([
  'http://1.1.1.1', 'https://127.1', 'https://10.1.2.3', 'https://192.168.1.1',
  'https://169.254.169.254', 'https://[::1]', 'https://[::ffff:127.0.0.1]',
  'https://[fc00::1]', 'https://[fe80::1]',
  // status-page#73: IPv4-compatible ::/96, space outside 2000::/3 and IANA special-purpose blocks
  'https://[::ffff:7f00:1]', 'https://[::7f00:1]', 'https://[::a9fe:a9fe]', 'https://[4000::1]',
  'https://192.31.196.1', 'https://192.52.193.1', 'https://192.175.48.1', 'https://[2620:4f:8000::1]',
  'https://100.64.0.1', 'https://198.18.0.1', 'https://[2001:db8::1]', 'https://[3fff::1]',
  'https://[64:ff9b::808:808]', 'https://[fec0::1]',
])('rejects unsafe receiver %s', async (url) => {
  await expect(resolveWebhook(url)).rejects.toThrow(/HTTPS|public addresses/);
});

it.each(['https://1.1.1.1/hook', 'https://[2606:4700:4700::1111]/hook'])('accepts public receiver %s', async (url) => {
  await expect(resolveWebhook(url)).resolves.toMatchObject({ address: new URL(url).hostname.replace(/^\[|\]$/g, '') });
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

it('limits the Slack format to incoming hooks and hides the private URL on readback', () => {
  const url = 'https://hooks.slack.com/services/example/only/test';
  expect(receiverSummary({ url, secret_set: true })).toEqual({
    url: 'https://hooks.slack.com/services/[redacted]', secret_set: true,
  });
  for (const value of ['https://hooks.slack.com.example/services/a', 'https://hooks.slack.com/other']) {
    expect(chatReceiver(new URL(value))).toBeNull();
    expect(receiverSummary({ url: value, secret_set: true }).url).toBe(value);
  }
});

it('posts to Discord and Telegram as plain text, and hides their credentials on readback', async () => {
  const payload = {
    page: { name: 'Example' },
    incident: { name: 'API *delay*', status: 'monitoring', impact: 'minor', incident_updates: [{ body: '@everyone ' + '🚀'.repeat(5000) }] },
  };
  const post = async (url: string) => {
    lookup.mockResolvedValueOnce([{ address: '1.1.1.1', family: 4 }]);
    const write = vi.fn();
    let sentTo = '';
    request.mockImplementationOnce((target, _options, respond) => {
      sentTo = String(target);
      respond({ statusCode: 204, destroy: vi.fn() });
      return { on: vi.fn(), end: write };
    });
    expect(await sendWebhook({ ...row, kind: 'incident_created', payload }, { url, signing_secret: 'x' })).toBeNull();
    return { sentTo, message: JSON.parse(write.mock.calls[0][0]) };
  };

  const discord = 'https://discord.com/api/webhooks/1/example';
  const d = await post(discord);
  expect(d.sentTo).toBe(discord);
  expect(d.message.content).toMatch(/^Example · New incident\nAPI \\\*delay\\\*\nmonitoring · minor impact\n@everyone 🚀/);
  expect(d.message.content.length).toBeLessThanOrEqual(2000);
  expect(d.message.allowed_mentions).toEqual({ parse: [] });
  expect(receiverSummary({ url: discord, secret_set: true }).url).toBe('https://discord.com/api/webhooks/[redacted]');

  const telegram = 'https://api.telegram.org/bot1:example/sendMessage?chat_id=-100';
  const t = await post(telegram);
  expect(t.sentTo).toBe('https://api.telegram.org/bot1:example/sendMessage');
  expect(t.message).toMatchObject({ chat_id: '-100', text: expect.stringMatching(/^Example · New incident\nAPI \*delay\*/) });
  expect(t.message.text.length).toBeLessThanOrEqual(4096);
  expect(receiverSummary({ url: telegram, secret_set: true }).url)
    .toBe('https://api.telegram.org/bot[redacted]/sendMessage?chat_id=-100');
  await expect(resolveWebhook('https://api.telegram.org/bot1:example/sendMessage')).rejects.toThrow(/chat_id/);
});

it.each([
  ['incident_created', 'New incident', 'Investigating <!channel>'],
  ['incident_updated', 'Incident updated', ''],
  ['incident_resolved', 'Incident resolved', '🚀'.repeat(3200)],
])('delivers %s to Slack in bounded plain text blocks', async (kind, event, detail) => {
  lookup.mockResolvedValueOnce([{ address: '1.1.1.1', family: 4 }]);
  const write = vi.fn();
  request.mockImplementationOnce((_url, _options, respond) => {
    respond({ statusCode: 200, destroy: vi.fn() });
    return { on: vi.fn(), end: write };
  });
  const receiver = { url: 'https://hooks.slack.com/services/example/only/test', signing_secret: 'test-key' };
  const payload = {
    page: { name: 'Example' },
    incident: { name: 'API delay', status: 'monitoring', impact: 'minor',
      incident_updates: detail ? [{ body: detail }] : [] },
  };
  expect(await sendWebhook({ ...row, kind, payload }, receiver)).toBeNull();
  const message = JSON.parse(write.mock.calls[0][0]);
  expect(message.text).toBe(event);
  expect(message.blocks).toHaveLength(detail ? 4 : 3);
  expect(message.blocks[1].text).toMatchObject({ type: 'plain_text', text: 'API delay' });
  if (detail) expect(message.blocks[3].text).toMatchObject({
    type: 'plain_text', text: detail.length > 3000 ? '🚀'.repeat(2899) + '…' : detail,
  });
});
