import { publicDescription } from "./public-description";
import { instant_microseconds, utc_sql } from "./incident-times";
import type { Queryable } from "./db";
import type {
  StatusKey,
  OverallView,
  PageView,
  ComponentView,
  GroupHeadView,
  GroupView,
  ActiveIncidentView,
  IncidentUpdateView,
  PastIncidentView,
  MaintenanceView,
  FrameData,
} from "$lib/contract/contract";
import { page_series, type ComponentSeries } from "./adapters/daily";
import { page_freshness } from "@status-page/core/freshness";
import { public_windows } from "@status-page/core/maintenance";
import type { PageEvent } from "@status-page/core/page_events";
export const CONTRACT_VERSION = 1;
const severity: Record<StatusKey, number> = {
  operational: 0,
  unknown: 1,
  maintenance: 2,
  degraded: 3,
  partial_outage: 4,
  major_outage: 5,
};
const colors: Record<StatusKey, string> = {
  operational: "#1f9d55",
  degraded: "#d4a017",
  partial_outage: "#e0712d",
  major_outage: "#cf3b3b",
  maintenance: "#2f6fdb",
  unknown: "#8a93a3",
};
export const labels: Record<StatusKey, string> = {
  operational: "Operational",
  degraded: "Degraded Performance",
  partial_outage: "Partial Outage",
  major_outage: "Major Outage",
  maintenance: "Under Maintenance",
  unknown: "Unknown",
};
const titles: Record<StatusKey, string> = {
  operational: "All Systems Operational",
  degraded: "Degraded System Performance",
  partial_outage: "Partial System Outage",
  major_outage: "Major System Outage",
  maintenance: "Maintenance In Progress",
  unknown: "Status Unknown",
};
/**
 * A component is on the public page unless it has checks and every one of them
 * is disabled with no manual status set: a retired service, or an imported
 * check nobody has turned on. Its history stays in the database; it only stops
 * being presented as "Unknown" to visitors and stops counting in the overall
 * status. A component with no checks at all is manually managed and stays.
 */
// status-page#62: public_hidden takes a component off every public view on
// its own, whatever its sources; its probes and history are kept.
export const PUBLIC_COMPONENT = (c: string) =>
  `(NOT ${c}.public_hidden AND (${c}.status_override IS NOT NULL OR NOT EXISTS (SELECT 1 FROM status_sources s WHERE s.component_id=${c}.id AND s.page_id=${c}.page_id) OR EXISTS (SELECT 1 FROM status_sources s WHERE s.component_id=${c}.id AND s.page_id=${c}.page_id AND s.enabled)))`;
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
export const fmt_date = (date: Date | string) => {
  const d = new Date(date);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
};
export const fmt_duration = (from: Date | string | null, to: Date | string | null) => {
  const start = from === null ? null : instant_microseconds(from);
  const end = to === null ? null : instant_microseconds(to);
  if (start === null || end === null || end <= start) return "duration unknown";
  const mins = Number((end - start + 30_000_000n) / 60_000_000n);
  if (mins === 0) return "<1m";
  const h = Math.floor(mins / 60), d = Math.floor(h / 24);
  if (d > 0) return `${d}d ${h % 24}h`;
  return h > 0 ? `${h}h ${mins % 60}m` : `${mins}m`;
};
// The design's maintenance line: "Jul 7, 2026 · 6:05 PM UTC · ~60 min".
export const fmt_window = (start: Date | string, end: Date | string) => {
  const d = new Date(start);
  const h = d.getUTCHours(), m = String(d.getUTCMinutes()).padStart(2, "0");
  const mins = Math.max(0, Math.round((+new Date(end) - +d) / 60000));
  const length = mins < 120 ? `~${mins} min` : `~${fmt_duration(start, end)}`;
  return `${fmt_date(d)} · ${h % 12 || 12}:${m} ${h < 12 ? "AM" : "PM"} UTC · ${length}`;
};
export const fmt_time = (date: Date | string) =>
  new Date(date).toISOString().slice(0, 16).replace("T", " ") + " UTC";
const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const impact_color = (s: string) =>
  ({ critical: "#cf3b3b", major: "#e0712d", minor: "#d4a017" })[s] ?? "#8a93a3";
const status = (s: string): StatusKey =>
  s in severity ? (s as StatusKey) : "unknown";
export function worst(statuses: string[]): StatusKey {
  return statuses
    .filter((s) => s in severity)
    .reduce<StatusKey>(
      (a, b) => (severity[status(b)] > severity[a] ? status(b) : a),
      "operational",
    );
}
/**
 * An unresolved incident's declared impact, as a component severity. The banner
 * must not read "All Systems Operational" while an incident is listed below it
 * (status-page#31): an incident can be about something no component models, so
 * its impact counts on its own. "none" adds nothing.
 */
