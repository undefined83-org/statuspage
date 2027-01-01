import { createHash } from "node:crypto";
import type { Queryable } from "./db";
import { tx } from "./db";
import { body, json, HttpError, apiError, uuid } from "./http";
import { verify as verifyToken } from "./adapters/api-token";
import { sessionKey, sign_value, verify_value } from "./session";
import { observations, verdict } from "@status-page/core/freshness";
import {
  record,
  notify,
  component_set,
  linked_components,
  replace_links,
  withdraw_incident,
  withdraw_reason,
  INCIDENT_STATUSES,
  INCIDENT_IMPACTS,
} from "./mutations";
import { page_path } from "$lib/server/root";
import {
  normalize_time,
  normalize_window,
  read_window,
  window_fields,
  validate_times,
  merge_times,
  utc_sql as iso,
} from "./incident-times";
import { enqueueIncidentWebhook } from "@status-page/core/webhook";
import { enqueue_incident } from "./adapters/notify";
const PREFIX = "/api/nextao/v1",
  cache = { "cache-control": "private, no-store" };
const capabilities = {
  incident_observed_window: 1,
  incident_observed_window_bounds: 1,
};
const window_select = (prefix = "") =>
  window_fields.map((field) => `${iso(prefix + field)} ${field}`).join(",");
const window_params = window_fields.map((_, i) => `$${i + 8}`).join(",");
const window_assignments = window_fields
  .map((field, i) => `${field}=$${i + 6}`)
  .join(",");
