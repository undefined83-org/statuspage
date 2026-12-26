import { calendarDate, clockTime, Temporal } from "@status-page/core/dates";
import { utc_sql } from "./incident-times";
import { error } from "@sveltejs/kit";
import type { Queryable } from "./db";
import type { IncidentUpdateView } from "$lib/contract/contract";
import { PUBLIC_COMPONENT, fmt_duration, fmt_time, impact_color } from "./contract";

// These expressions match the partial indexes in 0014. Resolution/end dates
// determine the calendar month, including incidents crossing a month boundary.
export const HISTORY_FIRST = `SELECT LEAST(
  (SELECT coalesce(resolved_at,started_at) FROM incidents
   WHERE page_id=$1 AND status='resolved' AND withdrawn_at IS NULL
   ORDER BY coalesce(resolved_at,started_at) LIMIT 1),
  (SELECT scheduled_end FROM maintenances
   WHERE page_id=$1 AND status='completed' AND rrule IS NULL AND NOT public_hidden
   ORDER BY scheduled_end LIMIT 1),
  (SELECT o.ends_at FROM maintenance_occurrences o JOIN maintenances m ON m.id=o.maintenance_id
   WHERE o.page_id=$1 AND o.ends_at<=$2 AND NOT m.public_hidden ORDER BY o.ends_at LIMIT 1)
) AS first`;

// One bounded query for entries, one for their updates. No observations or
// computed recurrence expansion are needed to read recorded public history.
export function history_entries_sql(filtered: boolean) {
  const filter = (table: string, key: string, alias: string) => filtered
    ? `AND EXISTS (SELECT 1 FROM ${table} l WHERE l.${key}=${alias}.id AND l.page_id=${alias}.page_id AND l.component_id=$5)`
    : "";
  const names = (table: string, key: string, alias: string) =>
    `(SELECT string_agg(c.name, ', ' ORDER BY c.position,c.name,c.id)
      FROM ${table} l JOIN components c ON c.id=l.component_id AND c.page_id=l.page_id
      WHERE l.${key}=${alias}.id AND l.page_id=${alias}.page_id AND ${PUBLIC_COMPONENT("c")})`;
  return `SELECT key,id,kind,title,impact,status,${utc_sql("start")} start,${utc_sql("finish")} finish,${utc_sql("incident_end")} incident_end,body,components FROM (
    SELECT i.id::text AS key,i.id,'incident' AS kind,i.title,i.impact,i.status,
      i.started_at AS start,coalesce(i.resolved_at,i.started_at) AS finish,
      i.resolved_at AS incident_end,NULL::text AS body,${names("incident_components", "incident_id", "i")} AS components
    FROM incidents i WHERE i.page_id=$1 AND i.status='resolved' AND i.withdrawn_at IS NULL
      AND coalesce(i.resolved_at,i.started_at)>=$2 AND coalesce(i.resolved_at,i.started_at)<$3
      ${filter("incident_components", "incident_id", "i")}
    UNION ALL
    SELECT m.id::text,m.id,'maintenance',m.title,'maintenance',m.status,
      m.scheduled_start,m.scheduled_end,NULL::timestamptz,m.body,${names("maintenance_components", "maintenance_id", "m")}
    FROM maintenances m WHERE m.page_id=$1 AND m.status='completed' AND m.rrule IS NULL AND NOT m.public_hidden
      AND m.scheduled_end>=$2 AND m.scheduled_end<$3
      ${filter("maintenance_components", "maintenance_id", "m")}
    UNION ALL
    SELECT o.id::text,m.id,'maintenance',m.title,'maintenance','completed',
      o.starts_at,o.ends_at,NULL::timestamptz,m.body,${names("maintenance_components", "maintenance_id", "m")}
    FROM maintenance_occurrences o JOIN maintenances m ON m.id=o.maintenance_id AND m.page_id=o.page_id
    WHERE o.page_id=$1 AND o.ends_at>=$2 AND o.ends_at<$3 AND o.ends_at<=$4 AND NOT m.public_hidden
      ${filter("maintenance_components", "maintenance_id", "m")}
  ) entries ORDER BY finish DESC,start DESC,key`;
}
export const HISTORY_UPDATES = `SELECT incident_id,status,body,created_at FROM incident_updates
  WHERE page_id=$1 AND incident_id=ANY($2::uuid[]) ORDER BY created_at DESC,id DESC`;

export type HistoryEntry = {
  key: string;
  id: string;
  kind: "incident" | "maintenance";
  title: string;
  color: string;
  meta: string;
  latest: { state: string; body: string };
  updates: IncidentUpdateView[];
};
const month_number = (date: Date) => date.getUTCFullYear() * 12 + date.getUTCMonth();
const month_date = (month: number) => new Date(Date.UTC(Math.floor(month / 12), month % 12, 1));
const month_label = (month: number, short = false) => month_date(month).toLocaleString("en-US", {
  month: short ? "short" : "long", year: "numeric", timeZone: "UTC",
});
const day = (date: Date, zone = "UTC") =>
  date.toLocaleString("en-US", { month: "short", day: "numeric", timeZone: zone });