const IMPACT_STATUS: Record<string, StatusKey> = {
  minor: "degraded",
  major: "partial_outage",
  critical: "major_outage",
};
export function overall_from(
  statuses: string[],
  impacts: string[] = [],
): OverallView {
  const s = worst([
    ...statuses,
    ...impacts.flatMap((i) => (i in IMPACT_STATUS ? [IMPACT_STATUS[i]] : [])),
  ]);
  return {
    key:
      s === "operational"
        ? "operational"
        : s === "maintenance"
          ? "maintenance"
          : "incident",
    status: s,
    title: titles[s],
    color: colors[s],
  };
}
export const group_key = (id: string | null) =>
  id ? `group-${id}` : "group-ungrouped";
export async function page_by_slug(
  pool: Queryable,
  slug: string,
): Promise<[string, string, string, boolean | null] | null> {
  const r = (
    await pool.query("SELECT id,name,branding FROM pages WHERE slug=$1", [slug])
  ).rows[0];
  if (!r) return null;
  const brand = r.branding?.brand;
  return [
    r.id,
    r.name,
    typeof brand === "string" &&
    /^#(?:[a-f\d]{3}|[a-f\d]{6}|[a-f\d]{8})$/i.test(brand)
      ? brand
      : "#2f6fdb",
    typeof r.branding?.dark === "boolean" ? r.branding.dark : null,
  ];
}
function component(
  r: any,
  { days, uptime: f }: ComponentSeries = { days: [], uptime: null },
): ComponentView {
  const s = status(r.status);
  return {
    id: r.id,
    name: r.name,
    desc: publicDescription(r.description),
    status: s,
    status_label: labels[s],
    status_color: colors[s],
    uptime: f === null ? null : { pct: (f * 100).toFixed(2), window_days: 90 },
    days,
  };
}
export async function component_view(
  pool: Queryable,
  page_id: string,
  component_id: string,
): Promise<ComponentView | null> {
  const r = (
    await pool.query(`SELECT * FROM components c WHERE id=$1 AND page_id=$2 AND ${PUBLIC_COMPONENT("c")}`, [
      component_id,
      page_id,
    ])
  ).rows[0];
  if (!r) return null;
  const series = await page_series(
    pool,
    page_id,
    [component_id],
    new Date(),
    90,
  );
  return component(r, series.get(component_id));
}
export async function overall_view(pool: Queryable, page_id: string) {
  return overall_from(
    (
      await pool.query(`SELECT status FROM components c WHERE page_id=$1 AND ${PUBLIC_COMPONENT("c")}`, [
        page_id,
      ])
    ).rows.map((r) => r.status),
    (
      await pool.query(
        "SELECT impact FROM incidents WHERE page_id=$1 AND status<>'resolved' AND withdrawn_at IS NULL",
        [page_id],
      )
    ).rows.map((r) => r.impact),
  );
}
export async function group_head_view(
  pool: Queryable,
  page_id: string,
  component_id: string,
): Promise<GroupHeadView | null> {
  // Keep the anchor for a hidden component, even when the group has no public peers.
  const { rows } = await pool.query<{
    group_id: string | null;
    name: string | null;
    status: string | null;
  }>(
    `SELECT c.group_id,g.name,peer.status
     FROM components c
     LEFT JOIN component_groups g ON g.id=c.group_id AND g.page_id=c.page_id
     LEFT JOIN components peer ON peer.page_id=c.page_id
       AND peer.group_id IS NOT DISTINCT FROM c.group_id
       AND ${PUBLIC_COMPONENT("peer")}
     WHERE c.id=$1 AND c.page_id=$2`,
    [component_id, page_id],
  );
  const group = rows[0];
  if (!group) return null;
  const { group_id, name } = group;
  const s = worst(rows.flatMap((row) => row.status === null ? [] : [row.status]));
  return {
    key: group_key(group_id),
    group_id,
    name: name ?? "Other Services",
    status: s,
    status_label: labels[s],
    status_color: colors[s],
  };
}
async function incident_updates(
  pool: Queryable,
  incident_ids: string[],
  page_id: string,
): Promise<Map<string, IncidentUpdateView[]>> {
  const updates = new Map<string, IncidentUpdateView[]>();
  if (!incident_ids.length) return updates;
  const { rows } = await pool.query<{
    incident_id: string;
    status: string;
    created_at: Date;
    body: string;
  }>(
    `SELECT incident_id,status,body,created_at FROM incident_updates
     WHERE incident_id=ANY($1::uuid[]) AND page_id=$2
     ORDER BY incident_id,created_at DESC`,
    [incident_ids, page_id],
  );
  for (const row of rows) {
    let timeline = updates.get(row.incident_id);
    if (!timeline) {
      timeline = [];
      updates.set(row.incident_id, timeline);
    }
    timeline.push({
      state: capitalise(row.status),
      time: fmt_time(row.created_at),
      body: row.body,
    });
  }
  return updates;
}
const incidentNames = `(SELECT string_agg(c.name, ', ' ORDER BY c.position,c.name,c.id) FROM incident_components ic JOIN components c ON c.id=ic.component_id AND c.page_id=ic.page_id WHERE ic.incident_id=i.id AND ic.page_id=i.page_id AND ${PUBLIC_COMPONENT("c")}) AS component_names`;
export async function active_incidents(
  pool: Queryable,
  page_id: string,
): Promise<ActiveIncidentView[]> {
  const rows = (
    await pool.query(
      `SELECT i.*,${incidentNames} FROM incidents i WHERE page_id=$1 AND status<>'resolved' AND withdrawn_at IS NULL ORDER BY started_at DESC`,
      [page_id],
    )
  ).rows;
  const updates = await incident_updates(pool, rows.map((r) => r.id), page_id);
  return rows.map((r) => ({
    id: r.id,
    impact: r.impact,
    impact_label: capitalise(r.impact),
    impact_color: impact_color(r.impact),
    affects: r.component_names ?? null,
    title: r.title,
    updates: updates.get(r.id) ?? [],
  }));
}
export async function past_incidents(
  pool: Queryable,
  page_id: string,
): Promise<PastIncidentView[]> {
  const rows = (
    await pool.query(
      `SELECT i.id,i.impact,i.title,${utc_sql("i.started_at")} started_at,${utc_sql("i.resolved_at")} resolved_at,${incidentNames} FROM incidents i WHERE page_id=$1 AND status='resolved' AND withdrawn_at IS NULL ORDER BY resolved_at DESC NULLS LAST,started_at DESC LIMIT 20`,
      [page_id],
    )
  ).rows;
  const updates = await incident_updates(pool, rows.map((r) => r.id), page_id);
  return rows.map((r) => ({
    id: r.id,
    impact: r.impact,
    dot_color: impact_color(r.impact),
    title: r.title,
    meta: r.resolved_at
      ? `${fmt_duration(r.started_at, r.resolved_at)} · ${fmt_date(r.resolved_at)}`
      : "duration unknown" + (r.started_at ? ` · ${fmt_date(r.started_at)}` : ""),
    open: false,
    updates: updates.get(r.id) ?? [],
  }));
}
export async function scheduled_maintenances_at(
  pool: Queryable,
  page_id: string,
  now: Date,
): Promise<MaintenanceView[]> {
  const rows = (
    await pool.query(
      `SELECT m.*,coalesce((SELECT array_agg(c.name ORDER BY c.position,c.name,c.id) FROM maintenance_components mc JOIN components c ON c.id=mc.component_id AND c.page_id=mc.page_id WHERE mc.maintenance_id=m.id AND mc.page_id=m.page_id AND ${PUBLIC_COMPONENT("c")}),'{}'::text[]) components FROM maintenances m WHERE m.page_id=$1 AND NOT m.public_hidden AND ((m.rrule IS NULL AND m.status IN ('scheduled','in_progress','verifying') AND (m.scheduled_end>=$2 OR m.status IN ('in_progress','verifying'))) OR (m.rrule IS NOT NULL AND m.status='scheduled'))`,
      [page_id, now],
    )
  ).rows;
  const entries: { rank: number; start: number; view: MaintenanceView }[] = [];
  for (const m of rows) {
    let windows;
    try {
      windows = public_windows(
        m.rrule,
        m.status,
        m.scheduled_start,
        m.scheduled_end,
        now,
      );
    } catch {
      continue;
    }
    for (const w of windows)
      entries.push({
        rank: w.status === "in_progress" ? 0 : w.status === "verifying" ? 1 : 2,
        start: w.start.getTime(),
        view: {
          id: m.id,
          key: m.rrule
            ? `${m.id}-${Math.floor(w.start.getTime() / 1000)}`
            : m.id,
          title: m.title,
          body: m.body,
          status: w.status,
          status_label:
            (
              {
                scheduled: "Scheduled",
                in_progress: "In progress",
                verifying: "Verifying",
                completed: "Completed",
              } as Record<string, string>
            )[w.status] ?? w.status,
          when: fmt_window(w.start, w.end),
          components: m.components,
          recurrence: w.recurrence,
        },
      });
  }
  return entries
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        a.start - b.start ||
        a.view.id.localeCompare(b.view.id),
    )
    .map((e) => e.view);
}
export const scheduled_maintenances = (pool: Queryable, page_id: string) =>
  scheduled_maintenances_at(pool, page_id, new Date());
