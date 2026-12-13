import { classicHome } from "../classic";
import { publicMetrics } from "./public-metrics";
import { uptime_view } from './uptime';
import { history_view } from "$lib/server/history";
import { error } from "@sveltejs/kit";
import { database } from "$lib/server/db";
import {
  fmt_date,
  fmt_duration,
  fmt_time,
  impact_color,
  page_by_slug,
  page_view,
} from "$lib/server/contract";
import { utc_sql } from "./incident-times";
import { uuid } from "$lib/server/http";
import { page_path } from "$lib/server/root";
import { subscriptionContext } from "./subscription-context";
import type { Shell } from "$lib/shell";

async function shell(slug: string): Promise<[string, Shell]> {
  const page = await page_by_slug(database(), slug);
  if (!page) error(404, "Not Found");
  const base = page_path(slug);
  return [
    page[0],
    {
      slug,
      name: page[1],
      brand: page[2],
      dark: page[3],
      base,
      home: base || "/",
      subscribe: process.env.STATUS_PAGE_PUBLIC_SUBSCRIBE === "1",
      subscriptions: process.env.STATUS_PAGE_PUBLIC_SUBSCRIBE === "1" ? await subscriptionContext(database(),page[0]) : undefined,
    },
  ];
}
// Server-only DB access replaces the Rust internal callback. /data/page/* stays absent publicly.
export async function load_page(slug: string, url?:URL) {
  const [id, s] = await shell(slug);
  return {
    ...(classicHome(import.meta.env.MODE, url) ? {classic:true} : {}),
    shell: s,
    charts: await publicMetrics(database(), id),
    watch: url?.searchParams.has("watch") ? {type:url.searchParams.get("watch")==="all"?"page":"components",ids:url.searchParams.getAll("component_ids")} : null,
    view: await page_view(database(), id, slug, s.name, s.brand, s.dark),
  };
}
export async function load_incident(slug: string, id: string) {
  if (!uuid(id)) error(404, "Not Found");
  const db = database();
  const incident = (
    await db.query(
      `SELECT i.id,i.title,i.status,i.impact,${utc_sql("i.started_at")} started_at,${utc_sql("i.resolved_at")} resolved_at,i.withdrawn_at,CASE WHEN i.postmortem_published_at IS NOT NULL THEN i.postmortem_body END postmortem_body,i.postmortem_published_at,p.name AS page_name,p.slug FROM incidents i JOIN pages p ON p.id=i.page_id WHERE p.slug=$1 AND i.id=$2`,
      [slug, id],
    )
  ).rows[0];
  if (!incident) error(404, "Not Found");
  const updates = (
    await db.query(
      `SELECT u.id,u.status,u.body,u.created_at FROM incident_updates u JOIN incidents i ON i.id=u.incident_id AND i.page_id=u.page_id JOIN pages p ON p.id=i.page_id WHERE i.id=$1 AND p.slug=$2 ORDER BY u.created_at,u.id`,
      [id, slug],
    )
  ).rows;
  // The full chronology, newest first, in the same `.iu` shape as the main
  // page's latest-update line.
  return {
    shell: (await shell(slug))[1],
    incident: {
      id: incident.id,
      title: incident.title,
      color: impact_color(incident.impact),
      impact: incident.impact,
      // A withdrawn incident still answers at its URL, for the audit trail.
      status: incident.withdrawn_at ? "withdrawn" : incident.status,
      meta: incident.withdrawn_at
        ? `Withdrawn: not a real incident · ${fmt_date(incident.withdrawn_at)}`
        : `${incident.status.charAt(0).toUpperCase()}${incident.status.slice(1)} · ${fmt_duration(incident.started_at, incident.resolved_at)}` +
          (incident.resolved_at ? ` · ${fmt_date(incident.resolved_at)}` : incident.started_at ? ` · started ${fmt_time(incident.started_at)}` : ""),
    },
    // Only a published postmortem reaches the public page; a draft never does.
    postmortem:
      incident.postmortem_body && !incident.withdrawn_at
        ? { body: incident.postmortem_body as string, published: fmt_date(incident.postmortem_published_at) }
        : null,
    updates: updates.reverse().map((u) => ({
      state: u.status.charAt(0).toUpperCase() + u.status.slice(1),
      time: fmt_time(u.created_at),
      body: u.body,
    })),
  };
}
export async function load_maintenance(slug: string, id: string) {
  if (!uuid(id)) error(404, "Not Found");
  const maintenance = (
    await database().query(
      `SELECT m.id,m.title,m.body,m.status,m.scheduled_start,m.scheduled_end,p.name AS page_name,p.slug FROM maintenances m JOIN pages p ON p.id=m.page_id WHERE p.slug=$1 AND m.id=$2 AND NOT m.public_hidden`,
      [slug, id],
    )
  ).rows[0];
  if (!maintenance) error(404, "Not Found");
  return {
    shell: (await shell(slug))[1],
    maintenance: {
      id: maintenance.id,
      title: maintenance.title,
      body: maintenance.body ?? "",
      status: maintenance.status,
      when: `${fmt_time(maintenance.scheduled_start)} – ${fmt_time(maintenance.scheduled_end)}`,
    },
  };
}
// Calendar paging and component filtering are shared by root and named pages.
export async function load_history(slug: string, params = new URLSearchParams()) {
  const [id, s] = await shell(slug);
  return { shell: s, ...await history_view(database(), id, params) };
}

export async function load_uptime(slug:string,params=new URLSearchParams()) {
  const [id,s]=await shell(slug);
  return {shell:s,...await uptime_view(database(),id,params,new Date(),s.base)};
}
