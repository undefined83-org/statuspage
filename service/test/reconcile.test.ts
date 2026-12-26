import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { database, page, component, source, record } from './support.ts';
import {
  reconcileComponent,
  uptimeFraction,
  RECONCILE_SQL,
} from '../../core/src/reconcile.ts';
let h: Awaited<ReturnType<typeof database>>;
beforeEach(async () => {
  h = await database();
});
afterEach(async () => {
  await h?.close();
});
describe('db/src/reconcile.rs parity', () => {
  it('single source flips, is idempotent and recovers; missing component is unknown', async () => {
    const p = await page(h.db),
      c = await component(h.db, p.id),
      s = await source(h.db, p.id, c);
    expect(await reconcileComponent(h.db, c)).toEqual({
      status: 'unknown',
      changed: false,
    });
    await record(h.db, p.id, c, s, 'major_outage');
    expect(await reconcileComponent(h.db, c)).toEqual({
      status: 'major_outage',
      changed: true,
    });
    expect(await reconcileComponent(h.db, c)).toEqual({
      status: 'major_outage',
      changed: false,
    });
    await record(h.db, p.id, c, s, 'operational');
    expect(await reconcileComponent(h.db, c)).toEqual({
      status: 'operational',
      changed: true,
    });
    expect(await reconcileComponent(h.db, randomUUID())).toEqual({
      status: 'unknown',
      changed: false,
    });
  });
  it('serializes on the component row lock before reading history', async () => {
    const p = await page(h.db),
      c = await component(h.db, p.id),
      s = await source(h.db, p.id, c);
    await record(h.db, p.id, c, s, 'major_outage');
    const client = await h.db.connect();
    let done = false;
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM components WHERE id=$1 FOR UPDATE', [
        c,
      ]);
      const running = reconcileComponent(h.db, c).then((r) => {
        done = true;
        return r;
      });
      await delay(100);
      expect(done).toBe(false);
      expect(
        (await h.db.query('SELECT status FROM components WHERE id=$1', [c]))
          .rows[0].status,
      ).toBe('unknown');
      await client.query('ROLLBACK');
      expect(await running).toEqual({ status: 'major_outage', changed: true });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
  it('history cannot name another component source', async () => {
    const p = await page(h.db),
      a = await component(h.db, p.id),
      b = await component(h.db, p.id, 'DB'),
      s = await source(h.db, p.id, b);
    await expect(
      record(h.db, p.id, a, s, 'major_outage'),
    ).rejects.toMatchObject({ code: '23503' });
    expect(await reconcileComponent(h.db, a)).toEqual({
      status: 'unknown',
      changed: false,
    });
  });
  it('a source cannot claim another page; honest pairing works', async () => {
    const a = await page(h.db),
      b = await page(h.db),
      c = await component(h.db, a.id);
    await expect(source(h.db, b.id, c)).rejects.toMatchObject({
      code: '23503',
    });
    expect(await source(h.db, a.id, c)).toBeTruthy();
  });
  it('worst of latest enabled sources excludes disabled sources', async () => {
    const p = await page(h.db),
      c = await component(h.db, p.id),
      a = await source(h.db, p.id, c),
      b = await source(h.db, p.id, c);
    await record(h.db, p.id, c, a, 'operational');
    await record(h.db, p.id, c, b, 'degraded');
    expect((await reconcileComponent(h.db, c)).status).toBe('degraded');
    await record(h.db, p.id, c, b, 'major_outage');
    expect((await reconcileComponent(h.db, c)).status).toBe('major_outage');
    await h.db.query('UPDATE status_sources SET enabled=false WHERE id=$1', [
      b,
    ]);
    expect((await reconcileComponent(h.db, c)).status).toBe('operational');
  });
  it('override pins status without rewriting historical uptime', async () => {
    const p = await page(h.db),
      c = await component(h.db, p.id),
      s = await source(h.db, p.id, c);
    await h.db.query(
      "UPDATE components SET status_override='maintenance' WHERE id=$1",
      [c],
    );
    await record(h.db, p.id, c, s, 'major_outage');
    expect((await reconcileComponent(h.db, c)).status).toBe('maintenance');
    expect(await uptimeFraction(h.db, c, 3600)).toBe(0);
    await h.db.query('UPDATE components SET status_override=NULL WHERE id=$1', [
      c,
    ]);
    expect((await reconcileComponent(h.db, c)).status).toBe('major_outage');
  });
  it('emits the exact page_events payload only on transition', async () => {
    const p = await page(h.db),
      c = await component(h.db, p.id),
      s = await source(h.db, p.id, c),
      listener = await h.db.connect();
    const payloads: unknown[] = [];
    try {
      await listener.query('LISTEN page_events');
      listener.on('notification', (n) => payloads.push(JSON.parse(n.payload!)));
      await record(h.db, p.id, c, s, 'major_outage');
      await reconcileComponent(h.db, c);
      await reconcileComponent(h.db, c);
      await delay(40);
      expect(payloads).toEqual([
        { page_id: p.id, kind: 'component', id: c, slug: p.slug, op: 'update' },
      ]);
    } finally {
      await listener.query('UNLISTEN *');
      listener.release();
    }
  });
  it('uptime is null for no checks, 75% for 3/4 and null for zero window', async () => {
    const p = await page(h.db),
      c = await component(h.db, p.id),
      s = await source(h.db, p.id, c);
    expect(await uptimeFraction(h.db, c, 3600)).toBeNull();
    for (const status of [
      'operational',
      'operational',
      'operational',
      'major_outage',
    ])
      await record(h.db, p.id, c, s, status);
    expect(await uptimeFraction(h.db, c, 3600)).toBeCloseTo(0.75, 9);
    expect(await uptimeFraction(h.db, c, 0)).toBeNull();
    await h.db.query('UPDATE status_sources SET enabled=false WHERE id=$1', [
      s,
    ]);
    expect(await uptimeFraction(h.db, c, 3600)).toBeCloseTo(0.75, 9);
  });
  it('a pinned client commits its own transaction and preserves caller rollback', async () => {
    const p = await page(h.db),
      c = await component(h.db, p.id),
      s = await source(h.db, p.id, c),
      client = await h.db.connect();
    try {
      await record(h.db, p.id, c, s, 'major_outage');
      expect((await reconcileComponent(client, c)).status).toBe('major_outage');
      await record(h.db, p.id, c, s, 'operational');
      await client.query('BEGIN');
      expect((await reconcileComponent(client, c)).status).toBe('operational');
      expect(
        (await h.db.query('SELECT status FROM components WHERE id=$1', [c]))
          .rows[0].status,
      ).toBe('major_outage');
      await client.query('ROLLBACK');
      expect(
        (await h.db.query('SELECT status FROM components WHERE id=$1', [c]))
          .rows[0].status,
      ).toBe('major_outage');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
describe('reconcile cost (status-page#29)', () => {
  // The reconciler runs after every probe. Its cost must follow the number of
  // sources, not the history length: doubling history must not double buffers.
  async function buffers(componentId: string): Promise<number> {
    await h.db.query('VACUUM ANALYZE component_checks_history');
    await h.db.query('VACUUM ANALYZE status_sources');
    const plan = (
      await h.db.query(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${RECONCILE_SQL}`,
        [componentId],
      )
    ).rows[0]['QUERY PLAN'][0].Plan;
    return plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
  }
  async function history(
    pageId: string,
    componentId: string,
    sourceId: string,
    from: number,
    to: number,
  ) {
    await h.db.query(
      `INSERT INTO component_checks_history (page_id,component_id,source_id,status,observed_at)
       SELECT $1,$2,$3,'operational', now() - make_interval(mins => g)
       FROM generate_series($4::int, $5::int) g`,
      [pageId, componentId, sourceId, from, to],
    );
  }
  it('reads the latest row per source, independent of history length', async () => {
    const p = await page(h.db),
      c = await component(h.db, p.id),
      sources = [
        await source(h.db, p.id, c),
        await source(h.db, p.id, c),
        await source(h.db, p.id, c),
      ];
    for (const s of sources) await history(p.id, c, s, 1, 2000);
    await record(h.db, p.id, c, sources[1], 'partial_outage');
    expect((await reconcileComponent(h.db, c)).status).toBe('partial_outage');
    const small = await buffers(c);
    for (const s of sources) await history(p.id, c, s, 2001, 4000);
    expect((await reconcileComponent(h.db, c)).status).toBe('partial_outage');
    const large = await buffers(c);
    expect(large).toBeLessThan(small * 1.2 + 10);
    // Seeds 12,000 rows and runs VACUUM ANALYZE twice: 17.8 s on a busy runner
    // (status-page pipeline 133280), so it gets its own budget.
  }, 60_000);
});
