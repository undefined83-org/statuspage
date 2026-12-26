// status-page#32: per-page roles, as ADR 0001 planned them. A global admin
// (admin_users.is_admin, the service token or an all-pages admin key) reaches
// everything. Any other signed-in user reaches a page only through a row in
// admin_page_roles:
//   viewer  reads the page: components, incidents, maintenance, metrics, templates;
//   editor  also runs incidents, maintenance, component status and metric data;
//   owner   also changes the page's settings, components (not their probes), templates, metrics,
//           subscribers, webhook, notifications and roles, and reads its activity.
// A page the user has no row on answers 404, so its existence does not leak.
// Creating or deleting pages, reading or changing probe sources and managing API keys stay
// with global admins. Page owners see role holders by user id only: a user's
// email and name come from their sign-in and are shown to global admins.
import type { Principal } from "./auth";
import type { Queryable } from "./db";
import { tx } from "./db";
import { record } from "./mutations";
import { HttpError, body, json, text, one } from "./http";
import { PAGE_ROLE } from "../contract/schemas";

export const ROLES = PAGE_ROLE;
export type Role = (typeof ROLES)[number];
const rank = (r: Role) => ROLES.indexOf(r);
const NO_STORE = { "cache-control": "private, no-store" };
const USER_ID_MAX = 255;

/** Global-only routes: they span pages or create and remove them. */
function adminOnly(path: string, verb: string): boolean {
  return (
    path === "/tokens" ||
    path.startsWith("/tokens/") ||
    // A probe source makes the worker connect wherever its config says, from
    // inside the cluster: not something a page-scoped user may point.
    // Its config can also name internal addresses, so reading it is global too.
    /^\/(components|pages)\/[^/]+\/sources$/.test(path) ||
    path.startsWith("/sources/") ||
    (path === "/pages" && verb === "POST") ||
    (/^\/pages\/[^/]+$/.test(path) && verb === "DELETE")
  );
}

/** Reads that can show personal data or the page's set-up: owners only. The
 * activity log holds before/after copies of subscriber and role changes. */
const OWNER_READS = /^\/pages\/[^/]+\/(subscribers(\/.*)?|webhook|notifications|activity|roles(\/.*)?)$/;
/** Writes an editor may make: incidents, maintenance, component status, metric data. */
const EDITOR_WRITES = [
  /^\/pages\/[^/]+\/(incidents|maintenances)$/,
  /^\/incidents\//,
  /^\/maintenances\//,
  /^\/components\/[^/]+\/status$/,
  /^\/metrics\/[^/]+\/data$/,
];

/** The least role a route needs. */
export function needed(path: string, verb: string): Role {
  if (verb === "GET") return OWNER_READS.test(path) ? "owner" : "viewer";
  return EDITOR_WRITES.some((r) => r.test(path)) ? "editor" : "owner";
}

