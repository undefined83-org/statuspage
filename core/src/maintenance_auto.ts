// status-page#32: maintenance that runs on its own. The service runs this
// sweep once a minute (a pg-boss schedule, service/src/jobs.ts):
//
// - a one-off with auto_start moves from scheduled to in_progress at
//   scheduled_start; one with auto_complete moves from in_progress or
//   verifying to completed at scheduled_end. A window that passed entirely
//   while the service was stopped goes straight to completed.
// - each change is audited as `system:automation`, sends the usual started or
//   completed notice and recomputes the shown status of its components.
// - components of an active series are recomputed too, so they show
//   `maintenance` from the start of each occurrence to its end.
// - subscribers get one reminder in the 60 minutes before a one-off starts,
//   if it was published more than 60 minutes before its start. A window
//   that is moved gets a new reminder for its new start.
//
// Every step re-reads its row under a lock, so a run that overlaps an admin
// edit, or a second sweep, changes nothing twice.
import { tx, type Queryable } from './db.ts';
import { record } from './audit.ts';
import { notify_page_event } from './page_events.ts';
import { REMINDER_KEY_SQL, enqueueMaintenance, enqueueMaintenanceKeyed, type EventKind } from './notify.ts';
import { reconcileComponent } from './reconcile.ts';
import { serde_datetime } from './json.ts';

export const AUTOMATION_ACTOR = 'system:automation';
const BATCH = 100;

const DUE_SQL = `
SELECT id FROM maintenances
WHERE rrule IS NULL
  AND ((status = 'scheduled' AND auto_start AND scheduled_start <= $1)
       OR (status IN ('in_progress', 'verifying') AND auto_complete AND scheduled_end <= $1))
ORDER BY scheduled_start, id
LIMIT ${BATCH}`;

/** How long before a one-off's start its reminder goes out. */
export const REMINDER_LEAD_MS = 60 * 60_000;

// Public one-offs starting within the lead, published before it began, and
// not yet reminded for this start. Reminded rows are left out here, not after
// the LIMIT, so a full batch cannot hold back the rest.
const REMIND_WHERE = `
  m.rrule IS NULL AND m.status = 'scheduled' AND NOT m.public_hidden
  AND m.scheduled_start <= $2
  AND m.created_at <= m.scheduled_start - make_interval(secs => $3 / 1000.0)`;
const REMIND_SQL = `
SELECT m.id FROM maintenances m
WHERE ${REMIND_WHERE} AND m.scheduled_start > $1
  AND NOT EXISTS (SELECT 1 FROM notification_events e
                  WHERE e.page_id = m.page_id AND e.kind = 'maintenance_reminder'
                    AND e.event_key = ${REMINDER_KEY_SQL})
ORDER BY m.scheduled_start, m.id
LIMIT ${BATCH}`;

const SERIES_COMPONENTS_SQL = `
SELECT DISTINCT mc.component_id
FROM maintenance_components mc
JOIN maintenances m ON m.id = mc.maintenance_id AND m.page_id = mc.page_id
WHERE m.rrule IS NOT NULL AND m.status = 'scheduled'
ORDER BY mc.component_id`;

type Row = {
  id: string; page_id: string; slug: string; status: string; rrule: string | null;
  auto_start: boolean; auto_complete: boolean; scheduled_start: Date; scheduled_end: Date;
};

/** The status a one-off should have at `now`, or null when it stays as it is. */
export function next_status(m: Omit<Row, 'id' | 'page_id' | 'slug'>, now: Date): 'in_progress' | 'completed' | null {
  if (m.rrule !== null) return null;
  const started = m.status === 'in_progress' || m.status === 'verifying';
  const ended = m.scheduled_end <= now;
  if (m.status === 'scheduled' && m.auto_start && m.scheduled_start <= now)
    return ended && m.auto_complete ? 'completed' : 'in_progress';
  if (started && m.auto_complete && ended) return 'completed';
  return null;
}

const KIND: Record<string, EventKind> = { in_progress: 'maintenance_started', completed: 'maintenance_completed' };

