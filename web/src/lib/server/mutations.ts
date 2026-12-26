import { notify_page_event } from "@status-page/core/page_events";
import type { Queryable } from "./db";
import { HttpError, uuid } from "./http";
import { utc_sql } from "./incident-times";
export const INCIDENT_STATUSES = [
  "investigating",
  "identified",
  "monitoring",
  "resolved",
];
export const INCIDENT_IMPACTS = ["none", "minor", "major", "critical"];
import { record } from "@status-page/core/audit";
export { record };
export async function notify(
  db: Queryable,
  page_id: string,
  id: string,
  slug: string,
  kind: string,
  op = "update",
) {
  await notify_page_event(db, { page_id, id, slug, kind, op });
}
export async function component_set(
  db: Queryable,
  page_id: string,
  requested: unknown,
): Promise<string[]> {
  if (!Array.isArray(requested) || !requested.every(uuid))
    throw new HttpError(400, "invalid component_ids");
  const ids = [...new Set(requested.map((id) => id.toLowerCase()))].sort();
  if (!ids.length) return ids;
  // KEY SHARE, in id order: a concurrent component DELETE either commits first
  // (and the component is reported missing here) or waits for this
  // transaction, so the links inserted after this never hit a vanished row.
  // KEY SHARE does not conflict with the NO KEY UPDATE that status changes take.
  const result = await db.query(
    "SELECT id FROM components WHERE page_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR KEY SHARE",
    [page_id, ids],
  );
  if (result.rows.length !== ids.length)
    throw new HttpError(404, "component not found on page", "not_found");
  return ids;
}
export type Link = "incident" | "maintenance";
export async function linked_components(
  db: Queryable,
  link: Link,
  page_id: string,
  id: string,
): Promise<string[]> {
  return (
    await db.query(
      `SELECT component_id FROM ${link}_components WHERE page_id=$1 AND ${link}_id=$2 ORDER BY component_id`,
      [page_id, id],
    )
  ).rows.map((r) => r.component_id);
}
export async function replace_links(
  db: Queryable,
  link: Link,
  page_id: string,
  id: string,
  ids: string[],
) {
  await db.query(
    `DELETE FROM ${link}_components WHERE page_id=$1 AND ${link}_id=$2`,
    [page_id, id],
  );
  await db.query(
    `INSERT INTO ${link}_components(page_id,${link}_id,component_id) SELECT $1,$2,unnest($3::uuid[])`,
    [page_id, id, ids],
  );
}
export const WITHDRAW_REASON_MAX = 2000;
export function withdraw_reason(value: unknown): string {
  const n = typeof value === "string" ? Array.from(value.trim()).length : 0;
  if (n < 1 || n > WITHDRAW_REASON_MAX)
    throw new HttpError(
      400,
      `reason must contain 1–${WITHDRAW_REASON_MAX} characters after trimming`,
      "invalid_request",
    );
  return (value as string).trim();
}
// Withdrawal leaves status, updates and links as they were: the incident was
// not resolved, it was never real. Mail still queued for it is cancelled, and
// none is sent for the withdrawal itself.
export async function withdraw_incident(
  db: Queryable,
  page_id: string,
  incident_id: string,
  slug: string,
  actor: string,
  reason: string,
) {
  const row = (
    await db.query(
      "UPDATE incidents SET withdrawn_at=now(),withdrawn_by=$3,withdrawn_reason=$4 WHERE id=$1 AND page_id=$2 AND withdrawn_at IS NULL RETURNING status,withdrawn_at",
      [incident_id, page_id, actor, reason],
    )
  ).rows[0];
  if (!row)
    throw new HttpError(
      409,
      "Incident already withdrawn",
      "incident_withdrawn",
    );
  const cancelled =
    (
      await db.query(
        "UPDATE notification_outbox SET state='cancelled',cancelled_at=now(),cancelled_by='withdrawn',locked_until=NULL,updated_at=now() WHERE page_id=$1 AND event_id=$2 AND state IN ('pending','failed')",
        [page_id, incident_id],
      )
    ).rowCount ?? 0;
  await record(
    db,
    page_id,
    actor,
    "withdraw",
    "incident",
    incident_id,
    { status: row.status, withdrawn_at: null },
    {
      status: row.status,
      withdrawn_at: row.withdrawn_at,
      reason,
      cancelled_notifications: cancelled,
    },
  );
  await notify(db, page_id, incident_id, slug, "incident");
}
// status-page#32: postmortems. A draft is saved, then published once the
// incident is resolved; publishing never mails anyone.
export const POSTMORTEM_MAX = 50_000;
export function postmortem_body(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  const n = Array.from(text).length;
  if (n < 1 || n > POSTMORTEM_MAX || text.includes("\0") || !text.isWellFormed())
    throw new HttpError(
      400,
      `body must contain 1–${POSTMORTEM_MAX} characters after trimming, valid Unicode and no NUL`,
      "invalid_request",
    );
  return text;
}
type PostmortemAction = "save" | "publish" | "unpublish" | "delete";
export async function postmortem(
  db: Queryable,
  incident_id: string,
  actor: string,
  action: PostmortemAction,
  body?: string,
) {
  const r = (
    await db.query(
      "SELECT i.page_id,i.status,i.withdrawn_at,i.postmortem_body,i.postmortem_published_at,p.slug FROM incidents i JOIN pages p ON p.id=i.page_id WHERE i.id=$1 FOR UPDATE OF i",
      [incident_id],
    )
  ).rows[0];
  if (!r) throw new HttpError(404, "incident not found");
  if (r.withdrawn_at)
    throw new HttpError(409, "Incident has been withdrawn", "incident_withdrawn");
  const before = {
    body: r.postmortem_body as string | null,
    published: r.postmortem_published_at !== null,
  };
  let sql: string;
  if (action === "save")
    sql =
      "UPDATE incidents SET postmortem_body=$2,postmortem_updated_at=now() WHERE id=$1";
  else if (action === "delete") {
    if (before.body === null) throw new HttpError(404, "postmortem not found");
    sql =
      "UPDATE incidents SET postmortem_body=NULL,postmortem_updated_at=NULL,postmortem_published_at=NULL WHERE id=$1";
  } else if (action === "publish") {
    if (before.body === null) throw new HttpError(404, "postmortem not found");
    if (r.status !== "resolved")
      throw new HttpError(
        409,
        "A postmortem is published after the incident is resolved",
        "incident_unresolved",
      );
    sql =
      "UPDATE incidents SET postmortem_published_at=coalesce(postmortem_published_at,now()) WHERE id=$1";
  } else {
    if (before.body === null) throw new HttpError(404, "postmortem not found");
    sql = "UPDATE incidents SET postmortem_published_at=NULL WHERE id=$1";
  }
  const after = (
    await db.query(
      `${sql} RETURNING postmortem_body,${utc_sql("postmortem_updated_at")} postmortem_updated_at,${utc_sql("postmortem_published_at")} postmortem_published_at`,
      action === "save" ? [incident_id, body] : [incident_id],
    )
  ).rows[0];
  await record(db, r.page_id, actor, `postmortem_${action}`, "incident", incident_id, before, {
    body: after.postmortem_body,
    published: after.postmortem_published_at !== null,
  });
  // Only a change readers can see refreshes the public page.
  if (before.published || after.postmortem_published_at !== null)
    await notify(db, r.page_id, incident_id, r.slug, "incident");
  return {
    id: incident_id,
    postmortem_body: after.postmortem_body,
    postmortem_updated_at: after.postmortem_updated_at,
    postmortem_published_at: after.postmortem_published_at,
  };
}