function fail(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): never {
  throw new HttpError(status, message, code, headers);
}
function notfound(): never {
  return fail(404, "not_found", "Resource not found");
}
function origin(request: Request) {
  const configured =
    process.env.STATUS_PAGE_PUBLIC_URL?.trim() ||
    process.env.ORIGIN?.trim() ||
    process.env.PUBLIC_BASE_URL?.trim() ||
    (["localhost", "127.0.0.1", "[::1]"].includes(new URL(request.url).hostname)
      ? new URL(request.url).origin
      : fail(503, "source_unavailable", "Source unavailable"));
  const url = new URL(configured);
  if (
    url.username ||
    url.password ||
    !["http:", "https:"].includes(url.protocol)
  )
    throw new HttpError(503, "Source unavailable", "source_unavailable");
  if (
    url.protocol !== "https:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  )
    throw new HttpError(503, "Source unavailable", "source_unavailable");
  return url.origin;
}
async function metadata(db: Queryable, page_id: string) {
  const obs = await observations(db, page_id),
    v = verdict(obs, new Date());
  // RFC3339 observation values, not the renderer's human display minute.
  const precise = (
    await db.query(
      `SELECT c.id AS component_id,${iso("max(l.observed_at)")} latest_observed_at,min(s.interval_seconds) interval_seconds FROM components c JOIN status_sources s ON s.component_id=c.id AND s.page_id=c.page_id AND s.enabled LEFT JOIN LATERAL(SELECT h.observed_at FROM component_checks_history h WHERE h.source_id=s.id ORDER BY h.observed_at DESC LIMIT 1)l ON true WHERE c.page_id=$1 GROUP BY c.id ORDER BY c.id`,
      [page_id],
    )
  ).rows;
  // Hidden components are listed, but the page's freshness is not theirs.
  const counted = new Set(obs.map((o) => o.component_id));
  return {
    version: 1,
    capabilities,
    page_id,
    generated_at: new Date().toISOString(),
    freshness: {
      state: v.freshness,
      data_current_through: v.data_current_through
        ? (precise
            .filter((o) => counted.has(o.component_id))
            .map((o) => o.latest_observed_at)
            .filter(Boolean)
            .sort()[0] ?? null)
        : null,
      incomplete: v.observations_incomplete,
      unobserved: v.unobserved_components,
      active: v.active_components,
    },
    observations: precise,
  };
}
async function incidents_batch(
  db: Queryable,
  page_id: string,
  ids: string[],
  base: string,
) {
  if (!ids.length) return [];
  const rows = (
    await db.query(
      `SELECT i.id,i.page_id,i.title,i.status,i.impact,i.reporter,p.slug,` +
        `${iso("i.started_at")} started_at,${iso("i.created_at")} created_at,` +
        `${iso("i.updated_at")} updated_at,${iso("i.resolved_at")} resolved_at,` +
        `${iso("i.withdrawn_at")} withdrawn_at,i.withdrawn_reason,i.postmortem_body,` +
        `${iso("i.postmortem_updated_at")} postmortem_updated_at,` +
        `${iso("i.postmortem_published_at")} postmortem_published_at,${window_select("i.")} ` +
        `FROM incidents i JOIN pages p ON p.id=i.page_id ` +
        `WHERE i.id=ANY($1::uuid[]) AND i.page_id=$2`,
      [ids, page_id],
    )
  ).rows;
  if (!rows.length) return [];
  const foundIds = rows.map((r) => r.id as string);
  const compRows = (
    await db.query(
      `SELECT ic.incident_id,c.id,c.name FROM incident_components ic ` +
        `JOIN components c ON c.id=ic.component_id AND c.page_id=ic.page_id ` +
        `WHERE ic.incident_id=ANY($1::uuid[]) AND ic.page_id=$2 ORDER BY ic.incident_id,c.id`,
      [foundIds, page_id],
    )
  ).rows;
  const updateRows = (
    await db.query(
      `SELECT incident_id,id,status,body,reporter,${iso("created_at")} created_at ` +
        `FROM incident_updates WHERE incident_id=ANY($1::uuid[]) AND page_id=$2 ` +
        `ORDER BY incident_id,created_at,id`,
      [foundIds, page_id],
    )
  ).rows;
  const compsByIncident = new Map<string, Array<{ id: string; name: string }>>();
  for (const c of compRows) {
    const list = compsByIncident.get(c.incident_id) ?? [];
    list.push({ id: c.id, name: c.name });
    compsByIncident.set(c.incident_id, list);
  }
  const updatesByIncident = new Map<string, Array<Record<string, unknown>>>();
  for (const row of updateRows) {
    const { incident_id, ...u } = row;
    const list = updatesByIncident.get(incident_id) ?? [];
    list.push({ ...u, text: u.body, at: u.created_at });
    updatesByIncident.set(incident_id, list);
  }
  const byId = new Map(rows.map((r) => [r.id as string, r]));
  const severityMap: Record<string, string> = {
    none: "info",
    minor: "warning",
    major: "critical",
    critical: "critical",
  };
  return ids.flatMap((id) => {
    const r = byId.get(id);
    if (!r) return [];
    const components = compsByIncident.get(r.id) ?? [];
    const updates = updatesByIncident.get(r.id) ?? [];
    const {
      slug,
      started_after,
      started_before,
      resolved_after,
      resolved_before,
      ...fields
    } = r;
    return [
      {
        ...fields,
        observed_window: read_window({
          started_after,
          started_before,
          resolved_after,
          resolved_before,
        }),
        component_ids: components.map((c) => c.id),
        components,
        canonical_url: `${base}${page_path(slug)}/incidents/${r.id}`,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        severity: severityMap[r.impact],
        updates,
      },
    ];
  });
}
async function incident(
  db: Queryable,
  page_id: string,
  id: string,
  base: string,
) {
  const [item] = await incidents_batch(db, page_id, [id], base);
  if (!item) return notfound();
  return item;
}
async function maintenances_batch(
  db: Queryable,
  page_id: string,
  ids: string[],
  base: string,
) {
  if (!ids.length) return [];
  const rows = (
    await db.query(
      `SELECT m.id,m.page_id,m.title,m.body,m.status,p.slug,` +
        `${iso("m.scheduled_start")} scheduled_start,` +
        `${iso("m.scheduled_end")} scheduled_end,${iso("m.created_at")} created_at ` +
        `FROM maintenances m JOIN pages p ON p.id=m.page_id ` +
        `WHERE m.id=ANY($1::uuid[]) AND m.page_id=$2`,
      [ids, page_id],
    )
  ).rows;
  if (!rows.length) return [];
  const foundIds = rows.map((r) => r.id as string);
  const compRows = (
    await db.query(
      `SELECT mc.maintenance_id,c.id,c.name FROM maintenance_components mc ` +
        `JOIN components c ON c.id=mc.component_id AND c.page_id=mc.page_id ` +
        `WHERE mc.maintenance_id=ANY($1::uuid[]) AND mc.page_id=$2 ORDER BY mc.maintenance_id,c.id`,
      [foundIds, page_id],
    )
  ).rows;
  const compsByMaint = new Map<string, Array<{ id: string; name: string }>>();
  for (const c of compRows) {
    const list = compsByMaint.get(c.maintenance_id) ?? [];
    list.push({ id: c.id, name: c.name });
    compsByMaint.set(c.maintenance_id, list);
  }
  const byId = new Map(rows.map((r) => [r.id as string, r]));
  return ids.flatMap((id) => {
    const r = byId.get(id);
    if (!r) return [];
    const components = compsByMaint.get(r.id) ?? [];
    const { slug, ...fields } = r;
    return [
      {
        ...fields,
        component_ids: components.map((c) => c.id),
        components,
        canonical_url: `${base}${page_path(slug)}/maintenances/${r.id}`,
      },
    ];
  });
}
export type Cursor = {
  v: 1;
  page: string;
  feed: string;
  upper: [string, string];
  last: [string, string];
  exp: number;
};
function cursor_key() {
  const key = sessionKey(),
    hex = process.env.STATUS_PAGE_CURSOR_KEY;
  if (hex && /^(?:[a-f\d]{2}){32,}$/i.test(hex)) return Buffer.from(hex, "hex");
  return key ?? fail(503, "source_unavailable", "Source unavailable");
}
export function decode_cursor(
  value: string,
  page: string,
  feed: string,
  key = cursor_key(),
  now = Math.floor(Date.now() / 1000),
): Cursor {
  const c = value.length <= 1000 ? verify_value(value, key) : null;
  const tuple = (v: unknown) =>
    Array.isArray(v) &&
    v.length === 2 &&
    typeof v[0] === "string" &&
    /^\d{4}-\d{2}-\d{2}T.*Z$/.test(v[0]) &&
    Number.isFinite(Date.parse(v[0])) &&
    uuid(v[1]);
  if (
    !c ||
    c.v !== 1 ||
    c.page !== page ||
    c.feed !== feed ||
    !Number.isSafeInteger(c.exp) ||
    c.exp <= now ||
    !tuple(c.upper) ||
    !tuple(c.last)
  )
    fail(400, "invalid_cursor", "Invalid cursor");
  return c;
}
function same_reporter(b: Record<string, any>, reporter: unknown) {
  if (b.reporter === undefined) return;
  if (
    !reporter ||
    typeof b.reporter !== "object" ||
    b.reporter === null ||
    Array.isArray(b.reporter) ||
    Object.keys(b.reporter).some((k) => !["agentId", "name"].includes(k)) ||
    b.reporter.agentId !== (reporter as any).agentId ||
    b.reporter.name !== (reporter as any).name
  )
    fail(403, "actor_mismatch", "Reporter does not match authenticated actor");
}
function normalize_withdraw(b: Record<string, any>, reporter: unknown) {
  if (Object.keys(b).some((k) => !["reason", "reporter"].includes(k)))
    fail(400, "invalid_request", "Unknown request field");
  same_reporter(b, reporter);
  return { reason: withdraw_reason(b.reason), reporter: reporter ?? null };
}
function normalize(b: Record<string, any>, update: boolean, reporter: unknown) {
  const fields = update
    ? ["status", "body", "component_ids", "deliver_notifications", "reporter"]
    : [
        "title",
        "body",
        "status",
        "impact",
        "component_ids",
        "deliver_notifications",
        "reporter",
      ];
  fields.push("started_at", "resolved_at", "observed_window");
  if (Object.keys(b).some((k) => !fields.includes(k)))
    fail(400, "invalid_request", "Unknown request field");
  if (
    b.deliver_notifications !== undefined &&
    typeof b.deliver_notifications !== "boolean"
  )
    fail(400, "invalid_request", "deliver_notifications must be a boolean");
  if (
    typeof b.body !== "string" ||
    Array.from(b.body.trim()).length < 1 ||
    Array.from(b.body.trim()).length > 16000
  )
    fail(
      400,
      "invalid_request",
      "body must contain 1–16000 characters after trimming",
    );
  if (
    !update &&
    (typeof b.title !== "string" ||
      Array.from(b.title.trim()).length < 1 ||
      Array.from(b.title.trim()).length > 300)
  )
    fail(
      400,
      "invalid_request",
      "title must contain 1–300 characters after trimming",
    );
  const status = "status" in b ? b.status : update ? null : "investigating",
    impact = "impact" in b ? b.impact : "minor";
  if (
    !INCIDENT_STATUSES.includes(status) ||
    (!update && !INCIDENT_IMPACTS.includes(impact))
  )
    fail(400, "invalid_request", "Invalid status or impact");
  if (
    "component_ids" in b &&
    (!Array.isArray(b.component_ids) || !b.component_ids.every(uuid))
  )
    fail(400, "invalid_request", "Invalid component_ids");
  same_reporter(b, reporter);
  return {
    ...(!update ? { title: b.title, impact } : {}),
    body: b.body,
    status,
    component_ids:
      "component_ids" in b
        ? [
            ...new Set<string>(
              b.component_ids.map((id: string) => id.toLowerCase()),
            ),
          ].sort()
        : update
          ? null
          : [],
    deliver_notifications: b.deliver_notifications ?? false,
    ...("started_at" in b ? { started_at: normalize_time(b.started_at) } : {}),
    ...("resolved_at" in b
      ? { resolved_at: normalize_time(b.resolved_at) }
      : {}),
    ...("observed_window" in b
      ? { observed_window: normalize_window(b.observed_window) }
      : {}),
    reporter: reporter ?? null,
  };
}
export async function integration(
  db: Queryable,
  request: Request,
): Promise<Response> {
  try {
    const url = new URL(request.url),
      path = url.pathname.slice(PREFIX.length),
      method = request.method;
    if (
      url.username ||
      url.password ||
      url.searchParams.has("token") ||
      url.searchParams.has("access_token")
    )
      fail(400, "invalid_request", "Invalid request URL");
    if (
      url.protocol !== "https:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    )
      fail(400, "invalid_request", "HTTPS required");
    const presented = request.headers
      .get("authorization")
      ?.match(/^Bearer (.+)$/)?.[1];
    const token = presented ? await verifyToken(db, presented) : null;
    if (
      !token ||
      !token.page_id ||
      !["read", "incident:write"].includes(token.scope)
    )
      fail(401, "unauthorized", "Unauthorized", {
        "www-authenticate": "Bearer",
      });
    const rawPage = request.headers.get("x-status-page-id");
    if (!uuid(rawPage))
      fail(400, "invalid_request", "Invalid X-Status-Page-Id");
    const page_id = rawPage.toLowerCase();
    if (page_id !== token.page_id) notfound();
    const page = (
      await db.query("SELECT slug FROM pages WHERE id=$1", [page_id])
    ).rows[0];
    if (!page) notfound();
    // Readers never enter write-route validation or reporter attribution.
    if (method === "POST" && token.scope !== "incident:write")
      fail(403, "insufficient_scope", "Insufficient scope");
    if (!["GET", "HEAD", "POST"].includes(method))
      return apiError(
        new HttpError(405, "Method not allowed", "invalid_request", {
          allow: "GET,HEAD,POST",
        }),
      );
    const create = path === "/incidents",
      target = /^\/incidents\/([^/]+)(\/updates|\/withdraw)?$/.exec(path),
      withdraw = target?.[2] === "/withdraw",
      feed =
        path === "/maintenances"
          ? "maintenances"
          : path === "/incidents"
            ? "incidents"
            : null;
    if (target && !uuid(target[1]))
      fail(400, "invalid_request", "Invalid incident UUID");
    if (method === "POST") {
      if (!create && !(target && target[2])) notfound();
      const key = request.headers.get("idempotency-key");
      if (!key || !/^[A-Za-z0-9_-]{1,128}$/.test(key))
        fail(
          400,
          "idempotency_key_required",
          "A valid Idempotency-Key is required",
        );
      let raw;
      try {
        raw = await body(request);
      } catch (e) {
        if (e instanceof HttpError)
          fail(400, "invalid_request", "Invalid JSON request");
        throw e;
      }
      const normalized = withdraw
          ? normalize_withdraw(raw, token.reporter)
          : normalize(raw, !create, token.reporter),
        digest = createHash("sha256")
          .update(
            JSON.stringify({
              method: "POST",
              route:
                PREFIX +
                (create
                  ? path
                  : `/incidents/${target![1].toLowerCase()}${target![2]}`),
              payload: normalized,
            }),
          )
          .digest("hex");
      const result = await tx(db, async (c) => {
        await c.query("SET LOCAL lock_timeout='1s'");
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
          `${token.id}/${page_id}/${key}`,
        ]);
        // Re-check authority under a row lock before exposing any replay.
        const live = (
          await c.query(
            `SELECT id FROM api_tokens WHERE id=$1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>now()) AND page_id=$2 AND scope='incident:write' FOR SHARE`,
            [token.id, page_id],
          )
        ).rows[0];
        if (!live)
          fail(401, "unauthorized", "Unauthorized", {
            "www-authenticate": "Bearer",
          });
        const saved = (
          await c.query(
            "SELECT * FROM incident_api_idempotency WHERE token_id=$1 AND page_id=$2 AND key=$3",
            [token.id, page_id, key],
          )
        ).rows[0];
        if (saved) {
          if (saved.digest !== digest)
            fail(
              422,
              "idempotency_conflict",
              "Idempotency key already used for another operation",
            );
          return {
            status: saved.status,
            response: {
              ...saved.response,
              // Pre-0021 snapshots predate bounds. Keep their original incident
              // values even if subsequent writes have added a window.
              incident: { observed_window: null, ...saved.response.incident },
            },
            location: saved.location,
            replayed: true,
          };
        }
        if (withdraw) {
          const incident_id = target![1].toLowerCase(),
            row = (
              await c.query(
                "SELECT reporter,withdrawn_at FROM incidents WHERE id=$1 AND page_id=$2 FOR UPDATE",
                [incident_id, page_id],
              )
            ).rows[0];
          if (!row) notfound();
          // Only the agent that reported it; admin-created incidents are
          // withdrawn through the admin API.
          if (
            !token.reporter ||
            !row.reporter ||
            row.reporter.agentId !== (token.reporter as any).agentId
          )
            fail(
              403,
              "not_reporter",
              "Only the reporter can withdraw this incident",
            );
          if (row.withdrawn_at)
            fail(409, "incident_withdrawn", "Incident already withdrawn");
          await withdraw_incident(
            c,
            page_id,
            incident_id,
            page.slug,
            `token:${token.ident}`,
            (normalized as { reason: string }).reason,
          );
          const response = {
              ...(await metadata(c, page_id)),
              incident: await incident(
                c,
                page_id,
                incident_id,
                origin(request),
              ),
            },
            location = `${PREFIX}/incidents/${incident_id}`;
          await c.query(
            "INSERT INTO incident_api_idempotency(token_id,page_id,key,digest,status,response,location) VALUES($1,$2,$3,$4,200,$5,$6)",
            [
              token.id,
              page_id,
              key,
              digest,
              JSON.stringify(response),
              location,
            ],
          );
          return { status: 200, response, location, replayed: false };
        }
        const normal = normalized as ReturnType<typeof normalize>;
        // Replay has already returned. Apply the rolling policy only to new writes.
        const correction_at = (
          await c.query(`SELECT ${iso("clock_timestamp()")} at`)
        ).rows[0].at as string;
        validate_times(normal, correction_at);
        let incident_id: string,
          before: (ReturnType<typeof merge_times> & {
            status: string;
            component_ids: string[];
          }) | null = null,
          oldIds: string[] = [],
          previousStatus: string | undefined;
        if (create) {
          const ids = await component_set(c, page_id, normal.component_ids);
          normal.component_ids = ids;
          const times = merge_times(normal, null, correction_at);
          const row = (
            await c.query(
              `INSERT INTO incidents(page_id,title,status,impact,reporter,started_at,resolved_at,${window_fields.join(",")}) VALUES($1,$2,$3,$4,$5,$6,$7,${window_params}) RETURNING id`,
              [
                page_id,
                normal.title,
                normal.status,
                normal.impact,
                JSON.stringify(normal.reporter),
                times.started_at,
                times.resolved_at,
                ...window_fields.map(
                  (field) => times.observed_window?.[field] ?? null,
                ),
              ],
            )
          ).rows[0];
          incident_id = row.id;
          await replace_links(c, "incident", page_id, incident_id, ids);
        } else {
          incident_id = target![1].toLowerCase();
          const row = (
            await c.query(
              `SELECT status,withdrawn_at,${iso("started_at")} started_at,${iso("resolved_at")} resolved_at,${window_select()} FROM incidents WHERE id=$1 AND page_id=$2 FOR UPDATE`,
              [incident_id, page_id],
            )
          ).rows[0];
          if (!row) notfound();
          if (row.withdrawn_at)
            fail(409, "incident_withdrawn", "Incident has been withdrawn");
          previousStatus = row.status;
          oldIds = await linked_components(c, "incident", page_id, incident_id);
          before = {
            status: row.status,
            component_ids: oldIds,
            started_at: row.started_at,
            resolved_at: row.resolved_at,
            observed_window: read_window(row),
          };
          const times = merge_times(normal, before, correction_at);
          const ids =
            normal.component_ids === null
              ? oldIds
              : await component_set(c, page_id, normal.component_ids);
          if (normal.component_ids !== null)
            await replace_links(c, "incident", page_id, incident_id, ids);
          await c.query(
            `UPDATE incidents SET status=$3,started_at=$4,resolved_at=$5,${window_assignments} WHERE id=$1 AND page_id=$2`,
            [
              incident_id,
              page_id,
              normal.status,
              times.started_at,
              times.resolved_at,
              ...window_fields.map(
                (field) => times.observed_window?.[field] ?? null,
              ),
            ],
          );
        }
        const u = (
          await c.query(
            "INSERT INTO incident_updates(page_id,incident_id,status,body,reporter) VALUES($1,$2,$3,$4,$5) RETURNING id",
            [
              page_id,
              incident_id,
              normal.status,
              normal.body,
              JSON.stringify(normal.reporter),
            ],
          )
        ).rows[0];
        const persisted = await incident(
          c,
          page_id,
          incident_id,
          origin(request),
        );
        const after = {
          ...normal,
          started_at: persisted.started_at,
          resolved_at: persisted.resolved_at,
          observed_window: persisted.observed_window,
          incident_id,
          logical_key: key,
          correction_at,
          component_ids: await linked_components(
            c,
            "incident",
            page_id,
            incident_id,
          ),
          update_id: u.id,
        };
        await record(
          c,
          page_id,
          `token:${token.ident}`,
          create ? "create" : "update",
          "incident",
          incident_id,
          before,
          after,
        );
        if (
          !create &&
          normal.component_ids !== null &&
          JSON.stringify(oldIds) !== JSON.stringify(after.component_ids)
        )
          await record(
            c,
            page_id,
            `token:${token.ident}`,
            "set_components",
            "incident",
            incident_id,
            { component_ids: oldIds },
            { component_ids: after.component_ids },
          );
        const kind = create
          ? "incident_created"
          : normal.status === "resolved" && previousStatus !== "resolved"
            ? "incident_resolved"
            : "incident_updated";
        try {
          await enqueueIncidentWebhook(c, page_id, incident_id, kind, u.id);
          if (normal.deliver_notifications)
            await enqueue_incident(c, page_id, incident_id, kind, u.id);
        } catch {
          fail(503, "notifications_unavailable", "Notification delivery unavailable");
        }
        await notify(c, page_id, incident_id, page.slug, "incident");
        const response = {
            ...(await metadata(c, page_id)),
            incident: await incident(c, page_id, incident_id, origin(request)),
          },
          location = `${PREFIX}/incidents/${incident_id}`;
        await c.query(
          "INSERT INTO incident_api_idempotency(token_id,page_id,key,digest,status,response,location) VALUES($1,$2,$3,$4,201,$5,$6)",
          [token.id, page_id, key, digest, JSON.stringify(response), location],
        );
        return { status: 201, response, location, replayed: false };
      });
      return json(result.response, result.status, {
        ...cache,
        location: result.location,
        ...(result.replayed ? { "idempotency-replayed": "true" } : {}),
      });
    }
    if (target && !target[2])
      return json(
        {
          ...(await metadata(db, page_id)),
          incident: await incident(db, page_id, target[1], origin(request)),
        },
        200,
        cache,
      );
    if (!feed) notfound();
    for (const key of url.searchParams.keys())
      if (!["limit", "cursor"].includes(key))
        fail(400, "invalid_request", "Unknown query parameter");
    const rawLimit = url.searchParams.get("limit") ?? "100";
    if (
      !/^\d+$/.test(rawLimit) ||
      Number(rawLimit) < 1 ||
      Number(rawLimit) > 100
    )
      fail(400, "invalid_request", "limit must be 1–100");
    const limit = Number(rawLimit);
    const rawCursor = url.searchParams.get("cursor");
    const cursor =
      rawCursor !== null ? decode_cursor(rawCursor, page_id, feed) : null;
    const key = cursor_key();
    let upper = cursor?.upper;
    if (!upper) {
      const top = (
        await db.query(
          `SELECT id,${iso("created_at")} at FROM ${feed} WHERE page_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1`,
          [page_id],
        )
      ).rows[0];
      upper = top ? [top.at, top.id] : undefined;
    }
    let rows: any[] = [];
    if (upper) {
      const args: unknown[] = [page_id, upper[0], upper[1], limit + 1];
      let where = "";
      if (cursor) {
        args.push(cursor.last[0], cursor.last[1]);
        where = "AND (created_at,id)<($5::timestamptz,$6::uuid)";
      }
      rows = (
        await db.query(
          `SELECT id,${iso("created_at")} at FROM ${feed} WHERE page_id=$1 AND (created_at,id)<=($2::timestamptz,$3::uuid) ${where} ORDER BY created_at DESC,id DESC LIMIT $4`,
          args,
        )
      ).rows;
    }
    const more = rows.length > limit;
    rows = rows.slice(0, limit);
    const last = rows.at(-1);
    const nextCursor =
      more && last
        ? sign_value(
            {
              v: 1,
              page: page_id,
              feed,
              upper,
              last: [last.at, last.id],
              exp: cursor?.exp ?? Math.floor(Date.now() / 1000) + 900,
            },
            key,
          )
        : null;
    const ids = rows.map((r) => r.id as string);
    const values = ids.length
      ? await (feed === "incidents"
          ? incidents_batch(db, page_id, ids, origin(request))
          : maintenances_batch(db, page_id, ids, origin(request)))
      : [];
    return json(
      { ...(await metadata(db, page_id)), [feed]: values, nextCursor },
      200,
      cache,
    );
  } catch (e) {
    if ((e as { code?: string }).code === "55P03")
      return apiError(
        new HttpError(409, "Operation in progress", "idempotency_in_progress", {
          "retry-after": "1",
        }),
      );
    return apiError(e);
  }
}