/** The table that names the page of a route's target id. */
const OWNER_TABLE: [RegExp, string][] = [
  [/^\/components\//, "components"],
  [/^\/incidents\//, "incidents"],
  [/^\/maintenances\//, "maintenances"],
  [/^\/incident-templates\//, "incident_templates"],
  [/^\/metrics\//, "metrics"],
  [/^\/notifications\//, "notification_outbox"],
];

/** The caller's role on the page `target` belongs to, or null with none. */
async function roleFor(db: Queryable, user: string, path: string, target: string): Promise<Role | null> {
  const table = OWNER_TABLE.find(([r]) => r.test(path))?.[1];
  const page = table ? `(SELECT page_id FROM ${table} WHERE id=$2)` : "$2::uuid";
  const row = (
    await db.query<{ role: Role }>(`SELECT role FROM admin_page_roles WHERE user_id=$1 AND page_id=${page}`, [user, target])
  ).rows[0];
  return row?.role ?? null;
}

/**
 * Refuses a non-admin caller the route: 403 for a global-only route or a role
 * below what the route needs, 404 for a page (or a thing on a page) the caller
 * has no role on, whether or not it exists.
 */
export async function authorize(db: Queryable, who: Principal, path: string, verb: string, target: string): Promise<void> {
  if (who.admin) return;
  if (adminOnly(path, verb)) throw new HttpError(403);
  if (path === "/pages") return; // the list is filtered to the caller's pages
  const role = target ? await roleFor(db, who.actor, path, target) : null;
  if (!role) throw new HttpError(404, "Not found");
  if (rank(role) < rank(needed(path, verb))) throw new HttpError(403);
}

/** GET /pages: every page for an admin, the caller's own pages otherwise. */
export async function listPages(db: Queryable, who: Principal): Promise<Response> {
  const rows = who.admin
    ? (await db.query("SELECT id,slug,name FROM pages ORDER BY name,id")).rows
    : (
        await db.query(
          "SELECT p.id,p.slug,p.name FROM pages p JOIN admin_page_roles r ON r.page_id=p.id WHERE r.user_id=$1 ORDER BY p.name,p.id",
          [who.actor],
        )
      ).rows;
  return json(rows);
}

type Row = { user_id: string; email: string | null; name: string | null; role: Role; granted_by: string; granted_at: string };
const COLS = "r.user_id,u.email,u.name,r.role,r.granted_by,r.granted_at";

/** Email and name only for a global admin; a page owner could otherwise read any subject's profile by granting it a role. */
const cols = (admin: boolean) =>
  admin ? COLS : "r.user_id,NULL::text AS email,NULL::text AS name,r.role,r.granted_by,r.granted_at";

async function list(db: Queryable, page: string, admin: boolean, user?: string): Promise<Row[]> {
  return (
    await db.query<Row>(
      `SELECT ${cols(admin)} FROM admin_page_roles r JOIN admin_users u USING (user_id)
       WHERE r.page_id=$1 AND ($2::text IS NULL OR r.user_id=$2) ORDER BY array_position(ARRAY['owner','editor','viewer'], r.role),r.user_id`,
      [page, user ?? null],
    )
  ).rows;
}

/**
 * Serializes role writes on one page and rechecks the caller inside the
 * transaction: a non-admin owner removed or downgraded while their request
 * was in flight changes nothing.
 */
async function lockPage(c: Queryable, page: string, who: Principal): Promise<void> {
  await one(c, "SELECT id FROM pages WHERE id=$1 FOR NO KEY UPDATE", [page], "page");
  if (who.admin) return;
  const mine = (
    await c.query<{ role: Role }>("SELECT role FROM admin_page_roles WHERE page_id=$1 AND user_id=$2", [page, who.actor])
  ).rows[0];
  if (mine?.role !== "owner") throw mine ? new HttpError(403) : new HttpError(404, "Not found");
}

function userId(raw: string): string {
  let id: string;
  try {
    id = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "Invalid user id");
  }
  if (!id.trim() || id.length > USER_ID_MAX || /[\0-\x1f]/.test(id)) throw new HttpError(400, "Invalid user id");
  return id;
}

/**
 * /pages/:id/roles and /pages/:id/roles/:user_id. A role is granted by the
 * user's sign-in subject; a user who has not signed in yet gets an identity
 * row so the grant is waiting at their first sign-in. Granting never makes
 * anyone a global admin, and a global admin's own access needs no role.
 */
export async function pageRoles(
  db: Queryable,
  request: Request,
  page: string,
  rawUser: string | null,
  verb: string,
  who: Principal,
): Promise<Response> {
  const actor = who.actor;
  await one(db, "SELECT id FROM pages WHERE id=$1", [page], "page");
  if (rawUser === null) return json(await list(db, page, who.admin), 200, NO_STORE);
  const user = userId(rawUser);
  if (verb === "GET") {
    const [row] = await list(db, page, who.admin, user);
    if (!row) throw new HttpError(404, "Role not found");
    return json(row, 200, NO_STORE);
  }
  if (verb === "DELETE") {
    await tx(db, async (c) => {
      await lockPage(c, page, who);
      const gone = await c.query<{ role: Role }>(
        "DELETE FROM admin_page_roles WHERE page_id=$1 AND user_id=$2 RETURNING role",
        [page, user],
      );
      if (!gone.rowCount) throw new HttpError(404, "Role not found");
      await record(c, page, actor, "delete", "page_role", null, { user_id: user, role: gone.rows[0].role }, null, "lock");
    });
    return text("", 204, NO_STORE);
  }
  const b = await body(request, 4 * 1024);
  if (b === null || typeof b !== "object" || Array.isArray(b) || !ROLES.includes(b.role))
    throw new HttpError(400, `role must be one of ${ROLES.join(", ")}`);
  const role = b.role as Role;
  const row = await tx(db, async (c) => {
    await lockPage(c, page, who);
    await c.query("INSERT INTO admin_users (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", [user]);
    // Read under the page lock, so the audit entry names the transition that happens.
    const before = (
      await c.query<{ role: Role }>("SELECT role FROM admin_page_roles WHERE page_id=$1 AND user_id=$2", [page, user])
    ).rows[0];
    await c.query(
      `INSERT INTO admin_page_roles (page_id,user_id,role,granted_by,granted_at) VALUES ($1,$2,$3,$4,clock_timestamp())
       ON CONFLICT (page_id,user_id) DO UPDATE SET role=excluded.role,granted_by=excluded.granted_by,granted_at=excluded.granted_at
       WHERE admin_page_roles.role IS DISTINCT FROM excluded.role`,
      [page, user, role, actor],
    );
    if (before?.role !== role)
      await record(c, page, actor, before ? "update" : "create", "page_role", null,
        before ? { user_id: user, role: before.role } : null, { user_id: user, role }, "lock");
    return (await list(c, page, who.admin, user))[0];
  });
  return json(row, 200, NO_STORE);
}
