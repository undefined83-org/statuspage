// Port of db/src/reconcile.rs. Keep row locking before the history snapshot.
import { tx, type Queryable } from './db.ts';
import { notify_page_event } from './page_events.ts';
import { Series } from './maintenance.ts';

export type ComponentStatus =
  | 'operational'
  | 'unknown'
  | 'maintenance'
  | 'degraded'
  | 'partial_outage'
  | 'major_outage';
export interface Reconciled {
  status: ComponentStatus;
  changed: boolean;
}
// The latest row per enabled source, one index probe each on
// cch_source_observed_idx. A DISTINCT ON over the component's whole history
// read every row it ever had, after every probe (status-page#29).
export const RECONCILE_SQL = `
WITH latest AS (
    SELECT l.status
    FROM status_sources s
    -- A history row only counts toward this component when it carries the full
    -- ownership triple of a source that belongs to this component AND page. The
    -- composite FK in 0002 guarantees the triple is consistent, but validating
    -- it here keeps the rollup self-evidently scoped (and correct even if that
    -- constraint is ever relaxed). s.enabled drops sources an operator has
    -- switched off.
    CROSS JOIN LATERAL (
        SELECT h.status
        FROM component_checks_history h
        WHERE h.source_id = s.id
          AND h.component_id = s.component_id
          AND h.page_id = s.page_id
        ORDER BY h.observed_at DESC
        LIMIT 1
    ) l
    WHERE s.component_id = $1 AND s.enabled
),
worst AS (
    SELECT status
    FROM latest
    ORDER BY CASE status
        WHEN 'operational'    THEN 0
        WHEN 'maintenance'    THEN 2
        WHEN 'degraded'       THEN 3
        WHEN 'partial_outage' THEN 4
        WHEN 'major_outage'   THEN 5
        ELSE 1
    END DESC
    LIMIT 1
)
SELECT
    c.status                                                   AS current_status,
    coalesce(c.status_override, (SELECT status FROM worst), 'unknown') AS effective,
    c.status_override IS NOT NULL                              AS overridden,
    p.slug                                                     AS slug
FROM components c
JOIN pages p ON p.id = c.page_id
WHERE c.id = $1
`;

// A public maintenance is active for its components: a one-off that is
// in_progress or verifying (started by hand or at scheduled_start), or a
// series during one of its occurrences (status-page#32).
const ACTIVE_MAINTENANCE_SQL = `
SELECT m.rrule, m.status, m.scheduled_start, m.scheduled_end
FROM maintenance_components mc
JOIN maintenances m ON m.id = mc.maintenance_id AND m.page_id = mc.page_id
WHERE mc.component_id = $1 AND NOT m.public_hidden
  AND ((m.rrule IS NULL AND m.status IN ('in_progress', 'verifying'))
       OR (m.rrule IS NOT NULL AND m.status = 'scheduled'))
`;

export async function in_maintenance(db: Queryable, componentId: string, now: Date): Promise<boolean> {
  const { rows } = await db.query(ACTIVE_MAINTENANCE_SQL, [componentId]);
  return rows.some((m) => {
    if (m.rrule === null) return true;
    try {
      return Series.from_stored(m.rrule, new Date(m.scheduled_start), new Date(m.scheduled_end)).current(now) !== null;
    } catch {
      return false; // a stored rule that no longer parses marks nothing
    }
  });
}

/**
 * The status a component shows: an override always wins; otherwise an active
 * maintenance shows as `maintenance` unless the probes report something worse.
 */
export function shown_status(effective: ComponentStatus, overridden: boolean, active: boolean): ComponentStatus {
  if (overridden || !active) return effective;
  return ['operational', 'unknown'].includes(effective) ? 'maintenance' : effective;
}

export async function reconcileComponent(
  db: Queryable,
  componentId: string,
  now: Date = new Date(),
): Promise<Reconciled> {
  const run = async (q: Queryable): Promise<Reconciled> => {
    const locked = await q.query(
      // FOR NO KEY UPDATE, like the admin API: it does not wait on the KEY SHARE
      // locks that link inserts take, so a sweep and an admin edit of another
      // window that share components cannot deadlock (status-page#32).
      'SELECT id FROM components WHERE id = $1 FOR NO KEY UPDATE',
      [componentId],
    );
    if (!locked.rowCount) return { status: 'unknown', changed: false };
    const {
      rows: [row],
    } = await q.query(RECONCILE_SQL, [componentId]);
    if (!row) return { status: 'unknown', changed: false };
    const status = shown_status(
      row.effective as ComponentStatus,
      row.overridden,
      await in_maintenance(q, componentId, now),
    );
    if (row.current_status === status) return { status, changed: false };
    const {
      rows: [updated],
    } = await q.query(
      'UPDATE components SET status = $2, updated_at = now() WHERE id = $1 RETURNING page_id',
      [componentId, status],
    );
    await notify_page_event(q, {
      page_id: updated.page_id,
      kind: 'component',
      id: componentId,
      slug: row.slug,
      op: 'update',
    });
    return { status, changed: true };
  };
  return tx(db, run);
}

// Window in seconds, matching Rust Duration::as_secs_f64(). Historical disabled
// sources count; ownership is validated against all three keys.
export async function uptimeFraction(
  db: Queryable,
  componentId: string,
  windowSeconds: number,
): Promise<number | null> {
  const {
    rows: [r],
  } = await db.query(
    `SELECT
    count(*) FILTER (WHERE h.status = 'operational') AS up, count(*) AS total
    FROM component_checks_history h
    WHERE h.component_id = $1 AND h.observed_at >= now() - make_interval(secs => $2)
      AND EXISTS (SELECT 1 FROM status_sources s WHERE s.id = h.source_id
        AND s.component_id = h.component_id AND s.page_id = h.page_id)`,
    [componentId, windowSeconds],
  );
  return !r || Number(r.total) === 0 ? null : Number(r.up) / Number(r.total);
}
export const reconcile_component = reconcileComponent;
export const uptime_fraction = uptimeFraction;
