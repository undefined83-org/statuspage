import { publicDescription } from "./public-description";
import { utc_sql } from "./incident-times";
import type { Queryable } from "./db";
import { PUBLIC_COMPONENT, overall_from, worst } from "./contract";
import { public_windows } from "@status-page/core/maintenance";
import { HttpError, json, text } from "./http";
import { page_path, root_slug } from "./root";
import { public_headers, public_method, type PublicRoute } from "./public-http";
export { public_route, public_error } from "./public-http";
import { status_badge, xml_escape } from "./badge";
export { xml_escape };

// Statuspage has no unknown component state. Keep it visibly non-operational.
export function statuspage_state(
  kind: "component" | "indicator" | "impact" | "incident" | "maintenance",
  value: string,
): string {
  const states: Record<typeof kind, Record<string, string>> = {
    component: {
      operational: "operational", degraded: "degraded_performance",
      partial_outage: "partial_outage", major_outage: "major_outage",
      maintenance: "under_maintenance", unknown: "degraded_performance",
    },
    indicator: {
      operational: "none", degraded: "minor", partial_outage: "major",
      major_outage: "critical", maintenance: "none", unknown: "minor",
    },
    impact: { none: "none", minor: "minor", major: "major", critical: "critical" },
    incident: {
      investigating: "investigating", identified: "identified",
      monitoring: "monitoring", resolved: "resolved",
    },
    maintenance: {
      scheduled: "scheduled", in_progress: "in_progress",
      verifying: "verifying", completed: "completed",
    },
  };
  return states[kind][value] ?? {
    component: "degraded_performance", indicator: "minor", impact: "none",
    incident: "investigating", maintenance: "scheduled",
  }[kind];
}

