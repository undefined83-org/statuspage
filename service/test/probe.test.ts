import { afterAll, describe, it, expect } from 'vitest';
import { createServer as httpServer } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { createServer as tlsServer } from 'node:tls';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import * as http from '../src/probe/http.ts';
import * as tcp from '../src/probe/tcp.ts';
import * as tls from '../src/probe/tls.ts';
import * as dns from '../src/probe/dns.ts';
import { isRefusedAddress } from '../../core/src/probe_target.ts';
import { err } from '../src/probe/result.ts';
import { CONFIRM_BUDGET, millis, run } from '../src/probe/index.ts';
const servers: {
  close: (callback: () => void) => unknown;
  closeAllConnections?: () => void;
}[] = [];
afterAll(async () => {
  for (const s of servers) {
    s.closeAllConnections?.();
    await new Promise<void>((r) => s.close(r));
  }
});
async function serve(
  code: number,
  body = 'ok',
  headers: Record<string, string> = {},
) {
  const server = httpServer((req, res) => {
    expect(req.headers['user-agent']).toBe('status-page-prober/0.1');
    res.writeHead(code, headers).end(body);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}
describe('prober probe parity', () => {
  it.each([200, 204, 301, 399, 429])('default up for %i', async (code) => {
    const r = await http.probe({ url: await serve(code) }, 2000);
    expect(r.status).toBe('operational');
    expect(r.latency_ms).not.toBeNull();
  });
  it('down on status failure, no redirects; explicit allowlist wins', async () => {
    const url = await serve(401);
    expect((await http.probe({ url }, 2000)).status).toBe('major_outage');
    expect((await http.probe({ url, expect_status: 401 }, 2000)).status).toBe(
      'operational',
    );
    expect(
      (
        await http.probe(
          { url, expect_status: 200, expect_status_in: [401] },
          2000,
        )
      ).status,
    ).toBe('operational');
    expect(
      (
        await http.probe(
          { url, expect_status: 401, expect_status_in: [] },
          2000,
        )
      ).status,
    ).toBe('major_outage');
    const redirect = await serve(302, '', { location: 'http://127.0.0.1:1/' });
    expect((await http.probe({ url: redirect }, 2000)).status).toBe(
      'operational',
    );
  });
  it('legacy body substring and declarative body substring', async () => {
    const url = await serve(200, 'hello world');
    expect(
      (await http.probe({ url, body_contains: 'world' }, 2000)).status,
    ).toBe('operational');
    expect(
      (await http.probe({ url, body_contains: 'missing' }, 2000)).status,
    ).toBe('major_outage');
    const huge = httpServer((_req, res) => {
      res.writeHead(200);
      const chunk = Buffer.alloc(64 * 1024, 'a');
      let written = 0;
      const push = () => {
        while (written <= http.MAX_BODY_BYTES + 256 * 1024 && !res.destroyed) {
          written += chunk.length;
          if (!res.write(chunk)) {
            res.once('drain', push);
            return;
          }
        }
        res.end();
      };
      push();
    });
    servers.push(huge);
    await new Promise<void>((r) => huge.listen(0, '127.0.0.1', r));
    const bounded = await http.probe(
      {
        url: `http://127.0.0.1:${(huge.address() as AddressInfo).port}/`,
        body_contains: 'needle',
      },
      2000,
    );
    expect(bounded).toMatchObject({
      status: 'major_outage',
      detail: { http_status: 200, reason: 'response body too large' },
    });
    expect(
      (
        await http.probe(
          { url, assertion: { kind: 'body_contains', value: 'world' } },
          2000,
        )
      ).status,
    ).toBe('operational');
    expect(
      (
        await http.probe(
          {
            url,
            assertion: {
              kind: 'body_contains',
              value: 'missing',
              on_mismatch: 'degraded',
            },
          },
          2000,
        )
      ).status,
    ).toBe('degraded');
  });
  it.each([
    ['{"status":"ok"}', 'operational'],
    ['{"status":"down"}', 'major_outage'],
    ['{"status":true}', 'major_outage'],
    ['{}', 'major_outage'],
    ['not-json', 'major_outage'],
  ])('JSON equality %s', async (body, status) => {
    const r = await http.probe(
      {
        url: await serve(200, body),
        expect_status: 200,
        assertion: {
          kind: 'json_equals',
          path: ['status'],
          value: 'ok',
          on_mismatch: 'major_outage',
          on_invalid: 'major_outage',
        },
      },
      2000,
    );
    expect(r.status).toBe(status);
  });
  it.each([
    ['none', 'operational'],
    ['minor', 'degraded'],
    ['major', 'major_outage'],
    ['critical', 'major_outage'],
    ['unknown', 'degraded'],
  ])('deterministic JSON mapping %s', async (indicator, status) => {
    expect(
      (
        await http.probe(
          {
            url: await serve(200, JSON.stringify({ status: { indicator } })),
            assertion: {
              kind: 'json_string_status',
              path: ['status', 'indicator'],
              statuses: {
                none: 'operational',
                minor: 'degraded',
                major: 'major_outage',
                critical: 'major_outage',
              },
              on_unknown: 'degraded',
              on_invalid: 'major_outage',
            },
          },
          2000,
        )
      ).status,
    ).toBe(status);
  });
  it('contabo_status_page reads the served page; a fetch failure is down', async () => {
    const page = readFileSync(
      new URL('../../core/test/fixtures/contabo-status-2026-11-21.html', import.meta.url),
      'utf8',
    );
    const assertion = {
      kind: 'contabo_status_page',
      region_terms: ['EU'],
      other_region_terms: ['Singapore', 'US'],
    };
    const url = await serve(200, page);
    const r = await http.probe({ url, expect_status: 200, assertion }, 2000);
    // The verdict depends on the clock; the served page must parse either way.
    expect(r.detail).toMatchObject({ assertion: 'contabo_status_page', running: [] });
    expect(r.detail.reason).not.toBe('unrecognised status page');
    const old = http.evaluateAssertion(http.parseAssertion(assertion), page, 5, 200, Date.parse('2026-11-22T00:00:00Z'));
    expect(old.status).toBe('operational');
    const parsed = http.parseAssertion(assertion);
    const fresh = http.evaluateAssertion(parsed, page, 5, 200, Date.parse('2026-11-21T02:25:00Z'));
    expect(fresh.status).toBe('degraded');
    expect(fresh.detail).toMatchObject({ reason: 'recent interruption', interruptions: [{ id: '223' }] });
    expect(
      (await http.probe({ url: await serve(503, page), expect_status: 200, assertion }, 2000)).status,
    ).toBe('major_outage');
    // Headers arrive, then the body stalls: the page was not fetched.
    const stall = httpServer((_req, res) => {
      res.writeHead(200);
      res.write('<html>');
    });
    servers.push(stall);
    await new Promise<void>((r) => stall.listen(0, '127.0.0.1', r));
    const stalled = await http.probe(
      { url: `http://127.0.0.1:${(stall.address() as AddressInfo).port}/`, expect_status: 200, assertion },
      300,
    );
    expect(stalled).toMatchObject({ status: 'major_outage', detail: { reason: 'body read failed' } });
  });
  it('invalid JSON mapping, missing paths, unknown fields and invalid shapes fail safely', async () => {
    const url = await serve(200, 'not-json');
    expect(
      (
        await http.probe(
          {
            url,
            assertion: {
              kind: 'json_string_status',
              path: ['status'],
              statuses: { none: 'operational' },
            },
          },
          2000,
        )
      ).status,
    ).toBe('major_outage');
    for (const assertion of [
      { kind: 'body_contains', value: '' },
      { kind: 'json_equals', path: [], value: 'ok' },
      { kind: 'json_string_status', path: ['x'], statuses: {} },
      { kind: 'body_contains', value: 'ok', eval: 'return true' },
    ]) {
      const r = await http.probe({ url, assertion }, 2000);
      expect(r.status).toBe('major_outage');
      expect(r.detail.error).toContain('bad http assertion');
    }
  });
  it('connection refusal and timeout are down', async () => {
    const server = tcpServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((r) => server.close(() => r()));
    expect(
      (await http.probe({ url: `http://127.0.0.1:${port}/` }, 100)).detail
        .error,
    ).toBe('http connect failed');
    const slow = httpServer(() => {});
    servers.push(slow);
    await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
    expect(
      (
        await http.probe(
          { url: `http://127.0.0.1:${(slow.address() as AddressInfo).port}/` },
          20,
        )
      ).detail.error,
    ).toBe('http timeout');
  });
  it('body timeout after 200 headers is down and retried even when assertions map mismatches to degraded', async () => {
    let attempts = 0;
    const stall = httpServer((_req, res) => {
      attempts++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"status":');
    });
    servers.push(stall);
    await new Promise<void>((r) => stall.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(stall.address() as AddressInfo).port}/`;
    const jsonResult = await http.probe(
      {
        url,
        assertion: {
          kind: 'json_equals',
          path: ['status'],
          value: 'ok',
          on_invalid: 'degraded',
        },
      },
      100,
    );
    expect(jsonResult).toMatchObject({
      status: 'major_outage',
      latency_ms: null,
      detail: { http_status: 200, reason: 'body read failed' },
    });
    attempts = 0;
    const retried = await run(
      'http',
      {
        url,
        assertion: {
          kind: 'body_contains',
          value: 'ok',
          on_mismatch: 'degraded',
        },
      },
      100,
      [10],
    );
    expect(retried.status).toBe('major_outage');
    expect(attempts).toBe(2);
  });
  it('TCP opens a listener and refuses a closed port or invalid config', async () => {
    const server = tcpServer((s) => s.end());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    expect(await tcp.probe({ host: '127.0.0.1', port }, 2000)).toMatchObject({
      status: 'operational',
      detail: { host: '127.0.0.1', port },
    });
    await new Promise<void>((r) => server.close(() => r()));
    expect((await tcp.probe({ host: '127.0.0.1', port }, 100)).status).toBe(
      'major_outage',
    );
    expect((await tcp.probe({ host: 'x' }, 100)).status).toBe('major_outage');
  });
  it('TCP and TLS reject empty, blank, NUL-containing hosts and port 0 instead of probing localhost or throwing', async () => {
    const server = tcpServer((s) => s.end());
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    for (const config of [
      { host: '', port },
      { host: '   ', port },
      { host: 'example.com\0', port },
      { host: '127.0.0.1', port: 0 },
    ]) {
      expect(await tcp.probe(config, 500)).toEqual(err('bad tcp config'));
      expect(await tls.probe(config, 500)).toEqual(err('bad tls config'));
    }
  });
  it.each([
    [30, 'operational'],
    [14, 'operational'],
    [13, 'degraded'],
    [7, 'degraded'],
    [3, 'major_outage'],
    [-1, 'major_outage'],
  ])('TLS expiry boundary %i', (days, status) => {
    expect(
      tls.mapExpiry(1, 1700000000 + Number(days) * 86400, 1700000000).status,
    ).toBe(status);
  });
  it('reads an actual self-signed certificate through TLS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'service-tls-'));
    try {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          join(dir, 'key'),
          '-out',
          join(dir, 'cert'),
          '-days',
          '30',
          '-subj',
          '/CN=localhost',
        ],
        { stdio: 'ignore' },
      );
      const server = tlsServer(
        {
          key: readFileSync(join(dir, 'key')),
          cert: readFileSync(join(dir, 'cert')),
        },
        (s) => s.end(),
      );
      server.on('tlsClientError', () => {});
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const r = await tls.probe(
        { host: '127.0.0.1', port: (server.address() as AddressInfo).port },
        2000,
      );
      expect(r.status).toBe('operational');
      expect(r.detail.days_left).toBeGreaterThanOrEqual(29);
      await new Promise<void>((r) => server.close(() => r()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('DNS assertion intersection and record selection match Rust', () => {
    const a = ['1.2.3.4', '5.6.7.8'];
    expect(dns.assertionHit(['5.6.7.8'], a)).toBe(true);
    expect(dns.assertionHit(['9.9.9.9', '1.2.3.4'], a)).toBe(true);
    expect(dns.assertionHit(['9.9.9.9'], a)).toBe(false);
    expect(dns.assertionHit(['1.2.3.4'], [])).toBe(false);
    expect(dns.ipStrategy('A')).toBe('A');
    expect(dns.ipStrategy('a')).toBe('A');
    expect(dns.ipStrategy('AAAA')).toBe('AAAA');
    expect(dns.ipStrategy()).toBe('both');
    expect(() => dns.ipStrategy('MX')).toThrow();
  });
  it('retries only hard-down results and attributes kind', async () => {
    let count = 0;
    const server = httpServer((_, res) => {
      count++;
      res.writeHead(count === 1 ? 503 : 200).end('ok');
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    expect(
      await run(
        'http',
        { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` },
        1000,
        [1],
      ),
    ).toMatchObject({ status: 'operational', detail: { kind: 'http' } });
    expect(count).toBe(2);
    expect(millis(2147483648)).toBe(2147483647);
  });
  it('refuses link-local, metadata and unusable addresses, and keeps private ones', async () => {
    for (const address of [
      '169.254.169.254',
      '::ffff:169.254.169.254',
      '::169.254.169.254',
      '64:ff9b::a9fe:a9fe',
      'fe80::1',
      'fd00:ec2::254',
      '0.0.0.0',
      '::',
      '224.0.0.1',
      'ff02::1',
      '255.255.255.255',
    ])
      expect(isRefusedAddress(address), address).toBe(true);
    for (const address of ['127.0.0.1', '::1', '10.1.2.3', 'fd00::1', '1.1.1.1', '2606:4700::1111'])
      expect(isRefusedAddress(address), address).toBe(false);
    expect(await http.probe({ url: 'http://169.254.169.254/' }, 2000)).toEqual(
      err('http target not allowed'),
    );
    expect(await http.probe({ url: 'http://[::ffff:a9fe:a9fe]/' }, 2000)).toEqual(
      err('http target not allowed'),
    );
    expect(await tcp.probe({ host: '169.254.169.254', port: 80 }, 2000)).toEqual(
      err('tcp target not allowed'),
    );
    expect(await tls.probe({ host: 'fe80::1' }, 2000)).toEqual(err('tls target not allowed'));
    // Not an address to isIP, but the resolver reads it as 169.254.169.254.
    expect(await tcp.probe({ host: '2852039166', port: 80 }, 2000)).toEqual(
      err('tcp connect failed: target address is not allowed'),
    );
  });
  it('waits between repeats, reports a lasting outage and stays inside the claim', async () => {
    let count = 0;
    const server = httpServer((_, res) => {
      count++;
      res.writeHead(503).end();
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const config = {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    };
    const started = performance.now();
    const down = await run('http', config, 1000, [20, 60]);
    expect(down.status).toBe('major_outage');
    expect(count).toBe(3);
    expect(performance.now() - started).toBeGreaterThanOrEqual(75);

    count = 0;
    await run('http', config, CONFIRM_BUDGET, [20, 60]);
    expect(count).toBe(1);
  });
  it('default DNS uses the host resolver and honors an A-only assertion', async () => {
    const result = await dns.probe(
      { host: 'localhost', record: 'A', expect: ['127.0.0.1'] },
      2000,
    );
    expect(result.status).toBe('operational');
    expect(result.detail.resolved).toContain('127.0.0.1');
    expect(
      (result.detail.resolved as string[]).every(
        (address) => !address.includes(':'),
      ),
    ).toBe(true);
    expect(
      (
        await dns.probe(
          { host: 'localhost', record: 'A', expect: ['192.0.2.1'] },
          2000,
        )
      ).status,
    ).toBe('major_outage');
    expect(
      (await dns.probe({ host: 'localhost', nameserver: 'not-an-ip' }, 2000))
        .detail.error,
    ).toContain('bad dns nameserver');
  });
});