const clock = (date: Date, zone = "UTC") => clockTime(date, zone);
const capitalise = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
export function time_range(start: Date, end: Date, zone = "UTC") {
  const sameDay = Temporal.PlainDate.compare(calendarDate(start, zone), calendarDate(end, zone)) === 0;
  return sameDay
    ? `${day(start, zone)}, ${clock(start, zone)} – ${clock(end, zone)} ${zone}`
    : `${day(start, zone)}, ${clock(start, zone)} ${zone} – ${day(end, zone)}, ${clock(end, zone)} ${zone}`;
}

export async function history_view(
  db: Queryable, page_id: string, params = new URLSearchParams(), now = new Date(),
) {
  const components: { id: string; name: string }[] = (await db.query(
    `SELECT c.id,c.name FROM components c WHERE c.page_id=$1 AND ${PUBLIC_COMPONENT("c")} ORDER BY c.position,c.name,c.id`,
    [page_id],
  )).rows;
  const component = params.get("component") || "";
  if (component && !components.some((c) => c.id === component)) error(404, "Component not found");
  const first = (await db.query(HISTORY_FIRST, [page_id, now])).rows[0].first;
  const current = month_number(now);
  const earliest = first ? Math.min(current, month_number(new Date(first))) : current;
  const pages = Math.floor((current - earliest) / 3) + 1;
  const requested = Number(params.get("page") || 1);
  const page = Number.isNaN(requested) ? 1 : Math.max(1, Math.min(pages, Math.trunc(requested)));
  const newest = current - (page - 1) * 3;
  const from = month_date(newest - 2), until = month_date(newest + 1);
  const rows = (await db.query(history_entries_sql(Boolean(component)), [
    page_id, from, until, now, ...(component ? [component] : []),
  ])).rows;
  const ids = rows.filter((r) => r.kind === "incident").map((r) => r.id);
  const updates = new Map<string, IncidentUpdateView[]>();
  if (ids.length) {
    for (const u of (await db.query(HISTORY_UPDATES, [page_id, ids])).rows) {
      if (!updates.has(u.incident_id)) updates.set(u.incident_id, []);
      updates.get(u.incident_id)!.push({ state: capitalise(u.status), body: u.body, time: fmt_time(u.created_at) });
    }
  }
  const months = Array.from({ length: 3 }, (_, offset) => {
    const month = newest - offset;
    const entries: HistoryEntry[] = rows.filter((r) => month_number(new Date(r.finish)) === month).map((r) => {
      const start = r.start ? new Date(r.start) : null, end = new Date(r.finish);
      const duration = fmt_duration(r.start, r.kind === "incident" ? r.incident_end : r.finish);
      const chronology = updates.get(r.id) ?? [];
      return {
        key: r.key, id: r.id, kind: r.kind, title: r.title,
        color: r.kind === "maintenance" ? "#2f6fdb" : impact_color(r.impact),
        meta: [start && (r.kind !== "incident" || r.incident_end) ? time_range(start, end) : r.incident_end ? `Resolved ${day(end)}, ${clock(end)} UTC` : start ? `Started ${day(start)}, ${clock(start)} UTC` : "", duration, r.components ? `Affects ${r.components}` : ""].filter(Boolean).join(" · "),
        latest: chronology[0] ?? { state: capitalise(r.status), body: r.body ?? "" },
        updates: chronology,
      };
    });
    const incidents = entries.filter((e) => e.kind === "incident").length;
    const maintenance = entries.length - incidents;
    const count = [incidents ? `${incidents} incident${incidents === 1 ? "" : "s"}` : "", maintenance ? `${maintenance} maintenance` : ""].filter(Boolean).join(" · ");
    return { key: month, label: month_label(month), short: month_date(month).toLocaleString("en-US", { month: "short", timeZone: "UTC" }), count, entries };
  });
  return {
    months, components, component, page, pages,
    range: `${month_label(newest - 2, true)} – ${month_label(newest, true)}`,
    starts: first ? month_label(earliest) : null,
  };
}

// The uptime day readout includes unresolved incidents, unlike the resolved
// calendar archive. Keep the UTC start-day range bounded by the 0016 index.
export const HISTORY_DAY_INCIDENTS = `SELECT i.id,i.title,i.started_at
  FROM incidents i WHERE i.page_id=$1 AND i.withdrawn_at IS NULL
  AND i.started_at >= $2::date::timestamp AT TIME ZONE 'UTC'
  AND i.started_at < ($2::date+1)::timestamp AT TIME ZONE 'UTC'
  AND EXISTS(SELECT 1 FROM incident_components l WHERE l.page_id=i.page_id
    AND l.incident_id=i.id AND l.component_id=$3)
  ORDER BY i.started_at,i.id`;
