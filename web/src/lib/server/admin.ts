import type { Queryable } from "./db";
import type { z } from "zod";
import * as contract from "../contract/schemas";
import { tx } from "./db";
import { HttpError, body, json, text, uuid, required, one, notFound } from "./http";
import { firstPage } from "./first-page";
import { readers } from "./config";
import { require_principal } from "./auth";
import { authorize, listPages, pageRoles } from "./page-roles";
import { metricAdmin } from "./metrics";
import {
  component_set,
  linked_components,
  replace_links,
  record,
  notify,
  withdraw_incident,
  withdraw_reason,
  postmortem,
  postmortem_body,
  INCIDENT_STATUSES,
  INCIDENT_IMPACTS,
} from "./mutations";
import {
  enqueue_incident,
  enqueue_maintenance,
  enqueue_maintenance_keyed,
  cancel_for_event,
} from "./adapters/notify";
import { Series, RruleError } from "@status-page/core/maintenance";
import { next_status } from "@status-page/core/maintenance_auto";
import { upsert_component_group } from "@status-page/core/component_groups";
import { serde_datetime } from "@status-page/core/json";
import { in_maintenance, shown_status, type ComponentStatus } from "@status-page/core/reconcile";
import { enqueueIncidentWebhook, receiverSummary, resolveWebhook } from "@status-page/core/webhook";
import { pageActivity } from "./activity";
import { apiTokens } from "./api-tokens";
import { deletePage } from "./page-delete";
import { exportSubscribers, importSubscribers } from "./subscriber-csv";
import { OVERRIDE_STATUSES, oneTemplate, pageTemplates, withTemplate } from "./incident-templates";
export const utc_z = (v: Date | string) =>
  new Date(v).toISOString().replace(/\.\d{3}Z$/, "Z");
const maintenanceKind = (s: string) =>
  (
    ({
      scheduled: "maintenance_scheduled",
      in_progress: "maintenance_started",
      completed: "maintenance_completed",
    }) as Record<string, string>
  )[s];
