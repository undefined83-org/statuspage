import { createPool } from "@status-page/core/db";
export { tx } from "@status-page/core/db";
export type { Queryable } from "@status-page/core/db";
let pool: ReturnType<typeof createPool> | undefined;
let limits: ReturnType<typeof createPool> | undefined;
const idleClosed = () => console.error("PostgreSQL idle connection closed");
export function database() {
  if (!pool) {
    // Public reads are rollups; anything slower than this is cancelled (status-page#40).
    pool = createPool(undefined, {
      statementTimeoutMs: Number(process.env.DATABASE_STATEMENT_TIMEOUT_MS ?? 8000),
    });
    pool.on("error", idleClosed);
  }
  return pool;
}
/**
 * The outer listener's own small pool for admin and subscribe rate limits
 * (status-page#69). It answers within a second or the limiter falls back to
 * per-pod memory, so a slow database never holds a request at the door.
 */
export function rateLimitDatabase() {
  if (!limits) {
    limits = createPool(undefined, { max: 2, connectionTimeoutMs: 1000, statementTimeoutMs: 1000 });
    limits.on("error", idleClosed);
  }
  return limits;
}
export async function closeDatabase() {
  const current = [pool, limits];
  pool = limits = undefined;
  await Promise.all(current.map((p) => p?.end()));
}