async function advance(db: Queryable, id: string, now: Date): Promise<'in_progress' | 'completed' | null> {
  return tx(db, async (c) => {
    const m = (await c.query<Row>(
      `SELECT m.id, m.page_id, p.slug, m.status, m.rrule, m.auto_start, m.auto_complete,
              m.scheduled_start, m.scheduled_end
       FROM maintenances m JOIN pages p ON p.id = m.page_id
       WHERE m.id = $1 FOR UPDATE OF m`, [id])).rows[0];
    if (!m) return null;
    const next = next_status(m, now);
    if (!next) return null;
    await c.query('UPDATE maintenances SET status = $2 WHERE id = $1', [id, next]);
    await record(c, m.page_id, AUTOMATION_ACTOR, 'update', 'maintenance', id,
      { status: m.status }, { status: next, at: serde_datetime(now) });
    // A window that passed while the service was stopped only gets its
    // completed notice; it never ran in front of anyone.
    await enqueueMaintenance(c, m.page_id, id, KIND[next]);
    const ids = (await c.query<{ component_id: string }>(
      'SELECT component_id FROM maintenance_components WHERE maintenance_id = $1 AND page_id = $2 ORDER BY component_id',
      [id, m.page_id])).rows.map((r) => r.component_id);
    for (const component of ids) await reconcileComponent(c, component, now);
    await notify_page_event(c, { page_id: m.page_id, kind: 'maintenance', id, slug: m.slug, op: 'update' });
    return next;
  });
}

/** The reminder's key (REMINDER_KEY_SQL): one per window start, so a moved window is reminded again. */
export const reminder_key = (id: string, start: Date) => `${id}:reminder:${start.getTime()}`;

async function remind(db: Queryable, id: string, now: Date): Promise<boolean> {
  return tx(db, async (c) => {
    // Re-read under the lock: an edit or a long lock wait may have changed
    // what was selected. The window must still start after the later of the
    // sweep's time and the clock now.
    const m = (await c.query<{ page_id: string; key: string }>(
      `SELECT m.page_id, ${REMINDER_KEY_SQL} AS key FROM maintenances m
       WHERE m.id = $4 AND ${REMIND_WHERE}
         AND m.scheduled_start > greatest($1::timestamptz, clock_timestamp())
       FOR UPDATE`,
      [now, new Date(now.getTime() + REMINDER_LEAD_MS), REMINDER_LEAD_MS, id])).rows[0];
    if (!m) return false;
    const sent = await c.query(
      `SELECT 1 FROM notification_events WHERE page_id = $1 AND kind = 'maintenance_reminder' AND event_key = $2`,
      [m.page_id, m.key]);
    if (sent.rowCount) return false;
    await enqueueMaintenanceKeyed(c, m.page_id, id, 'maintenance_reminder', m.key);
    return true;
  });
}

export interface SweepResult { started: number; completed: number; components: number; reminded: number }

/** Stops between windows once `signal` aborts (job expiry or shutdown); each window is its own transaction. */
export async function sweep_maintenances(db: Queryable, now = new Date(), signal?: AbortSignal): Promise<SweepResult> {
  const out: SweepResult = { started: 0, completed: 0, components: 0, reminded: 0 };
  const due = (await db.query<{ id: string }>(DUE_SQL, [now])).rows;
  for (const { id } of due) {
    if (signal?.aborted) return out;
    const next = await advance(db, id, now);
    if (next === 'completed') out.completed++;
    else if (next === 'in_progress') out.started++;
  }
  if (signal?.aborted) return out;
  const soon = (await db.query<{ id: string }>(
    REMIND_SQL, [now, new Date(now.getTime() + REMINDER_LEAD_MS), REMINDER_LEAD_MS])).rows;
  for (const { id } of soon) {
    if (signal?.aborted) return out;
    if (await remind(db, id, now)) out.reminded++;
  }
  if (signal?.aborted) return out;
  for (const { component_id } of (await db.query<{ component_id: string }>(SERIES_COMPONENTS_SQL)).rows) {
    if (signal?.aborted) return out;
    if ((await reconcileComponent(db, component_id, now)).changed) out.components++;
  }
  return out;
}
