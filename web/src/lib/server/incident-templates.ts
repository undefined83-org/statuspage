// Incident templates (status-page#32): stored wording, status, impact and
// components that an incident can be created from. An incident copies the
// template's values when it is created and keeps no link to it.
import type { Queryable } from "./db";
import { tx } from "./db";
import { HttpError, json, one, text, uuid } from "./http";
import { INCIDENT_IMPACTS, INCIDENT_STATUSES, component_set, record } from "./mutations";

export const OVERRIDE_STATUSES = ["operational", "degraded", "partial_outage", "major_outage", "maintenance"];
const LIMITS = { name: 100, title: 300, body: 16000 } as const;
const headers = { "cache-control": "private, no-store" };

export type TemplateRow = {
  id: string;
  page_id: string;
  name: string;
  title: string;
  body: string;
  status: string;
  impact: string;
  component_ids: string[];
  components: Record<string, string>;
  created_at: string;
  updated_at: string;
};

const SELECT = `SELECT t.id, t.page_id, t.name, t.title, t.body, t.status, t.impact,
  ARRAY(SELECT component_id FROM incident_template_components c
        WHERE c.template_id=t.id AND c.status IS NULL ORDER BY component_id) AS component_ids,
  COALESCE((SELECT jsonb_object_agg(component_id, status) FROM incident_template_components c
            WHERE c.template_id=t.id AND c.status IS NOT NULL), '{}'::jsonb) AS components,
  t.created_at, t.updated_at
  FROM incident_templates t`;

function str(b: Record<string, unknown>, field: keyof typeof LIMITS, needed: boolean): string | undefined {
  const v = b[field];
  if (v === undefined && !needed) return undefined;
  const s = typeof v === "string" ? v.trim() : "";
  if (!s || Array.from(s).length > LIMITS[field] || s.includes("\0") || !s.isWellFormed())
    throw new HttpError(400, `${field} must contain 1–${LIMITS[field]} characters after trimming and no NUL`);
  return s;
}

type Fields = {
  name?: string;
  title?: string;
  body?: string;
  status?: string;
  impact?: string;
  links?: Map<string, string | null>;
};

function fields(b: Record<string, unknown>, creating: boolean): Fields {
  const f: Fields = {
    name: str(b, "name", creating),
    title: str(b, "title", creating),
    body: str(b, "body", creating),
  };
  if (b.status !== undefined) {
    if (typeof b.status !== "string" || !INCIDENT_STATUSES.includes(b.status))
      throw new HttpError(400, "invalid status");
    f.status = b.status;
  }
  if (b.impact !== undefined) {
    if (typeof b.impact !== "string" || !INCIDENT_IMPACTS.includes(b.impact))
      throw new HttpError(400, "invalid impact");
    f.impact = b.impact;
  }
  // null counts as not sent, as everywhere in this API.
  if (b.component_ids != null || b.components != null) {
    const ids = b.component_ids ?? [];
    const map = b.components ?? {};
    if (!Array.isArray(ids) || !ids.every(uuid)) throw new HttpError(400, "invalid component_ids");
    if (typeof map !== "object" || map === null || Array.isArray(map))
      throw new HttpError(400, "invalid components");
    const links = new Map<string, string | null>();
    for (const id of ids) links.set(id.toLowerCase(), null);
    for (const [id, status] of Object.entries(map)) {
      if (!uuid(id) || typeof status !== "string" || !OVERRIDE_STATUSES.includes(status))
        throw new HttpError(400, "invalid components");
      if (links.get(id.toLowerCase())) throw new HttpError(400, "duplicate component id in components");
      links.set(id.toLowerCase(), status);
    }
    if (links.size > 200) throw new HttpError(400, "at most 200 components");
    f.links = links;
  }
  return f;
}

// Lock order: the components first (KEY SHARE, in id order), then the link
// rows. A component DELETE takes the component's row lock before it cascades
// into the links, so it either finishes first (and the component is reported
// missing) or waits for this transaction; it never holds a link this one
// waits for. Links that stay are left in place, not deleted and re-inserted.
async function setLinks(c: Queryable, page_id: string, template: string, links: Map<string, string | null>) {
  const ids = [...links.keys()].sort();
  if (ids.length) await component_set(c, page_id, ids);
  await c.query(
    "DELETE FROM incident_template_components WHERE template_id=$1 AND NOT (component_id = ANY($2::uuid[]))",
    [template, ids],
  );
  if (ids.length)
    await c.query(
      `INSERT INTO incident_template_components(template_id,page_id,component_id,status)
       SELECT $1,$2,k,v FROM unnest($3::uuid[],$4::text[]) AS x(k,v)
       ON CONFLICT (template_id,component_id) DO UPDATE SET status=excluded.status
         WHERE incident_template_components.status IS DISTINCT FROM excluded.status`,
      [template, page_id, ids, ids.map((id) => links.get(id)!)],
    );
}