export async function page_view(
  pool: Queryable,
  page_id: string,
  slug: string,
  company_name: string,
  brand: string,
  dark: boolean | null,
): Promise<PageView> {
  const rows = (
    await pool.query(
      `SELECT c.*,g.id AS group_id,g.name AS group_name FROM components c LEFT JOIN component_groups g ON g.id=c.group_id AND g.page_id=c.page_id WHERE c.page_id=$1 AND ${PUBLIC_COMPONENT("c")} ORDER BY coalesce(g.position,2147483647),g.id,c.position,c.name`,
      [page_id],
    )
  ).rows;
  const series = await page_series(
      pool,
      page_id,
      rows.map((r) => r.id),
      new Date(),
      90,
    ),
    groups: GroupView[] = [];
  for (const r of rows) {
    let group = groups.at(-1);
    if (!group || group.group_id !== r.group_id) {
      group = {
        key: group_key(r.group_id),
        group_id: r.group_id,
        name: r.group_name ?? "Other Services",
        status: "operational",
        status_label: "",
        status_color: "",
        components: [],
      };
      groups.push(group);
    }
    group.components.push(component(r, series.get(r.id)));
  }
  for (const group of groups) {
    const s = worst(group.components.map((c) => c.status));
    group.status = s;
    group.status_label = labels[s];
    group.status_color = colors[s];
  }
  const f = await page_freshness(pool, page_id);
  const active = await active_incidents(pool, page_id);
  return {
    v: 1,
    page: { slug, company_name, brand, dark },
    overall: overall_from(
      rows.map((r) => r.status),
      active.map((a) => a.impact),
    ),
    freshness: {
      state: f.freshness,
      data_current_through: f.data_current_through
        ? fmt_time(f.data_current_through)
        : null,
      incomplete: f.observations_incomplete,
      unobserved: f.unobserved_components,
      active: f.active_components,
    },
    groups,
    active,
    scheduled: await scheduled_maintenances(pool, page_id),
    past: await past_incidents(pool, page_id),
  };
}
export type { PageEvent } from "@status-page/core/page_events";
export type Frame = { event: string; data: FrameData };
export const resync = (): Frame => ({
  event: "resync",
  data: { kind: "resync", v: 1 },
});
export async function frames_for(
  pool: Queryable,
  e: PageEvent,
): Promise<Frame[]> {
  if (e.kind === "incident") {
    // An incident moves the banner too (status-page#31), so the overall frame
    // follows the list it summarises.
    const frames: Frame[] = [];
    try {
      frames.push({
        event: "incidents",
        data: {
          kind: "incidents",
          v: 1,
          active: await active_incidents(pool, e.page_id),
        },
      });
    } catch {
      return [];
    }
    try {
      frames.push({
        event: "overall",
        data: {
          kind: "overall",
          v: 1,
          overall: await overall_view(pool, e.page_id),
        },
      });
    } catch {
      /* next transition repairs */
    }
    return frames;
  }
  if (e.kind === "maintenance") {
    try {
      return [
        {
          event: "maintenances",
          data: {
            kind: "maintenances",
            v: 1,
            scheduled: await scheduled_maintenances(pool, e.page_id),
          },
        },
      ];
    } catch {
      return [];
    }
  }
  // A renamed page or a component moved between groups or slots changes the
  // page's layout, which no partial frame describes (status-page#32).
  if (e.kind === "page" || (e.kind === "component" && e.op === "layout")) return [resync()];
  if (e.kind !== "component" || e.op !== "update") return [];
  const frames: Frame[] = [];
  try {
    const c = await component_view(pool, e.page_id, e.id);
    if (c)
      frames.push({
        event: `component-${c.id}`,
        data: { kind: "component", v: 1, component: c },
      });
  } catch {
    /* Partial rendering must not sink other targets. */
  }
  try {
    frames.push({
      event: "overall",
      data: {
        kind: "overall",
        v: 1,
        overall: await overall_view(pool, e.page_id),
      },
    });
  } catch {
    /* next transition repairs */
  }
  try {
    const g = await group_head_view(pool, e.page_id, e.id);
    if (g)
      frames.push({ event: g.key, data: { kind: "group", v: 1, group: g } });
  } catch {
    /* next transition repairs */
  }
  return frames;
}
