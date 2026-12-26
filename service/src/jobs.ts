// Background jobs on pg-boss (status-page#32, background-jobs standard): one
// PgBoss per service process, its schema `pgboss` in the app's database,
// installed by the deploy's `migrate` step (installJobs), never at start-up.
//
// Queues:
//   maintenance-sweep       a schedule, every minute: start and complete
//                           automatic maintenances and recompute the shown
//                           status of components in maintenance.
//   maintenance-sweep-dead  dead letters after the last retry.
//   rate-limits-prune       a schedule, every 10 minutes: delete the web
//                           pods' rate-limit windows that ended (#69).
//   rate-limits-prune-dead  dead letters after the last retry.
//
// Connections: pg-boss holds at most 2 (JOBS_POOL_MAX), next to the service's
// own pool (DATABASE_POOL_MAX).
import { PgBoss } from 'pg-boss';
import type { Queryable } from '../../core/src/db.ts';
import { sweep_maintenances } from '../../core/src/maintenance_auto.ts';
import { prune_rate_limits } from '../../core/src/rate_limits.ts';
import { log } from './log.ts';
import { explain } from './explain-err.ts';
import { TrustedError } from './safe-err.ts';

export const MAINTENANCE_SWEEP = 'maintenance-sweep';
export const RATE_LIMITS_PRUNE = 'rate-limits-prune';
const JOBS_POOL_MAX = 2;

const QUEUES = [
  { name: `${MAINTENANCE_SWEEP}-dead`, options: { retentionSeconds: 14 * 86_400 } },
  {
    name: MAINTENANCE_SWEEP,
    options: {
      // At most one active sweep (pg-boss `singleton`); a tick that arrives
      // during a long sweep waits in the queue. Sweeps are idempotent: every
      // window is re-read under its row lock, so a late tick changes nothing.
      policy: 'singleton' as const,
      retryLimit: 2,
      retryDelay: 10,
      retryBackoff: true,
      retryDelayMax: 60,
      expireInSeconds: 120,
      deadLetter: `${MAINTENANCE_SWEEP}-dead`,
    },
  },
  { name: `${RATE_LIMITS_PRUNE}-dead`, options: { retentionSeconds: 14 * 86_400 } },
  {
    name: RATE_LIMITS_PRUNE,
    options: {
      // One prune at a time; deleting ended windows twice changes nothing.
      policy: 'singleton' as const,
      retryLimit: 2,
      retryDelay: 30,
      retryBackoff: true,
      retryDelayMax: 300,
      expireInSeconds: 300,
      deadLetter: `${RATE_LIMITS_PRUNE}-dead`,
    },
  },
];

/** Creates or upgrades the pg-boss schema and the queues. Run by the `migrate` command. */
export async function installJobs(url: string): Promise<void> {
  const boss = new PgBoss({
    connectionString: url,
    schema: 'pgboss',
    application_name: 'status-page-migrate',
    max: 1,
    migrate: true,
    createSchema: true,
    supervise: false,
    schedule: false,
  });
  boss.on('error', (err: Error) => log.error({ err }, 'jobs_install_error'));
  let started = false;
  try {
    await boss.start();
    started = true;
    for (const q of QUEUES) {
      const existing = await boss.getQueue(q.name);
      if (!existing) {
        await boss.createQueue(q.name, q.options);
        continue;
      }
      const { policy, ...options } = q.options as typeof q.options & { policy?: string };
      // pg-boss cannot change a queue's policy in place; a new policy needs a new name.
      if (existing.policy !== (policy ?? 'standard')) throw new TrustedError('jobs_queue_policy_changed');
      await boss.updateQueue(q.name, options);
    }
  } catch (err) {
    // Driver errors carry data in their text; only our own pass through.
    if (err instanceof TrustedError) throw err;
    log.error({ err }, 'jobs_install_failed');
    throw new TrustedError('jobs_install_failed');
  } finally {
    if (started) await boss.stop({ graceful: false });
  }
}

export interface Jobs {
  boss: PgBoss;
  stop(): Promise<void>;
}

/** Starts the scheduler, maintenance and the queue workers. */
export async function startJobs(url: string, pool: Queryable): Promise<Jobs> {
  const boss = new PgBoss({
    connectionString: url,
    schema: 'pgboss',
    application_name: 'status-page-jobs',
    max: JOBS_POOL_MAX,
    migrate: false,
    createSchema: false,
    supervise: true,
    schedule: true,
  });
  const jlog = log.child({ loop: 'jobs' });
  boss.on('error', (err: Error) => jlog.error({ err: explain('jobs', err) }, 'jobs_error'));
  try {
    await boss.start();
    await boss.work(MAINTENANCE_SWEEP, async ([job]) => {
    try {
      const out = await sweep_maintenances(pool, new Date(), job.signal);
      if (out.started || out.completed || out.components || out.reminded) jlog.info({ ...out, jobId: job.id }, 'maintenance_sweep_done');
      return out;
    } catch (err) {
      jlog.error({ err, jobId: job.id, attempt: job.retryCount + 1 }, 'maintenance_sweep_failed');
      // pg-boss stores the thrown error on the job; keep its text free of data.
      throw new TrustedError('maintenance_sweep_failed');
    }
    });
    await boss.schedule(MAINTENANCE_SWEEP, '* * * * *', null, { tz: 'UTC', singletonKey: 'sweep' });
    await boss.work(RATE_LIMITS_PRUNE, async ([job]) => {
      try {
        const deleted = await prune_rate_limits(pool, new Date(), job.signal);
        if (deleted) jlog.info({ deleted, jobId: job.id }, 'rate_limits_pruned');
        return { deleted };
      } catch (err) {
        jlog.error({ err, jobId: job.id, attempt: job.retryCount + 1 }, 'rate_limits_prune_failed');
        throw new TrustedError('rate_limits_prune_failed');
      }
    });
    await boss.schedule(RATE_LIMITS_PRUNE, '*/10 * * * *', null, { tz: 'UTC', singletonKey: 'prune' });
  } catch (err) {
    jlog.error({ err }, 'jobs_start_failed');
    await boss.stop({ graceful: false }).catch((stopErr: unknown) => jlog.error({ err: stopErr }, 'jobs_stop_failed'));
    throw new TrustedError('jobs_start_failed');
  }
  return { boss, stop: () => boss.stop({ graceful: true, timeout: 20_000 }) };
}
