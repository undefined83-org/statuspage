import { createServer } from 'node:http';
import { createPool } from '../../core/src/db.ts';
import { latest_version, schema_pending } from '../../core/src/migrate.ts';
import { fromLookupOptional } from './config.ts';
import { Dispatcher } from './dispatch.ts';
import { tick } from './scheduler.ts';
import { drain } from './claim.ts';
import { loop, dispatchLoop } from './runtime.ts';
import { startJobs, type Jobs } from './jobs.ts';
import { log } from './log.ts';
const cfg = fromLookupOptional();
// Background batches (history archive, prunes, outbox) run longer than a request; cap them at 5 min, not the 30 s default.
const pool = createPool(undefined, {
  statementTimeoutMs: 300_000,
  idleInTransactionMs: 300_000,
  onError: (err: unknown) => log.error({ err }, 'database_connection_failed'),
});
const stop = new AbortController();
let force: ReturnType<typeof setTimeout> | undefined;
const shutdown = (): void => {
  if (stop.signal.aborted) return;
  stop.abort();
  // A killed send is recovered by the outbox lease. Give ordinary batches time
  // to commit, but bound container termination even if a relay is wedged.
  force = setTimeout(() => process.exit(1), 35000);
  force.unref();
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
const health = createServer(async (req, res) => {
  if (req.url !== '/healthz' && req.url !== '/readyz') {
    res.writeHead(404).end();
    return;
  }
  if (stop.signal.aborted) {
    res.writeHead(503).end();
    return;
  }
  try {
    await pool.query('SELECT 1');
    if (req.url === '/readyz' && (await schema_pending(pool, latest))) {
      res.writeHead(503, { 'content-type': 'text/plain' }).end('schema behind');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
  } catch {
    res.writeHead(503).end();
  }
});
const dispatcher = new Dispatcher(pool, cfg);
const latest = await latest_version();
let jobs: Jobs | undefined;
try {
  const healthPort = Number(process.env.STATUS_PAGE_SERVICE_HEALTH_PORT ?? 8082);
  const healthHost = process.env.STATUS_PAGE_SERVICE_HEALTH_HOST ?? '0.0.0.0';
  await new Promise<void>((resolve, reject) => {
    health.once('error', reject);
    health.listen(healthPort, healthHost, resolve);
  });
  log.info(
    { healthHost, healthPort, mailEnabled: cfg !== null },
    'status_page_service_started',
  );
  jobs = await startJobs(process.env.DATABASE_URL!, pool);
  const loops: Array<Promise<void>> = [
    loop(() => tick(pool).then(() => {}), 5000, stop.signal),
    loop(() => drain(pool), 1000, stop.signal),
  ];
  loops.push(
    dispatchLoop(
      () => dispatcher.runOnce(),
      dispatcher.config.poll_interval,
      stop.signal,
    ),
  );
  await Promise.all(loops);
} finally {
  stop.abort();
  await jobs?.stop().catch((err: unknown) => log.error({ err }, 'jobs_stop_failed'));
  dispatcher.mail?.mailer.close();
  health.close();
  await pool.end();
  clearTimeout(force);
}
