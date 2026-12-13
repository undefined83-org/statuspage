import { installJobs } from '../src/jobs.ts';
import { it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { harness, page, component, source, KEY } from './support.ts';
import { subscribe } from '../../core/src/notify.ts';
it('the service command probes, mails, answers health and drains on SIGTERM', async () => {
  const h = await harness();
  // The deploy's migrate step installs the job schema before the service starts.
  await installJobs(h.db.options.connectionString!);
  const p = await page(h.db),
    c = await component(h.db, p.id),
    s = await source(h.db, p.id, c);
  const endpoint = createServer((_, res) => res.end('healthy'));
  await new Promise<void>((r) => endpoint.listen(0, '127.0.0.1', r));
  await h.db.query('UPDATE status_sources SET config=$2 WHERE id=$1', [
    s,
    { url: `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/` },
  ]);
  await subscribe(h.db, p.slug, 'runtime@inbox.test');
  const reservation = createServer();
  await new Promise<void>((r) => reservation.listen(0, '127.0.0.1', r));
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((r) => reservation.close(() => r()));
  const child = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      fileURLToPath(new URL('../src/entrypoint.ts', import.meta.url)),
      'service',
    ],
    {
      env: {
        PATH: process.env.PATH,
        DATABASE_URL: h.db.options.connectionString,
        STATUS_PAGE_PUBLIC_URL: 'https://status.example.test',
        STATUS_PAGE_MAIL_FROM: 'Status <status@example.test>',
        STATUS_PAGE_SMTP_HOST: '127.0.0.1',
        STATUS_PAGE_SMTP_PORT: String(h.cfg.smtp.port),
        STATUS_PAGE_SMTP_TLS: 'none',
        STATUS_PAGE_MAIL_TEST_MODE: '1',
        STATUS_PAGE_MAIL_POLL_SECONDS: '1',
        STATUS_PAGE_SUBSCRIBER_TOKEN_KEY_ENV: 'RUNTIME_KEY',
        RUNTIME_KEY: KEY,
        STATUS_PAGE_SERVICE_HEALTH_PORT: String(port),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let logs = '';
  child.stdout!.on('data', (b) => (logs += b));
  child.stderr!.on('data', (b) => (logs += b));
  const exit = once(child, 'exit');
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try {
        ready = (
          await fetch(`http://127.0.0.1:${port}/healthz`, {
            signal: AbortSignal.timeout(200),
          })
        ).ok;
      } catch {}
      if (ready) break;
      if (child.exitCode !== null)
        throw new Error(`service exited early: ${logs}`);
      await delay(30);
    }
    expect(ready, logs).toBe(true);
    expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/missing`)).status).toBe(404);
    // status-page#47: readiness fails while the newest migration is missing.
    const newest = (await h.db.query('DELETE FROM _sqlx_migrations WHERE version = (SELECT max(version) FROM _sqlx_migrations) RETURNING *')).rows[0];
    expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(503);
    expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
    await h.db.query('INSERT INTO _sqlx_migrations VALUES ($1,$2,$3,$4,$5,$6)', [newest.version, newest.description, newest.installed_on, newest.success, newest.checksum, newest.execution_time]);
    expect((await fetch(`http://127.0.0.1:${port}/readyz`)).status).toBe(200);
    let status = 'unknown';
    for (let i = 0; i < 100; i++) {
      status = (
        await h.db.query('SELECT status FROM components WHERE id=$1', [c])
      ).rows[0].status;
      if (status === 'operational' && h.sink.messages.length === 1) break;
      await delay(30);
    }
    expect(status, logs).toBe('operational');
    expect(h.sink.messages.map((m) => m.to)).toEqual(['runtime@inbox.test']);
    child.kill('SIGTERM');
    expect((await exit)[0], logs).toBe(0);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await exit;
    }
    endpoint.closeAllConnections();
    await new Promise<void>((r) => endpoint.close(() => r()));
    await h.close();
  }
});
