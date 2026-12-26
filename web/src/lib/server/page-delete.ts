import pRetry from "p-retry";
import type { Queryable } from "./db";
import { tx } from "./db";
import { HttpError, one } from "./http";
import { notify } from "./mutations";
import { root_slug } from "./root";

// What the cascade removes, counted before it runs. Keys are stable API names.
const REMOVED = [
  ["components", "components"],
  ["component_groups", "component_groups"],
  ["incidents", "incidents"],
  ["maintenances", "maintenances"],
  ["subscribers", "subscribers"],
  ["metrics", "metrics"],
  ["incident_templates", "incident_templates"],
  ["api_tokens", "api_tokens"],
  ["incident_webhooks", "webhooks"],
  ["audit_log", "audit_entries"],
] as const;

export type PageDeletion = {
  page_id: string;
  slug: string;
  name: string;
  created_at: string;
  deleted_by: string;
  deleted_at: string;
  removed: Record<string, number>;
};

// status-page#32: delete a page and everything on it. The caller repeats the
// page's slug as `confirm`, the page served at the bare host cannot be
// deleted, and a page_deletions row keeps who deleted what after the page's
// own audit trail has gone with it.
export async function deletePage(
  db: Queryable,
  page_id: string,
  confirm: string | null,
  actor: string,
): Promise<PageDeletion> {
  // A writer that already holds a row on this page and then needs the page's
  // key lock (an insert's foreign key check) deadlocks with the delete, which
  // holds the page first. PostgreSQL aborts one of the two; when that is the
  // delete, it runs again. A writer that loses gets 503 (hooks.server.ts).
  return pRetry(() => deleteOnce(db, page_id, confirm, actor), {
    retries: 2,
    minTimeout: 20,
    maxTimeout: 200,
    randomize: true,
    shouldRetry: ({ error }) => (error as { code?: unknown }).code === "40P01",
  });
}

async function deleteOnce(
  db: Queryable,
  page_id: string,
  confirm: string | null,
  actor: string,
): Promise<PageDeletion> {
  return tx(db, async (c) => {
    // Same order as a component delete: the scheduler's lock, then the queued
    // checks, then the page, so a finishing probe waits instead of deadlocking.
    await c.query("SELECT pg_advisory_xact_lock(8421001)");
    await c.query(
      "SELECT id FROM component_checks WHERE page_id=$1 ORDER BY id FOR UPDATE",
      [page_id],
    );
    const p = await one(
      c,
      "SELECT id,slug,name,created_at FROM pages WHERE id=$1 FOR UPDATE",
      [page_id],
      "page",
    );
    // A page created with an empty slug is confirmed by its id instead, so an
    // empty confirm never passes.
    if (!confirm || confirm !== (p.slug === "" ? page_id : p.slug))
      throw new HttpError(400, "confirm must equal the page's slug");
    if (p.slug === root_slug())
      throw new HttpError(409, "page_is_root: the page served at the bare host cannot be deleted", "conflict");
    const counts = (
      await c.query(
        `SELECT ${REMOVED.map(([t], i) => `(SELECT count(*) FROM ${t} WHERE page_id=$1)::int AS c${i}`).join(",")}`,
        [page_id],
      )
    ).rows[0];
    const removed = Object.fromEntries(REMOVED.map(([, k], i) => [k, counts[`c${i}`] as number]));
    const row = (
      await c.query(
        `INSERT INTO page_deletions(page_id,slug,name,created_at,deleted_by,removed)
         VALUES($1,$2,$3,$4,$5,$6) RETURNING deleted_at`,
        [page_id, p.slug, p.name, p.created_at, actor, JSON.stringify(removed)],
      )
    ).rows[0];
    await c.query("DELETE FROM pages WHERE id=$1", [page_id]);
    // No slug in the event: NOTIFY payloads stop at 8000 bytes, and a long slug
    // must not make its page undeletable. Live views resync on any page event.
    await notify(c, page_id, page_id, "", "page", "delete");
    return {
      page_id,
      slug: p.slug,
      name: p.name,
      created_at: new Date(p.created_at).toISOString(),
      deleted_by: actor,
      deleted_at: new Date(row.deleted_at).toISOString(),
      removed,
    };
  });
}
