import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Socket } from 'node:net';
import { createPool } from '../../core/src/db.ts';
import { run_migrations } from '../../core/src/migrate.ts';
import { fromLookup } from '../src/config.ts';
import { Dispatcher } from '../src/dispatch.ts';
import * as notify from '../../core/src/notify.ts';
export const KEY = 'status-page-19-test-key-0123456789abcdef';
export class Sink {
  readonly messages: { to: string; raw: string }[] = [];
  readonly attempts: string[] = [];
  readonly reject = new Map<string, number>();
  readonly sockets = new Set<Socket>();
  server = createServer((socket) => {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    socket.write('220 local.test ESMTP\r\n');
    let buffer = '',
      data = false,
      raw: string[] = [],
      to = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (data) {
          if (line === '.') {
            data = false;
            this.messages.push({ to, raw: raw.join('\r\n') });
            socket.write('250 accepted\r\n');
          } else raw.push(line.startsWith('..') ? line.slice(1) : line);
        } else if (/^(EHLO|HELO)/i.test(line))
          socket.write('250-local.test\r\n250 8BITMIME\r\n');
        else if (/^MAIL FROM:/i.test(line)) {
          raw = [];
          socket.write('250 ok\r\n');
        } else if (/^RCPT TO:/i.test(line)) {
          to = /<([^>]+)>/.exec(line)?.[1] ?? '';
          this.attempts.push(to);
          const reject = this.reject.get(to);
          socket.write(
            reject
              ? `${reject} <${to}> rejected; auth ${KEY}\r\n`
              : '250 ok\r\n',
          );
        } else if (line === 'DATA') {
          data = true;
          socket.write('354 end with dot\r\n');
        } else if (line === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
  async start(): Promise<number> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    return (this.server.address() as AddressInfo).port;
  }
  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}
export async function database(migrate = true) {
  const base = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!base)
    throw new Error(
      'TEST_DATABASE_URL or DATABASE_URL must point to disposable Postgres 16 (CREATE DATABASE required)',
    );
  const admin = createPool(base),
    name = `service_${randomUUID().replaceAll('-', '')}`;
  const version = Number(
    (await admin.query('SHOW server_version_num')).rows[0].server_version_num,
  );
  if (version < 160000 || version >= 170000) {
    await admin.end();
    throw new Error(`Postgres 16 required; found ${version}`);
  }
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(base);
  url.pathname = `/${name}`;
  const db = createPool(url.href);
  const close = async (): Promise<void> => {
    await db.end();
    try {
      // pg.Pool.end() can resolve before the server receives every socket's
      // Terminate frame. FORCE would kill these closing clients and emit a
      // spurious unhandled 57P01 in the test process. Wait for normal close.
      for (let attempt = 0; ; attempt++) {
        try {
          await admin.query(`DROP DATABASE ${name}`);
          break;
        } catch (error) {
          if ((error as { code?: string }).code !== '55006' || attempt >= 50)
            throw error;
          await delay(20);
        }
      }
    } finally {
      await admin.end();
    }
  };
  try {
    if (migrate) await run_migrations(db);
  } catch (e) {
    await close();
    throw e;
  }
  return { db, close };
}
export async function harness(maxAttempts = 3) {
  const pg = await database(),
    sink = new Sink(),
    port = await sink.start();
  const env: Record<string, string> = {
    STATUS_PAGE_PUBLIC_URL: 'https://status.example.test',
    STATUS_PAGE_MAIL_FROM: 'Status <status@example.test>',
    STATUS_PAGE_SMTP_HOST: '127.0.0.1',
    STATUS_PAGE_SMTP_PORT: String(port),
    STATUS_PAGE_SMTP_TLS: 'none',
    STATUS_PAGE_SUBSCRIBER_TOKEN_KEY_ENV: 'SP_KEY',
    SP_KEY: KEY,
    STATUS_PAGE_MAIL_TEST_MODE: '1',
    STATUS_PAGE_MAIL_MAX_ATTEMPTS: String(maxAttempts),
  };
  const cfg = fromLookup((k) => env[k]);
  cfg.backoff_base = 0;
  const worker = new Dispatcher(pg.db, cfg);
  return {
    ...pg,
    sink,
    worker,
    cfg,
    close: async () => {
      worker.mail?.mailer.close();
      await sink.close();
      await pg.close();
    },
  };
}
export async function page(
  db: ReturnType<typeof createPool>,
  slug = randomUUID(),
) {
  return (
    await db.query(
      'INSERT INTO pages (slug,name) VALUES ($1, $1) RETURNING id,slug',
      [slug],
    )
  ).rows[0] as { id: string; slug: string };
}
export async function component(
  db: ReturnType<typeof createPool>,
  pageId: string,
  name = 'API',
) {
  return (
    await db.query(
      'INSERT INTO components (page_id,name) VALUES ($1,$2) RETURNING id',
      [pageId, name],
    )
  ).rows[0].id as string;
}
export async function source(
  db: ReturnType<typeof createPool>,
  pageId: string,
  componentId: string,
) {
  return (
    await db.query(
      "INSERT INTO status_sources (page_id,component_id,kind,config) VALUES ($1,$2,'http','{}') RETURNING id",
      [pageId, componentId],
    )
  ).rows[0].id as string;
}
export async function record(
  db: ReturnType<typeof createPool>,
  pageId: string,
  componentId: string,
  sourceId: string,
  status: string,
) {
  await db.query(
    'INSERT INTO component_checks_history (page_id,component_id,source_id,status) VALUES ($1,$2,$3,$4)',
    [pageId, componentId, sourceId, status],
  );
}
export function capability(raw: string, prefix: 'spc_' | 'spu_'): string {
  const token = new RegExp(`${prefix}[A-Za-z0-9_-]{43}`).exec(
    raw.replace(/=\r\n/g, ''),
  )?.[0];
  if (!token) throw new Error('missing capability');
  return token;
}
export async function confirmed(
  h: Awaited<ReturnType<typeof harness>>,
  p: { id: string; slug: string },
  email: string,
  components?: string[],
) {
  await notify.subscribe(h.db, p.slug, email, components);
  await h.worker.runOnce();
  const message = h.sink.messages.findLast((m) => m.to === email)!;
  const c = capability(message.raw, 'spc_'),
    u = capability(message.raw, 'spu_');
  const ids = await notify.confirm(h.db, c);
  if (!ids) throw new Error('confirmation failed');
  return { id: ids[0], c, u };
}
export async function event(
  h: { db: ReturnType<typeof createPool> },
  p: { id: string; slug: string },
  ids: string[] = [],
  eventId = randomUUID(),
  kind: notify.EventKind = 'incident_created',
) {
  const e: notify.Event = {
    page_id: p.id,
    kind,
    event_key: eventId,
    event_id: eventId,
    component_ids: ids,
    payload: {
      page_name: 'Acme',
      page_slug: p.slug,
      title: 'Trouble',
      status: 'investigating',
      impact: 'major',
      components: ids.length ? ['API'] : [],
      body: 'Looking into it.',
    },
  };
  await notify.enqueueEvent(h.db, e);
  return e;
}
