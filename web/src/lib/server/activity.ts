// Activity log reader (status-page#32): the page's audit_log, newest first,
// for admins. Rows are written by `record()` with every admin and subscriber
// change: the changed fields as they were and became, including the text of a
// corrected incident update. Credentials and subscriber addresses are never
// written to it.
import type { Queryable } from "./db";
import { HttpError, json, one } from "./http";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENTITY_TYPE = /^[a-z_]{1,40}$/;
const headers = { "cache-control": "no-store" };

function bad(message: string): never {
  throw new HttpError(400, message);
}

/** GET /api/v1/pages/:id/activity?entity_type=&entity_id=&limit=&cursor= */
export async function pageActivity(
  db: Queryable,
  page_id: string,
  url: URL,
): Promise<Response> {
  await one(db, "SELECT id FROM pages WHERE id=$1", [page_id], "page");
  const p = url.searchParams;
  const entityType = p.get("entity_type");
  if (entityType !== null && !ENTITY_TYPE.test(entityType))
    bad("invalid entity_type");
  const entityId = p.get("entity_id");
  if (entityId !== null && !UUID.test(entityId)) bad("invalid entity_id");
  const rawLimit = p.get("limit") ?? "50";
  const limit = Number(rawLimit);
  if (!/^\d+$/.test(rawLimit) || limit < 1 || limit > 100)
    bad("limit must be an integer from 1 to 100");
  const cursor = p.get("cursor");
  if (cursor !== null && !UUID.test(cursor)) bad("invalid cursor");

  // One statement: the cursor row (on this page) bounds the next page by its
  // own (created_at, id), read in SQL so no precision is lost. The statement
  // always returns one row, so a cursor that is missing or from another page
  // is told apart from an empty page.
  const r = (
    await db.query(
      `WITH c AS (SELECT created_at, id FROM audit_log WHERE id=$4 AND page_id=$1)
       SELECT EXISTS (SELECT 1 FROM c) AS cursor_found,
              COALESCE((
                SELECT json_agg(x ORDER BY x.at DESC, x.id DESC)
                FROM (
                  SELECT a.id, a.actor, a.action, a.entity_type, a.entity_id, a.before, a.after,
                         to_char(a.created_at AT TIME ZONE 'UTC',
                                 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
                         a.created_at AS at
                  FROM audit_log a
                  WHERE a.page_id=$1
                    AND ($2::text IS NULL OR a.entity_type=$2)
                    AND ($3::uuid IS NULL OR a.entity_id=$3)
                    AND ($4::uuid IS NULL OR (a.created_at, a.id) < (SELECT created_at, id FROM c))
                  ORDER BY a.created_at DESC, a.id DESC
                  LIMIT $5
                ) x
              ), '[]'::json) AS rows`,
      [page_id, entityType, entityId, cursor, limit + 1],
    )
  ).rows[0] as {
    cursor_found: boolean;
    rows: Array<Record<string, unknown>> | string;
  };
  if (cursor !== null && !r.cursor_found) bad("invalid cursor");
  const rows = (typeof r.rows === "string" ? JSON.parse(r.rows) : r.rows).map(
    ({ at: _at, ...row }: Record<string, unknown>) => row,
  ) as Array<{ id: string } & Record<string, unknown>>;
  const activity = rows.slice(0, limit);
  return json(
    { activity, nextCursor: rows.length > limit ? activity.at(-1)!.id : null },
    200,
    headers,
  );
}
