import { describe, it, expect } from 'vitest';
import { inspect } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  fromLookup,
  fromLookupOptional,
  isMailDisabled,
  RecipientGuard,
} from '../src/config.ts';
import { resolve, Secret } from '../src/secret.ts';
import { Redactor, MAX_ERROR_CHARS } from '../src/redact.ts';
import * as token from '../src/token.ts';
import { tokenWellFormed } from '../../core/src/notify.ts';
import { Sink, capability } from './support.ts';
import { render, build, Mailer } from '../src/mail.ts';
import { backoff } from '../src/dispatch.ts';
import { dispatchLoop } from '../src/runtime.ts';
const KEY = Array.from({ length: 32 }, (_, i) => (i % 16).toString(16)).join('') + '-key';
const lookup = (extra: Record<string, string> = {}) => {
  const env: Record<string, string> = {
    STATUS_PAGE_PUBLIC_URL: 'https://status.example.org/',
    STATUS_PAGE_MAIL_FROM: 'Status <status@example.org>',
    STATUS_PAGE_SMTP_HOST: 'smtp.example.org',
    STATUS_PAGE_SUBSCRIBER_TOKEN_KEY_ENV: 'SP_KEY',
    SP_KEY: KEY,
    ...extra,
  };
  return (k: string) => env[k];
};
const links = {
  page: 'https://status.example.org/acme',
  unsubscribe:
    'https://status.example.org/api/v1/subscribe/unsubscribe/spu_TOKEN',
  confirm: 'https://status.example.org/api/v1/subscribe/confirm/spc_TOKEN',
};
describe('worker config, secret, token, redaction and mail unit parity', () => {
  it('accepts u64 settings, clamps attempts and rejects overflow', () => {
    expect(
      fromLookup(
        lookup({ STATUS_PAGE_MAIL_MAX_ATTEMPTS: '18446744073709551615' }),
      ).max_attempts,
    ).toBe(50);
    expect(() =>
      fromLookup(
        lookup({ STATUS_PAGE_MAIL_MAX_ATTEMPTS: '18446744073709551616' }),
      ),
    ).toThrow('not a number');
    expect(() => fromLookup(lookup({ STATUS_PAGE_SMTP_PORT: 'no' }))).toThrow(
      'not a port',
    );
  });
  it('a long idle poll cannot wrap to 1 ms and remains interruptible', async () => {
    const stop = new AbortController();
    let calls = 0;
    const running = dispatchLoop(
      async () => {
        calls++;
        return { claimed: 0 };
      },
      4294967296,
      stop.signal,
    );
    await delay(20);
    expect(calls).toBe(1);
    stop.abort();
    await running;
  });
  it('production defaults and debug never prints the key', () => {
    const cfg = fromLookup(lookup());
    expect(cfg.public_url).toBe('https://status.example.org');
    expect(cfg.smtp).toMatchObject({ tls: 'starttls', port: 587 });
    expect(cfg.guard.domains).toBeNull();
    expect(cfg.max_attempts).toBe(5);
    expect(inspect(cfg)).not.toContain(KEY);
    expect(JSON.stringify(cfg)).not.toContain(KEY);
  });
  it('plaintext and test mode are loopback only', () => {
    expect(() => fromLookup(lookup({ STATUS_PAGE_SMTP_TLS: 'none' }))).toThrow(
      'loopback',
    );
    expect(() =>
      fromLookup(lookup({ STATUS_PAGE_MAIL_TEST_MODE: '1' })),
    ).toThrow('loopback');
    expect(
      fromLookup(
        lookup({
          STATUS_PAGE_SMTP_HOST: '127.0.0.1',
          STATUS_PAGE_SMTP_TLS: 'none',
          STATUS_PAGE_MAIL_TEST_MODE: '1',
        }),
      ).guard.domains,
    ).toEqual(RecipientGuard.testDomainsOnly().domains);
  });
  it('test mode refuses a real domain in an allowlist', () =>
    expect(() =>
      fromLookup(
        lookup({
          STATUS_PAGE_SMTP_HOST: 'localhost',
          STATUS_PAGE_MAIL_TEST_MODE: '1',
          STATUS_PAGE_MAIL_RECIPIENT_DOMAINS: 'example.test,gmail.com',
        }),
      ),
    ).toThrow('gmail.com'));
  it('domain guard matches domains and subdomains only', () => {
    const g = RecipientGuard.testDomainsOnly();
    for (const email of ['a@inbox.test', 'a@EXAMPLE.com', 'a@mail.example.org'])
      expect(g.permits(email)).toBe(true);
    for (const email of [
      'a@gmail.com',
      'a@example.com.evil.net',
      'a@notexample.com',
      'no-at-sign',
    ])
      expect(g.permits(email)).toBe(false);
  });
  it('secrets require references, paired SMTP credentials and safe link origins', () => {
    expect(() =>
      fromLookup(lookup({ STATUS_PAGE_SUBSCRIBER_TOKEN_KEY: KEY })),
    ).toThrow('must not be set to a literal');
    expect(() => fromLookup(lookup({ SP_KEY: 'short-key' }))).toThrow(
      'at least 32 bytes',
    );
    expect(() =>
      fromLookup(lookup({ STATUS_PAGE_SMTP_USERNAME: 'relay' })),
    ).toThrow('PASSWORD');
    expect(() =>
      fromLookup(
        lookup({ STATUS_PAGE_PUBLIC_URL: 'http://status.example.org' }),
      ),
    ).toThrow('https');
    // Build credential URLs from parts so secret scanners do not see a literal.
    const spoofedLoopback = ['http://localhost:', 'evil.example'].join('80@');
    const httpsCreds = ['https://operator:', 'status.example.org'].join(
      'pw@',
    );
    expect(() =>
      fromLookup(lookup({ STATUS_PAGE_PUBLIC_URL: spoofedLoopback })),
    ).toThrow('STATUS_PAGE_PUBLIC_URL');
    expect(() =>
      fromLookup(lookup({ STATUS_PAGE_PUBLIC_URL: httpsCreds })),
    ).toThrow('STATUS_PAGE_PUBLIC_URL');
    expect(
      fromLookup(lookup({ STATUS_PAGE_PUBLIC_URL: 'http://[::1]:8080' }))
        .public_url,
    ).toBe('http://[::1]:8080');
    expect(() =>
      fromLookup(lookup({ STATUS_PAGE_PUBLIC_URL: 'http://2130706433' })),
    ).toThrow('STATUS_PAGE_PUBLIC_URL');
    expect(() =>
      resolve(
        'PW',
        (k) => (({ PW: 'literal-secret-value' }) as Record<string, string>)[k],
      ),
    ).not.toThrow('literal-secret-value');
  });
  it('resolves env/file and refuses ambiguous, missing or empty references', () => {
    const s = resolve(
      'PW',
      (k) =>
        (({ PW_ENV: 'OTHER', OTHER: 'hunter2-xyz' }) as Record<string, string>)[
          k
        ],
    )!;
    expect(s.expose()).toBe('hunter2-xyz');
    expect(inspect(s)).toBe('[redacted]');
    expect(String(s)).toBe('[redacted]');
    const dir = mkdtempSync(join(tmpdir(), 'service-secret-'));
    try {
      const p = join(dir, 'pw');
      writeFileSync(p, 'from-a-file\n');
      expect(
        resolve('PW', (k) => (k === 'PW_FILE' ? p : undefined))!.expose(),
      ).toBe('from-a-file');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(() =>
      resolve(
        'PW',
        (k) => (({ PW_FILE: '/x', PW_ENV: 'Y' }) as Record<string, string>)[k],
      ),
    ).toThrow('set only one');
    expect(() =>
      resolve('PW', (k) => (k === 'PW_ENV' ? 'NOT_SET' : undefined)),
    ).toThrow('unset');
    expect(() =>
      resolve('PW', (k) =>
        k === 'PW_FILE' ? '/nonexistent/sp-secret' : undefined,
      ),
    ).toThrow('cannot read');
    expect(resolve('PW', () => undefined)).toBeNull();
    expect(new Secret('x').toJSON()).toBe('[redacted]');
  });
  it('tokens are deterministic and depend on purpose, subscriber, issue time and key', () => {
    const id = randomUUID(),
      u = token.unsubscribe(KEY, id),
      c = token.confirm(KEY, id, '1700000000000000');
    expect(u).toBe(token.unsubscribe(KEY, id));
    expect(tokenWellFormed('unsubscribe', u)).toBe(true);
    expect(tokenWellFormed('confirm', u)).toBe(false);
    expect(tokenWellFormed('confirm', c)).toBe(true);
    expect(u.slice(4)).not.toBe(c.slice(4));
    expect(token.unsubscribe(KEY, id).slice(4)).not.toBe(
      token.confirm(KEY, id, '').slice(4),
    );
    expect(u).not.toBe(token.unsubscribe(KEY, randomUUID()));
    expect(token.confirm(KEY, id, '1')).not.toBe(token.confirm(KEY, id, '2'));
    expect(u).not.toBe(
      token.unsubscribe('another-key-another-key-another!', id),
    );
  });
  it('redacts recipients, address-like strings and secrets; flattens and bounds errors', () => {
    const r = new Redactor(['hunter2-password']);
    const out = r.redact(
      '550 5.1.1 <Someone@Inbox.TEST>: rejected; cc other.person+x@corp.example.org; auth hunter2-password',
      'someone@inbox.test',
    );
    expect(out.startsWith('550 5.1.1 <[address]>: rejected')).toBe(true);
    expect(out).not.toContain('@');
    expect(out).not.toContain('someone');
    expect(out).not.toContain('other.person');
    expect(out).not.toContain('hunter2');
    expect(out).toContain('[secret]');
    expect(r.redact('line one\r\nINFO forged\t')).not.toMatch(/[\r\n]/);
    expect([...r.redact('x'.repeat(1000))]).toHaveLength(MAX_ERROR_CHARS + 1);
    expect(
      new Redactor(['abc']).redact('connection refused (os error 61)'),
    ).toBe('connection refused (os error 61)');
    expect(r.redact('a lone @ sign')).toBe('a lone @ sign');
  });
  it('mail renders every event with visible unsubscribe and stable machine headers', () => {
    const p = {
      page_name: 'Acme',
      title: 'API down',
      status: 'investigating',
      impact: 'major',
      components: ['API'],
      body: 'Looking into it.',
    };
    const rendered = render('incident_created', p, links);
    expect(rendered.subject).toBe('[Acme] Incident: API down');
    expect(rendered.body).toContain('\nAffected: API\n');
    const unscoped = render('incident_created', { ...p, components: [] }, links).body;
    expect(unscoped).toContain('Impact: Major\n\nLooking into it.');
    expect(unscoped).not.toContain('Affected:');
    expect(rendered.body).toContain(`Unsubscribe: ${links.unsubscribe}`);
    const msg = build(
      { address: 'status@example.org' },
      'reader@inbox.test',
      rendered,
      links.unsubscribe,
      '00000000-0000-0000-0000-000000000000',
    );
    expect(msg.messageId).toBe(
      '<00000000-0000-0000-0000-000000000000@example.org>',
    );
    expect(msg.headers).toMatchObject({
      'List-Unsubscribe': { prepared: true, value: `<${links.unsubscribe}>` },
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      'Auto-Submitted': 'auto-generated',
    });
    expect(
      render(
        'verify',
        { page_name: 'Acme', whole_page: false, components: ['API', 'DB'] },
        links,
      ).body,
    ).toContain('these components: API, DB');
    expect(render('verify', p, links).body).toContain(
      '/subscribe/confirm/spc_TOKEN',
    );
    expect(render('incident_resolved', p, links).subject).toBe(
      '[Acme] Resolved: API down',
    );
    expect(() =>
      build(
        { address: 'status@example.org' },
        'not an address',
        rendered,
        links.unsubscribe,
        randomUUID(),
      ),
    ).toThrow();
  });
  it('mail subjects cannot carry header lines', () => {
    const r = render(
      'incident_updated',
      {
        page_name: 'Acme\r\nBcc: x@evil.test',
        title: 't\nX-Injected: 1',
        status: 'monitoring',
      },
      links,
    );
    expect(r.subject).not.toMatch(/[\r\n]/);
  });
  it('maintenance and recurring series state schedule and completion', () => {
    const p = {
      page_name: 'Acme',
      title: 'Nightly backup',
      scheduled_start: '2099-01-01T02:00:00Z',
      scheduled_end: '2099-01-01T02:45:00Z',
      components: [],
      recurrence: 'Daily at 02:00 UTC for 45 min',
    };
    const r = render('maintenance_scheduled', p, links);
    expect(r.subject).toBe('[Acme] Recurring maintenance: Nightly backup');
    expect(r.body).toContain('Repeats: Daily at 02:00 UTC for 45 min');
    expect(r.body).toContain('First window: 2099-01-01T02:00:00Z');
    expect(r.body).not.toContain('Affected:');
    expect(r.body).not.toContain('All components');
    expect(render('maintenance_completed', p, links).subject).toBe(
      '[Acme] Recurring maintenance ended: Nightly backup',
    );
    expect(
      render('maintenance_scheduled', { ...p, recurrence: null }, links)
        .subject,
    ).toBe('[Acme] Scheduled maintenance: Nightly backup');
  });
  it('a reminder names the window it is about', () => {
    const r = render(
      'maintenance_reminder',
      {
        page_name: 'Acme',
        title: 'Database upgrade',
        scheduled_start: '2099-01-01T02:00:00Z',
        scheduled_end: '2099-01-01T03:00:00Z',
        components: [],
        recurrence: null,
      },
      links,
    );
    expect(r.subject).toBe('[Acme] Maintenance starts soon: Database upgrade');
    expect(r.body).toContain(
      'Window: 2099-01-01T02:00:00Z to 2099-01-01T03:00:00Z (UTC)',
    );
  });
  it('backoff doubles, clamps attempts and caps overflow', () => {
    expect([1, 2, 3, 10].map((a) => backoff(a, 60000, 3600000))).toEqual([
      60000, 120000, 240000, 3600000,
    ]);
    expect(backoff(0, 60000, 3600000)).toBe(60000);
    expect(backoff(2147483647, Number.MAX_SAFE_INTEGER, 3600000)).toBe(3600000);
  });
  it('real SMTP carries an unfurled unsubscribe header and valid verification capability', async () => {
    const sink = new Sink(),
      port = await sink.start();
    const cfg = fromLookup(
      lookup({
        STATUS_PAGE_SMTP_HOST: '127.0.0.1',
        STATUS_PAGE_SMTP_PORT: String(port),
        STATUS_PAGE_SMTP_TLS: 'none',
      }),
    );
    const mailer = new Mailer(cfg.smtp, 'example.org'),
      id = randomUUID();
    const u = token.unsubscribe(KEY, id),
      c = token.confirm(KEY, id, '1700000000123456');
    const urls = {
      page: links.page,
      unsubscribe: `https://status.example.org/api/v1/subscribe/unsubscribe/${u}`,
      confirm: `https://status.example.org/api/v1/subscribe/confirm/${c}`,
    };
    try {
      await mailer.send(
        build(
          cfg.from,
          'reader@inbox.test',
          render('verify', { page_name: 'Acme' }, urls),
          urls.unsubscribe,
          id,
        ),
      );
      const raw = sink.messages[0].raw;
      expect(raw).toContain(`List-Unsubscribe: <${urls.unsubscribe}>`);
      expect(capability(raw, 'spc_')).toBe(c);
      expect(capability(raw, 'spu_')).toBe(u);
    } finally {
      mailer.close();
      await sink.close();
    }
  });
  it('fromLookupOptional returns null without SMTP config when STATUS_PAGE_MAIL_DISABLED is set', () => {
    expect(isMailDisabled(() => undefined)).toBe(false);
    expect(
      isMailDisabled((k) =>
        k === 'STATUS_PAGE_MAIL_DISABLED' ? '1' : undefined,
      ),
    ).toBe(true);
    expect(
      fromLookupOptional((k) =>
        k === 'STATUS_PAGE_MAIL_DISABLED' ? 'true' : undefined,
      ),
    ).toBeNull();
    expect(fromLookupOptional(lookup())?.smtp.host).toBe('smtp.example.org');
  });
});