// One roster row: id, email, state, created_at and the scopes the address
// follows (page, component, incident), counting a pending request.
const SUBSCRIBER_COLUMNS = `s.id,s.email,s.state,s.created_at,ARRAY(
  SELECT scope FROM (
    SELECT CASE WHEN p.component_id IS NULL THEN 'page' ELSE 'component' END AS scope
    FROM subscriptions p WHERE p.subscriber_id=s.id AND p.page_id=s.page_id
    UNION
    SELECT 'incident' FROM incident_subscriptions f
    WHERE f.subscriber_id=s.id AND f.page_id=s.page_id
    UNION
    SELECT CASE s.pending_subscription->>'type'
      WHEN 'page' THEN 'page' WHEN 'components' THEN 'component' WHEN 'incident' THEN 'incident'
    END WHERE s.state='pending'
  ) scopes WHERE scope IS NOT NULL ORDER BY scope
) AS scope`;
function id(value: string) {
  if (!uuid(value))
    throw new HttpError(
      400,
      `Invalid URL: Cannot parse \`${value}\` to a UUID`,
    );
  return value.toLowerCase();
}
export function maintenance_window(
  title: unknown,
  start: unknown,
  end: unknown,
  status: unknown,
): [Date, Date] {
  required(title, "title");
  required(start, "scheduled_start");
  required(end, "scheduled_end");
  required(status, "status");
  if (!title.trim()) throw new HttpError(400, "title is required");
  if (!["scheduled", "in_progress", "verifying", "completed"].includes(status))
    throw new HttpError(400, "invalid maintenance status");
  const parse = (v: string, key: string) => {
    if (
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(
        v,
      ) ||
      !Number.isFinite(Date.parse(v))
    )
      throw new HttpError(400, `${key} must be RFC3339`);
    return new Date(v);
  };
  const a = parse(start, "scheduled_start"),
    b = parse(end, "scheduled_end");
  if (b <= a)
    throw new HttpError(400, "scheduled_end must be after scheduled_start");
  return [a, b];
}
export function recurrence(
  raw: unknown,
  start: Date,
  end: Date,
  status: string,
): string | null {
  if (raw == null) return null;
  required(raw, "rrule");
  let series;
  try {
    series = Series.from_stored(raw, start, end);
  } catch (e) {
    if (e instanceof RruleError)
      throw new HttpError(400, `${e.code}: ${e.message}`);
    throw e;
  }
  if (!["scheduled", "completed"].includes(status))
    throw new HttpError(
      400,
      "recurring_status: a recurring maintenance is scheduled (active) or completed (ended)",
    );
  return series.rule.canonical();
}
async function pageDetail(db: Queryable, page_id: string) {
  const p = await one(
    db,
    "SELECT id,slug,name FROM pages WHERE id=$1",
    [page_id],
    "page",
  );
  const components = (
    await db.query(
      `SELECT c.id,c.name,c.description,g.name AS "group",c.status,c.status_override,NOT c.public_hidden AS public FROM components c LEFT JOIN component_groups g ON g.id=c.group_id AND g.page_id=c.page_id WHERE c.page_id=$1 ORDER BY coalesce(g.position,2147483647),c.position,c.id`,
      [page_id],
    )
  ).rows;
  const incidents = (
    await db.query(
      `SELECT id,title,status,impact,coalesce((SELECT array_agg(ic.component_id ORDER BY ic.component_id) FROM incident_components ic WHERE ic.incident_id=w.id AND ic.page_id=$1),'{}'::uuid[]) component_ids
 FROM(SELECT id,title,status,impact,0 section,created_at sort_at FROM incidents WHERE page_id=$1 AND status<>'resolved' AND withdrawn_at IS NULL UNION ALL SELECT id,title,status,impact,1 section,coalesce(resolved_at,created_at) sort_at FROM(SELECT id,title,status,impact,resolved_at,created_at FROM incidents WHERE page_id=$1 AND status='resolved' AND withdrawn_at IS NULL ORDER BY resolved_at DESC NULLS LAST,created_at DESC LIMIT 20) r) w ORDER BY section,sort_at DESC,id`,
      [page_id],
    )
  ).rows;
  const maintenances = (
    await db.query(
      `SELECT id,title,body,status,scheduled_start,scheduled_end,rrule,auto_start,auto_complete,NOT public_hidden AS public,coalesce((SELECT array_agg(mc.component_id ORDER BY mc.component_id) FROM maintenance_components mc WHERE mc.maintenance_id=m.id AND mc.page_id=$1),'{}'::uuid[]) component_ids,(SELECT count(*) FROM maintenance_occurrences o WHERE o.maintenance_id=m.id AND o.page_id=$1) occurrences_recorded FROM maintenances m WHERE page_id=$1 ORDER BY scheduled_start DESC LIMIT 50`,
      [page_id],
    )
  ).rows.map((m) => {
    let description = null;
    try {
      if (m.rrule)
        description = Series.from_stored(
          m.rrule,
          m.scheduled_start,
          m.scheduled_end,
        ).describe();
    } catch {
      /* invalid stored rule */
    }
    return {
      ...m,
      scheduled_start: utc_z(m.scheduled_start),
      scheduled_end: utc_z(m.scheduled_end),
      recurrence: description,
      occurrences_recorded: Number(m.occurrences_recorded),
    };
  });
  return { ...p, components, incidents, maintenances };
}
export async function reconcile_component(db: Queryable, component_id: string): Promise<{ status: ComponentStatus }> {
  return tx(db, async (c) => {
    const r = await one(
      c,
      "SELECT * FROM components WHERE id=$1 FOR NO KEY UPDATE",
      [component_id],
      "component",
    );
    const statuses = (
      await c.query(
        `SELECT l.status FROM status_sources s JOIN LATERAL(SELECT h.status FROM component_checks_history h WHERE h.source_id=s.id AND h.component_id=s.component_id AND h.page_id=s.page_id ORDER BY h.observed_at DESC LIMIT 1) l ON true WHERE s.component_id=$1 AND s.page_id=$2 AND s.enabled`,
        [component_id, r.page_id],
      )
    ).rows.map((r) => r.status);
    const severity: Record<string, number> = {
      operational: 0,
      unknown: 1,
      maintenance: 2,
      degraded: 3,
      partial_outage: 4,
      major_outage: 5,
    };
    const next = shown_status(
      r.status_override ??
        statuses.reduce(
          (a, b) => (severity[b] > severity[a] ? b : a),
          statuses.length ? "operational" : "unknown",
        ),
      r.status_override !== null,
      await in_maintenance(c, component_id, new Date()),
    );
    if (next !== r.status) {
      await c.query(
        "UPDATE components SET status=$2,updated_at=now() WHERE id=$1",
        [component_id, next],
      );
      const p = await one(
        c,
        "SELECT slug FROM pages WHERE id=$1",
        [r.page_id],
        "page",
      );
      await notify(c, r.page_id, component_id, p.slug, "component");
    }
    return { status: next };
  });
}
/** Components linked to a maintenance show `maintenance` while it is active; recompute them after it changes. */
async function reconcile_linked(c: Queryable, ids: Iterable<string>) {
  for (const id of [...new Set(ids)].sort()) await reconcile_component(c, id);
}
function auto_flag(v: unknown, key: string): boolean | undefined {
  if (v == null) return undefined;
  if (typeof v !== "boolean") throw new HttpError(400, `${key} must be true or false`);
  return v;
}
async function notification_action(
  db: Queryable,
  actor: string,
  id: string,
  action: string,
) {
  const r = await one(
    db,
    "SELECT page_id,state FROM notification_outbox WHERE id=$1 FOR UPDATE",
    [id],
    "notification",
  );
  if (
    !(action === "retry" ? ["failed"] : ["pending", "failed"]).includes(r.state)
  )
    throw new HttpError(
      409,
      `cannot ${action} a notification that is ${r.state}`,
    );
  if (action === "retry")
    await db.query(
      `UPDATE notification_outbox SET state='pending',attempts=0,next_attempt_at=now(),failed_at=NULL,locked_until=NULL,updated_at=now() WHERE id=$1`,
      [id],
    );
  else
    await db.query(
      `UPDATE notification_outbox SET state='cancelled',cancelled_at=now(),cancelled_by=$2,locked_until=NULL,updated_at=now() WHERE id=$1`,
      [id, `operator:${actor}`],
    );
  const state = action === "retry" ? "pending" : "cancelled";
  await record(
    db,
    r.page_id,
    actor,
    action,
    "notification",
    id,
    { state: r.state },
    { state },
  );
  return { id, state };
}
// Serde rejects type mismatches before handlers; unknown legacy fields remain
// ignored. Integration v1 has its independent, stricter request contract.
// A trimmed single-line display name of 1–255 characters.
function display_name(value: unknown, field: string): string {
  const v = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!v || Array.from(v).length > 255 || v.includes("\0") || !v.isWellFormed())
    throw new HttpError(400, `${field} must contain 1–255 characters after trimming and no NUL`);
  return v;
}
// Trimmed; blank clears. At most 2000 characters, no NUL.
function description(value: string | null): string | null {
  const v = value?.trim() || null;
  if (v !== null && (Array.from(v).length > 2000 || v.includes("\0") || !v.isWellFormed()))
    throw new HttpError(400, "description must be at most 2000 characters and no NUL");
  return v;
}
// Statuspage's `components` map on an incident write: each named component's
// status is set in the same transaction as the incident (status-page#32).
async function set_component_statuses(
  c: Queryable,
  page_id: string,
  actor: string,
  requested: Record<string, string | null>,
): Promise<ComponentChange[]> {
  const changes: ComponentChange[] = [];
  for (const value of Object.values(requested))
    if (value !== null && !OVERRIDE_STATUSES.includes(value))
      throw new HttpError(400, "invalid override status");
  const statuses = Object.fromEntries(Object.entries(requested).map(([k, v]) => [k.toLowerCase(), v]));
  if (Object.keys(statuses).length !== Object.keys(requested).length)
    throw new HttpError(400, "duplicate component id in components");
  for (const id of await component_set(c, page_id, Object.keys(statuses))) {
    // NO KEY UPDATE: it does not conflict with the KEY SHARE locks that
    // incident and maintenance link inserts take, so concurrent writes that
    // link and set the same components cannot deadlock.
    const r = await one(c, "SELECT name,status,status_override FROM components WHERE id=$1 FOR NO KEY UPDATE", [id], "component");
    const value = statuses[id];
    if (r.status_override === value) continue;
    await c.query("UPDATE components SET status_override=$2 WHERE id=$1", [id, value]);
    await record(c, page_id, actor, "set_status_override", "component", id, { status_override: r.status_override }, { status_override: value });
    const { status } = await reconcile_component(c, id);
    if (status !== r.status) changes.push({ id, name: r.name, old_status: r.status, new_status: status });
  }
  return changes;
}
type ComponentChange = { id: string; name: string; old_status: string; new_status: string };
// The status changes an update made, listed on that update in the public API
// as Statuspage's `affected_components` (status-page#32).
async function record_component_changes(c: Queryable, update_id: string, changes: ComponentChange[]) {
  for (const [position, ch] of changes.entries())
    await c.query(
      "INSERT INTO incident_update_components(update_id,component_id,name,old_status,new_status,position) VALUES($1,$2,$3,$4,$5,$6)",
      [update_id, ch.id, ch.name, ch.old_status, ch.new_status, position],
    );
}
// The admin request schemas (status-page#66) pick the wire types: a required
// field is present and not null, an optional one may be null, unknown fields
// are ignored. Each route still checks ranges, enums and text after this.
function request_schema(path: string, method: string): z.ZodObject {
  if (path === "/pages") return contract.PageCreateRequest;
  if (/^\/pages\/[^/]+$/.test(path)) return contract.PagePatchRequest;
  if (/^\/components\/[^/]+$/.test(path)) return contract.ComponentPatchRequest;
  if (/\/components$/.test(path) && path.startsWith("/pages/")) return contract.ComponentCreateRequest;
  if (/\/sources$/.test(path)) return contract.SourceCreateRequest;
  if (/\/status$/.test(path)) return contract.ComponentStatusRequest;
  if (/\/incidents$/.test(path)) return contract.IncidentCreateRequest;
  if (/\/updates$/.test(path)) return contract.IncidentUpdateCreateRequest;
  if (/\/postmortem$/.test(path)) return contract.PostmortemRequest;
  if (/\/withdraw$/.test(path)) return contract.WithdrawRequest;
  if (/\/components$/.test(path)) return contract.IncidentComponentsRequest;
  return method === "PATCH" ? contract.MaintenancePatchRequest : contract.MaintenanceCreateRequest;
}
const deserialize = (detail: string) =>
  new HttpError(422, `Failed to deserialize the JSON body into the target type: ${detail}`);
