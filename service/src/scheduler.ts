import { tx, type Queryable } from '../../core/src/db.ts';
const SCHEDULER_LOCK_KEY = 8421001;
const ENQUEUE_SQL = `
WITH due AS (
    SELECT id, component_id, page_id
    FROM status_sources
    WHERE enabled AND next_due_at <= now()
),
enq AS (
    INSERT INTO component_checks (source_id, component_id, page_id, due_at)
    SELECT id, component_id, page_id, now() FROM due
    ON CONFLICT (source_id) WHERE claimed_at IS NULL DO NOTHING
    RETURNING source_id
)
UPDATE status_sources s
SET next_due_at = now() + make_interval(secs => s.interval_seconds::double precision)
FROM enq
WHERE s.id = enq.source_id
`;
export async function tick(db: Queryable): Promise<number> {
  return tx(db, async (q) => {
    await q.query('SELECT pg_advisory_xact_lock($1)', [SCHEDULER_LOCK_KEY]);
    return (await q.query(ENQUEUE_SQL)).rowCount ?? 0;
  });
}
