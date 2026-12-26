import { beforeEach, afterEach, describe, it, expect } from 'vitest';
import { database, page, component, source } from './support.ts';
import { tick } from '../src/scheduler.ts';
import { claimBatch, complete } from '../src/claim.ts';
let h: Awaited<ReturnType<typeof database>>;
beforeEach(async () => {
  h = await database();
});
afterEach(async () => {
  await h?.close();
});
describe('prober/src/claim.rs parity', () => {
  it('enqueues at most one pending per source and advances only actually enqueued sources', async () => {
    const p = await page(h.db),
      c = await component(h.db, p.id);
    await source(h.db, p.id, c);
    expect(await tick(h.db)).toBe(1);
    expect(
      (
        await h.db.query(
          'SELECT next_due_at>now() AS future FROM status_sources',
        )
      ).rows[0].future,
    ).toBe(true);
    await h.db.query('UPDATE status_sources SET next_due_at=now()');
    expect(await tick(h.db)).toBe(0);
    expect(
      (await h.db.query('SELECT count(*) FROM component_checks')).rows[0].count,
    ).toBe('1');
    expect(
      (
        await h.db.query(
          'SELECT next_due_at>now() AS future FROM status_sources',
        )
      ).rows[0].future,
    ).toBe(false);
  });
  it('concurrent claims are disjoint', async () => {
    const p = await page(h.db),
      c = await component(h.db, p.id);
    for (let i = 0; i < 4; i++) await source(h.db, p.id, c);
    await tick(h.db);
    const [a, b] = await Promise.all([
      claimBatch(h.db, 4),
      claimBatch(h.db, 4),
    ]);
    expect(a.length + b.length).toBe(4);
    expect(new Set([...a, ...b].map((r) => r.id)).size).toBe(4);
  });
  it('completion records exactly once, removes the check and ignores a stale owner with full timestamp precision', async () => {
    const p = await page(h.db),
      c = await component(h.db, p.id);
    await source(h.db, p.id, c);
    await tick(h.db);
    const [old] = await claimBatch(h.db);
    expect(old.claimed_at).toBeTypeOf('string');
    await h.db.query(
      "UPDATE component_checks SET claimed_at=now()-interval '2 minutes'",
    );
    const [fresh] = await claimBatch(h.db);
    const result = {
      status: 'operational' as const,
      latency_ms: 12,
      detail: { http_status: 200 },
    };
    expect(await complete(h.db, old, result)).toBe(false);
    expect(await complete(h.db, fresh, result)).toBe(true);
    expect(await complete(h.db, fresh, result)).toBe(false);
    expect(
      (await h.db.query('SELECT count(*) FROM component_checks')).rows[0].count,
    ).toBe('0');
    expect(
      (
        await h.db.query(
          "SELECT count(*) FROM component_checks_history WHERE status='operational'",
        )
      ).rows[0].count,
    ).toBe('1');
  });
});
