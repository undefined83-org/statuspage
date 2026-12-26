import { describe, it, expect } from "vitest";
import { sweep_maintenances, next_status, reminder_key } from "@status-page/core/maintenance_auto";
import { reconcileComponent } from "@status-page/core/reconcile";
import { publicPayload } from "@status-page/core/notify";
import { enabled, harness, scalar } from "./support";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const iso = (t: number) => new Date(t).toISOString();

describe("next_status", () => {
  const at = Date.parse("2026-12-07T10:00:00Z");
  const m = (status: string, start: number, end: number, auto_start = true, auto_complete = true) => ({
    status, rrule: null, auto_start, auto_complete, scheduled_start: new Date(start), scheduled_end: new Date(end),
  });
  it.each([
    ["before the start", m("scheduled", at + MIN, at + 2 * MIN), null],
    ["at the start", m("scheduled", at, at + MIN), "in_progress"],
    ["auto start off", m("scheduled", at - MIN, at + MIN, false), null],
    ["at the end", m("in_progress", at - MIN, at), "completed"],
    ["verifying at the end", m("verifying", at - MIN, at), "completed"],
    ["auto complete off", m("in_progress", at - 2 * MIN, at - MIN, true, false), null],
    ["a window missed entirely", m("scheduled", at - 2 * MIN, at - MIN), "completed"],
    ["missed, auto complete off", m("scheduled", at - 2 * MIN, at - MIN, true, false), "in_progress"],
    ["completed", m("completed", at - 2 * MIN, at - MIN), null],
  ] as const)("%s", (_label, row, want) => {
    expect(next_status(row, new Date(at))).toBe(want);
  });
  it("leaves a series alone", () => {
    expect(next_status({ ...m("scheduled", at - MIN, at + MIN), rrule: "FREQ=DAILY" }, new Date(at))).toBeNull();
  });
});