const read = (q: Queryable, template: string) =>
  one(q, `${SELECT} WHERE t.id=$1`, [template], "incident template") as Promise<TemplateRow>;

function audit(t: TemplateRow) {
  const { id: _i, page_id: _p, created_at: _c, updated_at: _u, ...rest } = t;
  return rest;
}

function conflict(e: unknown): never {
  if ((e as { code?: string }).code === "23505")
    throw new HttpError(409, "a template with this name already exists on the page", "conflict");
  throw e;
}

/** GET|POST /api/v1/pages/:id/incident-templates */
export async function pageTemplates(
  db: Queryable,
  page_id: string,
  verb: string,
  b: Record<string, unknown> | null,
  actor: string,
): Promise<Response> {
  if (verb === "GET") {
    await one(db, "SELECT id FROM pages WHERE id=$1", [page_id], "page");
    return json((await db.query(`${SELECT} WHERE t.page_id=$1 ORDER BY t.name, t.id`, [page_id])).rows, 200, headers);
  }
  const f = fields(b!, true);
  const row = await tx(db, async (c) => {
    await one(c, "SELECT id FROM pages WHERE id=$1 FOR KEY SHARE", [page_id], "page");
    const { id } = await one(
      c,
      `INSERT INTO incident_templates(page_id,name,title,body,status,impact)
       VALUES($1,$2,$3,$4,COALESCE($5,'investigating'),COALESCE($6,'minor')) RETURNING id`,
      [page_id, f.name, f.title, f.body, f.status ?? null, f.impact ?? null],
      "incident template",
    ).catch(conflict);
    if (f.links) await setLinks(c, page_id, id, f.links);
    const t = await read(c, id);
    await record(c, page_id, actor, "create", "incident_template", id, null, audit(t));
    return t;
  });
  return json(row, 201, headers);
}

/** GET|PATCH|DELETE /api/v1/incident-templates/:id */
export async function oneTemplate(
  db: Queryable,
  template: string,
  verb: string,
  b: Record<string, unknown> | null,
  actor: string,
): Promise<Response> {
  if (verb === "GET") return json(await read(db, template), 200, headers);
  if (verb === "DELETE") {
    await tx(db, async (c) => {
      await one(c, "SELECT id FROM incident_templates WHERE id=$1 FOR UPDATE", [template], "incident template");
      const t = await read(c, template);
      await c.query("DELETE FROM incident_templates WHERE id=$1", [template]);
      await record(c, t.page_id, actor, "delete", "incident_template", template, audit(t), null);
    });
    return text("", 204, headers);
  }
  const f = fields(b!, false);
  const row = await tx(db, async (c) => {
    // Lock first, then read: under READ COMMITTED a locking read of the row can
    // see a concurrent writer's new row with its old links. The next statement
    // sees both committed.
    await one(c, "SELECT id FROM incident_templates WHERE id=$1 FOR UPDATE", [template], "incident template");
    const before = await read(c, template);
    await c
      .query(
        `UPDATE incident_templates SET name=COALESCE($2,name), title=COALESCE($3,title), body=COALESCE($4,body),
           status=COALESCE($5,status), impact=COALESCE($6,impact), updated_at=now() WHERE id=$1`,
        [template, f.name ?? null, f.title ?? null, f.body ?? null, f.status ?? null, f.impact ?? null],
      )
      .catch(conflict);
    if (f.links) await setLinks(c, before.page_id, template, f.links);
    const after = await read(c, template);
    await record(c, before.page_id, actor, "update", "incident_template", template, audit(before), audit(after));
    return after;
  });
  return json(row, 200, headers);
}

/**
 * The incident create body with the template's values filled in where the
 * request leaves a field out. Components come from the template only when the
 * request names none (no `component_ids`, `component_id` or `components`).
 */
export async function withTemplate(
  db: Queryable,
  page_id: string,
  b: Record<string, any>,
): Promise<Record<string, any>> {
  if (b.template_id == null) return b;
  if (!uuid(b.template_id)) throw new HttpError(422, "invalid field `template_id`");
  const t = (
    await db.query(`${SELECT} WHERE t.id=$1 AND t.page_id=$2`, [b.template_id, page_id])
  ).rows[0] as TemplateRow | undefined;
  if (!t) throw new HttpError(404, "incident template not found on page", "not_found");
  const own = b.component_ids != null || b.component_id != null || b.components != null;
  return {
    ...b,
    title: b.title ?? t.title,
    body: b.body ?? t.body,
    status: b.status ?? t.status,
    impact: b.impact ?? t.impact,
    ...(own ? {} : { component_ids: t.component_ids, components: t.components }),
  };
}