// Same configured origins as incident-api.ts, with no request/Host fallback.
export function public_origin(): string {
  try {
    const url = new URL(
      process.env.STATUS_PAGE_PUBLIC_URL?.trim() ||
      process.env.ORIGIN?.trim() ||
      process.env.PUBLIC_BASE_URL?.trim() || "",
    );
    if (url.username || url.password ||
      !(url.protocol === "https:" || (url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) throw 0;
    return url.origin;
  } catch {
    throw new HttpError(503, "Source unavailable", "source_unavailable");
  }
}
const iso = (value: Date | string | number) => new Date(value).toISOString();
export type PublicComponent = {
  id: string; name: string; status: string; created_at: string; updated_at: string;
  position: number; description: string | null; showcase: boolean; start_date: null;
  group_id: string | null; page_id: string; group: boolean; only_show_if_degraded: boolean;
  components?: string[];
};
async function components(db: Queryable, page_id: string) {
  const rows = (await db.query(
    `SELECT c.id,c.name,c.status,c.created_at,c.updated_at,c.position,c.description,
      g.id AS group_id,g.name AS group_name,g.position AS group_position,g.created_at AS group_created_at
     FROM components c LEFT JOIN component_groups g ON g.id=c.group_id AND g.page_id=c.page_id
     WHERE c.page_id=$1 AND ${PUBLIC_COMPONENT("c")}
     ORDER BY coalesce(g.position,2147483647),g.id,c.position,c.name,c.id`, [page_id],
  )).rows;
  const children: PublicComponent[] = rows.map((r) => ({
    id: r.id, name: r.name, status: statuspage_state("component", r.status),
    created_at: iso(r.created_at), updated_at: iso(r.updated_at), position: r.position,
    description: publicDescription(r.description), showcase: true, start_date: null,
    group_id: r.group_id, page_id, group: false, only_show_if_degraded: false,
  }));
  const groups: PublicComponent[] = [];
  for (const r of rows) {
    if (!r.group_id || groups.some((g) => g.id === r.group_id)) continue;
    const members = rows.filter((c) => c.group_id === r.group_id);
    groups.push({
      id: r.group_id, name: r.group_name,
      status: statuspage_state("component", worst(members.map((c) => c.status))),
      created_at: iso(r.group_created_at),
      updated_at: iso(Math.max(+new Date(r.group_created_at), ...members.map((c) => +new Date(c.updated_at)))),
      position: r.group_position, description: null, showcase: true, start_date: null,
      group_id: null, page_id, group: true, only_show_if_degraded: false,
      components: members.map((c) => c.id),
    });
  }
  return { visible: [...groups, ...children], statuses: rows.map((r) => r.status as string) };
}
export type PublicUpdate = {
  id: string; status: string; body: string; incident_id: string;
  created_at: string; updated_at: string; display_at: string;
  affected_components: AffectedComponent[] | null; custom_tweet: null; tweet_id: null;
};
export type AffectedComponent = { code: string; name: string; old_status: string; new_status: string };
export type PublicIncident = {
  id: string; name: string; status: string; created_at: string; updated_at: string;
  monitoring_at: string | null; resolved_at: string | null; impact: string;
  shortlink: string; started_at: string | null; page_id: string;
  incident_updates: PublicUpdate[]; components: PublicComponent[]; reminder_intervals: null;
};
async function incidents(
  db: Queryable, page_id: string, base: string, visible: PublicComponent[], unresolved: boolean,
): Promise<PublicIncident[]> {
  const rows = (await db.query(
    `SELECT i.id,i.title,i.status,i.impact,i.created_at,i.updated_at,
       ${utc_sql("i.started_at")} AS started_at,
       ${utc_sql("i.resolved_at")} AS resolved_at
     FROM incidents i WHERE i.page_id=$1 AND i.withdrawn_at IS NULL
       ${unresolved ? "AND i.status<>'resolved'" : ""}
     ORDER BY i.created_at DESC,i.id DESC ${unresolved ? "" : "LIMIT 50"}`, [page_id],
  )).rows;
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const updates = (await db.query(
    `SELECT u.id,u.incident_id,u.status,u.body,u.created_at FROM incident_updates u
     WHERE u.page_id=$1 AND u.incident_id=ANY($2::uuid[]) ORDER BY u.created_at DESC,u.id DESC`,
    [page_id, ids],
  )).rows;
  const changes = new Map<string, AffectedComponent[]>();
  const hidden = new Set((await db.query(
    "SELECT id FROM components WHERE page_id=$1 AND public_hidden", [page_id],
  )).rows.map((c) => c.id as string));
  for (const ch of (await db.query(
    `SELECT uc.update_id,uc.component_id,uc.name,uc.old_status,uc.new_status
     FROM incident_update_components uc JOIN incident_updates u ON u.id=uc.update_id
     WHERE u.page_id=$1 AND u.incident_id=ANY($2::uuid[]) ORDER BY uc.update_id,uc.position`,
    [page_id, ids],
  )).rows) {
    // A hidden component's name stays off the public update (status-page#62).
    if (hidden.has(ch.component_id)) continue;
    const list = changes.get(ch.update_id) ?? [];
    if (!list.length) changes.set(ch.update_id, list);
    list.push({
      code: ch.component_id, name: ch.name,
      old_status: statuspage_state("component", ch.old_status),
      new_status: statuspage_state("component", ch.new_status),
    });
  }
  const affected = (update_id: string): AffectedComponent[] | null => changes.get(update_id) ?? null;
  const links = (await db.query(
    `SELECT ic.incident_id,ic.component_id FROM incident_components ic
     WHERE ic.page_id=$1 AND ic.incident_id=ANY($2::uuid[])`, [page_id, ids],
  )).rows;
  return rows.map((r) => {
    const timeline = updates.filter((u) => u.incident_id === r.id);
    const monitoring = timeline.find((u) => u.status === "monitoring");
    return {
      id: r.id, name: r.title, status: statuspage_state("incident", r.status),
      created_at: iso(r.created_at), updated_at: iso(r.updated_at),
      monitoring_at: monitoring ? iso(monitoring.created_at) : null,
      resolved_at: r.resolved_at,
      impact: statuspage_state("impact", r.impact), shortlink: `${base}/incidents/${r.id}`,
      started_at: r.started_at, page_id,
      incident_updates: timeline.map((u) => ({
        id: u.id, status: statuspage_state("incident", u.status), body: u.body,
        incident_id: r.id, created_at: iso(u.created_at), updated_at: iso(u.created_at),
        display_at: iso(u.created_at), affected_components: affected(u.id), custom_tweet: null, tweet_id: null,
      })),
      components: visible.filter((c) => !c.group && links.some((l) => l.incident_id === r.id && l.component_id === c.id)),
      reminder_intervals: null,
    };
  });
}
async function maintenances(db: Queryable, page_id: string, base: string, visible: PublicComponent[], now: Date) {
  const rows = (await db.query(
    `SELECT m.id,m.title,m.body,m.status,m.rrule,m.scheduled_start,m.scheduled_end,m.created_at,
      coalesce((SELECT array_agg(mc.component_id) FROM maintenance_components mc
        WHERE mc.page_id=m.page_id AND mc.maintenance_id=m.id),'{}'::uuid[]) AS component_ids
     FROM maintenances m WHERE m.page_id=$1 AND NOT m.public_hidden AND
       ((m.rrule IS NULL AND m.status IN ('scheduled','in_progress','verifying') AND
         (m.scheduled_end>=$2 OR m.status IN ('in_progress','verifying'))) OR
        (m.rrule IS NOT NULL AND m.status='scheduled'))`, [page_id, now],
  )).rows;
  return rows.flatMap((m) => {
    let windows;
    try { windows = public_windows(m.rrule, m.status, m.scheduled_start, m.scheduled_end, now); }
    catch { return []; }
    return windows.map((w) => {
      const id = m.rrule ? `${m.id}-${Math.floor(+w.start / 1000)}` : m.id;
      return {
        id, name: m.title, status: statuspage_state("maintenance", w.status),
        created_at: iso(m.created_at), updated_at: iso(m.created_at), monitoring_at: null,
        resolved_at: null, impact: "maintenance", shortlink: `${base}/maintenances/${m.id}`,
        started_at: iso(w.start), page_id, scheduled_for: iso(w.start), scheduled_until: iso(w.end),
        incident_updates: [{
          id: `${id}-announcement`, status: statuspage_state("maintenance", w.status),
          body: m.body ?? "", incident_id: id, created_at: iso(m.created_at),
          updated_at: iso(m.created_at), display_at: iso(m.created_at),
          affected_components: null, custom_tweet: null, tweet_id: null,
        }],
        components: visible.filter((c) => !c.group && m.component_ids.includes(c.id)),
      };
    });
  }).sort((a, b) => a.scheduled_for.localeCompare(b.scheduled_for) || a.id.localeCompare(b.id));
}
// Finished windows, as public history lists them: one-off maintenance marked
// completed that ends before next UTC month, and recorded occurrences of a
// recurring series. Newest first, 50 at most.
async function completed_maintenances(db: Queryable, page_id: string, base: string, visible: PublicComponent[], now: Date) {
  const rows = (await db.query(
    `SELECT id,maintenance_id,title,body,created_at,starts_at,ends_at,component_ids FROM (
       SELECT m.id::text AS id,m.id AS maintenance_id,m.title,m.body,m.created_at,
         m.scheduled_start AS starts_at,m.scheduled_end AS ends_at,m.id AS link_id
       FROM maintenances m WHERE m.page_id=$1 AND m.status='completed' AND m.rrule IS NULL
         AND NOT m.public_hidden AND m.scheduled_end<$3
       UNION ALL
       SELECT m.id::text||'-'||floor(extract(epoch FROM o.starts_at))::bigint::text,m.id,m.title,m.body,m.created_at,
         o.starts_at,o.ends_at,m.id
       FROM maintenance_occurrences o JOIN maintenances m ON m.id=o.maintenance_id AND m.page_id=o.page_id
       WHERE o.page_id=$1 AND o.ends_at<=$2 AND NOT m.public_hidden
     ) done CROSS JOIN LATERAL (SELECT coalesce(array_agg(mc.component_id),'{}'::uuid[]) AS component_ids
       FROM maintenance_components mc WHERE mc.page_id=$1 AND mc.maintenance_id=done.link_id) linked
     ORDER BY ends_at DESC,starts_at DESC,id LIMIT 50`,
    [page_id, now, new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))],
  )).rows;
  return rows.map((m) => ({
    id: m.id, name: m.title, status: "completed",
    created_at: iso(m.created_at), updated_at: iso(m.ends_at), monitoring_at: null,
    resolved_at: iso(m.ends_at), impact: "maintenance", shortlink: `${base}/maintenances/${m.maintenance_id}`,
    started_at: iso(m.starts_at), page_id, scheduled_for: iso(m.starts_at), scheduled_until: iso(m.ends_at),
    incident_updates: [{
      id: `${m.id}-announcement`, status: "completed",
      body: m.body ?? "", incident_id: m.id, created_at: iso(m.created_at),
      updated_at: iso(m.created_at), display_at: iso(m.created_at),
      affected_components: null, custom_tweet: null, tweet_id: null,
    }],
    components: visible.filter((c) => !c.group && m.component_ids.includes(c.id)),
  }));
}
async function recorded_ids(db: Queryable, page_id: string, now: Date, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  return new Set((await db.query(
    `SELECT id FROM (SELECT o.maintenance_id::text||'-'||floor(extract(epoch FROM o.starts_at))::bigint::text AS id
       FROM maintenance_occurrences o WHERE o.page_id=$1 AND o.ends_at<=$2) recorded WHERE id=ANY($3::text[])`,
    [page_id, now, ids],
  )).rows.map((r) => r.id as string));
}
// XML 1.0 permits tabs/newlines, but excludes other controls and lone surrogates.
export function incident_feed(
  format: "history.rss" | "history.atom",
  page: { name: string; url: string; updated_at: string }, entries: PublicIncident[],
): string {
  const x = xml_escape, title = `${page.name} Status`, self = `${page.url}/${format}`;
  const content = (i: PublicIncident) => i.incident_updates
    .map((u) => `${u.display_at} ${u.status}\n${u.body}`).join("\n\n");
  const updated = entries.reduce((at, i) => i.updated_at > at ? i.updated_at : at, page.updated_at);
  if (format === "history.atom") return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>${x(title)}</title><id>${x(self)}</id><updated>${x(updated)}</updated><author><name>${x(page.name)}</name></author><link rel="self" href="${x(self)}"/><link rel="alternate" href="${x(page.url)}"/>${entries.map((i) => `
<entry><title>${x(i.name)}</title><id>${x(i.shortlink)}</id><link href="${x(i.shortlink)}"/><published>${x(i.created_at)}</published><updated>${x(i.updated_at)}</updated><content type="text">${x(content(i))}</content></entry>`).join("")}</feed>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>${x(title)}</title><link>${x(page.url)}</link><description>${x(title + " incident updates")}</description><lastBuildDate>${x(new Date(updated).toUTCString())}</lastBuildDate><atom:link href="${x(self)}" rel="self" type="application/rss+xml"/>${entries.map((i) => `
<item><title>${x(i.name)}</title><link>${x(i.shortlink)}</link><guid isPermaLink="true">${x(i.shortlink)}</guid><pubDate>${x(new Date(i.created_at).toUTCString())}</pubDate><description>${x(content(i))}</description></item>`).join("")}</channel></rss>`;
}
export async function public_status(
  db: Queryable, request: Request, route: PublicRoute, now = new Date(),
): Promise<Response> {
  const endpoint = route.endpoint;
  public_method(route, request.method);
  const slug = route.slug ?? root_slug();
  if (!slug) throw new HttpError(404);
  const p = (await db.query("SELECT id,name,updated_at FROM pages WHERE slug=$1", [slug])).rows[0];
  if (!p) throw new HttpError(404);
  const base = public_origin() + page_path(slug);
  const page = { id: p.id, name: p.name, url: base, time_zone: "Etc/UTC", updated_at: iso(p.updated_at) };
  const { visible, statuses } = await components(db, p.id);
  const feed = endpoint === "history.rss" || endpoint === "history.atom";
  const result: Record<string, unknown> = { page };
  if (endpoint === "summary.json" || endpoint === "components.json") result.components = visible;
  const component = endpoint === "badge.svg" ? new URL(request.url).searchParams.get("component") : null;
  if (component !== null) {
    const found = visible.find((c) => c.id === component);
    if (!found) throw new HttpError(404);
    const svg = status_badge(found.name, found.status.replaceAll("_", " "), found.status);
    return text(request.method === "HEAD" ? "" : svg, 200, public_headers(endpoint, true));
  }
  if (endpoint === "summary.json" || endpoint === "status.json" || endpoint === "badge.svg") {
    const impacts = (await db.query(
      "SELECT impact FROM incidents WHERE page_id=$1 AND status<>'resolved' AND withdrawn_at IS NULL", [p.id],
    )).rows.map((i) => i.impact);
    const overall = overall_from(statuses, impacts);
    if (endpoint === "badge.svg") {
      const svg = status_badge(p.name, overall.title, overall.status);
      return text(request.method === "HEAD" ? "" : svg, 200, public_headers(endpoint, true));
    }
    result.status = { indicator: statuspage_state("indicator", overall.status), description: overall.title };
  }
  if (feed || endpoint === "summary.json" || endpoint.startsWith("incidents")) {
    const items = await incidents(db, p.id, base, visible,
      endpoint === "summary.json" || endpoint === "incidents/unresolved.json");
    if (feed) return text(request.method === "HEAD" ? "" : incident_feed(endpoint, page, items), 200, public_headers(endpoint, true));
    result.incidents = items;
  }
  if (endpoint === "summary.json" || endpoint.startsWith("scheduled-maintenances")) {
    const items = await maintenances(db, p.id, base, visible, now);
    // A recorded completion replaces the computed window with the same id, even
    // when it falls outside the 50 newest completions.
    const full = endpoint === "scheduled-maintenances.json";
    const done = full ? await completed_maintenances(db, p.id, base, visible, now) : [];
    const recorded = full ? await recorded_ids(db, p.id, now, items.map((m) => m.id)) : new Set<string>();
    result.scheduled_maintenances = full
      ? [...items.filter((m) => !recorded.has(m.id)), ...done].slice(0, 50)
      : items.filter((m) =>
        endpoint.endsWith("/upcoming.json") ? m.status === "scheduled" :
        endpoint.endsWith("/active.json") ? ["in_progress", "verifying"].includes(m.status) : true);
  }
  return request.method === "HEAD" ? text("", 200, public_headers(endpoint, true)) : json(result, 200, public_headers(endpoint, true));
}