async function legacy_body(request: Request, path: string, method: string) {
  const b = await body(request);
  if (b === null || typeof b !== "object" || Array.isArray(b))
    throw deserialize("expected a JSON object");
  const schema = request_schema(path, method),
    shape = schema.shape as Record<string, z.ZodType>;
  // A template supplies whichever of title and body the request leaves out.
  const needed = /\/incidents$/.test(path) && b.template_id == null ? ["title", "body"] : [];
  for (const [field, type] of Object.entries(shape))
    if (!type.safeParse(undefined).success || needed.includes(field))
      if (!(field in b) || (b[field] === null && (needed.includes(field) || !type.safeParse(null).success)))
        throw deserialize(`missing or invalid field \`${field}\``);
  const parsed = schema.safeParse(b);
  if (!parsed.success)
    throw deserialize(`invalid field \`${String(parsed.error.issues[0]?.path[0] ?? "")}\``);
  // The raw body: routes read fields the schema leaves loose (branding, config).
  return b;
}
export async function admin(
  db: Queryable,
  request: Request,
): Promise<Response | null> {
  const url = new URL(request.url),
    path = url.pathname.slice("/api/v1".length),
    method = request.method;
  const pageMetrics = /^\/pages\/([^/]+)\/metrics$/;
  const metric = /^\/metrics\/([^/]+)$/;
  const metricData = /^\/metrics\/([^/]+)\/data$/;
  const routes: [RegExp, string[]][] = [
    [pageMetrics, ["GET", "POST"]],
    [metric, ["PATCH", "DELETE"]],
    [metricData, ["GET", "POST"]],
    [/^\/pages$/, ["GET", "POST"]],
    [/^\/tokens$/, ["GET", "POST"]],
    [/^\/tokens\/([^/]+)$/, ["GET", "DELETE"]],
    [/^\/pages\/([^/]+)$/, ["GET", "PATCH", "DELETE"]],
    [/^\/components\/([^/]+)$/, ["PATCH", "DELETE"]],
    [/^\/pages\/([^/]+)\/(components|incidents|maintenances)$/, ["POST"]],
    [/^\/pages\/([^/]+)\/incident-templates$/, ["GET", "POST"]],
    [/^\/incident-templates\/([^/]+)$/, ["GET", "PATCH", "DELETE"]],
    [/^\/components\/([^/]+)\/(sources|status)$/, ["POST"]],
    [/^\/incidents\/([^/]+)\/updates$/, ["POST"]],
    [/^\/incidents\/([^/]+)$/, ["PATCH"]],
    [/^\/incidents\/([^/]+)\/updates\/([^/]+)$/, ["PATCH"]],
    [/^\/components\/([^/]+)\/visibility$/, ["PUT"]],
    [/^\/maintenances\/([^/]+)\/visibility$/, ["PUT"]],
    [/^\/incidents\/([^/]+)\/components$/, ["PUT"]],
    [/^\/incidents\/([^/]+)\/withdraw$/, ["POST"]],
    [/^\/incidents\/([^/]+)\/postmortem$/, ["PUT", "DELETE"]],
    [/^\/incidents\/([^/]+)\/postmortem\/(publish|unpublish)$/, ["POST"]],
    [/^\/maintenances\/([^/]+)$/, ["PATCH", "DELETE"]],
    [/^\/maintenances\/([^/]+)\/occurrences$/, ["GET"]],
    [/^\/pages\/([^/]+)\/subscribers$/, ["GET"]],
    [/^\/pages\/([^/]+)\/activity$/, ["GET"]],
    [/^\/pages\/([^/]+)\/subscribers\/export$/, ["GET"]],
    [/^\/pages\/([^/]+)\/subscribers\/import$/, ["POST"]],
    [/^\/pages\/([^/]+)\/subscribers\/([^/]+)$/, ["GET", "DELETE"]],
    [/^\/pages\/([^/]+)\/webhook$/, ["GET", "PUT", "DELETE"]],
    [/^\/pages\/([^/]+)\/notifications$/, ["GET"]],
    [/^\/pages\/([^/]+)\/notifications\/retry-failed$/, ["POST"]],
    [/^\/notifications\/([^/]+)\/(retry|cancel)$/, ["POST"]],
    [/^\/pages\/([^/]+)\/roles$/, ["GET"]],
    [/^\/pages\/([^/]+)\/roles\/([^/]+)$/, ["GET", "PUT", "DELETE"]],
  ];
  const match = routes.find(([r]) => r.test(path));
  if (!match) return null;
  const route = match[0];
  const isMetricRoute = route === pageMetrics || route === metric || route === metricData;
  if (
    !match[1].includes(method) &&
    !(method === "HEAD" && match[1].includes("GET"))
  )
    return text("", 405, {
      ...(isMetricRoute && { "cache-control": "private, no-store" }),
      allow: match[1]
        .flatMap((m) => (m === "GET" ? ["GET", "HEAD"] : [m]))
        .join(","),
    });
  if (method === "POST" && path === "/pages" && readers.STATUS_PAGE_SELF_SERVICE) {
    const created = await firstPage(db, request, () => legacy_body(request, path, method));
    if (created) return created;
  }
  const who = await require_principal(db, request),
    actor = who.actor,
    verb = method === "HEAD" ? "GET" : method;
  // API keys are named by their 16-hex ident, not a UUID, so they are routed
  // before the UUID target below.
  if (path === "/tokens" || path.startsWith("/tokens/")) {
    await authorize(db, who, path, verb, "");
    return apiTokens(db, request, url, path, verb, actor);
  }
  const m = route.exec(path)!,
    target = m[1] ? id(m[1]) : "";
  await authorize(db, who, path, verb, target);
  if (/^\/pages\/[^/]+\/roles(\/|$)/.test(path))
    return pageRoles(db, request, target, m[2] ?? null, verb, who);
  if (isMetricRoute)
    return metricAdmin(db, request, url, verb,
      route === pageMetrics ? "page" : route === metricData ? "data" : "metric",
      target, actor);
  if (/^\/pages\/[^/]+\/incident-templates$/.test(path))
    return pageTemplates(db, target, verb, verb === "GET" ? null : await body(request, 256 * 1024), actor);
  if (/^\/incident-templates\/[^/]+$/.test(path))
    return oneTemplate(db, target, verb, verb === "PATCH" ? await body(request, 256 * 1024) : null, actor);
  if (path === "/pages" && verb === "GET") return listPages(db, who);
  if (/^\/pages\/[^/]+\/webhook$/.test(path)) {
    const headers = { "cache-control": "private, no-store" };
    if (verb === "GET") {
      const receiver = await one(db,
        "SELECT url, true AS secret_set FROM incident_webhooks WHERE page_id=$1",
        [target], "webhook");
      return json(receiverSummary(receiver), 200, headers);
    }
    if (verb === "DELETE") {
      await tx(db, async (c) => {
        await one(c, "DELETE FROM incident_webhooks WHERE page_id=$1 RETURNING page_id", [target], "webhook");
        await record(c, target, actor, "delete", "incident_webhook", target, { secret_set: true }, null);
      });
      return text("", 204, headers);
    }
    await one(db, "SELECT id FROM pages WHERE id=$1", [target], "page");
    const b = await body(request, 16 * 1024);
    required(b.url, "url");
    required(b.signing_secret, "signing_secret");
    if (!b.signing_secret.trim() || b.signing_secret.length > 4096 || b.signing_secret.includes("\0"))
      throw new HttpError(400, "Signing secret must be nonblank, at most 4096 characters and contain no NUL");
    let url: URL;
    try {
      ({ url } = await resolveWebhook(b.url));
    } catch (error) {
      throw new HttpError(400, (error as Error).message);
    }
    const receiver = await tx(db, async (c) => {
      const row = await one(c, `INSERT INTO incident_webhooks AS w(page_id,url,signing_secret)
        VALUES($1,$2,$3) ON CONFLICT(page_id) DO UPDATE
        SET url=excluded.url, signing_secret=excluded.signing_secret,
          -- status-page#78: a new secret for the same URL keeps the old one signing for 24 hours.
          previous_signing_secret=CASE WHEN w.url=excluded.url AND w.signing_secret<>excluded.signing_secret
            THEN w.signing_secret WHEN w.url=excluded.url THEN w.previous_signing_secret END,
          previous_secret_until=CASE WHEN w.url=excluded.url AND w.signing_secret<>excluded.signing_secret
            THEN now() + interval '24 hours' WHEN w.url=excluded.url THEN w.previous_secret_until END,
          id=CASE WHEN (w.url,w.signing_secret)=(excluded.url,excluded.signing_secret)
                  THEN w.id ELSE excluded.id END
        RETURNING url, true AS secret_set`, [target, url.href, b.signing_secret], "webhook");
      await record(c, target, actor, "set", "incident_webhook", target, null, { secret_set: true });
      return row;
    });
    return json(receiverSummary(receiver), 200, headers);
  }
  // status-page#62: page-level controls that change only what the public
  // sees. Each is audited and wakes live views; none queues subscriber mail,
  // a webhook, or touches probes, uptime, recurrence or timestamps. Hiding an
  // active maintenance recomputes its components' shown status (#32).
  if (/^\/(components|maintenances)\/[^/]+\/visibility$/.test(path)) {
    const table = path.startsWith("/components/") ? "components" : "maintenances",
      kind = table === "components" ? "component" : "maintenance",
      entity = target;
    const b = await body(request, 16 * 1024);
    if (typeof b.public !== "boolean")
      throw new HttpError(400, "public must be true or false");
    return json(
      await tx(db, async (c) => {
        const r = await one(
          c,
          `SELECT e.page_id,e.public_hidden,p.slug FROM ${table} e JOIN pages p ON p.id=e.page_id WHERE e.id=$1 FOR UPDATE OF e`,
          [entity],
          kind,
        );
        const hidden = !b.public;
        if (r.public_hidden !== hidden) {
          await c.query(`UPDATE ${table} SET public_hidden=$2 WHERE id=$1`, [entity, hidden]);
          await record(c, r.page_id, actor, "set_visibility", kind, entity,
            { public: !r.public_hidden }, { public: b.public });
          if (kind === "maintenance")
            await reconcile_linked(c, await linked_components(c, "maintenance", r.page_id, entity));
          await notify(c, r.page_id, entity, r.slug, kind, kind === "component" ? "layout" : "update");
        }
        return { id: entity, public: b.public };
      }),
    );
  }
  const correction = /^\/incidents\/([^/]+)(?:\/updates\/([^/]+))?$/.exec(path);
  if (correction && verb === "PATCH") {
    const incident = target,
      update = correction[2] === undefined ? null : id(correction[2]);
    const b = await body(request, 64 * 1024);
    const field = update ? "body" : "title",
      limit = update ? 16000 : 300,
      value = typeof b[field] === "string" ? b[field].trim() : "";
    if (!value || Array.from(value).length > limit || value.includes("\0") || !value.isWellFormed())
      throw new HttpError(400, `${field} must contain 1–${limit} characters after trimming and no NUL`);
    return json(
      await tx(db, async (c) => {
        const r = await one(
          c,
          "SELECT i.page_id,i.title,p.slug FROM incidents i JOIN pages p ON p.id=i.page_id WHERE i.id=$1 FOR UPDATE OF i",
          [incident],
          "incident",
        );
        if (update) {
          const u = await one(
            c,
            "SELECT body FROM incident_updates WHERE id=$1 AND incident_id=$2 AND page_id=$3 FOR UPDATE",
            [update, incident, r.page_id],
            "incident update",
          );
          if (u.body !== value) {
            await c.query("UPDATE incident_updates SET body=$2 WHERE id=$1", [update, value]);
            await record(c, r.page_id, actor, "correct", "incident_update", update,
              { incident_id: incident, body: u.body }, { incident_id: incident, body: value });
            await notify(c, r.page_id, incident, r.slug, "incident");
          }
          return { id: update, incident_id: incident, body: value };
        }
        if (r.title !== value) {
          await c.query("UPDATE incidents SET title=$2 WHERE id=$1", [incident, value]);
          await record(c, r.page_id, actor, "correct", "incident", incident, { title: r.title }, { title: value });
          await notify(c, r.page_id, incident, r.slug, "incident");
        }
        return { id: incident, title: value };
      }),
    );
  }
  if (/^\/pages\/[^/]+$/.test(path) && verb === "PATCH") {
    const b = await legacy_body(request, path, verb);
    const name = b.name === undefined ? undefined : display_name(b.name, "name");
    await tx(db, async (c) => {
      const r = await one(c, "SELECT name,slug FROM pages WHERE id=$1 FOR UPDATE", [target], "page");
      if (name === undefined || name === r.name) return;
      await c.query("UPDATE pages SET name=$2,updated_at=now() WHERE id=$1", [target, name]);
      await record(c, target, actor, "update", "page", target, { name: r.name }, { name });
      await notify(c, target, target, r.slug, "page");
    });
    return json(await pageDetail(db, target));
  }
  if (/^\/pages\/[^/]+$/.test(path) && verb === "DELETE")
    return json(await deletePage(db, target, url.searchParams.get("confirm"), actor), 200,
      { "cache-control": "private, no-store" });
  if (/^\/components\/[^/]+$/.test(path) && verb === "DELETE") {
    await tx(db, async (c) => {
      // Hold the scheduler's lock (service/src/scheduler.ts) so no check is
      // queued meanwhile, then lock the queued checks before the component, in
      // the order a finishing probe takes them (queue row, then the component
      // through the history foreign key), so they wait instead of deadlocking.
      await c.query("SELECT pg_advisory_xact_lock(8421001)");
      await c.query("SELECT id FROM component_checks WHERE component_id=$1 ORDER BY id FOR UPDATE", [target]);
      const r = await one(
        c,
        "SELECT c.page_id,c.name,c.description,c.group_id,c.position,p.slug FROM components c JOIN pages p ON p.id=c.page_id WHERE c.id=$1 FOR UPDATE OF c",
        [target],
        "component",
      );
      // Deleting cascades to everything below. Refuse while any of it is
      // history or someone's preference, so a delete only removes a mistake.
      const held = (
        await c.query(
          `SELECT kind FROM (VALUES
             ('uptime history', EXISTS(SELECT 1 FROM component_observation_days WHERE component_id=$1)),
             ('check history', EXISTS(SELECT 1 FROM component_checks_history WHERE component_id=$1)),
             ('incidents', EXISTS(SELECT 1 FROM incident_components WHERE component_id=$1)),
             ('maintenance', EXISTS(SELECT 1 FROM maintenance_components WHERE component_id=$1)),
             ('subscriptions', EXISTS(SELECT 1 FROM subscriptions WHERE component_id=$1)
               OR EXISTS(SELECT 1 FROM subscribers WHERE pending_subscription->'component_ids' ? $1::text
                 AND confirm_issued_at>now()-interval '72 hours'))
           ) AS h(kind, present) WHERE present`,
          [target],
        )
      ).rows.map((h) => h.kind as string);
      if (held.length)
        throw new HttpError(409, `component_has_history: ${held.join(", ")}`);
      await record(
        c,
        r.page_id,
        actor,
        "delete",
        "component",
        target,
        { name: r.name, description: r.description, group_id: r.group_id, position: r.position },
        null,
      );
      await c.query("DELETE FROM components WHERE id=$1", [target]);
      await notify(c, r.page_id, target, r.slug, "component", "layout");
    });
    return text("", 204);
  }
  if (/^\/components\/[^/]+$/.test(path)) {
    const b = await legacy_body(request, path, verb);
    const name = b.name === undefined ? undefined : display_name(b.name, "name");
    const desc = b.description === undefined ? undefined : description(b.description);
    if (typeof b.group === "string" && (b.group.includes("\0") || !b.group.isWellFormed()))
      throw new HttpError(400, "group must contain 1–255 characters after trimming and no NUL");
    if (b.position != null && (b.position < 0 || b.position > 100_000))
      throw new HttpError(400, "position must be 0–100000");
    return json(
      await tx(db, async (c) => {
        // Lock the component before reading its group: a joined read in the
        // locking statement would see a group created by a concurrent move
        // as missing and write the component back ungrouped.
        const r = await one(
          c,
          "SELECT c.page_id,c.name,c.description,c.position,c.group_id,p.slug FROM components c JOIN pages p ON p.id=c.page_id WHERE c.id=$1 FOR UPDATE OF c",
          [target],
          "component",
        );
        const current =
          r.group_id === null
            ? null
            : ((
                await c.query("SELECT name FROM component_groups WHERE id=$1 AND page_id=$2", [
                  r.group_id,
                  r.page_id,
                ])
              ).rows[0]?.name ?? null);
        const before = { name: r.name, description: r.description, group: current, position: r.position };
        let group_id: string | null = r.group_id;
        let group: string | null = current;
        if (b.group === null) (group_id = null), (group = null);
        else if (b.group !== undefined) {
          // An existing group is matched by its exact name first, so a name
          // created before normalization still selects its own group.
          const exact = (
            await c.query("SELECT id,name FROM component_groups WHERE page_id=$1 AND name=$2", [
              r.page_id,
              b.group,
            ])
          ).rows[0];
          if (exact) (group_id = exact.id), (group = exact.name);
          else {
            group = display_name(b.group, "group");
            group_id = await upsert_component_group(c, r.page_id, group);
          }
        }
        const after = {
          name: name ?? r.name,
          description: desc === undefined ? r.description : desc,
          group,
          position: b.position ?? r.position,
        };
        const moved = group_id !== r.group_id || after.position !== r.position;
        if (moved || after.name !== r.name || after.description !== r.description) {
          await c.query(
            "UPDATE components SET name=$2,description=$3,group_id=$4,position=$5,updated_at=now() WHERE id=$1",
            [target, after.name, after.description, group_id, after.position],
          );
          await record(c, r.page_id, actor, "update", "component", target, before, after);
          await notify(c, r.page_id, target, r.slug, "component", moved ? "layout" : "update");
        }
        return { id: target, ...after };
      }),
    );
  }
  if (/^\/pages\/[^/]+$/.test(path)) return json(await pageDetail(db, target));
  if (path === "/pages" && verb === "POST") {
    const b = await legacy_body(request, path, verb);
    required(b.slug, "slug");
    required(b.name, "name");
    // A slug is a URL path segment and travels in live-update events.
    if (typeof b.slug === "string" && (!b.slug.trim() || b.slug.length > 200 || b.slug.includes("\0")))
      throw new HttpError(400, "slug must be 1–200 characters and contain no NUL");
    try {
      return json(
        await tx(db, async (c) => {
          const r = (
            await c.query(
              "INSERT INTO pages(slug,name,branding) VALUES($1,$2,$3) RETURNING id",
              [b.slug, b.name, JSON.stringify(b.branding ?? {})],
            )
          ).rows[0];
          await record(c, r.id, actor, "create", "page", r.id, null, {
            slug: b.slug,
            name: b.name,
          });
          return r;
        }),
        201,
      );
    } catch (e) {
      if ((e as { code?: string }).code === "23505")
        throw new HttpError(409, "slug already exists");
      throw e;
    }
  }
  if (/^\/pages\/[^/]+\/components$/.test(path)) {
    const b = await legacy_body(request, path, verb);
    required(b.name, "name");
    return json(
      await tx(db, async (c) => {
        await one(c, "SELECT id FROM pages WHERE id=$1", [target], "page");
        let group_id = null;
        if (b.group != null) {
          required(b.group, "group");
          group_id = await upsert_component_group(c, target, b.group);
        }
        const r = (
          await c.query(
            "INSERT INTO components(page_id,group_id,name,description) VALUES($1,$2,$3,$4) RETURNING id",
            [target, group_id, b.name, b.description ?? null],
          )
        ).rows[0];
        await record(c, target, actor, "create", "component", r.id, null, {
          name: b.name,
          group: b.group ?? null,
        });
        return r;
      }),
      201,
    );
  }
  if (/^\/components\/[^/]+\/sources$/.test(path)) {
    const b = await legacy_body(request, path, verb);
    required(b.kind, "kind");
    if (!["http", "tcp", "tls", "dns"].includes(b.kind))
      throw new HttpError(400, "unknown source kind");
    if (!("config" in b)) throw new HttpError(422, "missing field `config`");
    return json(
      await tx(db, async (c) => {
        const r = await one(
          c,
          "SELECT page_id FROM components WHERE id=$1",
          [target],
          "component",
        );
        const out = (
          await c.query(
            "INSERT INTO status_sources(component_id,page_id,kind,config,interval_seconds,timeout_ms) VALUES($1,$2,$3,$4,coalesce($5,60),coalesce($6,5000)) RETURNING id",
            [
              target,
              r.page_id,
              b.kind,
              JSON.stringify(b.config),
              b.interval_seconds ?? null,
              b.timeout_ms ?? null,
            ],
          )
        ).rows[0];
        await record(
          c,
          r.page_id,
          actor,
          "create",
          "status_source",
          out.id,
          null,
          { kind: b.kind, component_id: target },
        );
        return out;
      }),
      201,
    );
  }
  if (/^\/components\/[^/]+\/status$/.test(path)) {
    const b = await legacy_body(request, path, verb),
      value = b.status ?? null;
    if (value !== null && !OVERRIDE_STATUSES.includes(value))
      throw new HttpError(400, "invalid override status");
    await tx(db, async (c) => {
      const r = await one(
        c,
        "SELECT page_id,status_override FROM components WHERE id=$1",
        [target],
        "component",
      );
      await c.query("UPDATE components SET status_override=$2 WHERE id=$1", [
        target,
        value,
      ]);
      await record(
        c,
        r.page_id,
        actor,
        "set_status_override",
        "component",
        target,
        { status_override: r.status_override },
        { status_override: value },
      );
    });
    return json(await reconcile_component(db, target));
  }
  if (/^\/pages\/[^/]+\/incidents$/.test(path)) {
    const b = await withTemplate(db, target, await legacy_body(request, path, verb));
    required(b.title, "title");
    required(b.body, "body");
    const status = b.status ?? "investigating",
      impact = b.impact ?? "minor";
    if (!INCIDENT_STATUSES.includes(status))
      throw new HttpError(400, "invalid status");
    if (!INCIDENT_IMPACTS.includes(impact))
      throw new HttpError(400, "invalid impact");
    return json(
      await tx(db, async (c) => {
        const p = await one(
          c,
          "SELECT slug FROM pages WHERE id=$1",
          [target],
          "page",
        );
        const ids = await component_set(c, target, [
          ...(b.component_ids ?? []),
          ...(b.component_id ? [b.component_id] : []),
          ...Object.keys(b.components ?? {}),
        ]);
        const r = (
          await c.query(
            `INSERT INTO incidents(page_id,title,status,impact,resolved_at) VALUES($1,$2,$3,$4,CASE WHEN $3='resolved' THEN now() ELSE NULL END) RETURNING id`,
            [target, b.title, status, impact],
          )
        ).rows[0];
        // Statuses first: their FOR UPDATE locks come before the link rows'
        // key-share locks, so no lock is upgraded mid-transaction.
        const changes = await set_component_statuses(c, target, actor, b.components ?? {});
        await replace_links(c, "incident", target, r.id, ids);
        const u = (
          await c.query(
            "INSERT INTO incident_updates(page_id,incident_id,status,body) VALUES($1,$2,$3,$4) RETURNING id",
            [target, r.id, status, b.body],
          )
        ).rows[0];
        await record_component_changes(c, u.id, changes);
        await record(c, target, actor, "create", "incident", r.id, null, {
          title: b.title,
          status,
          impact,
          component_ids: ids,
        });
        await enqueue_incident(c, target, r.id, "incident_created", u.id);
        await enqueueIncidentWebhook(c, target, r.id, "incident_created", u.id);
        await notify(c, target, r.id, p.slug, "incident");
        return r;
      }),
      201,
    );
  }
  if (/^\/incidents\/[^/]+\/updates$/.test(path)) {
    const b = await legacy_body(request, path, verb);
    required(b.status, "status");
    required(b.body, "body");
    if (!INCIDENT_STATUSES.includes(b.status))
      throw new HttpError(400, "invalid status");
    return json(
      await tx(db, async (c) => {
        const r = await one(
          c,
          "SELECT i.*,p.slug FROM incidents i JOIN pages p ON p.id=i.page_id WHERE i.id=$1 FOR UPDATE OF i",
          [target],
          "incident",
        );
        if (r.withdrawn_at)
          throw new HttpError(
            409,
            "Incident has been withdrawn",
            "incident_withdrawn",
          );
        const u = (
          await c.query(
            "INSERT INTO incident_updates(page_id,incident_id,status,body) VALUES($1,$2,$3,$4) RETURNING id",
            [r.page_id, target, b.status, b.body],
          )
        ).rows[0];
        await c.query(
          `UPDATE incidents SET status=$2,resolved_at=CASE WHEN $2='resolved' THEN CASE WHEN status='resolved' THEN resolved_at ELSE now() END ELSE NULL END WHERE id=$1`,
          [target, b.status],
        );
        await record(c, r.page_id, actor, "update", "incident", target, null, {
          status: b.status,
        });
        if (b.component_ids != null || b.components != null) {
          const before = await linked_components(c, "incident", r.page_id, target);
          const ids = await component_set(c, r.page_id, [
            ...(b.component_ids ?? before),
            ...Object.keys(b.components ?? {}),
          ]);
          await record_component_changes(c, u.id, await set_component_statuses(c, r.page_id, actor, b.components ?? {}));
          if (JSON.stringify(before) !== JSON.stringify(ids)) {
            await replace_links(c, "incident", r.page_id, target, ids);
            await record(c, r.page_id, actor, "set_components", "incident", target, { component_ids: before }, { component_ids: ids });
          }
        }
        const kind = b.status === "resolved" && r.status !== "resolved"
          ? "incident_resolved" : "incident_updated";
        await enqueue_incident(c, r.page_id, target, kind, u.id);
        await enqueueIncidentWebhook(c, r.page_id, target, kind, u.id);
        await notify(c, r.page_id, target, r.slug, "incident");
        return { id: target };
      }),
      201,
    );
  }
  if (/^\/incidents\/[^/]+\/withdraw$/.test(path)) {
    const b = await legacy_body(request, path, verb),
      reason = withdraw_reason(b.reason);
    return json(
      await tx(db, async (c) => {
        const r = await one(
          c,
          "SELECT i.page_id,p.slug FROM incidents i JOIN pages p ON p.id=i.page_id WHERE i.id=$1 FOR UPDATE OF i",
          [target],
          "incident",
        );
        await withdraw_incident(c, r.page_id, target, r.slug, actor, reason);
        return { id: target, withdrawn: true };
      }),
    );
  }
  const pm = /^\/incidents\/[^/]+\/postmortem(?:\/(publish|unpublish))?$/.exec(path);
  if (pm) {
    const action = pm[1] ?? (verb === "DELETE" ? "delete" : "save");
    const draft =
      action === "save"
        ? postmortem_body((await legacy_body(request, path, verb)).body)
        : undefined;
    return json(
      await tx(db, (c) =>
        postmortem(c, target, actor, action as "save" | "publish" | "unpublish" | "delete", draft),
      ),
    );
  }
  if (/^\/incidents\/[^/]+\/components$/.test(path)) {
    const b = await legacy_body(request, path, verb);
    if (!Array.isArray(b.component_ids))
      throw new HttpError(422, "missing field `component_ids`");
    return json(
      await tx(db, async (c) => {
        const r = await one(
          c,
          "SELECT i.page_id,p.slug FROM incidents i JOIN pages p ON p.id=i.page_id WHERE i.id=$1 FOR UPDATE OF i",
          [target],
          "incident",
        );
        const ids = await component_set(c, r.page_id, b.component_ids),
          before = await linked_components(c, "incident", r.page_id, target);
        await replace_links(c, "incident", r.page_id, target, ids);
        await record(
          c,
          r.page_id,
          actor,
          "set_components",
          "incident",
          target,
          { component_ids: before },
          { component_ids: ids },
        );
        if (JSON.stringify(before) !== JSON.stringify(ids))
          await enqueueIncidentWebhook(c, r.page_id, target, "incident_updated", null);
        await notify(c, r.page_id, target, r.slug, "incident");
        return { id: target, component_ids: ids };
      }),
    );
  }
  if (/^\/pages\/[^/]+\/maintenances$/.test(path)) {
    const b = await legacy_body(request, path, verb),
      status = b.status ?? "scheduled";
    const [start, end] = maintenance_window(
      b.title,
      b.scheduled_start,
      b.scheduled_end,
      status,
    );
    if (status === "completed")
      throw new HttpError(400, "new maintenance cannot be completed");
    const rrule = recurrence(b.rrule, start, end, status);
    const auto_start = auto_flag(b.auto_start, "auto_start") ?? true,
      auto_complete = auto_flag(b.auto_complete, "auto_complete") ?? true;
    return json(
      await tx(db, async (c) => {
        const p = await one(
          c,
          "SELECT slug FROM pages WHERE id=$1",
          [target],
          "page",
        );
        const ids = await component_set(c, target, b.component_ids ?? []);
        const r = (
          await c.query(
            "INSERT INTO maintenances(page_id,title,body,status,scheduled_start,scheduled_end,rrule,auto_start,auto_complete) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id",
            [target, b.title.trim(), b.body ?? null, status, start, end, rrule, auto_start, auto_complete],
          )
        ).rows[0];
        await replace_links(c, "maintenance", target, r.id, ids);
        await record(c, target, actor, "create", "maintenance", r.id, null, {
          title: b.title.trim(),
          body: b.body ?? null,
          status,
          scheduled_start: b.scheduled_start,
          scheduled_end: b.scheduled_end,
          component_ids: ids,
          rrule,
          auto_start,
          auto_complete,
        });
        const kind = maintenanceKind(status);
        if (kind) await enqueue_maintenance(c, target, r.id, kind);
        await reconcile_linked(c, ids);
        await notify(c, target, r.id, p.slug, "maintenance", "insert");
        return r;
      }),
      201,
    );
  }
  if (/^\/maintenances\/[^/]+$/.test(path) && verb === "PATCH") {
    const b = await legacy_body(request, path, verb);
    const [start, end] = maintenance_window(
      b.title,
      b.scheduled_start,
      b.scheduled_end,
      b.status,
    );
    return json(
      await tx(db, async (c) => {
        // Serialize the read/decision/write on this maintenance, not its page.
        const r = await one(
          c,
          "SELECT m.*,p.slug FROM maintenances m JOIN pages p ON p.id=m.page_id WHERE m.id=$1 FOR UPDATE OF m",
          [target],
          "maintenance",
        );
        if (!r.rrule && b.rrule != null)
          throw new HttpError(
            400,
            "rrule_kind_change: a one-off maintenance cannot become recurring; create a series instead",
          );
        const rrule = recurrence(b.rrule ?? r.rrule, start, end, b.status),
          beforeIds = await linked_components(
            c,
            "maintenance",
            r.page_id,
            target,
          ),
          ids =
            b.component_ids == null
              ? beforeIds
              : await component_set(c, r.page_id, b.component_ids);
        const auto_start = auto_flag(b.auto_start, "auto_start") ?? r.auto_start,
          auto_complete = auto_flag(b.auto_complete, "auto_complete") ?? r.auto_complete;
        // Refuse a save the sweep would undo at once: a form opened before
        // the sweep moved this window would put it back, and the sweep would
        // then move it again and announce it twice.
        const undone = next_status(
          { status: b.status, rrule, auto_start, auto_complete, scheduled_start: start, scheduled_end: end },
          new Date(),
        );
        if (undone === "in_progress")
          throw new HttpError(409, "maintenance_started: the window has started; turn auto_start off or move scheduled_start", "maintenance_started");
        if (undone === "completed")
          throw new HttpError(409, "maintenance_ended: the window has ended; turn auto_complete off or move scheduled_end", "maintenance_ended");
        await c.query(
          "UPDATE maintenances SET title=$2,body=$3,status=$4,scheduled_start=$5,scheduled_end=$6,rrule=$7,auto_start=$8,auto_complete=$9 WHERE id=$1",
          [target, b.title.trim(), b.body ?? null, b.status, start, end, rrule, auto_start, auto_complete],
        );
        await replace_links(c, "maintenance", r.page_id, target, ids);
        await record(
          c,
          r.page_id,
          actor,
          "update",
          "maintenance",
          target,
          {
            title: r.title,
            body: r.body,
            status: r.status,
            scheduled_start: serde_datetime(r.scheduled_start),
            scheduled_end: serde_datetime(r.scheduled_end),
            component_ids: beforeIds,
            rrule: r.rrule,
            auto_start: r.auto_start,
            auto_complete: r.auto_complete,
          },
          {
            title: b.title.trim(),
            body: b.body ?? null,
            status: b.status,
            scheduled_start: b.scheduled_start,
            scheduled_end: b.scheduled_end,
            component_ids: ids,
            rrule,
            auto_start,
            auto_complete,
          },
        );
        if (
          rrule &&
          b.status === "scheduled" &&
          (r.rrule !== rrule ||
            r.scheduled_start.getTime() !== start.getTime() ||
            r.scheduled_end.getTime() !== end.getTime() ||
            r.status !== "scheduled")
        )
          await enqueue_maintenance_keyed(
            c,
            r.page_id,
            target,
            "maintenance_scheduled",
            `${target}@${(await c.query("SELECT (extract(epoch FROM clock_timestamp())*1000000)::bigint::text AS key")).rows[0].key}`,
          );
        else if (rrule && b.status === "completed" && r.status !== "completed") {
          // Use the announcement ledger, including notices with no subscribers.
          // now()/created_at is transaction-start time and can run backwards
          // across lock waiters. Key microseconds preserve announcement order.
          const announcement = (await c.query(
            `SELECT event_key FROM notification_events
             WHERE page_id=$1 AND event_id=$2 AND kind='maintenance_scheduled'
             ORDER BY CASE WHEN event_key ~ '@[0-9]+$'
                       THEN split_part(event_key,'@',2)::numeric END DESC NULLS LAST,
                      created_at DESC, event_key DESC
             LIMIT 1`,
            [r.page_id, target],
          )).rows[0];
          // Legacy/imported series may have no announcement in the ledger.
          await enqueue_maintenance_keyed(
            c, r.page_id, target, "maintenance_completed", announcement?.event_key ?? target,
          );
        } else if (r.status !== b.status) {
          const kind = maintenanceKind(b.status);
          if (kind) await enqueue_maintenance(c, r.page_id, target, kind);
        }
        await reconcile_linked(c, [...beforeIds, ...ids]);
        await notify(c, r.page_id, target, r.slug, "maintenance");
        return { id: target };
      }),
    );
  }
  if (/^\/maintenances\/[^/]+$/.test(path) && verb === "DELETE") {
    await tx(db, async (c) => {
      // Match PATCH: lock the maintenance before touching its links or outbox.
      const r = await one(
        c,
        "SELECT m.*,p.slug FROM maintenances m JOIN pages p ON p.id=m.page_id WHERE m.id=$1 FOR UPDATE OF m",
        [target],
        "maintenance",
      );
      const n = Number(
        (
          await c.query(
            "SELECT count(*) n FROM maintenance_occurrences WHERE maintenance_id=$1 AND page_id=$2",
            [target, r.page_id],
          )
        ).rows[0].n,
      );
      if (n)
        throw new HttpError(
          409,
          `maintenance_has_history: ${n} recorded occurrences would be deleted; end the series instead (PATCH status completed)`,
        );
      const ids = await linked_components(c, "maintenance", r.page_id, target);
      await record(
        c,
        r.page_id,
        actor,
        "cancel",
        "maintenance",
        target,
        { title: r.title, status: r.status, component_ids: ids },
        null,
      );
      await cancel_for_event(c, r.page_id, target, "maintenance-cancelled");
      await c.query("DELETE FROM maintenances WHERE id=$1", [target]);
      await reconcile_linked(c, ids);
      await notify(c, r.page_id, target, r.slug, "maintenance", "delete");
    });
    return text("", 204);
  }
  if (/^\/maintenances\/[^/]+\/occurrences$/.test(path)) {
    const r = await one(
      db,
      "SELECT page_id FROM maintenances WHERE id=$1",
      [target],
      "maintenance",
    );
    const rows = (
      await db.query(
        "SELECT count(*) OVER() total,starts_at,ends_at,source_status,import_source,import_id FROM maintenance_occurrences WHERE maintenance_id=$1 AND page_id=$2 ORDER BY starts_at DESC LIMIT 100",
        [target, r.page_id],
      )
    ).rows;
    return json({
      maintenance_id: target,
      total: Number(rows[0]?.total ?? 0),
      occurrences: rows.map(({ total, ...r }) => ({
        ...r,
        starts_at: utc_z(r.starts_at),
        ends_at: utc_z(r.ends_at),
      })),
    });
  }
  if (/^\/pages\/[^/]+\/subscribers\/export$/.test(path))
    return exportSubscribers(db, target, url, SUBSCRIBER_COLUMNS);
  if (/^\/pages\/[^/]+\/subscribers\/import$/.test(path))
    return importSubscribers(db, target, request, actor);
  if (/^\/pages\/[^/]+\/subscribers\/[^/]+$/.test(path)) {
    const subscriber = id(m[2]);
    const headers = { "cache-control": "no-store" };
    const read = (q: Queryable) =>
      one(q, `SELECT ${SUBSCRIBER_COLUMNS} FROM subscribers s WHERE s.page_id=$1 AND s.id=$2`, [target, subscriber], "subscriber");
    if (verb === "GET") return json(await read(db), 200, headers);
    // Unsubscribe, as the address's own link does: the row and its choices
    // stay, so the roster, the audit trail and a later re-subscribe keep them.
    return json(
      await tx(db, async (c) => {
        const r = await one(
          c,
          "SELECT state FROM subscribers WHERE page_id=$1 AND id=$2 FOR UPDATE",
          [target, subscriber],
          "subscriber",
        );
        if (r.state !== "unsubscribed") {
          await c.query(
            "UPDATE subscribers SET state='unsubscribed',unsubscribed_at=now(),pending_subscription=NULL,confirm_token_hash=NULL WHERE id=$1",
            [subscriber],
          );
          await c.query(
            "UPDATE notification_outbox SET state='cancelled',cancelled_at=now(),cancelled_by='unsubscribe',locked_until=NULL,updated_at=now() WHERE subscriber_id=$1 AND state IN ('pending','failed')",
            [subscriber],
          );
          await record(c, target, actor, "unsubscribe", "subscriber", subscriber, { state: r.state }, { state: "unsubscribed" });
        }
        return read(c);
      }),
      200,
      headers,
    );
  }
  if (/^\/pages\/[^/]+\/activity$/.test(path)) return pageActivity(db, target, url);
  if (/^\/pages\/[^/]+\/subscribers$/.test(path)) {
    await one(db, "SELECT id FROM pages WHERE id=$1", [target], "page");
    const state = url.searchParams.get("state");
    if (
      state !== null &&
      !["pending", "confirmed", "unsubscribed"].includes(state)
    )
      throw new HttpError(400, "invalid subscriber state");
    const rawLimit = url.searchParams.get("limit") ?? "100";
    const limit = Number(rawLimit);
    if (!/^\d+$/.test(rawLimit) || limit < 1 || limit > 100)
      throw new HttpError(400, "limit must be an integer from 1 to 100");
    const cursor = url.searchParams.get("cursor");
    if (cursor !== null && !uuid(cursor))
      throw new HttpError(400, "invalid cursor");
    const rows = (
      await db.query(
        `SELECT ${SUBSCRIBER_COLUMNS}
         FROM subscribers s
         WHERE s.page_id=$1 AND ($2::text IS NULL OR s.state=$2)
           AND ($3::uuid IS NULL OR s.id>$3)
         ORDER BY s.id LIMIT $4`,
        [target, state, cursor, limit + 1],
      )
    ).rows;
    const subscribers = rows.slice(0, limit);
    return json(
      {
        subscribers,
        nextCursor: rows.length > limit ? subscribers.at(-1)!.id : null,
      },
      200,
      { "cache-control": "no-store" },
    );
  }
  if (/^\/pages\/[^/]+\/notifications$/.test(path)) {
    await one(db, "SELECT id FROM pages WHERE id=$1", [target], "page");
    const counts: Record<string, number> = {
        pending: 0,
        sending: 0,
        sent: 0,
        failed: 0,
        cancelled: 0,
      },
      subscribers: Record<string, number> = {
        pending: 0,
        confirmed: 0,
        unsubscribed: 0,
      };
    for (const r of (
      await db.query(
        "SELECT state,count(*) n FROM notification_outbox WHERE page_id=$1 GROUP BY state",
        [target],
      )
    ).rows)
      if (r.state in counts) counts[r.state] = Number(r.n);
    for (const r of (
      await db.query(
        "SELECT state,count(*) n FROM subscribers WHERE page_id=$1 GROUP BY state",
        [target],
      )
    ).rows)
      if (r.state in subscribers) subscribers[r.state] = Number(r.n);
    const rows = (
      await db.query(
        `SELECT id,subscriber_id,channel,kind,event_id,state,attempts,last_error,created_at,updated_at,CASE WHEN state='pending' THEN next_attempt_at END next_attempt_at,sent_at,cancelled_by FROM notification_outbox WHERE page_id=$1 ORDER BY CASE state WHEN 'failed' THEN 0 WHEN 'sending' THEN 1 WHEN 'pending' THEN 2 ELSE 3 END,updated_at DESC,id LIMIT 100`,
        [target],
      )
    ).rows;
    return json({ counts, subscribers, rows });
  }
  if (/^\/pages\/[^/]+\/notifications\/retry-failed$/.test(path)) {
    return json(
      await tx(db, async (c) => {
        await one(c, "SELECT id FROM pages WHERE id=$1", [target], "page");
        const ids = (
          await c.query(
            "SELECT id FROM notification_outbox WHERE page_id=$1 AND state='failed' ORDER BY id FOR UPDATE",
            [target],
          )
        ).rows;
        for (const r of ids) await notification_action(c, actor, r.id, "retry");
        return { retried: ids.length };
      }),
    );
  }
  if (/^\/notifications\/[^/]+\/(retry|cancel)$/.test(path))
    return json(
      await tx(db, (c) => notification_action(c, actor, target, m[2])),
    );
  return null;
}
