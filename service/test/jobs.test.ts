import { it, expect } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { database } from './support.ts';
import { installJobs, startJobs, MAINTENANCE_SWEEP, RATE_LIMITS_PRUNE } from '../src/jobs.ts';
import { prune_rate_limits } from '../../core/src/rate_limits.ts';

async function until(check: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await delay(100);
  }
}

it('runs the maintenance sweep every minute and dead-letters a failing sweep', async () => {
  const { db, close } = await database();
  const url = db.options.connectionString!;
  await installJobs(url);
  // A second install is a no-op upgrade.
  await installJobs(url);
  const jobs = await startJobs(url, db);
  try {
    expect((await jobs.boss.getSchedules(MAINTENANCE_SWEEP)).map((s) => [s.cron, s.timezone]))
      .toEqual([['* * * * *', 'UTC']]);
    const queue = await jobs.boss.getQueue(MAINTENANCE_SWEEP);
    expect(queue).toMatchObject({ policy: 'singleton', retryBackoff: true, deadLetter: `${MAINTENANCE_SWEEP}-dead` });

    const page = (await db.query("INSERT INTO pages(slug,name) VALUES('jobs','Jobs') RETURNING id")).rows[0].id;
    const id = (await db.query(
      `INSERT INTO maintenances(page_id,title,status,scheduled_start,scheduled_end)
       VALUES($1,'Upgrade','scheduled',now() - interval '1 minute',now() + interval '1 hour') RETURNING id`,
      [page],
    )).rows[0].id;
    await jobs.boss.send(MAINTENANCE_SWEEP, null);
    const status = async () => (await db.query('SELECT status FROM maintenances WHERE id=$1', [id])).rows[0].status;
    await until(async () => (await status()) === 'in_progress');

    // A sweep that fails is retried, then kept in the dead-letter queue.
    await jobs.boss.updateQueue(MAINTENANCE_SWEEP, { retryLimit: 1, retryDelay: 0, retryBackoff: false });
    await db.query('ALTER TABLE maintenances RENAME TO maintenances_away');
    try {
      await jobs.boss.send(MAINTENANCE_SWEEP, null);
      await until(async () =>
        Number((await db.query("SELECT count(*) FROM pgboss.job WHERE name = $1", [`${MAINTENANCE_SWEEP}-dead`])).rows[0].count) === 1);
      expect((await db.query(
        "SELECT retry_count FROM pgboss.job WHERE name = $1 AND state = 'failed'", [MAINTENANCE_SWEEP],
      )).rows.map((r) => r.retry_count)).toEqual([1]);
    } finally {
      await db.query('ALTER TABLE maintenances_away RENAME TO maintenances');
    }
  } finally {
    await jobs.stop();
    await close();
  }
}, 40_000);

it('fails install and start with a fixed message, never the driver text', async () => {
  const url = 'postgres://postgres@127.0.0.1:55502/no_such_db_SECRET123';
  for (const run of [() => installJobs(url), () => startJobs(url, { query: async () => ({ rows: [] }) } as never)]) {
    const err = await run().then(() => undefined, (e: unknown) => e as Error);
    expect(err?.message).toMatch(/^jobs_(install|start)_failed$/);
    expect(String(err?.stack)).not.toContain('SECRET123');
  }
});

it('prunes ended rate-limit windows in batches, every 10 minutes', async () => {
  const { db, close } = await database();
  const url = db.options.connectionString!;
  await installJobs(url);
  const jobs = await startJobs(url, db);
  try {
    expect((await jobs.boss.getSchedules(RATE_LIMITS_PRUNE)).map((s) => [s.cron, s.timezone]))
      .toEqual([['*/10 * * * *', 'UTC']]);
    expect(await jobs.boss.getQueue(RATE_LIMITS_PRUNE))
      .toMatchObject({ policy: 'singleton', deadLetter: `${RATE_LIMITS_PRUNE}-dead` });
    const now = Date.now();
    await db.query(
      `INSERT INTO rate_limits(key,points,expire)
       SELECT 'subscriber:ended-' || i, 6, $1::bigint - i FROM generate_series(1, 2500) i
       UNION ALL SELECT 'admin:live', 3, $1::bigint + 10000`,
      [now],
    );
    expect(await prune_rate_limits(db, new Date(now), undefined, 1000)).toBe(2500);
    expect((await db.query('SELECT key FROM rate_limits')).rows).toEqual([{ key: 'admin:live' }]);

    // A window renewed while a batch waits on it makes that batch short; the run still continues.
    await db.query(
      "INSERT INTO rate_limits(key,points,expire) VALUES ('subscriber:k1',1,1),('subscriber:k2',1,2),('subscriber:k3',1,3)",
    );
    const holder = await db.connect();
    try {
      await holder.query('BEGIN');
      await holder.query("UPDATE rate_limits SET expire=$1 WHERE key='subscriber:k1'", [now + 60_000]);
      const pruning = prune_rate_limits(db, new Date(now), undefined, 2);
      await delay(200);
      await holder.query('COMMIT');
      expect(await pruning).toBe(2);
    } finally {
      holder.release();
    }
    expect((await db.query("SELECT key FROM rate_limits WHERE key LIKE 'subscriber:k%'")).rows).toEqual([
      { key: 'subscriber:k1' },
    ]);
    await db.query("DELETE FROM rate_limits WHERE key='subscriber:k1'");

    await db.query("INSERT INTO rate_limits(key,points,expire) VALUES ('admin:ended',1,1)");
    await jobs.boss.send(RATE_LIMITS_PRUNE, null);
    await until(async () =>
      Number((await db.query("SELECT count(*) FROM rate_limits WHERE key='admin:ended'")).rows[0].count) === 0);
    expect(Number((await db.query('SELECT count(*) FROM rate_limits')).rows[0].count)).toBe(1);
  } finally {
    await jobs.stop();
    await close();
  }
}, 40_000);
