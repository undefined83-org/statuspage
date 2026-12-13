import { describe, it, expect, vi } from "vitest";
import { enabled, harness, scalar } from "./support";
import { public_route, public_status } from "../../src/lib/server/public-status";
import { history_view } from "../../src/lib/server/history";
import { uptime_view } from "../../src/lib/server/uptime";
import { subscriptionContext } from "../../src/lib/server/subscription-context";
import { observations } from "@status-page/core/freshness";
import { publicPayload } from "@status-page/core/notify";
import { addPreference, requestSubscription } from "@status-page/core/subscriptions";
import { HISTORY_FIRST } from "../../src/lib/server/history";
import { tick, type Broadcaster } from "../../src/lib/server/realtime";

// status-page#62: page-level controls that change only what the public sees.
describe.skipIf(!enabled)("public visibility and in-place corrections (status-page#62)", () => {
  const h = harness();
  const now = new Date();
  async function get(path: string) {
    const route = public_route(path);
    if (!route) throw new Error("not a public route");
    return (await public_status(h.db(), new Request("https://status.example" + path), route, now)).text();
  }
  const ENDPOINTS = [
    "summary.json", "status.json", "components.json", "incidents.json", "incidents/unresolved.json",
    "scheduled-maintenances.json", "scheduled-maintenances/upcoming.json", "scheduled-maintenances/active.json",
  ];
  async function everything(page_id: string, slug: string) {
    const out = [JSON.stringify(await h.view(slug)), JSON.stringify(await history_view(h.db(), page_id, new URLSearchParams(), now))];
    out.push(JSON.stringify(await uptime_view(h.db(), page_id, new URLSearchParams(), now)));
    out.push(JSON.stringify(await subscriptionContext(h.db(), page_id)), JSON.stringify(await observations(h.db(), page_id)));
    for (const e of ENDPOINTS) out.push(await get(`/api/v2/${e}`));
    out.push(await get("/history.rss"), await get("/history.atom"));
    return out.join("\n");
  }
  async function subscriber(page_id: string) {
    const s = (await h.db().query(
      "INSERT INTO subscribers(page_id,email,state,verified_at) VALUES($1,'a@example.test','confirmed',now()) RETURNING id",
      [page_id],
    )).rows[0].id;
    await h.db().query("INSERT INTO subscriptions(page_id,subscriber_id,component_id) VALUES($1,$2,NULL)", [page_id, s]);
    return s as string;
  }
  const outbox = async () => Number(await scalar(h.db(), "SELECT count(*) FROM notification_outbox"));
  const events = async () => Number(await scalar(h.db(), "SELECT count(*) FROM notification_events"));

  it("hides a component from every public view and keeps its probe, history and internal readback", async () => {
    const p = await h.page("vis");
    vi.stubEnv("STATUS_PAGE_ROOT_SLUG", p.slug);
    const api = await h.component(p.id, "Public API"), dev = await h.component(p.id, "Dev monitor");
    const legacy = await h.component(p.id, "Legacy queue");
    const src = await h.source(p.id, dev);
    await h.observe(p.id, dev, src, new Date(now.getTime() - 3600_000));
    const created = await h.call(`/api/v1/pages/${p.id}/incidents`, "POST", {
      title: "Errors", body: "Investigating.", component_ids: [api, dev],
    });
    const incident = (await created.json()).id;
    const only_dev = (await (await h.call(`/api/v1/pages/${p.id}/incidents`, "POST", {
      title: "Probe noise", body: "Looking.", component_ids: [dev],
    })).json()).id;
    const update = await h.call(`/api/v1/incidents/${incident}/updates`, "POST", {
      status: "identified", body: "Found it.", components: { [dev]: "major_outage", [api]: "degraded", [legacy]: "degraded" },
    });
    expect(update.status, await update.clone().text()).toBe(201);
    // Not hidden, merely not shown today: its recorded change stays on the update.
    await h.source(p.id, legacy);
    await h.db().query("UPDATE components SET status_override=NULL WHERE id=$1", [legacy]);
    await h.db().query("UPDATE status_sources SET enabled=false WHERE component_id=$1", [legacy]);
    expect(JSON.parse(await get("/api/v2/components.json")).components.map((c: { name: string }) => c.name)).not.toContain("Legacy queue");
    expect(await everything(p.id, p.slug)).toContain("Dev monitor");
    expect(await get("/api/v2/incidents/unresolved.json")).toMatch(/"affected_components":\[[^\]]*Dev monitor/);
    expect(JSON.parse(await get("/api/v2/status.json")).status.indicator).toBe("critical");

    const r = await h.call(`/api/v1/components/${dev}/visibility`, "PUT", { public: false });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ id: dev, public: false });
    const all = await everything(p.id, p.slug);
    expect(all).not.toContain("Dev monitor");
    for (const [i, part] of all.split("\n").entries()) expect(part, `output ${i}`).not.toContain(dev);
    expect(all).toContain("Public API");
    expect(await get("/api/v2/incidents/unresolved.json")).toMatch(/"affected_components":\[[^\]]*Legacy queue/);
    // Not hidden, merely not shown: Manage still lists it, so saving keeps it.
    const context = await subscriptionContext(h.db(), p.id);
    expect(JSON.stringify(context.groups)).toContain("Legacy queue");
    // An incident linked only to the hidden component can still be followed.
    expect(context.incidents.find((i) => i.id === only_dev)?.component_ids).toEqual([]);
    await requestSubscription(h.db(), p.slug, "c@example.test", { type: "incident", incident_id: only_dev });
    // New subscriptions cannot name it, a pending one cannot add it, and mail
    // queued before hiding drops it, by id or (older rows) by name.
    await expect(requestSubscription(h.db(), p.slug, "b@example.test", { type: "components", component_ids: [dev] }))
      .rejects.toThrow("Service not found");
    const s = await subscriber(p.id);
    await addPreference(h.db(), p.id, s, { type: "components", component_ids: [dev] });
    expect(Number(await scalar(h.db(), "SELECT count(*) FROM subscriptions WHERE subscriber_id=$1 AND component_id=$2", [s, dev]))).toBe(0);
    expect(await publicPayload(h.db(), {
      id: crypto.randomUUID(), page_id: p.id, subscriber_id: null, webhook_id: null, kind: "incident_updated",
      event_key: "k", payload: { components: ["Old name", "Public API"], component_ids: [dev, api] }, attempts: 1,
    })).toEqual({ components: ["Public API"], component_ids: [api] });
    expect(await publicPayload(h.db(), {
      id: crypto.randomUUID(), page_id: p.id, subscriber_id: null, webhook_id: null, kind: "incident_updated",
      event_key: "k", payload: { components: ["Dev monitor", "Public API"] }, attempts: 1,
    })).toEqual({ components: ["Public API"] });
    // The hidden component's outage no longer sets the aggregate status.
    expect(JSON.parse(await get("/api/v2/status.json")).status.indicator).not.toBe("critical");
    // Kept: probe, history, internal readback; audited once.
    expect(await scalar(h.db(), "SELECT enabled FROM status_sources WHERE id=$1", [src])).toBe(true);
    expect(Number(await scalar(h.db(), "SELECT count(*) FROM component_checks_history WHERE component_id=$1", [dev]))).toBe(1);
    const detail = await (await h.call(`/api/v1/pages/${p.id}`)).json();
    expect(detail.components.find((c: { id: string }) => c.id === dev)).toMatchObject({ name: "Dev monitor", public: false });
    expect((await h.call(`/api/v1/components/${dev}/visibility`, "PUT", { public: false })).status).toBe(200);
    expect((await h.db().query(
      "SELECT before,after FROM audit_log WHERE action='set_visibility' AND entity_id=$1", [dev],
    )).rows).toEqual([{ before: { public: true }, after: { public: false } }]);

    expect((await h.call(`/api/v1/components/${dev}/visibility`, "PUT", { public: true })).status).toBe(200);
    expect(await everything(p.id, p.slug)).toContain("Dev monitor");
    expect((await h.call(`/api/v1/components/${dev}/visibility`, "PUT", { public: "no" })).status).toBe(400);
    expect((await h.call(`/api/v1/components/${crypto.randomUUID()}/visibility`, "PUT", { public: false })).status).toBe(404);
  });

  it("hides a recurring maintenance silently and keeps its recurrence and occurrences", async () => {
    const p = await h.page("maint");
    vi.stubEnv("STATUS_PAGE_ROOT_SLUG", p.slug);
    await h.component(p.id, "Public API");
    await subscriber(p.id);
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 2));
    const window = {
      title: "Nightly internal rotation", body: "Rotation.",
      scheduled_start: start.toISOString().replace(".000Z", "Z"),
      scheduled_end: new Date(+start + 3600_000).toISOString().replace(".000Z", "Z"),
    };
    const id = (await (await h.call(`/api/v1/pages/${p.id}/maintenances`, "POST", { ...window, rrule: "FREQ=DAILY" })).json()).id;
    const past = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1, 2));
    await h.db().query(
      "INSERT INTO maintenance_occurrences(maintenance_id,page_id,starts_at,ends_at) VALUES($1,$2,$3,$4)",
      [id, p.id, past, new Date(+past + 3600_000)],
    );
    expect(await everything(p.id, p.slug)).toContain("Nightly internal rotation");
    const first = async () => (await h.db().query(HISTORY_FIRST, [p.id, now])).rows[0].first;
    expect(await first()).not.toBeNull();
    const maintained = async () => /"maintenance_seconds":[1-9]/.test(JSON.stringify(await h.view(p.slug)));
    expect(await maintained()).toBe(true);
    const quiet = { publish() {} } as unknown as Broadcaster;
    const ticks = () => tick(h.db(), quiet, new Date(+start - 1000), new Date(+start + 1000));
    expect(await ticks()).toContain(p.id);
    const claimed = {
      id: crypto.randomUUID(), page_id: p.id, subscriber_id: null, webhook_id: null, kind: "maintenance_scheduled",
      event_key: "k", event_id: id, payload: { title: window.title }, attempts: 1,
    };
    expect(await publicPayload(h.db(), claimed)).not.toBeNull();

    const [o0, e0] = [await outbox(), await events()];
    expect(e0).toBeGreaterThan(0);
    expect((await h.call(`/api/v1/maintenances/${id}/visibility`, "PUT", { public: false })).status).toBe(200);
    const all = await everything(p.id, p.slug);
    expect(all).not.toContain("Nightly internal rotation");
    for (const [i, part] of all.split("\n").entries()) expect(part, `output ${i}`).not.toContain(id);
    // No archive boundary, no realtime tick, and queued mail is dropped at delivery.
    expect(await first()).toBeNull();
    expect(await maintained()).toBe(false);
    expect(await ticks()).toEqual([]);
    expect(await publicPayload(h.db(), claimed)).toBeNull();
    // Completing the hidden series notifies nobody and keeps its schedule.
    expect((await h.call(`/api/v1/maintenances/${id}`, "PATCH", { ...window, rrule: "FREQ=DAILY", status: "completed" })).status).toBe(200);
    expect([await outbox(), await events()]).toEqual([o0, e0]);
    expect((await h.db().query("SELECT rrule,public_hidden FROM maintenances WHERE id=$1", [id])).rows[0])
      .toEqual({ rrule: "FREQ=DAILY", public_hidden: true });
    expect(Number(await scalar(h.db(), "SELECT count(*) FROM maintenance_occurrences WHERE maintenance_id=$1", [id]))).toBe(1);
    const detail = await (await h.call(`/api/v1/pages/${p.id}`)).json();
    expect(detail.maintenances.find((m: { id: string }) => m.id === id)).toMatchObject({ public: false });
    expect(Number(await scalar(h.db(), "SELECT count(*) FROM audit_log WHERE action='set_visibility' AND entity_type='maintenance' AND entity_id=$1", [id]))).toBe(1);
  });

  it("corrects an incident title and one update in place, without notifications or new timestamps", async () => {
    const p = await h.page("fix");
    vi.stubEnv("STATUS_PAGE_ROOT_SLUG", p.slug);
    await subscriber(p.id);
    const id = (await (await h.call(`/api/v1/pages/${p.id}/incidents`, "POST", {
      title: "db-7.internal.example down", body: "Restarting pgbouncer on 10.0.0.7.",
    })).json()).id;
    expect((await h.call(`/api/v1/incidents/${id}/updates`, "POST", { status: "resolved", body: "Fixed." })).status).toBe(201);
    const snapshot = async () => ({
      incident: (await h.db().query("SELECT id,created_at,started_at,resolved_at,status,impact FROM incidents WHERE id=$1", [id])).rows,
      updates: (await h.db().query("SELECT id,status,created_at FROM incident_updates WHERE incident_id=$1 ORDER BY created_at,id", [id])).rows,
    });
    const before = await snapshot(), o0 = await outbox(), e0 = await events();
    const first = before.updates[0].id;

    const t = await h.call(`/api/v1/incidents/${id}`, "PATCH", { title: "  Database unavailable " });
    expect(t.status).toBe(200);
    expect(await t.json()).toEqual({ id, title: "Database unavailable" });
    const u = await h.call(`/api/v1/incidents/${id}/updates/${first}`, "PATCH", { body: "We are restoring the database." });
    expect(u.status).toBe(200);

    const all = await everything(p.id, p.slug);
    for (const leaked of ["db-7.internal.example", "pgbouncer", "10.0.0.7"]) expect(all).not.toContain(leaked);
    expect(all).toContain("Database unavailable");
    expect(all).toContain("We are restoring the database.");
    expect(await snapshot()).toEqual(before);
    // updated_at advances (incident_v1_touch) so API pollers and feed readers refetch.
    expect(Number(await scalar(h.db(), "SELECT count(*) FROM incidents WHERE id=$1 AND updated_at>created_at", [id]))).toBe(1);
    expect([await outbox(), await events()]).toEqual([o0, e0]);
    expect((await h.db().query(
      "SELECT entity_type,before,after FROM audit_log WHERE action='correct' ORDER BY created_at,id",
    )).rows).toEqual([
      { entity_type: "incident", before: { title: "db-7.internal.example down" }, after: { title: "Database unavailable" } },
      { entity_type: "incident_update", before: { incident_id: id, body: "Restarting pgbouncer on 10.0.0.7." }, after: { incident_id: id, body: "We are restoring the database." } },
    ]);

    expect((await h.call(`/api/v1/incidents/${id}`, "PATCH", { title: "  " })).status).toBe(400);
    expect((await h.call(`/api/v1/incidents/${id}/updates/${first}`, "PATCH", { body: "x".repeat(16001) })).status).toBe(400);
    const other = (await (await h.call(`/api/v1/pages/${p.id}/incidents`, "POST", { title: "Other", body: "Other." })).json()).id;
    expect((await h.call(`/api/v1/incidents/${other}/updates/${first}`, "PATCH", { body: "Moved." })).status).toBe(404);
    expect((await h.call(`/api/v1/incidents/${id}`, "PATCH", { title: "No token" }, {})).status).toBe(401);
  });
});
