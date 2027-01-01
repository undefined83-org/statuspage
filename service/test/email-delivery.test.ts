import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { tx } from '../../core/src/db.ts';
import * as n from '../../core/src/notify.ts';
import {
  harness,
  page,
  component,
  confirmed,
  event,
  capability,
  KEY,
} from './support.ts';
import { Dispatcher } from '../src/dispatch.ts';
let h: Awaited<ReturnType<typeof harness>>;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h?.close();
});
const latest = async (id: string, kind = 'incident_created') =>
  (
    await h.db.query(
      'SELECT * FROM notification_outbox WHERE subscriber_id=$1 AND kind=$2 ORDER BY created_at DESC',
      [id, kind],
    )
  ).rows[0];
describe('worker/tests/email_delivery.rs — real Postgres and loopback SMTP', () => {
  it('subscribe, verify, then receive with one-click headers and stable Message-ID', async () => {
    const p = await page(h.db);
    expect(await n.subscribe(h.db, p.slug, 'reader@inbox.test')).toBe(
      'verification_queued',
    );
    expect(await h.worker.runOnce()).toMatchObject({ sent: 1 });
    const msg = h.sink.messages[0];
    expect(msg.raw).toContain('Confirm your subscription');
    expect(msg.raw).toContain(
      'List-Unsubscribe-Post: List-Unsubscribe=One-Click',
    );
    expect(msg.raw).toContain('Auto-Submitted: auto-generated');
    const c = capability(msg.raw, 'spc_'),
      u = capability(msg.raw, 'spu_');
    const id = await n.peekConfirm(h.db, c);
    expect(id).toBeTruthy();
    expect(
      (await h.db.query('SELECT state FROM subscribers WHERE id=$1', [id]))
        .rows[0].state,
    ).toBe('pending');
    expect(await n.confirm(h.db, c)).toEqual([id, p.id]);
    expect(await n.confirm(h.db, c)).toBeNull();
    expect(await n.peekUnsubscribe(h.db, u)).toBe(id);
    await event(h, p);
    expect((await h.worker.runOnce()).sent).toBe(1);
    const row = await latest(id!);
    expect(h.sink.messages[1].raw).toContain(
      `Message-ID: <${row.id}@example.test>`,
    );
    expect(h.sink.messages[1].raw).toContain(
      'List-Unsubscribe: <https://status.example.test/api/v1/subscribe/unsubscribe/',
    );
    expect(h.sink.messages[1].raw).toContain('Unsubscribe:');
    expect(row.state).toBe('sent');
    const stored = (
      await h.db.query(
        'SELECT confirm_token_hash,unsubscribe_token_hash FROM subscribers WHERE id=$1',
        [id],
      )
    ).rows[0];
    expect(stored.confirm_token_hash).toBeNull();
    expect(stored.unsubscribe_token_hash).toBe(n.tokenHash(u));
  });
  it('unverified address receives only verification; throttle and reissue replace it', async () => {
    const p = await page(h.db);
    await n.subscribe(h.db, p.slug, 'pending@inbox.test');
    await h.worker.runOnce();
    const old = capability(h.sink.messages[0].raw, 'spc_');
    const id = (
      await h.db.query('SELECT id FROM subscribers WHERE page_id=$1', [p.id])
    ).rows[0].id;
    await event(h, p);
    expect((await h.worker.runOnce()).claimed).toBe(0);
    expect(await n.subscribe(h.db, p.slug, 'pending@inbox.test')).toBe(
      'throttled',
    );
    expect((await h.worker.runOnce()).claimed).toBe(0);
    await h.db.query(
      "UPDATE subscribers SET confirm_issued_at=now()-interval '11 minutes' WHERE id=$1",
      [id],
    );
    expect(await n.subscribe(h.db, p.slug, 'pending@inbox.test')).toBe(
      'verification_queued',
    );
    expect(await n.peekConfirm(h.db, old)).toBeNull();
    await h.worker.runOnce();
    const fresh = capability(h.sink.messages[1].raw, 'spc_');
    expect(fresh).not.toBe(old);
    expect(await n.confirm(h.db, fresh)).toEqual([id, p.id]);
  });
  it('component preferences match any affected component and page-wide events; confirmed preferences stay put', async () => {
    const p = await page(h.db),
      a = await component(h.db, p.id, 'API'),
      b = await component(h.db, p.id, 'DB');
    const whole = await confirmed(h, p, 'whole@inbox.test'),
      api = await confirmed(h, p, 'api@inbox.test', [a]),
      db = await confirmed(h, p, 'db@inbox.test', [b]);
    expect(await n.subscribe(h.db, p.slug, 'api@inbox.test', [b])).toBe(
      'already_confirmed',
    );
    const receive = async (
      ids: string[],
      kind: n.EventKind = 'incident_created',
    ) => {
      const start = h.sink.messages.length;
      await event(h, p, ids, randomUUID(), kind);
      await h.worker.runOnce();
      return h.sink.messages
        .slice(start)
        .map((m) => m.to)
        .sort();
    };
    expect(await receive([a])).toEqual(['api@inbox.test', 'whole@inbox.test']);
    expect(await receive([a, b])).toEqual([
      'api@inbox.test',
      'db@inbox.test',
      'whole@inbox.test',
    ]);
    expect(await receive([])).toEqual([
      'api@inbox.test',
      'db@inbox.test',
      'whole@inbox.test',
    ]);
    expect(await receive([b], 'maintenance_scheduled')).toEqual([
      'db@inbox.test',
      'whole@inbox.test',
    ]);
    expect([whole.id, api.id, db.id]).toHaveLength(3);
    await expect(
      n.subscribe(h.db, p.slug, 'x@inbox.test', [randomUUID()]),
    ).rejects.toMatchObject({ code: 'unknown_component' });
  });
  it('unsubscribe stops pending, failed and already-claimed deliveries immediately and is idempotent', async () => {
    const p = await page(h.db),
      s = await confirmed(h, p, 'reader@inbox.test');
    await event(h, p);
    const claim = await n.claimDue(h.db, 20, 120000);
    expect(await n.peekUnsubscribe(h.db, s.u)).toBe(s.id);
    expect(await n.unsubscribe(h.db, s.u)).toEqual([s.id, p.id]);
    expect(await n.unsubscribe(h.db, s.u)).toEqual([s.id, p.id]);
    const sent = h.sink.messages.length;
    expect((await h.worker.processClaimed(claim)).cancelled).toBe(1);
    expect(h.sink.messages).toHaveLength(sent);
    await event(h, p);
    expect((await h.worker.runOnce()).claimed).toBe(0);
  });
  it('a redispatched event is sent once, even from concurrent enqueues', async () => {
    const p = await page(h.db),
      s = await confirmed(h, p, 'reader@inbox.test'),
      e = await event(h, p);
    expect(await n.enqueueEvent(h.db, e)).toBe(0);
    expect(
      await Promise.all([n.enqueueEvent(h.db, e), n.enqueueEvent(h.db, e)]),
    ).toEqual([0, 0]);
    expect((await h.worker.runOnce()).sent).toBe(1);
    expect((await h.worker.runOnce()).claimed).toBe(0);
    expect(
      (
        await h.db.query(
          "SELECT count(*) FROM notification_outbox WHERE subscriber_id=$1 AND kind='incident_created'",
          [s.id],
        )
      ).rows[0].count,
    ).toBe('1');
  });
  it('retries back off then fail; operator counts, order, retry, cancel and bulk actions preserve budgets', async () => {
    const p = await page(h.db),
      flaky = await confirmed(h, p, 'flaky@inbox.test'),
      bounce = await confirmed(h, p, 'bounce@inbox.test');
    h.sink.reject.set('flaky@inbox.test', 451);
    h.sink.reject.set('bounce@inbox.test', 550);
    await event(h, p);
    h.cfg.backoff_base = 60000;
    expect(await h.worker.runOnce()).toMatchObject({ retried: 1, failed: 1 });
    const due = Number(
      (
        await h.db.query(
          "SELECT extract(epoch FROM next_attempt_at-now()) AS seconds FROM notification_outbox WHERE subscriber_id=$1 AND kind='incident_created'",
          [flaky.id],
        )
      ).rows[0].seconds,
    );
    expect(due).toBeGreaterThan(50);
    expect((await h.worker.runOnce()).claimed).toBe(0);
    h.cfg.backoff_base = 0;
    await h.db.query(
      'UPDATE notification_outbox SET next_attempt_at=now() WHERE subscriber_id=$1',
      [flaky.id],
    );
    expect((await h.worker.runOnce()).retried).toBe(1);
    expect((await h.worker.runOnce()).failed).toBe(1);
    expect(await latest(flaky.id)).toMatchObject({
      state: 'failed',
      attempts: 3,
    });
    expect(await latest(bounce.id)).toMatchObject({
      state: 'failed',
      attempts: 1,
    });
    expect((await latest(flaky.id)).last_error).toContain('451');
    expect((await h.worker.runOnce()).claimed).toBe(0);
    expect(await n.outboxCounts(h.db, p.id)).toMatchObject({
      failed: 2,
      pending: 0,
    });
    expect(await n.subscriberCounts(h.db, p.id)).toMatchObject({
      confirmed: 2,
    });
    const view = await n.outboxRows(h.db, p.id, 100);
    expect(view[0].state).toBe('failed');
    expect(JSON.stringify(view)).not.toContain('@inbox.test');
    h.sink.reject.delete('flaky@inbox.test');
    const f = await latest(flaky.id),
      b = await latest(bounce.id);
    expect(await tx(h.db, (q) => n.retry(q, f.id))).toMatchObject({
      kind: 'done',
      before: 'failed',
    });
    expect(await latest(flaky.id)).toMatchObject({
      state: 'pending',
      attempts: 0,
    });
    expect((await h.worker.runOnce()).sent).toBe(1);
    expect(
      await tx(h.db, (q) => n.cancel(q, b.id, 'token:service')),
    ).toMatchObject({ kind: 'done' });
    expect(await tx(h.db, (q) => n.retry(q, b.id))).toMatchObject({
      kind: 'conflict',
      state: 'cancelled',
    });
    expect(
      await tx(h.db, (q) => n.cancel(q, f.id, 'token:service')),
    ).toMatchObject({ kind: 'conflict', state: 'sent' });
    expect(await tx(h.db, (q) => n.retry(q, randomUUID()))).toEqual({
      kind: 'not_found',
    });
    expect(await n.outboxCounts(h.db, p.id)).toMatchObject({
      failed: 0,
      cancelled: 1,
    });
    h.sink.reject.set('flaky@inbox.test', 550);
    await event(h, p);
    expect((await h.worker.runOnce()).failed).toBe(2);
    h.sink.reject.delete('flaky@inbox.test');
    const ids = await n.failedIds(h.db, p.id);
    expect(ids).toHaveLength(2);
    await tx(h.db, async (q) => {
      for (const id of ids) await n.retry(q, id);
    });
    expect(await h.worker.runOnce()).toMatchObject({ sent: 1, failed: 1 });
  });
  it('delivery audit redacts recipients, other addresses and secrets', async () => {
    const p = await page(h.db),
      s = await confirmed(h, p, 'reader@inbox.test');
    h.sink.reject.set('reader@inbox.test', 550);
    await event(h, p);
    await h.worker.runOnce();
    const error = (await latest(s.id)).last_error;
    expect(error).toContain('550');
    expect(error).toContain('[address]');
    expect(error).toContain('[secret]');
    expect(error).not.toContain('reader');
    expect(error).not.toContain('@');
    expect(error).not.toContain(KEY);
    const audit = JSON.stringify(
      (await h.db.query('SELECT * FROM audit_log')).rows,
    );
    expect(audit).not.toContain('@inbox.test');
    expect(audit).not.toContain(KEY);
  });
  it('pages are isolated in matching, preferences, delivery and counts', async () => {
    const a = await page(h.db),
      b = await page(h.db),
      ca = await component(h.db, a.id),
      cb = await component(h.db, b.id);
    const sa = await confirmed(h, a, 'a@inbox.test', [ca]);
    await confirmed(h, b, 'b@inbox.test', [cb]);
    const start = h.sink.messages.length;
    await event(h, a, [ca]);
    await h.worker.runOnce();
    expect(h.sink.messages.slice(start).map((m) => m.to)).toEqual([
      'a@inbox.test',
    ]);
    await expect(
      n.subscribe(h.db, a.slug, 'new@inbox.test', [cb]),
    ).rejects.toMatchObject({ code: 'unknown_component' });
    expect(
      await n.deliveryTarget(h.db, {
        id: randomUUID(),
        page_id: b.id,
        subscriber_id: sa.id,
        webhook_id: null,
        kind: 'incident_created',
        event_key: 'x',
        payload: {},
        attempts: 1,
      }),
    ).toBeNull();
    expect(await n.outboxCounts(h.db, b.id)).toMatchObject({
      pending: 0,
      sent: 1,
    });
  });
  it('canary never hands a real recipient to SMTP', async () => {
    const p = await page(h.db);
    await n.subscribe(h.db, p.slug, 'real@gmail.com');
    expect((await h.worker.runOnce()).failed).toBe(1);
    expect(h.sink.attempts).toEqual([]);
    expect(h.sink.messages).toEqual([]);
  });
  it('tokens are single purpose, expire, and verification issuance is microsecond bound', async () => {
    const p = await page(h.db);
    await n.subscribe(h.db, p.slug, 'reader@inbox.test');
    await h.worker.runOnce();
    const msg = h.sink.messages[0],
      c = capability(msg.raw, 'spc_'),
      u = capability(msg.raw, 'spu_');
    expect(await n.confirm(h.db, u)).toBeNull();
    expect(await n.unsubscribe(h.db, c)).toBeNull();
    expect(await n.confirm(h.db, "spc_' OR true --")).toBeNull();
    const id = await n.peekConfirm(h.db, c);
    await h.db.query(
      "UPDATE subscribers SET confirm_issued_at=now()-interval '73 hours' WHERE id=$1",
      [id],
    );
    expect(await n.confirm(h.db, c)).toBeNull();
    await n.subscribe(h.db, p.slug, 'reader@inbox.test');
    await h.worker.runOnce();
    expect(capability(h.sink.messages[1].raw, 'spc_')).not.toBe(c);
  });
  it('concurrent claims are disjoint; expired leases renew only for the new owner; crash loops exhaust budget', async () => {
    const p = await page(h.db);
    await confirmed(h, p, 'reader@inbox.test');
    for (let i = 0; i < 4; i++) await event(h, p);
    const [a, b] = await Promise.all([
      n.claimDue(h.db, 4, 120000),
      n.claimDue(h.db, 4, 120000),
    ]);
    expect(new Set([...a, ...b].map((r) => r.id)).size).toBe(4);
    expect(a.length + b.length).toBe(4);
    await h.db.query(
      "UPDATE notification_outbox SET locked_until=now()-interval '1 second' WHERE state='sending'",
    );
    const reclaimed = await n.claimDue(h.db, 20, 120000);
    expect((await h.worker.processClaimed([...a, ...b])).skipped).toBe(4);
    expect((await h.worker.processClaimed(reclaimed)).sent).toBe(4);
    await event(h, p);
    for (let i = 0; i < 3; i++) {
      await n.claimDue(h.db, 1, 120000);
      await h.db.query(
        "UPDATE notification_outbox SET locked_until=now()-interval '1 second' WHERE state='sending'",
      );
    }
    expect((await h.worker.runOnce()).failed).toBe(1);
    expect((await h.worker.runOnce()).claimed).toBe(0);
  });
  it('a late worker cannot undo a newer claim, but its delivery counts', async () => {
    const p = await page(h.db);
    await confirmed(h, p, 'reader@inbox.test');
    const expire = (id: string) =>
      h.db.query(
        "UPDATE notification_outbox SET locked_until=now()-interval '1 second' WHERE id=$1",
        [id],
      );
    const state = async (id: string) =>
      (
        await h.db.query(
          'SELECT state, attempts, last_error, cancelled_by, sent_at FROM notification_outbox WHERE id=$1',
          [id],
        )
      ).rows[0];

    const mailer = h.worker.mail!.mailer;
    const realSend = mailer.send.bind(mailer);
    const cases: Array<{
      name: string;
      late: () => Promise<void>;
    }> = [
      {
        name: 'retry',
        late: () => Promise.reject(Object.assign(new Error('temp'), { responseCode: 421, response: '421 slow timeout' })),
      },
      {
        name: 'failed',
        late: () => Promise.reject(Object.assign(new Error('perm'), { responseCode: 550, response: '550 late bounce' })),
      },
      {
        name: 'sent',
        late: () => Promise.resolve(),
      },
    ];

    for (const c of cases) {
      await event(h, p);
      const [first] = await n.claimDue(h.db, 1, 120000);
      expect(first.attempts).toBe(1);
      let entered!: () => void;
      let release!: () => void;
      const enteredP = new Promise<void>((r) => {
        entered = r;
      });
      const releaseP = new Promise<void>((r) => {
        release = r;
      });
      mailer.send = async () => {
        entered();
        await releaseP;
        return c.late();
      };
      const lateRun = h.worker.processClaimed([first]);
      await enteredP;
      await expire(first.id);
      const [second] = await n.claimDue(h.db, 1, 120000);
      expect(second.id).toBe(first.id);
      expect(second.attempts).toBe(2);
      release();
      const lateReport = await lateRun;
      mailer.send = realSend;

      if (c.name === 'sent') {
        expect(lateReport).toMatchObject({ claimed: 1, sent: 1, skipped: 0 });
        expect((await state(first.id)).state).toBe('sent');
        // The newer attempt must not queue the message again.
        expect(await n.markRetry(h.db, second.id, second.attempts, 1000, 'late')).toBe(false);
        expect((await state(first.id)).state).toBe('sent');
        continue;
      }
      expect(lateReport, c.name).toMatchObject({
        claimed: 1,
        sent: 0,
        retried: 0,
        failed: 0,
        cancelled: 0,
        skipped: 1,
      });
      expect(await state(first.id), c.name).toEqual({
        state: 'sending',
        attempts: 2,
        last_error: null,
        cancelled_by: null,
        sent_at: null,
      });
      expect(await h.worker.processClaimed([second]), c.name).toMatchObject({
        claimed: 1,
        sent: 1,
      });
      expect((await state(first.id)).state, c.name).toBe('sent');
    }

    // Also verify markIneligible cannot overwrite a newer claim when eligibility changes mid-flight.
    const p2 = await page(h.db);
    const unsub = await confirmed(h, p2, 'unsub@inbox.test');
    await event(h, p2);
    const [first] = await n.claimDue(h.db, 1, 120000);
    await expire(first.id);
    const [second] = await n.claimDue(h.db, 1, 120000);
    expect(second.id).toBe(first.id);
    expect(second.attempts).toBe(2);
    // Simulate a late attempt-1 worker calling markIneligible after attempt 2 claimed the row.
    await n.unsubscribe(h.db, unsub.u);
    expect(await n.markIneligible(h.db, first.id, first.attempts)).toBe(false);
    expect(await state(first.id)).toMatchObject({
      state: 'sending',
      attempts: 2,
      cancelled_by: null,
    });
    expect(await h.worker.processClaimed([second])).toMatchObject({
      claimed: 1,
      cancelled: 1,
    });
    expect(await state(first.id)).toMatchObject({
      state: 'cancelled',
      attempts: 2,
      cancelled_by: 'worker:ineligible',
    });
  });
  it('incident and maintenance payloads retain context and transaction rollback; recurring changes use explicit keys', async () => {
    const p = await page(h.db),
      c = await component(h.db, p.id);
    await confirmed(h, p, 'reader@inbox.test');
    const i = (
      await h.db.query(
        "INSERT INTO incidents(page_id,title,status,impact) VALUES($1,'Trouble','investigating','major') RETURNING id",
        [p.id],
      )
    ).rows[0].id;
    const update = (
      await h.db.query(
        "INSERT INTO incident_updates(page_id,incident_id,status,body) VALUES($1,$2,'investigating','Looking into it.') RETURNING id",
        [p.id, i],
      )
    ).rows[0].id;
    await h.db.query(
      'INSERT INTO incident_components(page_id,incident_id,component_id) VALUES($1,$2,$3)',
      [p.id, i, c],
    );
    await expect(
      tx(h.db, async (q) => {
        await n.enqueueIncident(q, p.id, i, 'incident_created', update);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect((await h.worker.runOnce()).claimed).toBe(0);
    expect(
      await tx(h.db, (q) =>
        n.enqueueIncident(q, p.id, i, 'incident_created', update),
      ),
    ).toBe(1);
    expect((await h.worker.runOnce()).sent).toBe(1);
    const m = (
      await h.db.query(
        "INSERT INTO maintenances(page_id,title,status,scheduled_start,scheduled_end,rrule) VALUES($1,'Backup','scheduled','2099-01-01T02:00:00Z','2099-01-01T02:45:00Z','FREQ=DAILY') RETURNING id",
        [p.id],
      )
    ).rows[0].id;
    expect(
      await tx(h.db, (q) =>
        n.enqueueMaintenance(q, p.id, m, 'maintenance_scheduled'),
      ),
    ).toBe(1);
    expect(
      await tx(h.db, (q) =>
        n.enqueueMaintenance(q, p.id, m, 'maintenance_scheduled'),
      ),
    ).toBe(0);
    expect(
      await tx(h.db, (q) =>
        n.enqueueMaintenanceKeyed(
          q,
          p.id,
          m,
          'maintenance_scheduled',
          `${m}:changed`,
        ),
      ),
    ).toBe(1);
    const payload = (
      await h.db.query(
        'SELECT payload FROM notification_outbox WHERE event_id=$1',
        [m],
      )
    ).rows[0].payload;
    expect(payload.recurrence).toBe('Daily at 02:00 UTC for 45 min');
    expect(payload.scheduled_start).toBe('2099-01-01T02:00:00Z');
    expect(
      await tx(h.db, (q) => n.cancelForEvent(q, p.id, m, 'operator')),
    ).toBe(2);
    expect((await h.worker.runOnce()).claimed).toBe(0);
  });
  it('preserves microseconds in maintenance payloads and operator timestamps', async () => {
    const p = await page(h.db),
      s = await confirmed(h, p, 'reader@inbox.test');
    const m = (
      await h.db.query(
        "INSERT INTO maintenances(page_id,title,status,scheduled_start,scheduled_end) VALUES($1,'Precise','scheduled','2099-01-01T02:00:00.123456Z','2099-01-01T02:45:00.654321Z') RETURNING id",
        [p.id],
      )
    ).rows[0].id;
    await tx(h.db, (q) =>
      n.enqueueMaintenance(q, p.id, m, 'maintenance_scheduled'),
    );
    const r = (
      await h.db.query(
        "SELECT id,payload FROM notification_outbox WHERE subscriber_id=$1 AND kind='maintenance_scheduled'",
        [s.id],
      )
    ).rows[0];
    expect(r.payload.scheduled_start).toBe('2099-01-01T02:00:00.123456Z');
    expect(r.payload.scheduled_end).toBe('2099-01-01T02:45:00.654321Z');
    await h.db.query(
      "UPDATE notification_outbox SET created_at='2026-01-01T00:00:00.123456Z',updated_at='2026-01-01T00:00:00.654321Z',next_attempt_at='2099-01-01T00:00:00.987654Z' WHERE id=$1",
      [r.id],
    );
    const view = (await n.outboxRows(h.db, p.id, 100)).find(
      (row) => row.id === r.id,
    )!;
    expect(view.created_at).toBe('2026-01-01T00:00:00.123456Z');
    expect(view.updated_at).toBe('2026-01-01T00:00:00.654321Z');
    expect(view.next_attempt_at).toBe('2099-01-01T00:00:00.987654Z');
    expect(view.sent_at).toBeNull();
  });

  it('a pinned client owns a transaction and preserves an enclosing rollback', async () => {
    const p = await page(h.db),
      client = await h.db.connect();
    try {
      expect(await n.subscribe(client, p.slug, 'committed@inbox.test')).toBe(
        'verification_queued',
      );
      expect(
        (
          await h.db.query(
            "SELECT count(*) FROM subscribers WHERE email='committed@inbox.test'",
          )
        ).rows[0].count,
      ).toBe('1');
      await client.query('BEGIN');
      expect(await n.subscribe(client, p.slug, 'rolledback@inbox.test')).toBe(
        'verification_queued',
      );
      await client.query('ROLLBACK');
      expect(
        (
          await h.db.query(
            "SELECT count(*) FROM subscribers WHERE email='rolledback@inbox.test'",
          )
        ).rows[0].count,
      ).toBe('0');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