describe.skipIf(!enabled)("maintenance automation (status-page#32) — PostgreSQL 16", () => {
  const h = harness();

  async function setup() {
    const page = await h.page();
    const api = await h.component(page.id, "API");
    const web = await h.component(page.id, "Web");
    return { page, api, web };
  }
  const create = async (page: string, body: Record<string, unknown>) => {
    const r = await h.call(`/api/v1/pages/${page}/maintenances`, "POST", { title: "Upgrade", body: "Database upgrade", status: "scheduled", ...body });
    expect(r.status, await r.clone().text()).toBe(201);
    return (await r.json()).id as string;
  };
  const status = async (table: string, id: string) => scalar(h.db(), `SELECT status FROM ${table} WHERE id=$1`, [id]);

  it("starts and completes a one-off on time, once, audited and announced", async () => {
    const { page, api, web } = await setup();
    const t0 = Date.now();
    const id = await create(page.id, { scheduled_start: iso(t0 + 10 * MIN), scheduled_end: iso(t0 + 70 * MIN), component_ids: [api] });
    expect(await scalar(h.db(), "SELECT auto_start AND auto_complete FROM maintenances WHERE id=$1", [id])).toBe(true);

    expect(await sweep_maintenances(h.db(), new Date(t0 + 9 * MIN))).toEqual({ started: 0, completed: 0, components: 0, reminded: 0 });
    expect(await status("maintenances", id)).toBe("scheduled");

    expect(await sweep_maintenances(h.db(), new Date(t0 + 10 * MIN))).toMatchObject({ started: 1, completed: 0 });
    expect(await status("maintenances", id)).toBe("in_progress");
    expect(await status("components", api)).toBe("maintenance");
    expect(await status("components", web)).toBe("unknown");
    // A second sweep in the same window changes nothing.
    expect(await sweep_maintenances(h.db(), new Date(t0 + 11 * MIN))).toMatchObject({ started: 0, completed: 0 });

    expect(await sweep_maintenances(h.db(), new Date(t0 + 70 * MIN))).toMatchObject({ started: 0, completed: 1 });
    expect(await status("maintenances", id)).toBe("completed");
    expect(await status("components", api)).toBe("unknown");

    const audit = (await h.db().query(
      "SELECT actor, before->>'status' AS a, after->>'status' AS b FROM audit_log WHERE entity_id=$1 AND action='update' ORDER BY created_at, id",
      [id],
    )).rows;
    expect(audit).toEqual([
      { actor: "system:automation", a: "scheduled", b: "in_progress" },
      { actor: "system:automation", a: "in_progress", b: "completed" },
    ]);
    expect((await h.db().query(
      "SELECT kind FROM notification_events WHERE event_id=$1 ORDER BY created_at, kind",
      [id],
    )).rows.map((r) => r.kind)).toEqual(["maintenance_scheduled", "maintenance_started", "maintenance_completed"]);
  });

  it("reminds subscribers once, 60 minutes before the start, and again after a move", async () => {
    const { page, api } = await setup();
    const t0 = Date.now();
    const start = t0 + 180 * MIN;
    const id = await create(page.id, { scheduled_start: iso(start), scheduled_end: iso(start + 60 * MIN), component_ids: [api] });
    const reminders = async () => (await h.db().query(
      "SELECT event_key FROM notification_events WHERE event_id=$1 AND kind='maintenance_reminder' ORDER BY created_at, event_key",
      [id],
    )).rows.map((r) => r.event_key);

    expect(await sweep_maintenances(h.db(), new Date(start - 61 * MIN))).toMatchObject({ reminded: 0 });
    expect(await sweep_maintenances(h.db(), new Date(start - 60 * MIN))).toMatchObject({ reminded: 1, started: 0 });
    expect(await sweep_maintenances(h.db(), new Date(start - 59 * MIN))).toMatchObject({ reminded: 0 });
    expect(await reminders()).toEqual([reminder_key(id, new Date(start))]);
    expect(await status("maintenances", id)).toBe("scheduled");

    // Moved an hour later: the new start gets its own reminder.
    const moved = start + 60 * MIN;
    const patch = await h.call(`/api/v1/maintenances/${id}`, "PATCH", {
      title: "Upgrade", body: null, status: "scheduled", scheduled_start: iso(moved), scheduled_end: iso(moved + 60 * MIN),
    });
    expect(patch.status, await patch.clone().text()).toBe(200);
    expect(await sweep_maintenances(h.db(), new Date(moved - 61 * MIN))).toMatchObject({ reminded: 0 });
    expect(await sweep_maintenances(h.db(), new Date(moved - 30 * MIN))).toMatchObject({ reminded: 1 });
    expect(await reminders()).toEqual([reminder_key(id, new Date(start)), reminder_key(id, new Date(moved))]);
  });

  it("queues the reminder for subscribers and drops it at delivery once it no longer holds", async () => {
    const { page, api } = await setup();
    const subscriber = await scalar(h.db(),
      "INSERT INTO subscribers(page_id,email,state,verified_at) VALUES($1,'remind@example.test','confirmed',now()) RETURNING id",
      [page.id]) as string;
    await h.db().query("INSERT INTO subscriptions(page_id,subscriber_id,component_id) VALUES($1,$2,NULL)", [page.id, subscriber]);
    const t0 = Date.now();
    const start = t0 + 120 * MIN;
    const id = await create(page.id, { scheduled_start: iso(start), scheduled_end: iso(start + 30 * MIN), component_ids: [api] });
    // Published before the subscriber's reminder is due: created_at is now.
    await h.db().query("UPDATE maintenances SET created_at = now() - interval '1 day' WHERE id=$1", [id]);
    expect(await sweep_maintenances(h.db(), new Date(Date.now() + 61 * MIN))).toMatchObject({ reminded: 1 });
    const row = (await h.db().query(
      "SELECT id, page_id, subscriber_id, NULL AS webhook_id, kind, event_key, event_id, payload, attempts FROM notification_outbox WHERE subscriber_id=$1 AND kind='maintenance_reminder'",
      [subscriber])).rows;
    expect(row).toHaveLength(1);
    expect(row[0].event_key).toBe(reminder_key(id, new Date(start)));
    expect(await publicPayload(h.db(), row[0])).not.toBeNull();

    // Moved: the queued reminder names the old start and is not sent.
    await h.db().query("UPDATE maintenances SET scheduled_start = scheduled_start + interval '1 hour', scheduled_end = scheduled_end + interval '1 hour' WHERE id=$1", [id]);
    expect(await publicPayload(h.db(), row[0])).toBeNull();
    // Back on its start, then started: not sent either.
    await h.db().query("UPDATE maintenances SET scheduled_start = $2, scheduled_end = $3 WHERE id=$1", [id, iso(start), iso(start + 30 * MIN)]);
    expect(await publicPayload(h.db(), row[0])).not.toBeNull();
    await h.db().query("UPDATE maintenances SET status = 'in_progress' WHERE id=$1", [id]);
    expect(await publicPayload(h.db(), row[0])).toBeNull();
  });

  it("reminds every window of a batch larger than one sweep reads", async () => {
    const { page } = await setup();
    const t0 = Date.now();
    const start = t0 + 120 * MIN;
    await h.db().query(
      `INSERT INTO maintenances(page_id,title,status,created_at,scheduled_start,scheduled_end)
       SELECT $1, 'Batch ' || g, 'scheduled', now() - interval '1 day', $2::timestamptz, $2::timestamptz + interval '30 minutes'
       FROM generate_series(1, 101) g`,
      [page.id, iso(start)]);
    const at = new Date(start - 30 * MIN);
    expect(await sweep_maintenances(h.db(), at)).toMatchObject({ reminded: 100 });
    expect(await sweep_maintenances(h.db(), at)).toMatchObject({ reminded: 1 });
    expect(await sweep_maintenances(h.db(), at)).toMatchObject({ reminded: 0 });
  });

  it("sends no reminder for any window of a series, the first one included", async () => {
    const { page, api } = await setup();
    const t0 = Date.now();
    const start = t0 + 180 * MIN;
    const id = await create(page.id, {
      scheduled_start: iso(start), scheduled_end: iso(start + 60 * MIN), rrule: "FREQ=DAILY", component_ids: [api],
    });
    expect(await sweep_maintenances(h.db(), new Date(start - 30 * MIN))).toMatchObject({ reminded: 0 });
    expect(await sweep_maintenances(h.db(), new Date(start + DAY - 30 * MIN))).toMatchObject({ reminded: 0 });
    expect(Number(await scalar(h.db(),
      "SELECT count(*) FROM notification_events WHERE event_id = $1 AND kind='maintenance_reminder'", [id]))).toBe(0);
  });

  it("sends no reminder for a window published within the hour or a hidden one", async () => {
    const { page, api } = await setup();
    const t0 = Date.now();
    const late = await create(page.id, { scheduled_start: iso(t0 + 30 * MIN), scheduled_end: iso(t0 + 90 * MIN), component_ids: [api] });
    const hidden = await create(page.id, { scheduled_start: iso(t0 + 120 * MIN), scheduled_end: iso(t0 + 150 * MIN), component_ids: [api] });
    expect((await h.call(`/api/v1/maintenances/${hidden}/visibility`, "PUT", { public: false })).status).toBe(200);
    expect(await sweep_maintenances(h.db(), new Date(t0 + 20 * MIN))).toMatchObject({ reminded: 0 });
    expect(await sweep_maintenances(h.db(), new Date(t0 + 90 * MIN))).toMatchObject({ reminded: 0 });
    expect(Number(await scalar(h.db(),
      "SELECT count(*) FROM notification_events WHERE event_id = ANY($1::uuid[]) AND kind='maintenance_reminder'",
      [[late, hidden]]))).toBe(0);
  });

  it("closes a window missed entirely with only the completed notice", async () => {
    const { page, api } = await setup();
    const t0 = Date.now();
    const id = await create(page.id, { scheduled_start: iso(t0 + MIN), scheduled_end: iso(t0 + 2 * MIN), component_ids: [api] });
    expect(await sweep_maintenances(h.db(), new Date(t0 + 3 * MIN))).toMatchObject({ started: 0, completed: 1 });
    expect(await status("maintenances", id)).toBe("completed");
    expect(await status("components", api)).toBe("unknown");
    expect((await h.db().query("SELECT kind FROM notification_events WHERE event_id=$1", [id])).rows.map((r) => r.kind).sort())
      .toEqual(["maintenance_completed", "maintenance_scheduled"]);
  });

  it("keeps manual control when the settings are off", async () => {
    const { page, api } = await setup();
    const t0 = Date.now();
    const manual = await create(page.id, {
      scheduled_start: iso(t0 + MIN), scheduled_end: iso(t0 + 2 * MIN), component_ids: [api], auto_start: false, auto_complete: false,
    });
    // A PATCH that leaves the settings out keeps them.
    const patch = await h.call(`/api/v1/maintenances/${manual}`, "PATCH", {
      title: "Upgrade", body: null, status: "in_progress", scheduled_start: iso(t0 + MIN), scheduled_end: iso(t0 + 2 * MIN),
    });
    expect(patch.status).toBe(200);
    expect(await scalar(h.db(), "SELECT auto_start OR auto_complete FROM maintenances WHERE id=$1", [manual])).toBe(false);
    expect(await sweep_maintenances(h.db(), new Date(t0 + 5 * MIN))).toMatchObject({ started: 0, completed: 0 });
    expect(await status("maintenances", manual)).toBe("in_progress");
    // Started by hand: its components show maintenance at once.
    expect(await status("components", api)).toBe("maintenance");

    const detail = await (await h.call(`/api/v1/pages/${page.id}`)).json();
    expect(detail.maintenances[0]).toMatchObject({ auto_start: false, auto_complete: false });
    for (const bad of [{ auto_start: "yes" }, { auto_complete: 1 }])
      expect((await h.call(`/api/v1/pages/${page.id}/maintenances`, "POST", {
        title: "T", status: "scheduled", scheduled_start: iso(t0 + MIN), scheduled_end: iso(t0 + 2 * MIN), ...bad,
      })).status).toBe(422); // a mistyped JSON field, as for every other field (status-page#66)

    // Deleting it gives the components back their own status.
    expect((await h.call(`/api/v1/maintenances/${manual}`, "DELETE")).status).toBe(204);
    expect(await status("components", api)).toBe("unknown");
  });

  it("shows a worse probe result or an override over maintenance, and nothing for a hidden one", async () => {
    const { page, api, web } = await setup();
    const t0 = Date.now();
    const src = await h.source(page.id, web);
    await h.observe(page.id, web, src, new Date(t0 - MIN), "partial_outage");
    const id = await create(page.id, { scheduled_start: iso(t0 - MIN), scheduled_end: iso(t0 + 60 * MIN), component_ids: [api, web] });
    await sweep_maintenances(h.db(), new Date(t0));
    expect(await status("components", api)).toBe("maintenance");
    expect(await status("components", web)).toBe("partial_outage");

    expect((await h.call(`/api/v1/components/${api}/status`, "POST", { status: "major_outage" })).status).toBe(200);
    expect(await status("components", api)).toBe("major_outage");
    // An override shows even when it is better than maintenance.
    expect((await h.call(`/api/v1/components/${api}/status`, "POST", { status: "operational" })).status).toBe(200);
    expect(await status("components", api)).toBe("operational");
    expect((await h.call(`/api/v1/components/${api}/status`, "POST", { status: null })).status).toBe(200);
    expect(await status("components", api)).toBe("maintenance");

    expect((await h.call(`/api/v1/maintenances/${id}/visibility`, "PUT", { public: false })).status).toBe(200);
    expect(await status("components", api)).toBe("unknown");
  });

  it("puts a series' components in maintenance only during an occurrence", async () => {
    const { page, api } = await setup();
    // A daily one-hour window that starts 3 hours after the real clock's hour, first
    // 6 days ago. Creating it reconciles against the real clock, so the window must
    // not be open now; a fixed 10:00 UTC window failed every day from 10:00 to 11:00.
    const hour = new Date(Math.floor(Date.now() / HOUR) * HOUR + 3 * HOUR - 6 * DAY);
    const at = (offset: number) => new Date(+hour + 3 * DAY + offset);
    const id = await create(page.id, {
      scheduled_start: iso(+hour), scheduled_end: iso(+hour + HOUR), rrule: "FREQ=DAILY", component_ids: [api],
    });
    expect(await sweep_maintenances(h.db(), at(30 * MIN))).toMatchObject({ components: 1 });
    expect(await status("components", api)).toBe("maintenance");
    expect(await status("maintenances", id)).toBe("scheduled");
    expect(await sweep_maintenances(h.db(), at(31 * MIN))).toMatchObject({ components: 0 });
    expect(await sweep_maintenances(h.db(), at(HOUR))).toMatchObject({ components: 1 });
    expect(await status("components", api)).toBe("unknown");
  });

  it("applies each setting on its own", async () => {
    const { page, api } = await setup();
    const t0 = Date.now();
    const id = await create(page.id, {
      scheduled_start: iso(t0 + MIN), scheduled_end: iso(t0 + 2 * MIN), component_ids: [api], auto_start: true, auto_complete: false,
    });
    expect(await sweep_maintenances(h.db(), new Date(t0 + 5 * MIN))).toMatchObject({ started: 1, completed: 0 });
    expect(await status("maintenances", id)).toBe("in_progress");
    expect((await h.call(`/api/v1/maintenances/${id}`, "PATCH", {
      title: "Renamed", status: "in_progress", scheduled_start: iso(t0 + MIN), scheduled_end: iso(t0 + 2 * MIN),
    })).status).toBe(200);
    expect((await h.db().query("SELECT auto_start, auto_complete FROM maintenances WHERE id=$1", [id])).rows[0])
      .toEqual({ auto_start: true, auto_complete: false });
    const other = await create(page.id, {
      scheduled_start: iso(t0 - 2 * MIN), scheduled_end: iso(t0 - MIN), auto_start: false, auto_complete: true,
    });
    expect(await sweep_maintenances(h.db(), new Date(t0 + 5 * MIN))).toMatchObject({ started: 0, completed: 0 });
    expect(await status("maintenances", other)).toBe("scheduled");
    // Left scheduled by hand, it can still be edited.
    expect((await h.call(`/api/v1/maintenances/${other}`, "PATCH", {
      title: "Renamed", status: "scheduled", scheduled_start: iso(t0 - 2 * MIN), scheduled_end: iso(t0 - MIN),
    })).status).toBe(200);
    expect((await h.call(`/api/v1/maintenances/${other}`, "PATCH", {
      title: "Upgrade", status: "in_progress", scheduled_start: iso(t0 - 2 * MIN), scheduled_end: iso(t0 - MIN),
    })).status).toBe(409);
  });

  it("refuses an edit that would undo an automatic change", async () => {
    const { page, api } = await setup();
    const t0 = Date.now();
    const times = { scheduled_start: iso(t0 - 2 * MIN), scheduled_end: iso(t0 - MIN) };
    const id = await create(page.id, { ...times, component_ids: [api] });
    await sweep_maintenances(h.db(), new Date(t0));
    expect(await status("maintenances", id)).toBe("completed");
    // A form opened while it ran still says in_progress.
    const stale = await h.call(`/api/v1/maintenances/${id}`, "PATCH", { title: "Renamed", status: "in_progress", ...times });
    expect(stale.status).toBe(409);
    expect(await stale.text()).toMatch(/^maintenance_ended:/);
    expect(await status("maintenances", id)).toBe("completed");
    const started = await create(page.id, { scheduled_start: iso(t0 - MIN), scheduled_end: iso(t0 + 60 * MIN) });
    const back = await h.call(`/api/v1/maintenances/${started}`, "PATCH", {
      title: "Upgrade", status: "scheduled", scheduled_start: iso(t0 - MIN), scheduled_end: iso(t0 + 60 * MIN),
    });
    expect(back.status).toBe(409);
    expect(await back.text()).toMatch(/^maintenance_started:/);
    // Moving the window is still allowed.
    expect((await h.call(`/api/v1/maintenances/${id}`, "PATCH", {
      title: "Renamed", status: "scheduled", scheduled_start: iso(t0 + 60 * MIN), scheduled_end: iso(t0 + 70 * MIN),
    })).status).toBe(200);
  });

  it("does not wait on a link insert's lock when it recomputes a component", async () => {
    const { api } = await setup();
    const other = await h.db().connect();
    try {
      await other.query("BEGIN");
      // What inserting a maintenance_components row takes on the component.
      await other.query("SELECT id FROM components WHERE id=$1 FOR KEY SHARE", [api]);
      const c = await h.db().connect();
      try {
        await c.query("BEGIN");
        await c.query("SET LOCAL lock_timeout='2s'");
        await expect(reconcileComponent(c, api)).resolves.toBeDefined();
        await c.query("ROLLBACK");
      } finally { c.release(); }
    } finally {
      await other.query("ROLLBACK");
      other.release();
    }
  });
});
