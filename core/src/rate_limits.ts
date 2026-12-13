// status-page#69: the web pods' admin and subscribe rate limits live in
// `rate_limits` (rate-limiter-flexible's RateLimiterPostgres layout). A row
// whose window ended is dead: the next request from that address starts a new
// window in place. The service deletes them in small indexed batches from a
// pg-boss schedule, so a flood of addresses never leaves the table growing.
import { tx, type Queryable } from './db.ts';

export const RATE_LIMITS_PRUNE_BATCH = 5000;
/** One batch never runs longer than this, well inside the job's 5-minute expiry. */
const BATCH_TIMEOUT = '30s';

/** Deletes rows whose window ended before `now`; returns how many. Stops early when `signal` aborts. */
export async function prune_rate_limits(
  db: Queryable,
  now = new Date(),
  signal?: AbortSignal,
  batch = RATE_LIMITS_PRUNE_BATCH,
): Promise<number> {
  let total = 0;
  for (;;) {
    if (signal?.aborted) return total;
    // The outer `expire < $1` is checked again on a row another pod just
    // renewed, so a live window is never deleted. A renewal can make a batch
    // short, so only a batch that deletes nothing ends the run.
    const deleted = await tx(db, async (client) => {
      await client.query(`SET LOCAL statement_timeout = '${BATCH_TIMEOUT}'`);
      const { rowCount } = await client.query(
        `DELETE FROM rate_limits WHERE expire < $1 AND key IN (
           SELECT key FROM rate_limits WHERE expire < $1 ORDER BY expire LIMIT $2)`,
        [now.getTime(), batch],
      );
      return rowCount ?? 0;
    });
    total += deleted;
    if (!deleted) return total;
  }
}
