// Temporary db/src/notify.rs adapter. Uses the existing outbox, dedupe and subscription predicates.
import { enqueueEvent, type Event } from "@status-page/core/notify";
import type { Queryable } from "../db";
import { Series } from "@status-page/core/maintenance";
export async function enqueue_event(
  db: Queryable,
  event: {
    page_id: string;
    kind: string;
    event_key: string;
    event_id: string;
    component_ids: string[];
    payload: unknown;
  },
) {
  return enqueueEvent(db, event as Event);
}
async function payload_context(db: Queryable, page_id: string, ids: string[]) {
  const p = (
    await db.query("SELECT name,slug FROM pages WHERE id=$1", [page_id])
  ).rows[0];
  const components = (
    await db.query(
      "SELECT id,name FROM components WHERE page_id=$1 AND id=ANY($2::uuid[]) AND NOT public_hidden ORDER BY position,name",
      [page_id, ids],
    )
  ).rows;
  return { page_name: p.name, page_slug: p.slug, components: components.map((r) => r.name), component_ids: components.map((r) => r.id) };
}
export async function enqueue_incident(
  db: Queryable,
  page_id: string,
  incident_id: string,
  kind: string,
  update_id: string,
) {
  const incident = (
    await db.query(
      "SELECT title,status,impact FROM incidents WHERE id=$1 AND page_id=$2",
      [incident_id, page_id],
    )
  ).rows[0];
  const update = (
    await db.query(
      "SELECT body FROM incident_updates WHERE id=$1 AND incident_id=$2 AND page_id=$3",
      [update_id, incident_id, page_id],
    )
  ).rows[0];
  const ids = (
    await db.query(
      "SELECT component_id FROM incident_components WHERE incident_id=$1 AND page_id=$2",
      [incident_id, page_id],
    )
  ).rows.map((r) => r.component_id);
  return enqueue_event(db, {
    page_id,
    kind,
    event_key: kind === "incident_created" ? incident_id : update_id,
    event_id: incident_id,
    component_ids: ids,
    payload: {
      ...(await payload_context(db, page_id, ids)),
      ...incident,
      body: update.body,
    },
  });
}
export async function enqueue_maintenance_keyed(
  db: Queryable,
  page_id: string,
  id: string,
  kind: string,
  key: string,
) {
  const m = (
    await db.query("SELECT * FROM maintenances WHERE id=$1 AND page_id=$2", [
      id,
      page_id,
    ])
  ).rows[0];
  // A maintenance hidden from the public page sends no subscriber notice
  // (status-page#62); its status and recurrence still change as asked.
  if (m.public_hidden) return;
  const ids = (
    await db.query(
      "SELECT component_id FROM maintenance_components WHERE maintenance_id=$1 AND page_id=$2",
      [id, page_id],
    )
  ).rows.map((r) => r.component_id);
  const { title, body, status, scheduled_start, scheduled_end } = m;
  let recurrence = null;
  if (m.rrule) {
    try {
      recurrence = Series.from_stored(
        m.rrule,
        scheduled_start,
        scheduled_end,
      ).describe();
    } catch {
      // Omit an invalid stored recurrence rule from the notice payload.
    }
  }
  return enqueue_event(db, {
    page_id,
    kind,
    event_key: key,
    event_id: id,
    component_ids: ids,
    payload: {
      ...(await payload_context(db, page_id, ids)),
      title,
      body,
      status,
      scheduled_start: scheduled_start.toISOString().replace(/\.000Z$/, "Z"),
      scheduled_end: scheduled_end.toISOString().replace(/\.000Z$/, "Z"),
      recurrence,
    },
  });
}
export const enqueue_maintenance = (
  db: Queryable,
  page_id: string,
  id: string,
  kind: string,
) => enqueue_maintenance_keyed(db, page_id, id, kind, id);
export async function cancel_for_event(
  db: Queryable,
  page_id: string,
  event_id: string,
  by: string,
) {
  return (
    (
      await db.query(
        `UPDATE notification_outbox SET state='cancelled',cancelled_at=now(),cancelled_by=$3,locked_until=NULL,updated_at=now() WHERE page_id=$1 AND event_id=$2 AND state IN ('pending','failed')`,
        [page_id, event_id, by],
      )
    ).rowCount ?? 0
  );
}
